import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as minisync from "../src/minisync.ts";
import * as mirrorEntry from "../src/mirror.ts";
import { createMirror, type RefreshDetail } from "../src/mirror.ts";
import type { PatchOp } from "../src/json/patch.ts";
import type { ChangeMessage, SnapshotMessage, StreamMessage } from "../src/publisher.ts";
import type { PatchBatch, Transport } from "../src/types.ts";
import { MemoryNetwork, memoryAuthority, memoryTransport, type MemoryTransport } from "./support/memory-transport.ts";
import { applyToTree } from "./support/test-utils.ts";

// the Mirror, against the reference transport
describe("Mirror", () => {

    const tick = () => new Promise((resolve) => setImmediate(resolve));

    interface Spy {
        /** the batches sent, in order */
        batches: PatchBatch[];
        /** for each send: how many batches sent before it were not yet both acknowledged and confirmed */
        unsettledAtSend: number[];
        connects: number;
        closes: number;
    }

    /**
     * A transport that logs what the mirror does with it. A change message counts as confirmed when the mirror
     * reads it, an ack when the send resolves (before the mirror sees it).
     */
    function spied(transport: MemoryTransport, opts: { skipChange?: (m: ChangeMessage) => boolean } = {}) {
        const spy: Spy = { batches: [], unsettledAtSend: [], connects: 0, closes: 0 };
        const acked = new Set<string>();
        const confirmed = new Set<string>();
        const reader = transport.messages.getReader();
        const wrapped: Transport = {
            messages: new ReadableStream<StreamMessage>({
                pull: async (out) => {
                    for (;;) {
                        const { value, done } = await reader.read();
                        if (done) return out.close();
                        if ((value.type === "change") && opts.skipChange?.(value)) continue;
                        if ((value.type === "change") && value.batchId) confirmed.add(value.batchId);
                        return out.enqueue(value);
                    }
                },
                cancel: () => reader.cancel(),
            }, { highWaterMark: 0 }),
            connect: () => {
                spy.connects++;
                transport.connect();
            },
            send: (batch) => {
                spy.unsettledAtSend.push(spy.batches.filter((b) =>
                    !(acked.has(b.batchId) && confirmed.has(b.batchId))).length);
                spy.batches.push(batch);
                return transport.send(batch).then(() => { acked.add(batch.batchId); });
            },
            close: () => {
                spy.closes++;
                transport.close();
            },
        };
        return { wrapped, spy };
    }

    async function setup(opts: { clients?: number; data?: object; maxDelay?: number } = {}) {
        const network = new MemoryNetwork({ seed: 3, maxDelay: opts.maxDelay ?? 0 });
        const authority = memoryAuthority(minisync.create(opts.data ?? { rows: [{ text: "A" }, { text: "B" }] }));
        const tabs = Array.from({ length: opts.clients ?? 1 }, (_, i) => {
            const transport = memoryTransport(authority, { network, clientId: `tab-${i}` });
            const { wrapped, spy } = spied(transport);
            const mirror = createMirror({ transport: wrapped, source: `src-${i}` });
            const refreshes: RefreshDetail[] = [];
            mirror.addEventListener("refresh", (e) => refreshes.push((e as CustomEvent<RefreshDetail>).detail));
            return { transport, mirror, spy, refreshes };
        });
        await network.settle();
        for (const tab of tabs) await tab.mirror.ready;
        return { network, authority, tabs };
    }

    const texts = (target: { getData(path?: string): unknown }, path = "/rows") =>
        (target.getData(path) as { text: string }[]).map((r) => r.text);
    const ofDoc = (authority: { doc: { getData(p: string, o: object): unknown } }) => authority.doc.getData("", { ids: true });

    /** read a stream in the background */
    function collect(stream: ReadableStream<StreamMessage>) {
        const messages: StreamMessage[] = [];
        let ended = false;
        void (async () => {
            for await (const message of stream) messages.push(message);
            ended = true;
        })();
        return { messages, get ended() { return ended; } };
    }

    /** the last snapshot of a stream with every change after it applied, checking the version chain */
    function replay(messages: StreamMessage[]): unknown {
        const start = messages.map((m) => m.type).lastIndexOf("snapshot");
        let { version, data } = messages[start] as SnapshotMessage;
        for (const change of messages.slice(start + 1) as ChangeMessage[]) {
            assert.equal(change.prevVersion, version, "version chain");
            data = applyToTree(data, change.ops);
            version = change.version;
        }
        return data;
    }

    const add = (text: string, at = "-"): PatchOp => ({ op: "add", path: `/rows/${at}`, value: { text } });

    /**
     * A transport a spec drives by hand, for what the reference transport doesn't do: messages made up by the spec,
     * and a close() that closes its messages the plain way (controller.close(), which throws on a cancelled stream)
     */
    function fakeTransport() {
        let controller!: ReadableStreamDefaultController<StreamMessage>;
        const sends: PatchBatch[] = [];
        const answers: { resolve: () => void; reject: (e: Error) => void }[] = [];
        let connects = 0;
        const transport: Transport = {
            messages: new ReadableStream<StreamMessage>({ start: (c) => { controller = c; } }),
            connect: () => { connects++; },
            send: (batch) => {
                sends.push(batch);
                return new Promise((resolve, reject) => answers.push({ resolve, reject }));
            },
            close: () => controller.close(),
        };
        return {
            transport, sends,
            get connects() { return connects; },
            push: (message: StreamMessage) => controller.enqueue(JSON.parse(JSON.stringify(message))),
            /** answer the last send */
            ack: () => answers.at(-1)!.resolve(),
            fail: () => answers.at(-1)!.reject(new Error("lost")),
        };
    }
    const changeOf = (prevVersion: string, version: string, extra: Partial<ChangeMessage> = {}): ChangeMessage => ({
        type: "change", docId: "doc", prevVersion, version, source: "remote", changed: [], ops: [], ...extra,
    });
    const rowsTree = { _s: { id: "doc" }, rows: [{ _s: { id: "r1" }, text: "A" }] };
    const snapshotOf = (version: string, data: unknown = rowsTree): SnapshotMessage =>
        ({ type: "snapshot", docId: "doc", version, data });

    describe("sending", () => {
        it("sends batches in series, and edits made while one is in flight merge into one queued batch", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([add("C")]);
            tab.mirror.applyPatch([add("D")]);
            tab.mirror.applyPatch([add("E")]);
            assert.deepEqual(texts(tab.mirror), ["A", "B", "C", "D", "E"]);
            assert.equal(tab.spy.batches.length, 1);
            await network.settle();
            assert.deepEqual(tab.spy.batches.map((b) => b.ops.length), [1, 2]);
            assert.deepEqual(new Set(tab.spy.batches.map((b) => b.source)), new Set(["src-0"]));
            assert.notEqual(tab.spy.batches[0].batchId, tab.spy.batches[1].batchId);
            assert.deepEqual(texts(authority.doc), ["A", "B", "C", "D", "E"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        for (const [first, held] of [["the ack", "message"], ["the change message", "reply"]] as const) {
            it(`sends the next batch only once the previous is acknowledged and confirmed (${first} first)`, async () => {
                const { network, authority, tabs: [tab] } = await setup();
                network.delay = ({ kind }) => (kind === held) ? 4 : undefined;
                tab.mirror.applyPatch([add("C")]);
                tab.mirror.applyPatch([add("D")]);
                await network.settle({ steps: 2 });
                // the first has applied, but isn't settled yet
                assert.deepEqual(texts(authority.doc), ["A", "B", "C"]);
                assert.equal(tab.spy.batches.length, 1);
                await network.settle();
                assert.equal(tab.spy.batches.length, 2);
                assert.deepEqual(tab.spy.unsettledAtSend, [0, 0]);
                assert.deepEqual(texts(authority.doc), ["A", "B", "C", "D"]);
                assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            });
        }

        it("sends a move as one move, and the object keeps its id on the authority", async () => {
            const { network, authority, tabs: [tab] } = await setup({ data: { a: [{ text: "x" }], b: [] } });
            const id = tab.mirror.idOf(tab.mirror.getData("/a/0"))!;
            const stream = collect(tab.mirror.stream());
            tab.mirror.applyPatch([{ op: "move", from: "/a/0", path: "/b/-" }]);
            await tick();
            assert.deepEqual((stream.messages[1] as ChangeMessage).ops, [{ op: "move", from: "/a/0", path: "/b/0" }]);
            await network.settle();
            assert.equal(authority.doc.pathOf(id), "/b/0");
            assert.equal(tab.mirror.pathOf(id), "/b/0");
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("sends a move to the place an object already is, which the authority applies as a no-op", async () => {
            const { network, authority, tabs: [tab] } = await setup({ data: { a: [{ text: "x" }, { text: "y" }] } });
            const id = tab.mirror.idOf(tab.mirror.getData("/a/1"))!;
            tab.mirror.applyPatch([{ op: "move", from: "/a/1", path: "/a/1" }]);
            await network.settle();
            assert.deepEqual(tab.refreshes, []);
            assert.equal(authority.doc.pathOf(id), "/a/1");
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("doesn't send a batch of only test ops", async () => {
            const { network, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([{ op: "test", path: "/rows/0/text", value: "A" }]);
            await network.settle();
            assert.equal(tab.spy.batches.length, 0);
        });

        it("throws a PatchError at the caller, and queues nothing", async () => {
            const { network, tabs: [tab] } = await setup();
            const before = tab.mirror.getData();
            assert.throws(() => tab.mirror.applyPatch([add("C"), { op: "remove", path: "/rows/9" }]),
                (e: unknown) => (e instanceof mirrorEntry.PatchError) && (e.reason === "missing") && (e.opIndex === 1));
            assert.equal(tab.mirror.getData(), before);
            await network.settle();
            assert.equal(tab.spy.batches.length, 0);
        });

        it("state.batchIds lists the pending batches in order, until each is confirmed (for the fuzzer)", async () => {
            const { network, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([add("C")]);
            tab.mirror.applyPatch([add("D")]);
            tab.mirror.applyPatch([add("E")]);
            // the first one in flight, the next two edits in one queued batch
            assert.deepEqual(tab.mirror.state.batchIds, ["b1", "b2"]);
            await network.settle();
            assert.deepEqual(tab.mirror.state.batchIds, []);
            assert.deepEqual(tab.spy.batches.map((b) => b.batchId), ["b1", "b2"]);
        });
    });

    describe("its stream", () => {
        it("sends a local edit at once, and keeps the version chain across confirmations, other tabs and snapshots", async () => {
            const { network, authority, tabs: [tab, other] } = await setup({ clients: 2 });
            const stream = collect(tab.mirror.stream());
            tab.mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A!" }]);
            await tick();
            const [snapshot, local] = stream.messages as [SnapshotMessage, ChangeMessage];
            assert.equal(snapshot.type, "snapshot");
            assert.equal(local.type, "change");
            assert.equal(local.source, "src-0");
            assert.equal(local.batchId, tab.spy.batches[0].batchId);
            assert.deepEqual(local.ops, [{ op: "replace", path: "/rows/0/text", value: "A!" }]);
            // confirming it shows nothing new
            await network.settle();
            assert.equal(stream.messages.length, 2);
            // another tab's edit
            other.mirror.applyPatch([add("C")]);
            await network.settle();
            assert.equal(stream.messages.length, 3);
            // a snapshot with a newer version: the connection dropped while the document changed
            tab.transport.drop();
            authority.doc.applyPatch([add("D")]);
            await network.settle();
            assert.equal(stream.messages.length, 4);
            assert.deepEqual(tab.refreshes, [{ reason: "transport", dropped: 0 }]);
            assert.deepEqual(replay(stream.messages), tab.mirror.getData());
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("errors a stream opened before the first snapshot as lagging, as any other stream", async () => {
            for (const early of [true, false]) {
                const fake = fakeTransport();
                const mirror = createMirror({ transport: fake.transport, lagLimit: 2 });
                let stream = early ? mirror.stream() : undefined;
                fake.push(snapshotOf("v1"));
                await mirror.ready;
                stream ??= mirror.stream();
                // nobody reads it: the snapshot and one edit fill it, the second edit is one too many
                mirror.applyPatch([add("C")]);
                mirror.applyPatch([add("D")]);
                // what is queued (at most the snapshot and two edits), then the error
                const reader = stream.getReader();
                await assert.rejects(async () => { for (let i = 0; i < 4; i++) await reader.read(); }, /lagging/,
                    early ? "opened before the snapshot" : "opened after it");
            }
        });

        it("waits for the first snapshot when opened before it", async () => {
            const network = new MemoryNetwork();
            const authority = memoryAuthority(minisync.create({ rows: [] }));
            const mirror = createMirror({ transport: memoryTransport(authority, { network, clientId: "t" }) });
            assert.equal(mirror.getData(), undefined);
            assert.throws(() => mirror.applyPatch([add("C")]), /no data/);
            const stream = collect(mirror.stream());
            await network.settle();
            await mirror.ready;
            await tick();
            assert.equal(stream.messages[0].type, "snapshot");
            assert.deepEqual(stream.messages[0].type === "snapshot" && stream.messages[0].data, ofDoc(authority));
            mirror.close();
            await tick();
            assert.ok(stream.ended);
        });
    });

    describe("ids and data", () => {
        it("drops _s from added values: a new row gets its id from the confirming message", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([{ op: "add", path: "/rows/-", value: { _s: { id: "made-up" }, text: "C" } }]);
            const added = tab.mirror.getData("/rows/2");
            assert.deepEqual(added, { text: "C" });
            assert.equal(tab.mirror.idOf(added), null);
            assert.equal(Object.hasOwn(tab.spy.batches[0].ops[0].value as object, "_s"), false);
            await network.settle();
            const id = tab.mirror.idOf(tab.mirror.getData("/rows/2"));
            assert.ok(id && (id !== "made-up"));
            assert.equal(id, authority.doc.idOf(authority.doc.get("/rows/2")));
        });

        it("lands a queued edit inside an unconfirmed row on it, anchored at its parent", async () => {
            const { network, authority, tabs: [tab] } = await setup({ data: { section: { rows: [] } } });
            const sectionId = tab.mirror.idOf(tab.mirror.getData("/section"));
            tab.mirror.applyPatch([{ op: "add", path: "/section/rows/0", value: { text: "new" } }]);
            tab.mirror.applyPatch([{ op: "replace", path: "/section/rows/0/text", value: "edited" }]);
            assert.deepEqual(tab.spy.batches.length, 1);
            await network.settle();
            assert.deepEqual(tab.spy.batches[1].ops[0].ids, { "/section": sectionId });
            assert.deepEqual(texts(authority.doc, "/section/rows"), ["edited"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("idOf: the id of a confirmed object, null for an unconfirmed one, throws for a primitive or an array", async () => {
            const { authority, tabs: [tab] } = await setup();
            assert.equal(tab.mirror.idOf(tab.mirror.getData("/rows/0")), authority.doc.idOf(authority.doc.get("/rows/0")));
            tab.mirror.applyPatch([add("C")]);
            assert.equal(tab.mirror.idOf(tab.mirror.getData("/rows/2")), null);
            assert.throws(() => tab.mirror.idOf("A"));
            assert.throws(() => tab.mirror.idOf(tab.mirror.getData("/rows")));
        });

        it("getData returns the shared, frozen node with _s, also with {ids: false}", async () => {
            const { tabs: [tab] } = await setup();
            const row = tab.mirror.getData("/rows/0");
            assert.equal(tab.mirror.getData("/rows/0", { ids: false }), row);
            assert.ok(Object.isFrozen(row));
            assert.equal(typeof row._s.id, "string");
            assert.equal(tab.mirror.getData("/rows/0/_s/id"), row._s.id);
            assert.equal(tab.mirror.getData("/rows/9"), undefined);
            assert.equal(tab.mirror.getData("/rows/0").text, "A");
            assert.throws(() => tab.mirror.getData("rows"));
            assert.equal(tab.mirror.pathOf(row._s.id), "/rows/0");
        });
    });

    describe("diff into place", () => {
        it("keeps the identity of unchanged nodes, and sends only the difference", async () => {
            const { network, tabs: [tab, other] } = await setup({ clients: 2 });
            const stream = collect(tab.mirror.stream());
            const [a, b] = [tab.mirror.getData("/rows/0"), tab.mirror.getData("/rows/1")];
            other.mirror.applyPatch([{ op: "replace", path: "/rows/1/text", value: "B!" }]);
            await network.settle();
            assert.equal(tab.mirror.getData("/rows/0"), a);
            assert.notEqual(tab.mirror.getData("/rows/1"), b);
            const changes = stream.messages.filter((m): m is ChangeMessage => m.type === "change");
            assert.equal(changes.length, 1);
            assert.deepEqual(changes[0].ops, [{ op: "replace", path: "/rows/1/text", value: "B!" }]);
            assert.equal(changes[0].source, "src-1");
        });

        it("changes no node's identity when the tab's own batch is confirmed", async () => {
            const { network, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A!" }]);
            const [root, a, b] = ["", "/rows/0", "/rows/1"].map((p) => tab.mirror.getData(p));
            await network.settle();
            assert.deepEqual(["", "/rows/0", "/rows/1"].map((p) => tab.mirror.getData(p)), [root, a, b]);
            assert.ok(["", "/rows/0", "/rows/1"].every((p, i) => tab.mirror.getData(p) === [root, a, b][i]));
        });

        it("doesn't put back a node that moved elsewhere in place of an equal one at its old place", async () => {
            const { network, authority, tabs: [tab] } = await setup({ data: { y: [{ o: 1 }, []] } });
            const stream = collect(tab.mirror.stream());
            const moved = tab.mirror.getData("/y/1");
            // the empty array moves to the front, and a new empty array takes its old place
            authority.doc.applyPatch([{ op: "move", from: "/y/1", path: "/y/0" }, { op: "replace", path: "/y/1", value: [] }]);
            await network.settle();
            const y = tab.mirror.getData("/y") as unknown[];
            assert.equal(y[0], moved);
            assert.notEqual(y[1], y[0], "one node in two places");
            assert.deepEqual(replay(stream.messages), tab.mirror.getData());
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("doesn't put back a node that moved elsewhere in place of an equal one that shifted to its old place", async () => {
            const { network, authority, tabs: [tab] } = await setup({ data: { y: [[], [1], []] } });
            const stream = collect(tab.mirror.stream());
            const [first, , last] = tab.mirror.getData("/y") as unknown[];
            // the last empty array moves to the front, so the first one shifts to the place it had
            authority.doc.applyPatch([{ op: "move", from: "/y/2", path: "/y/0" }]);
            await network.settle();
            const y = tab.mirror.getData("/y") as unknown[];
            assert.equal(y[0], last);
            assert.equal(y[1], first);
            assert.notEqual(y[0], y[1], "one node in two places");
            assert.deepEqual(replay(stream.messages), tab.mirror.getData());
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });
    });

    describe("reconciliation", () => {
        it("re-applies a pending insert on top of a change that shifted the array", async () => {
            const { network, authority, tabs: [tab, other] } = await setup({ clients: 2 });
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "send")) ? 4 : undefined;
            other.mirror.applyPatch([add("T", "0")]);
            tab.mirror.applyPatch([add("M", "1")]);
            assert.deepEqual(texts(tab.mirror), ["A", "M", "B"]);
            while (!texts(tab.mirror).includes("T")) await network.settle({ steps: 1 });
            assert.deepEqual(texts(authority.doc), ["T", "A", "B"]);
            // at the index it was inserted at, in the authority's state: where the authority will put it
            assert.deepEqual(texts(tab.mirror), ["T", "M", "A", "B"]);
            await network.settle();
            assert.deepEqual(texts(authority.doc), ["T", "M", "A", "B"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            assert.deepEqual(tab.refreshes, []);
        });

        it("re-applies a pending insert by its holder's id, after the holder moved", async () => {
            const { network, authority, tabs: [tab, other] } = await setup({
                clients: 2, data: { sections: [{ title: "one", rows: [] }, { title: "two", rows: [] }] },
            });
            const two = authority.doc.idOf(authority.doc.get("/sections/1"));
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "send")) ? 4 : undefined;
            tab.mirror.applyPatch([{ op: "add", path: "/sections/1/rows/-", value: { text: "mine" } }]);
            // another tab puts a section in front of it, so the index of its holder moves
            other.mirror.applyPatch([{ op: "add", path: "/sections/0", value: { title: "new", rows: [] } }]);
            await network.settle();
            assert.equal(authority.doc.pathOf(two), "/sections/2");
            assert.deepEqual(texts(authority.doc, "/sections/2/rows"), ["mine"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            assert.deepEqual(other.mirror.getData(), ofDoc(authority));
        });

        it("shows a peer's merge into the authority as a remote change", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            const stream = collect(tab.mirror.stream());
            const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
            const peer = minisync.create(json(authority.doc.getChanges()));
            peer.getProxy().rows.push({ text: "peer" });
            authority.doc.applyChanges(json(peer.getChangesForClient(authority.doc.getClientID())));
            await network.settle();
            await tick();
            const changes = stream.messages.filter((m): m is ChangeMessage => m.type === "change");
            assert.equal(changes.length, 1);
            assert.equal(changes[0].source, "remote");
            assert.deepEqual(texts(tab.mirror), ["A", "B", "peer"]);
            assert.deepEqual(replay(stream.messages), tab.mirror.getData());
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("drops all pending when a change deleted the object a pending edit is for", async () => {
            const { network, authority, tabs: [tab, other] } = await setup({ clients: 2 });
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "send")) ? 4 : undefined;
            other.mirror.applyPatch([{ op: "remove", path: "/rows/0" }]);
            tab.mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A!" }]);
            tab.mirror.applyPatch([add("C")]);
            await network.settle();
            assert.deepEqual(tab.refreshes, [{ reason: "conflict", dropped: 2 }]);
            assert.deepEqual(texts(authority.doc), ["B"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            assert.equal(tab.spy.batches.length, 1);
        });

        it("keeps both rows when two tabs insert at the same spot, in the authority's order", async () => {
            const { network, authority, tabs: [tab, other] } = await setup({ clients: 2, maxDelay: 2 });
            tab.mirror.applyPatch([add("X", "1")]);
            other.mirror.applyPatch([add("Y", "1")]);
            await network.settle();
            assert.equal(texts(authority.doc).length, 4);
            assert.deepEqual(new Set(texts(authority.doc)), new Set(["A", "B", "X", "Y"]));
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            assert.deepEqual(other.mirror.getData(), ofDoc(authority));
        });

        it("drops all pending when the authority rejects a batch, and shows confirmed", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            const confirmed = tab.mirror.getData();
            // the tab doesn't hear of the removal before its batch arrives
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "message")) ? 10 : undefined;
            authority.doc.applyPatch([{ op: "remove", path: "/rows/0" }]);
            tab.mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A!" }]);
            tab.mirror.applyPatch([add("C")]);
            while (!tab.refreshes.length) await network.settle({ steps: 1 });
            assert.deepEqual(tab.refreshes, [{ reason: "rejected", dropped: 2 }]);
            assert.deepEqual(tab.mirror.getData(), confirmed);
            await network.settle();
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            assert.equal(tab.spy.batches.length, 1);
        });
    });

    describe("the version chain and the transport", () => {
        it("connects when the chain breaks, ignoring the change messages until the snapshot", async () => {
            const network = new MemoryNetwork();
            const authority = memoryAuthority(minisync.create({ rows: [] }));
            let skip = 1;
            const { wrapped, spy } = spied(memoryTransport(authority, { network, clientId: "t" }),
                { skipChange: () => (skip-- === 1) });
            const mirror = createMirror({ transport: wrapped });
            const refreshes: RefreshDetail[] = [];
            mirror.addEventListener("refresh", (e) => refreshes.push((e as CustomEvent<RefreshDetail>).detail));
            await network.settle();
            assert.equal(spy.connects, 1);
            // the first is lost, the second breaks the chain, the third comes before the snapshot
            for (const text of ["1", "2", "3"]) authority.doc.applyPatch([add(text)]);
            await network.settle();
            assert.equal(spy.connects, 2);
            assert.deepEqual(refreshes, [{ reason: "transport", dropped: 0 }]);
            assert.deepEqual(mirror.getData(), ofDoc(authority));
        });

        it("connects when transport.messages errors, and recovers from the next snapshot", async () => {
            const network = new MemoryNetwork();
            const authority = memoryAuthority(minisync.create({ rows: [] }));
            const transport = memoryTransport(authority, { network, clientId: "t" });
            const reader = transport.messages.getReader();
            let connects = 0;
            let failNext = false;
            const makeStream = () => new ReadableStream<StreamMessage>({
                pull: async (out) => {
                    if (failNext) {
                        failNext = false;
                        return out.error(new Error("broken"));
                    }
                    const { value, done } = await reader.read();
                    if (done) out.close(); else out.enqueue(value);
                },
            }, { highWaterMark: 0 });
            let current = makeStream();
            const flaky: Transport = {
                // a new stream after an error: messages last over all reconnects
                get messages() { return current; },
                connect: () => { connects++; transport.connect(); },
                send: (batch) => transport.send(batch),
                close: () => transport.close(),
            };
            const mirror = createMirror({ transport: flaky });
            await network.settle();
            failNext = true;
            current = makeStream();
            authority.doc.applyPatch([add("1")]);
            await network.settle();
            authority.doc.applyPatch([add("2")]);
            await network.settle();
            assert.equal(connects, 2);
            assert.deepEqual(mirror.getData(), ofDoc(authority));
        });

        it("close() ends its streams, closes the transport, and makes applyPatch throw", async () => {
            const { tabs: [tab] } = await setup();
            const stream = collect(tab.mirror.stream());
            tab.mirror.close();
            await tick();
            assert.ok(stream.ended);
            assert.equal(tab.spy.closes, 1);
            assert.throws(() => tab.mirror.applyPatch([add("C")]), /closed/);
        });

        it("close() works with a transport whose close() closes its messages", async () => {
            const fake = fakeTransport();
            const mirror = createMirror({ transport: fake.transport });
            fake.push(snapshotOf("v1"));
            await mirror.ready;
            assert.doesNotThrow(() => mirror.close());
        });

        it("does nothing on a snapshot of the version it has", async () => {
            const { network, tabs: [tab] } = await setup();
            const root = tab.mirror.getData();
            const stream = collect(tab.mirror.stream());
            tab.transport.drop();
            await network.settle();
            assert.equal(tab.spy.connects, 1);
            assert.equal(tab.mirror.getData(), root);
            assert.equal(stream.messages.length, 1);
            assert.deepEqual(tab.refreshes, []);
        });

        it("refresh() takes a new snapshot", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            tab.transport.drop();
            authority.doc.applyPatch([add("C")]);
            tab.mirror.refresh();
            await network.settle();
            assert.deepEqual(tab.refreshes, [{ reason: "manual", dropped: 0 }]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });
    });

    describe("a send that fails without a PatchError", () => {
        it("lost before arriving, nothing else changed: resent and applied once", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([add("C")]);
            assert.ok(network.lose("tab-0", "send"));
            await network.settle();
            assert.equal(tab.spy.connects, 2);
            assert.equal(tab.spy.batches.length, 2);
            assert.equal(tab.spy.batches[0].batchId, tab.spy.batches[1].batchId);
            assert.deepEqual(texts(authority.doc), ["A", "B", "C"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            assert.deepEqual(tab.refreshes, []);
        });

        it("applied, only the ack lost: not resent", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            // the change message doesn't come before the reply is lost and the tab reconnects
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "message")) ? 5 : undefined;
            tab.mirror.applyPatch([add("C")]);
            await network.settle({ steps: 1 });
            assert.deepEqual(texts(authority.doc), ["A", "B", "C"]);
            assert.ok(network.lose("tab-0", "reply"));
            await network.settle();
            assert.equal(tab.spy.batches.length, 1);
            assert.deepEqual(texts(authority.doc), ["A", "B", "C"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("lost, but another tab's edit applied: dropped, never applied", async () => {
            const { network, authority, tabs: [tab, other] } = await setup({ clients: 2 });
            tab.mirror.applyPatch([add("C")]);
            assert.ok(network.lose("tab-0", "send"));
            other.mirror.applyPatch([add("D")]);
            // tab 0 hears of D only through the new snapshot
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "message")) ? 5 : undefined;
            await network.settle();
            assert.equal(tab.spy.batches.length, 1);
            assert.deepEqual(tab.refreshes, [{ reason: "transport", dropped: 1 }]);
            assert.deepEqual(texts(authority.doc), ["A", "B", "D"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("doesn't count an acknowledged batch as dropped when a newer snapshot comes before its change message", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "message")) ? 5 : undefined;
            tab.mirror.applyPatch([add("C")]);
            // applied, and acknowledged
            while (texts(authority.doc).length < 3) await network.settle({ steps: 1 });
            await network.settle({ steps: 1 });
            tab.transport.drop();
            await network.settle();
            assert.deepEqual(tab.refreshes, [{ reason: "transport", dropped: 0 }]);
            assert.deepEqual(texts(authority.doc), ["A", "B", "C"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("keeps the in-flight batch on a snapshot of its base version, and drops only the queued one that fails", async () => {
            const { network, authority, tabs: [tab, other] } = await setup({ clients: 2 });
            authority.save();
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "send")) ? 6 : undefined;
            tab.mirror.applyPatch([add("C")]);
            other.mirror.applyPatch([add("R")]);
            while (!texts(tab.mirror).includes("R")) await network.settle({ steps: 1 });
            // queued, and only possible on top of R
            tab.mirror.applyPatch([{ op: "replace", path: "/rows/3/text", value: "R!" }]);
            // R is lost, C is still on its way (and arrives before the tab reconnected)
            authority.restart();
            network.delay = () => undefined;
            await network.settle();
            assert.deepEqual(tab.refreshes, [{ reason: "transport", dropped: 1 }]);
            assert.deepEqual(texts(authority.doc), ["A", "B", "C"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("isn't stuck when a change drops a batch whose send failed, and the snapshot is newer", async () => {
            // a transport may still deliver what the old connection had on its way after connect() (the reference
            // transport throws it away), so a change can come in before the snapshot
            const fake = fakeTransport();
            const mirror = createMirror({ transport: fake.transport, source: "me" });
            const refreshes: RefreshDetail[] = [];
            mirror.addEventListener("refresh", (e) => refreshes.push((e as CustomEvent<RefreshDetail>).detail));
            fake.push(snapshotOf("v1"));
            await mirror.ready;
            mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A!" }]);
            mirror.applyPatch([add("B")]);
            fake.fail();
            await tick();
            assert.equal(fake.connects, 2);
            // the old connection's change: no pending batch applies anymore
            fake.push(changeOf("v1", "v2", { ops: [{ op: "remove", path: "/rows/0" }] }));
            await tick();
            assert.deepEqual(refreshes, [{ reason: "conflict", dropped: 2 }]);
            // then the snapshot, newer than the change
            fake.push(snapshotOf("v3", { _s: { id: "doc" }, rows: [{ _s: { id: "r2" }, text: "C" }] }));
            await tick();
            mirror.applyPatch([add("D")]);
            await tick();
            assert.equal(fake.sends.length, 2);
            assert.deepEqual(fake.sends[1].ops, [add("D")]);
            assert.deepEqual((mirror.getData() as { rows: { text: string }[] }).rows.map((r) => r.text), ["C", "D"]);
        });

        it("resends a failed batch on a snapshot of its base version, also when the mirror had moved past it", async () => {
            const fake = fakeTransport();
            const mirror = createMirror({ transport: fake.transport, source: "me" });
            fake.push(snapshotOf("v1"));
            await mirror.ready;
            mirror.applyPatch([add("C")]);
            fake.push(changeOf("v1", "v2", { ops: [{ op: "replace", path: "/rows/0/text", value: "A!" }] }));
            await tick();
            fake.fail();
            await tick();
            // the authority restarted from v1: it never had the batch
            fake.push(snapshotOf("v1"));
            await tick();
            assert.equal(fake.sends.length, 2);
            assert.equal(fake.sends[1].batchId, fake.sends[0].batchId);
        });

        it("doesn't resend an acknowledged batch on a snapshot of the same version (its change comes after)", async () => {
            const fake = fakeTransport();
            const mirror = createMirror({ transport: fake.transport, source: "me" });
            fake.push(snapshotOf("v1"));
            await mirror.ready;
            mirror.applyPatch([add("C")]);
            fake.ack();
            await tick();
            fake.push(snapshotOf("v1"));
            await tick();
            assert.equal(fake.sends.length, 1);
            fake.push(changeOf("v1", "v2", {
                source: "me", batchId: fake.sends[0].batchId,
                ops: [{ op: "add", path: "/rows/1", value: { _s: { id: "r2" }, text: "C" } }],
            }));
            mirror.applyPatch([add("D")]);
            await tick();
            assert.equal(fake.sends.length, 2);
            assert.deepEqual(texts(mirror), ["A", "C", "D"]);
        });

        it("sends nothing while it waits for a snapshot after a broken chain", async () => {
            const fake = fakeTransport();
            const mirror = createMirror({ transport: fake.transport });
            fake.push(snapshotOf("v1"));
            await mirror.ready;
            fake.push(changeOf("v5", "v6"));
            await tick();
            mirror.applyPatch([add("C")]);
            assert.equal(fake.sends.length, 0);
            fake.push(snapshotOf("v6"));
            await tick();
            assert.equal(fake.sends.length, 1);
        });

        it("drops a never sent batch that fails on the snapshot, without connecting again", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "message")) ? 5 : undefined;
            tab.mirror.applyPatch([add("C")]);
            assert.ok(network.lose("tab-0", "send"));
            tab.mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A!" }]);
            authority.doc.applyPatch([{ op: "remove", path: "/rows/0" }]);
            await network.settle();
            assert.equal(tab.spy.connects, 2);
            assert.equal(tab.spy.batches.length, 1);
            assert.deepEqual(tab.refreshes, [{ reason: "transport", dropped: 2 }]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });
    });

    describe("authority restarts", () => {
        it("after a save that covered everything, an up-to-date mirror doesn't refresh", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([add("C")]);
            await network.settle();
            const root = tab.mirror.getData();
            authority.save();
            authority.restart();
            await network.settle();
            assert.deepEqual(tab.refreshes, []);
            assert.equal(tab.mirror.getData(), root);
        });

        it("also when its own send arrives before it reconnected: rejected, then resent and applied once", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            authority.save();
            authority.restart();
            tab.mirror.applyPatch([add("C")]);
            await network.settle();
            assert.equal(tab.spy.batches.length, 2);
            assert.deepEqual(texts(authority.doc), ["A", "B", "C"]);
            assert.deepEqual(tab.refreshes, []);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("after a lossy restart it refreshes, and ends equal to the authority", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([add("C")]);
            await network.settle();
            authority.restart();
            await network.settle();
            assert.deepEqual(tab.refreshes, [{ reason: "transport", dropped: 0 }]);
            assert.deepEqual(texts(tab.mirror), ["A", "B"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });

        it("that lost an acknowledged edit before its change message came: resent, and applied once", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            network.delay = ({ kind }) => (kind === "message") ? 5 : undefined;
            tab.mirror.applyPatch([add("C")]);
            await network.settle({ steps: 3 });
            assert.deepEqual(texts(authority.doc), ["A", "B", "C"]);
            // acknowledged, and then the change message is lost, and the edit with it
            tab.transport.drop();
            authority.restart();
            tab.mirror.applyPatch([add("D")]);
            await network.settle();
            assert.deepEqual(texts(authority.doc), ["A", "B", "C", "D"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            assert.equal(tab.mirror.state.pending, 0);
            assert.deepEqual(tab.refreshes, []);
        });

        for (const first of ["ack", "snapshot"]) {
            it(`asks again before it resends an acknowledged edit (${first} first)`, async () => {
                const fake = fakeTransport();
                const mirror = createMirror({ transport: fake.transport, source: "me" });
                fake.push(snapshotOf("v1"));
                await mirror.ready;
                mirror.applyPatch([add("C")]);
                if (first === "ack") fake.ack();
                await tick();
                fake.push(snapshotOf("v1"));
                await tick();
                if (first === "snapshot") {
                    assert.equal(fake.connects, 1);
                    fake.ack();
                    await tick();
                }
                // it can be from before the edit, so the edit may still come
                assert.deepEqual([fake.connects, fake.sends.length], [2, 1]);
                // this one was asked for after the edit was acknowledged: the edit is gone
                fake.push(snapshotOf("v1"));
                await tick();
                assert.deepEqual([fake.connects, fake.sends.length], [2, 2]);
                assert.equal(fake.sends[1].batchId, fake.sends[0].batchId);
            });
        }

        it("takes the snapshot after a lossy restart that reused its version for other data", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            tab.mirror.applyPatch([add("C")]);
            await network.settle();
            const lostVersion = tab.mirror.state.confirmedVersion;
            authority.restart();
            // before the tab reconnects, the authority counts up through the version it lost, with other data
            authority.doc.getProxy().rows.push({ text: "D" });
            assert.equal(authority.doc.getDocVersion(), lostVersion);
            await network.settle();
            assert.deepEqual(texts(tab.mirror), ["A", "B", "D"]);
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
            assert.deepEqual(tab.refreshes, [{ reason: "transport", dropped: 0 }]);
            // and the chain goes on from there
            authority.doc.getProxy().rows.push({ text: "E" });
            await network.settle();
            assert.deepEqual(tab.mirror.getData(), ofDoc(authority));
        });
    });

    describe("the entry points", () => {
        for (const [name, entry] of [["minisync", minisync], ["mirror", mirrorEntry]] as const) {
            it(`exports PatchError from ${name}, which survives JSON`, () => {
                const error = new entry.PatchError("test", 2, "nope");
                const back = entry.PatchError.fromJSON(JSON.parse(JSON.stringify(error)));
                assert.ok(back instanceof entry.PatchError);
                assert.deepEqual([back.reason, back.opIndex, back.message], ["test", 2, "nope"]);
            });

            it(`exports shallowEqual and keyOf from ${name}`, () => {
                assert.ok(entry.shallowEqual([1], [1]));
                assert.equal(entry.keyOf({ text: "A" }, 0), "new-0");
            });
        }
    });

    describe("selections", () => {
        type Tree = { rows: { text: string }[] };
        const textsOf = (d: Tree) => d.rows.map((r) => r.text).join();

        it("can't select before the first snapshot", () => {
            const fake = fakeTransport();
            const mirror = createMirror({ transport: fake.transport });
            assert.throws(() => mirror.select(textsOf), /no data yet/);
            fake.push(snapshotOf("v1"));
            mirror.close();
        });

        it("notifies at once for a local edit, and with the restored value when the edit is rejected", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            const texts = tab.mirror.select(textsOf);
            const seen: string[] = [];
            texts.subscribe(() => seen.push(texts.get()));
            tab.mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A!" }]);
            assert.deepEqual(seen, ["A!,B"]);
            await network.settle();
            assert.deepEqual(seen, ["A!,B"]);
            // the tab doesn't hear of the removal before its batch arrives, so the authority rejects the batch
            network.delay = ({ client, kind }) => ((client === "tab-0") && (kind === "message")) ? 10 : undefined;
            authority.doc.applyPatch([{ op: "remove", path: "/rows/0" }]);
            tab.mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A!!" }]);
            assert.deepEqual(seen, ["A!,B", "A!!,B"]);
            while (!tab.refreshes.length) await network.settle({ steps: 1 });
            assert.equal(seen.at(-1), "A!,B");
            await network.settle();
            assert.equal(seen.at(-1), "B");
        });

        it("keys an unconfirmed row by its index, and by its id once confirmed", async () => {
            const { network, tabs: [tab] } = await setup();
            const rows = tab.mirror.select((d: { rows: object[] }) => d.rows);
            tab.mirror.applyPatch([add("C")]);
            assert.equal(tab.mirror.keyOf(rows.get()[2], 2), "new-2");
            await network.settle();
            const confirmed = rows.get()[2] as { _s: { id: string } };
            assert.equal(tab.mirror.keyOf(confirmed, 2), confirmed._s.id);
        });

        it("doesn't notify after close()", async () => {
            const { network, authority, tabs: [tab] } = await setup();
            const texts = tab.mirror.select(textsOf);
            let calls = 0;
            texts.subscribe(() => calls++);
            tab.mirror.close();
            authority.doc.applyPatch([add("C")]);
            await network.settle();
            assert.equal(calls, 0);
            assert.equal(texts.get(), "A,B");
        });
    });
});
