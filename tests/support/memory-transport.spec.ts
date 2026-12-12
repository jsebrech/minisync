import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as minisync from "../../src/minisync.ts";
import type { Document } from "../../src/document.ts";
import { PatchError, type PatchOp } from "../../src/json/patch.ts";
import type { ChangeMessage, SnapshotMessage, StreamMessage } from "../../src/publisher.ts";
import { MemoryNetwork, memoryAuthority, memoryTransport, type MemoryTransport } from "./memory-transport.ts";
import { applyToTree } from "./test-utils.ts";

// the reference transport: an in-memory authority and transports, over a deterministic network
describe("memory transport", () => {

    const tick = () => new Promise((resolve) => setImmediate(resolve));

    /** read a transport's messages in the background, logging the type of each one */
    function listen(transport: MemoryTransport, log: string[] = []) {
        const messages: StreamMessage[] = [];
        let ended = false;
        void (async () => {
            for await (const message of transport.messages) {
                messages.push(message);
                log.push(message.type);
            }
            ended = true;
        })();
        return {
            messages,
            get ended() { return ended; },
            snapshots: () => messages.filter((m): m is SnapshotMessage => m.type === "snapshot"),
            changes: () => messages.filter((m): m is ChangeMessage => m.type === "change"),
        };
    }

    /** the last snapshot with every change after it applied, checking the version chain */
    function replay(messages: StreamMessage[]): unknown {
        const start = messages.map((m) => m.type).lastIndexOf("snapshot");
        const snapshot = messages[start] as SnapshotMessage;
        let { version, data } = snapshot;
        for (const change of messages.slice(start + 1) as ChangeMessage[]) {
            assert.equal(change.prevVersion, version, "version chain");
            data = applyToTree(data, change.ops) as typeof data;
            version = change.version;
        }
        return data;
    }

    /** the streams open on the Document itself, to check that ending a connection reaches it */
    const streamCount = (doc: Document) =>
        (doc as unknown as { publisher: { streamCount: number }|null }).publisher?.streamCount ?? 0;
    const add = (text: string): PatchOp => ({ op: "add", path: "/rows/-", value: { text } });
    const batch = (batchId: string, ...ops: PatchOp[]) => ({ ops, batchId, source: "tab" });
    const texts = (doc: Document) => (doc.getData("/rows") as { text: string }[]).map((r) => r.text);
    /** an error that isn't a PatchError: the outcome of the send is unknown */
    const plainError = (match: RegExp) => (e: unknown) => !(e instanceof PatchError) && match.test((e as Error).message);

    function setup(opts: { maxDelay?: number; clients?: number; liveClients?: () => Iterable<string>; log?: string[] } = {}) {
        const network = new MemoryNetwork({ seed: 7, maxDelay: opts.maxDelay ?? 0 });
        const authority = memoryAuthority(minisync.create({ rows: [] }), { liveClients: opts.liveClients });
        const transports = Array.from({ length: opts.clients ?? 1 }, (_, i) =>
            memoryTransport(authority, { network, clientId: `tab-${i}` }));
        return { network, authority, transports, tabs: transports.map((t) => listen(t, opts.log)) };
    }

    describe("the authority", () => {
        it("starts a stream with a snapshot, and a second connect ends the client's first stream", async () => {
            const authority = memoryAuthority(minisync.create({ rows: [] }));
            const first = authority.connect("tab").getReader();
            assert.equal((await first.read()).value?.type, "snapshot");
            const second = authority.connect("tab").getReader();
            assert.deepEqual(await first.read(), { done: true, value: undefined });
            assert.equal((await second.read()).value?.type, "snapshot");
            assert.deepEqual(authority.clients(), ["tab"]);
            assert.equal(streamCount(authority.doc), 1);
        });

        it("ends a client's stream when its reader cancels it", async () => {
            const authority = memoryAuthority(minisync.create({ rows: [] }));
            const reader = authority.connect("tab").getReader();
            await reader.read();
            await reader.cancel();
            assert.deepEqual(authority.clients(), []);
            assert.equal(streamCount(authority.doc), 0);
        });

        it("ends a client's stream when its Document stream errors as lagging", async () => {
            const authority = memoryAuthority(minisync.create({ n: 0 }));
            const reader = authority.connect("tab").getReader();
            // nothing is read, so the Document stream's queue fills up past its limit
            for (let i = 1; i <= 1100; i++) {
                authority.doc.set("/n", i);
                await Promise.resolve(); // the flush
            }
            await assert.rejects(reader.read(), /lagging/);
            assert.deepEqual(authority.clients(), []);
            await assert.rejects(authority.send("tab", batch("b1", add("a"))), plainError(/no open stream/));
        });

        it("applies a send from a client with a stream, and refuses one from a client without", async () => {
            const authority = memoryAuthority(minisync.create({ rows: [] }));
            await assert.rejects(authority.send("tab", batch("b1", add("a"))), plainError(/no open stream/));
            assert.deepEqual(texts(authority.doc), []);
            authority.connect("tab");
            await authority.send("tab", batch("b2", add("b")));
            assert.deepEqual(texts(authority.doc), ["b"]);
        });
    });

    describe("messages", () => {
        it("sends a snapshot first, then the changes in order, over a network that delays", async () => {
            const { network, authority, transports: [transport], tabs: [tab] } = setup({ maxDelay: 5 });
            transport.connect();
            await network.settle();
            for (let i = 0; i < 10; i++) {
                authority.doc.getProxy().rows.push({ text: `r${i}` });
                await network.settle({ steps: 2 });
            }
            await network.settle();
            assert.equal(tab.messages[0].type, "snapshot");
            assert.equal(tab.snapshots().length, 1);
            assert.deepEqual(replay(tab.messages), authority.doc.getData("", { ids: true }));
            assert.equal(tab.messages.at(-1)!.version, authority.doc.getDocVersion());
        });

        it("applies a send and resolves it, labelled with its source and batchId", async () => {
            const { network, authority, transports: [transport], tabs: [tab] } = setup();
            transport.connect();
            await network.settle();
            const sent = transport.send(batch("b1", add("a")));
            await network.settle();
            await sent;
            assert.deepEqual(texts(authority.doc), ["a"]);
            assert.deepEqual(tab.changes().map((c) => [c.source, c.batchId]), [["tab", "b1"]]);
        });

        it("rejects a refused batch with a PatchError, changes nothing and sends no message", async () => {
            const { network, authority, transports: [transport], tabs: [tab] } = setup();
            transport.connect();
            await network.settle();
            const version = authority.doc.getDocVersion();
            const sent = transport.send(batch("b1", add("a"), { op: "remove", path: "/nope" }));
            void network.settle();
            await assert.rejects(sent, (e: unknown) =>
                e instanceof PatchError && (e.reason === "missing") && (e.opIndex === 1));
            await network.settle();
            assert.equal(authority.doc.getDocVersion(), version);
            assert.deepEqual(tab.changes(), []);
        });

        it("rejects a send without an open stream with a plain Error, and doesn't apply it", async () => {
            const { network, authority, transports: [transport] } = setup();
            const sent = transport.send(batch("b1", add("a")));
            void network.settle();
            await assert.rejects(sent, plainError(/no open stream/));
            assert.deepEqual(texts(authority.doc), []);
        });
    });

    describe("connections", () => {
        it("connect() replaces only that client's stream", async () => {
            const { network, authority, transports: [t0, t1], tabs: [tab0, tab1] } = setup({ clients: 2 });
            t0.connect();
            t1.connect();
            await network.settle();
            t0.connect();
            await network.settle();
            assert.equal(tab0.snapshots().length, 2);
            assert.equal(tab1.snapshots().length, 1);
            assert.deepEqual(authority.clients().sort(), ["tab-0", "tab-1"]);
            assert.equal(streamCount(authority.doc), 2);
            authority.doc.getProxy().rows.push({ text: "a" });
            await network.settle();
            assert.equal(tab0.changes().length, 1);
            assert.equal(tab1.changes().length, 1);
        });

        it("connect() throws away what the current connection still has on its way", async () => {
            const { network, authority, transports: [transport], tabs: [tab] } = setup();
            transport.connect();
            await network.settle();
            // the change arrives before the connect request reaches the authority
            network.delay = (item) => ({ message: 2, connect: 5 } as Record<string, number>)[item.kind];
            authority.doc.getProxy().rows.push({ text: "a" });
            await tick(); // the change is on its way
            transport.connect();
            network.delay = () => undefined;
            await network.settle();
            assert.deepEqual(tab.messages.map((m) => m.type), ["snapshot", "snapshot"]);
            assert.deepEqual(replay(tab.messages), authority.doc.getData("", { ids: true }));
        });

        it("after connect(), delivers only the connection it asked for, not one asked for before that opens later", async () => {
            // (a mirror that calls connect() after a send failed takes the next snapshot as taken after that send)
            const { network, authority, transports: [transport], tabs: [tab] } = setup();
            transport.connect();
            await network.settle();
            const delays = [0, 5];
            network.delay = (item) => (item.kind === "connect" ? delays.shift() : undefined);
            transport.connect();
            transport.connect();
            network.step(); // the first connect opens a stream: its snapshot is on its way
            await tick();
            authority.doc.getProxy().rows.push({ text: "a" });
            network.delay = () => undefined;
            await network.settle();
            assert.deepEqual(tab.messages.map((m) => m.type), ["snapshot", "snapshot"]);
            assert.deepEqual((tab.snapshots()[1].data as { rows: { text: string }[] }).rows.map((r) => r.text), ["a"]);
        });

        it("drops a connection: in-flight messages and sends are lost, and it reconnects to a snapshot", async () => {
            const { network, authority, transports: [transport], tabs: [tab] } = setup({ maxDelay: 3 });
            transport.connect();
            await network.settle();
            authority.doc.getProxy().rows.push({ text: "a" });
            await tick(); // the change is in flight
            assert.deepEqual(network.inFlight.map((item) => item.kind), ["message"]);
            const sent = transport.send(batch("b1", add("b")));
            transport.drop();
            await assert.rejects(sent, plainError(/lost/));
            await network.settle();
            assert.deepEqual(texts(authority.doc), ["a"]);
            assert.deepEqual(tab.messages.map((m) => m.type), ["snapshot", "snapshot"]);
            assert.deepEqual(replay(tab.messages), authority.doc.getData("", { ids: true }));
            assert.equal(streamCount(authority.doc), 1);
        });

        it("close() ends the messages and the client's stream, and rejects later sends", async () => {
            const { network, authority, transports: [transport], tabs: [tab] } = setup();
            transport.connect();
            await network.settle();
            transport.close();
            await network.settle();
            assert.ok(tab.ended);
            assert.deepEqual(authority.clients(), []);
            assert.equal(streamCount(authority.doc), 0);
            await assert.rejects(transport.send(batch("b1", add("a"))), plainError(/closed/));
            assert.deepEqual(texts(authority.doc), []);
        });

        it("ends when its reader leaves, and close() after that is harmless", async () => {
            const network = new MemoryNetwork();
            const authority = memoryAuthority(minisync.create({ rows: [] }));
            const transport = memoryTransport(authority, { network, clientId: "tab" });
            transport.connect();
            await network.settle();
            for await (const message of transport.messages) {
                assert.equal(message.type, "snapshot");
                break;
            }
            assert.deepEqual(authority.clients(), []);
            transport.close();
            authority.doc.getProxy().rows.push({ text: "a" });
            await network.settle();
            await assert.rejects(transport.send(batch("b1", add("a"))), plainError(/closed/));
        });
    });

    describe("restarts", () => {
        it("restarts from the last save, and every client that had a stream reconnects", async () => {
            const { network, authority, transports: [t0, t1], tabs } = setup({ clients: 3 });
            t0.connect();
            t1.connect(); // tab-2 never connects
            await network.settle();
            authority.doc.getProxy().rows.push({ text: "saved" });
            await network.settle();
            authority.save();
            const savedVersion = authority.doc.getDocVersion();
            authority.doc.getProxy().rows.push({ text: "lost" });
            await network.settle();
            const before = authority.doc;
            authority.restart();
            await network.settle();
            assert.notEqual(authority.doc, before);
            assert.equal(streamCount(before), 0);
            assert.deepEqual(texts(authority.doc), ["saved"]);
            assert.equal(authority.doc.getDocVersion(), savedVersion);
            for (const tab of tabs.slice(0, 2)) {
                assert.equal(tab.snapshots().length, 2);
                assert.equal(tab.snapshots()[1].version, savedVersion);
                assert.deepEqual(replay(tab.messages), authority.doc.getData("", { ids: true }));
            }
            assert.deepEqual(tabs[2].messages, []);
            assert.deepEqual(authority.clients().sort(), ["tab-0", "tab-1"]);
        });

        it("rejects a send that arrives after a restart, before the client reconnected", async () => {
            const { network, authority, transports: [transport] } = setup();
            transport.connect();
            await network.settle();
            const sent = transport.send(batch("b1", add("a")));
            authority.restart();
            void network.settle();
            await assert.rejects(sent, plainError(/no open stream/));
            await network.settle();
            assert.deepEqual(texts(authority.doc), []);
            const resent = transport.send(batch("b1", add("a")));
            await network.settle();
            await resent;
            assert.deepEqual(texts(authority.doc), ["a"]);
        });
    });

    describe("pruning", () => {
        it("prunes a client that is gone at the next change message, and only that one", async () => {
            const live = new Set(["tab-0", "tab-1"]);
            const { network, authority, transports: [t0, t1], tabs: [tab0, tab1] } =
                setup({ clients: 2, liveClients: () => live });
            t0.connect();
            t1.connect();
            await network.settle();
            live.delete("tab-0");
            assert.deepEqual(authority.clients().sort(), ["tab-0", "tab-1"]);
            authority.doc.getProxy().rows.push({ text: "a" });
            await network.settle();
            assert.deepEqual(authority.clients(), ["tab-1"]);
            assert.equal(streamCount(authority.doc), 1);
            assert.equal(tab0.changes().length, 0);
            assert.equal(tab1.changes().length, 1);
            authority.doc.getProxy().rows.push({ text: "b" });
            await network.settle();
            assert.equal(tab0.messages.length, 1);
            assert.equal(tab1.changes().length, 2);
            const sent = t0.send(batch("b1", add("c")));
            void network.settle();
            await assert.rejects(sent, plainError(/no open stream/));
        });

        it("a tab that vanishes gets nothing more and sends nothing new, and keeps its stream until it is pruned", async () => {
            const live = new Set(["tab-0", "tab-1"]);
            const { network, authority, transports: [t0], tabs: [tab0] } =
                setup({ clients: 2, liveClients: () => live, maxDelay: 2 });
            t0.connect();
            await network.settle();
            authority.doc.getProxy().rows.push({ text: "a" });
            await tick(); // the change is in flight
            const sent = t0.send(batch("b1", add("b")));
            t0.vanish();
            live.delete("tab-0");
            assert.deepEqual(authority.clients(), ["tab-0"]); // the authority wasn't told
            t0.connect();
            await assert.rejects(t0.send(batch("b2", add("c"))), plainError(/closed/));
            // what it sent before it vanished is on the wire: it arrives, and applies (its stream isn't pruned yet)
            await network.settle();
            await sent;
            assert.deepEqual(texts(authority.doc), ["a", "b"]);
            assert.deepEqual(authority.clients(), []); // pruned at that change
            authority.doc.getProxy().rows.push({ text: "d" });
            await network.settle();
            assert.deepEqual(texts(authority.doc), ["a", "b", "d"]);
            assert.deepEqual(tab0.messages.map((m) => m.type), ["snapshot"]); // nothing reached it after vanishing
            assert.ok(!tab0.ended); // a vanished tab's messages don't end: nothing reads them anymore
        });
    });

    describe("the network", () => {
        it("loses a send before it applied, or its reply after", async () => {
            const { network, authority, transports: [transport] } = setup();
            transport.connect();
            await network.settle();
            const before = transport.send(batch("b1", add("a")));
            assert.ok(network.lose("tab-0", "send"));
            await assert.rejects(before, plainError(/send lost/));
            assert.deepEqual(texts(authority.doc), []);

            const after = transport.send(batch("b2", add("b")));
            network.step(); // the send arrives and is applied
            await tick(); // its reply is on its way
            assert.ok(network.lose("tab-0", "reply"));
            await assert.rejects(after, plainError(/reply lost/));
            assert.deepEqual(texts(authority.doc), ["b"]);
        });

        it("can hold back a reply or a message, so either one arrives first", async () => {
            for (const [held, expected] of [["reply", ["change", "ack"]], ["message", ["ack", "change"]]] as const) {
                const log: string[] = [];
                const { network, transports: [transport] } = setup({ log });
                transport.connect();
                await network.settle();
                log.length = 0;
                network.delay = (item) => (item.kind === held ? 5 : undefined);
                const sent = transport.send(batch("b1", add("a"))).then(() => log.push("ack"));
                await network.settle();
                await sent;
                assert.deepEqual(log, expected, `${held} held back`);
            }
        });

        it("keeps the order on a link, whatever the delays", async () => {
            const { network, authority, transports: [transport], tabs: [tab] } = setup();
            transport.connect();
            await network.settle();
            const delays = [5, 0];
            network.delay = (item) => (item.kind === "message" ? delays.shift() : undefined);
            authority.doc.getProxy().rows.push({ text: "a" });
            await tick();
            authority.doc.getProxy().rows.push({ text: "b" });
            await network.settle();
            assert.deepEqual(tab.changes().map((c) => (c.ops[0] as { value: { text: string } }).value.text), ["a", "b"]);
            assert.deepEqual(replay(tab.messages), authority.doc.getData("", { ids: true }));
        });

        it("is deterministic: the same seed gives the same delivery", async () => {
            async function run() {
                const { network, authority, transports, tabs } = setup({ maxDelay: 4, clients: 2 });
                const order: string[] = [];
                for (const t of transports) t.connect();
                await network.settle();
                for (let i = 0; i < 5; i++) {
                    for (const [n, t] of transports.entries()) {
                        t.send({ ops: [add(`${n}.${i}`)], batchId: `${n}.${i}`, source: `tab-${n}` })
                            .then(() => order.push(`ack ${n}.${i}`), () => order.push(`nack ${n}.${i}`));
                    }
                    await network.settle({ steps: 1 });
                }
                await network.settle();
                return { order, texts: texts(authority.doc), counts: tabs.map((t) => t.messages.length) };
            }
            assert.deepEqual(await run(), await run());
        });
    });
});
