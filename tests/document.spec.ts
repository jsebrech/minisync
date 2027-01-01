import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as minisync from "../src/minisync.ts";
import type { Document } from "../src/document.ts";
import type { ChangeMessage, SnapshotMessage, StreamMessage } from "../src/publisher.ts";
import { PatchError, type PatchOp } from "../src/json/patch.ts";
import { applyToTree, sameJSON } from "./support/test-utils.ts";

// the Document's side of streams: its published tree, the messages it sends, and its versions
describe("Document streams", () => {

    const json = (o: unknown) => JSON.parse(JSON.stringify(o));
    /** let the flush (a microtask) and the readers of the streams run */
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    /** open a stream on a document, and read it in the background */
    function open(doc: Document, opts: { signal?: AbortSignal } = {}) {
        const messages: StreamMessage[] = [];
        const stream = doc.stream(opts);
        const reader = stream.getReader();
        const done = (async () => {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                messages.push(value);
            }
        })();
        return { messages, reader, done, changes: () => messages.filter((m): m is ChangeMessage => m.type === "change") };
    }

    /** the snapshot with every change applied in order, checking the version chain */
    function replay(messages: StreamMessage[]): unknown {
        const [snapshot, ...changes] = messages as [SnapshotMessage, ...ChangeMessage[]];
        assert.equal(snapshot.type, "snapshot");
        let version = snapshot.version;
        let tree = snapshot.data;
        for (const change of changes) {
            assert.equal(change.type, "change");
            assert.equal(change.prevVersion, version, "version chain");
            tree = applyToTree(tree, change.ops);
            version = change.version;
        }
        return tree;
    }

    /** the stream, replayed, gives the document's data with ids, at the document's version */
    function assertInStep(doc: Document, messages: StreamMessage[]) {
        assert.deepEqual(replay(messages), doc.getData("", { ids: true }));
        assert.equal(messages.at(-1)!.version, doc.getDocVersion());
    }

    // clients that have the same data, and know which data the others have
    function synced(data: object, count = 2): Document[] {
        const first = minisync.create(structuredClone(data));
        const others = Array.from({ length: count - 1 }, () => minisync.create(json(first.getChanges())));
        for (const other of others) first.applyChanges(json(other.getChanges()));
        for (const one of others) {
            for (const other of others) if (one !== other) one.applyChanges(json(other.getChanges()));
        }
        return [first, ...others];
    }
    const send = (from: Document, to: Document) => to.applyChanges(json(from.getChangesForClient(to.getClientID())));

    /** nothing more arrives: the stream still has its number of messages after the flush and reads ran */
    async function quiet(stream: { messages: StreamMessage[] }) {
        const count = stream.messages.length;
        await tick();
        await tick();
        assert.equal(stream.messages.length, count, "a message arrived, but none was expected");
    }

    const tracking = (doc: Document) => (doc as unknown as { publisher: unknown }).publisher !== null;
    const opsOf = (messages: ChangeMessage[]) => messages.flatMap((m) => m.ops.map((op) => op.op));

    describe("messages", () => {
        it("starts with a snapshot of the data with ids at the document's version", async () => {
            const doc = minisync.create({ rows: [{ text: "a" }] });
            const { messages } = open(doc);
            await tick();
            assert.deepEqual(messages, [{
                type: "snapshot", docId: doc.getID(), version: doc.getDocVersion(), data: doc.getData("", { ids: true }),
            }]);
            assert.ok(Object.isFrozen((messages[0] as SnapshotMessage).data));
        });

        it("sends local edits, many edits in one tick as one message", async () => {
            const doc = minisync.create({ rows: [{ text: "a" }, { text: "b" }], title: "t" });
            const s = open(doc);
            const proxy = doc.getProxy();
            proxy.title = "T";
            proxy.rows[0].text = "A";
            proxy.rows.push({ text: "c" });
            doc.set("/rows/1/done", true);
            await tick();
            assert.equal(s.changes().length, 1);
            assert.equal(s.changes()[0].source, "local");
            assert.equal(s.changes()[0].batchId, undefined);
            assertInStep(doc, s.messages);
            await quiet(s);
            delete proxy.title;
            proxy.rows.splice(0, 1);
            await tick();
            assert.equal(s.changes().length, 2);
            assertInStep(doc, s.messages);
        });

        it("sends a move between arrays as one move", async () => {
            const doc = minisync.create({ a: [{ x: 1 }, { x: 2 }], b: [] });
            const s = open(doc);
            doc.get("/b").push(doc.get("/a").shift());
            await tick();
            assert.deepEqual(s.changes()[0].ops, [{ op: "move", from: "/a/0", path: "/b/0" }]);
            assertInStep(doc, s.messages);
        });

        it("sends a move followed by an edit of the moved object in the same tick", async () => {
            const doc = minisync.create({ a: [{ x: 1 }], o: {} });
            const s = open(doc);
            const moved = doc.get("/a").pop();
            doc.get("/o").set("/k", moved);
            moved.set("/x", 2);
            await tick();
            assert.deepEqual(s.changes()[0].ops, [
                { op: "move", from: "/a/0", path: "/o/k" },
                { op: "replace", path: "/o/k/x", value: 2 },
            ]);
            assertInStep(doc, s.messages);
        });

        it("sends a merge with a reorder as moves, with source remote", async () => {
            const [c1, c2] = synced({ rows: [{ n: 1 }, { n: 2 }, { n: 3 }] });
            const s = open(c2);
            c1.get("/rows").reverse();
            c1.set("/rows/0/n", 30);
            send(c1, c2);
            await tick();
            assert.deepEqual(c2.getData(), c1.getData());
            assert.equal(s.changes().length, 1);
            assert.equal(s.changes()[0].source, "remote");
            assert.deepEqual([...new Set(opsOf(s.changes()))].sort(), ["move", "replace"]);
            // the reorder lists the holder of the array, the edit lists its row
            assert.deepEqual(s.changes()[0].changed.sort(), [c2.getID(), c2.get("/rows/0").getID()].sort());
            assertInStep(c2, s.messages);
        });

        it("sends a merged move between arrays as one move", async () => {
            const [c1, c2] = synced({ a: [{ x: 1 }, { x: 2 }], b: [] });
            const s = open(c2);
            c1.get("/b").push(c1.get("/a").shift());
            send(c1, c2);
            await tick();
            assert.deepEqual(s.changes()[0].ops, [{ op: "move", from: "/a/0", path: "/b/0" }]);
            assertInStep(c2, s.messages);
        });

        it("sends a concurrent move that the merge undoes", async (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2] = synced({ p: { name: "p" }, q: { name: "q" } });
            const s1 = open(c1);
            const s2 = open(c2);
            c1.get("/q").set("/child", c1.remove("p"));
            t.mock.timers.tick(2000);
            c2.get("/p").set("/child", c2.remove("q"));
            for (let round = 0; round < 3; round++) {
                send(c1, c2);
                await tick();
                send(c2, c1);
                await tick();
            }
            assert.deepEqual(c1.getData(), { p: { name: "p", child: { name: "q" } } });
            assert.deepEqual(c2.getData(), c1.getData());
            assertInStep(c1, s1.messages);
            assertInStep(c2, s2.messages);
        });

        it("keeps sending edits made inside a removed array after it is put back", async () => {
            const doc = minisync.create({ o: { list: [{ y: 1 }] }, b: [] });
            const s = open(doc);
            const list = doc.get("/o").remove("list");
            await tick();
            // edited while out of the document (published in between), then put back
            list.get("/0").set("/y", 2);
            await tick();
            doc.get("/b").push(list);
            await tick();
            assert.equal(doc.get("/b/0/0/y"), 2);
            assertInStep(doc, s.messages);
        });

        it("sends an edit inside an array that a merge moved along with its holder", async () => {
            const [c0, c1, c2] = synced({ a: [1, { o: 0 }], b: {}, n: {} }, 3);
            const s = open(c2);
            c0.get("/n").set("/y", c0.remove("a"));
            c0.get("/b").set("/y", c0.remove("n"));
            send(c0, c2);
            await tick();
            c1.set("/a/1/y", 5);
            send(c1, c2);
            await tick();
            assert.equal(c2.get("/b/y/y/1/y"), 5);
            assertInStep(c2, s.messages);
        });

        it("sends a local edit and a merge in one tick as one message, with source remote", async () => {
            const [c1, c2] = synced({ a: 1, b: 1 });
            const s = open(c2);
            c1.set("/a", 2);
            c2.set("/b", 2);
            send(c1, c2);
            await tick();
            assert.equal(s.changes().length, 1);
            assert.equal(s.changes()[0].source, "remote");
            assertInStep(c2, s.messages);
        });

        it("sends to every open stream", async () => {
            const doc = minisync.create({ a: 1 });
            const s1 = open(doc);
            const s2 = open(doc);
            doc.set("/a", 2);
            await tick();
            assert.deepEqual(s1.messages, s2.messages);
            assertInStep(doc, s2.messages);
        });

        it("flushes pending edits for the open streams before a new stream's snapshot", async () => {
            const doc = minisync.create({ a: 1 });
            const s1 = open(doc);
            doc.set("/a", 2);
            const s2 = open(doc);
            await tick();
            assert.equal(s1.changes().length, 1);
            assert.deepEqual(s1.changes()[0].ops, [{ op: "replace", path: "/a", value: 2 }]);
            assert.deepEqual(s2.messages.map((m) => m.type), ["snapshot"]);
            assert.equal(s2.messages[0].version, s1.changes()[0].version);
            assertInStep(doc, s1.messages);
            assertInStep(doc, s2.messages);
        });

        it("keeps sending edits made inside a removed object after it is put back", async () => {
            const doc = minisync.create({ a: [{ x: { y: 1 } }], b: [] });
            const s = open(doc);
            const removed = doc.get("/a").pop();
            await tick();
            // edited while out of the document (published in between), then put back
            removed.get("/x").set("/y", 2);
            await tick();
            doc.get("/b").push(removed);
            await tick();
            assertInStep(doc, s.messages);
        });
    });

    describe("changed", () => {
        it("lists an edited row and all its ancestors, not its siblings", async () => {
            const doc = minisync.create({ sections: [{ rows: [{ text: "a" }, { text: "b" }] }, { rows: [] }] });
            const s = open(doc);
            doc.set("/sections/0/rows/1/text", "B");
            await tick();
            const ids = ["", "/sections/0", "/sections/0/rows/1"].map((p) => doc.get(p).getID());
            assert.deepEqual(s.changes()[0].changed.sort(), ids.sort());
        });

        it("lists the old and new parents of a moved object, not the object", async () => {
            const doc = minisync.create({ p: { list: [{ x: 1 }] }, q: { list: [] } });
            const s = open(doc);
            const moved = doc.get("/p/list/0");
            doc.get("/q/list").push(doc.get("/p/list").pop());
            await tick();
            const ids = ["", "/p", "/q"].map((p) => doc.get(p).getID());
            assert.deepEqual(s.changes()[0].changed.sort(), ids.sort());
            assert.ok(!s.changes()[0].changed.includes(moved.getID()));
        });

        it("lists the parent of an added and a removed object, and never an array", async () => {
            const doc = minisync.create({ o: { list: [{ x: 1 }] } });
            const s = open(doc);
            const list = doc.get("/o/list");
            list.push({ x: 2 });
            await tick();
            list.shift();
            await tick();
            const ids = ["", "/o"].map((p) => doc.get(p).getID()).sort();
            for (const change of s.changes()) {
                assert.deepEqual(change.changed.sort(), ids);
                assert.ok(!change.changed.includes(list.getID()));
            }
        });

        it("doesn't list an object for a merged removal of a key it doesn't have", async (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2] = synced({ o: { k: 1 }, x: 1 });
            // both remove the key, c1 later, so its removal wins the merge on c2
            c2.get("/o").remove("k");
            t.mock.timers.tick(2000);
            c1.get("/o").remove("k");
            c1.set("/x", 2);
            const s = open(c2);
            send(c1, c2);
            await tick();
            assert.deepEqual(s.changes()[0].changed, [c2.getID()]);
            assertInStep(c2, s.messages);
        });

        it("lists what a merge changed", async () => {
            const [c1, c2] = synced({ rows: [{ text: "a" }, { text: "b" }] });
            const s = open(c2);
            c1.set("/rows/0/text", "A");
            send(c1, c2);
            await tick();
            const ids = ["", "/rows/0"].map((p) => c2.get(p).getID());
            assert.deepEqual(s.changes()[0].changed.sort(), ids.sort());
        });
    });

    describe("the published tree", () => {
        it("shares every node outside the edited paths with the previous tree", async () => {
            const doc = minisync.create({
                sections: [{ rows: [{ text: "a" }, { text: "b" }] }, { rows: [{ text: "c" }] }], meta: { x: 1 },
            });
            open(doc);
            const before = doc.getSnapshot().data;
            doc.set("/sections/0/rows/1/text", "B");
            const after = doc.getSnapshot().data;
            assert.notEqual(after, before);
            assert.notEqual(after.sections[0].rows[1], before.sections[0].rows[1]);
            assert.equal(after.sections[0].rows[0], before.sections[0].rows[0]);
            assert.equal(after.sections[1], before.sections[1]);
            assert.equal(after.meta, before.meta);
        });
    });

    describe("tracking", () => {
        it("doesn't track without an open stream", async () => {
            const doc = minisync.create({ a: 1 });
            doc.set("/a", 2);
            assert.equal(tracking(doc), false);
        });

        for (const how of ["cancel", "break", "abort"]) {
            it(`stops tracking after the last stream is closed (${how})`, async () => {
                const doc = minisync.create({ a: 1 });
                const controller = new AbortController();
                const stream = doc.stream({ signal: controller.signal });
                const other = open(doc);
                await other.reader.cancel();
                assert.equal(tracking(doc), true);
                if (how === "cancel") {
                    await stream.cancel();
                } else if (how === "break") {
                    for await (const message of stream) if (message) break;
                } else {
                    controller.abort();
                }
                assert.equal(tracking(doc), false);
                doc.set("/a", 2);
                await tick();
                assert.equal(tracking(doc), false);
            });
        }
    });

    describe("versions", () => {
        it("keeps the version through getChanges and restore", () => {
            const doc = minisync.create({ a: 1 });
            doc.set("/a", 2);
            const restored = minisync.restore(json(doc.getChanges()));
            assert.equal(restored.getDocVersion(), doc.getDocVersion());
        });

        it("flushes in getChanges, so a saved version is that of the last message", async () => {
            const doc = minisync.create({ a: 1 });
            const s = open(doc);
            doc.set("/a", 2);
            const changes = doc.getChanges();
            assert.equal((doc as unknown as { publisher: { version: string } }).publisher.version, changes.fromVersion);
            await tick();
            assert.equal(s.changes().length, 1);
            assert.equal(s.changes()[0].version, changes.fromVersion);
        });

        it("breaks the chain after an edit with no stream open", async () => {
            const doc = minisync.create({ a: 1 });
            const s1 = open(doc);
            await tick();
            const last = s1.messages.at(-1)!.version;
            await s1.reader.cancel();
            doc.set("/a", 2);
            const s2 = open(doc);
            doc.set("/a", 3);
            await tick();
            assert.notEqual(s2.changes()[0].prevVersion, last);
            assertInStep(doc, s2.messages);
        });

        it("sends a version move without data changes as a message with empty ops", async (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2] = synced({ rows: [{ n: 1 }, { n: 2 }] });
            // c1 moves a row away and back: c2 still has it in the same place, with an older placement
            const rows = c1.get("/rows");
            t.mock.timers.tick(1000);
            rows.unshift(rows.shift());
            const s = open(c2);
            const version = c2.getDocVersion();
            send(c1, c2);
            await tick();
            assert.deepEqual(c2.getData(), c1.getData());
            assert.notEqual(c2.getDocVersion(), version);
            assert.equal(s.changes().length, 1);
            assert.deepEqual(s.changes()[0].ops, []);
            assert.deepEqual(s.changes()[0].changed, []);
            assertInStep(c2, s.messages);
        });

        it("sends nothing for applyChanges that only updates client state", async () => {
            const [c1, c2] = synced({ a: 1 });
            c1.set("/a", 2);
            send(c1, c2);
            const s = open(c1);
            const version = c1.getDocVersion();
            send(c2, c1);
            await tick();
            assert.equal(c1.getDocVersion(), version);
            assert.equal(s.changes().length, 0);
            // and the next local edit is not labelled as remote
            c1.set("/a", 3);
            await tick();
            assert.deepEqual(s.changes().map((m) => [m.source, m.prevVersion]), [["local", version]]);
        });

        it("bumps the version on every local change of the data", () => {
            // The fuzzer skips its per-step checks for a client whose version didn't move since its last
            // check, which is only sound when its data can't have changed either. Local edits go through
            // updateState (syncable.ts), which bumps the document version; merges bump it through
            // adoptChange and the placement paths (see the next test and "pass on a merged move" in
            // syncable.spec.ts). Each case here must both change the data and bump the version, so a
            // mutation path that doesn't bump it fails here once it has a case. (A restart replaces the
            // Document, which the fuzzer's identity check covers.)
            const cases: [string, (doc: Document) => void][] = [
                ["set a key", (doc) => doc.set("/b/x", 1)],
                ["set an array element", (doc) => doc.set("/l/0", 9)],
                ["set a nested key", (doc) => doc.set("/n/d/e/0/o", 2)],
                ["remove a key", (doc) => doc.get("/b").remove("x")],
                ["remove an array entry", (doc) => doc.get("/l").remove(0)],
                ["push", (doc) => doc.get("/l").push(4)],
                ["pop", (doc) => doc.get("/l").pop()],
                ["shift", (doc) => doc.get("/l").shift()],
                ["unshift", (doc) => doc.get("/l").unshift(0)],
                ["splice out", (doc) => doc.get("/l").splice(1, 1)],
                ["splice in", (doc) => doc.get("/l").splice(1, 0, "x")],
                ["a move, removed and put back", (doc) => {
                    const row = doc.get("/l").splice(0, 1)[0];
                    doc.get("/l").splice(2, 0, row);
                }],
                ["a proxy index set", (doc) => { doc.get("/l").getProxy()[0] = 9; }],
                ["a proxy length", (doc) => { doc.get("/l").getProxy().length = 1; }],
                ["a proxy fill", (doc) => { doc.get("/l").getProxy().fill(0); }],
                ["a proxy copyWithin", (doc) => { doc.get("/l").getProxy().copyWithin(0, 1); }],
                ["a proxy delete", (doc) => { delete doc.get("/l").getProxy()[0]; }],
                ["a proxy sort", (doc) => { doc.get("/l").getProxy().sort(); }],
                ["applyPatch add", (doc) => doc.applyPatch([{ op: "add", path: "/b/y", value: 1 }])],
                ["applyPatch remove", (doc) => doc.applyPatch([{ op: "remove", path: "/b/x" }])],
                ["applyPatch replace", (doc) => doc.applyPatch([{ op: "replace", path: "/b/x", value: 1 }])],
                ["applyPatch move", (doc) => doc.applyPatch([{ op: "move", from: "/l/0", path: "/l/2" }])],
                ["applyPatch copy", (doc) => doc.applyPatch([{ op: "copy", from: "/b", path: "/c" }])],
            ];
            for (const [name, mutate] of cases) {
                const doc = minisync.create({ b: { x: 0 }, l: [3, 1, 2], n: { d: { e: [{ o: 1 }] } } });
                const before = doc.getData("", { ids: true });
                const version = doc.getDocVersion();
                mutate(doc);
                assert.ok(!sameJSON(before, doc.getData("", { ids: true })), `${name}: the case must change the data`);
                assert.notEqual(doc.getDocVersion(), version, `${name} changed the data without bumping the version`);
            }
        });

        it("bumps the version when a merge changes the data", (t) => {
            // Merges that change the data bump the version too, through adoptChange on the merged objects
            // (syncable.ts). The placement paths' own version bumps (mergePlacement, createFromRemote) are
            // pinned by "pass on a merged move" in syncable.spec.ts: without them a merged move is not
            // passed on and the clients diverge
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const merges: [string, (c2: Document) => void][] = [
                ["an edit", (c2) => c2.set("/b/x", 1)],
                ["a removal", (c2) => c2.get("/b").remove("x")],
                ["a move within an array", (c2) => {
                    const row = c2.get("/l").splice(0, 1)[0];
                    c2.get("/l").push(row);
                }],
                ["a move into another key", (c2) => {
                    const row = c2.get("/l").splice(0, 1)[0];
                    c2.get("/b").set("/moved", row);
                }],
            ];
            for (const [name, edit] of merges) {
                const [c1, c2] = synced({ b: { x: 0 }, l: [{ o: 1 }, { o: 2 }, { o: 3 }] });
                t.mock.timers.tick(1000);
                edit(c2);
                const before = c1.getData("", { ids: true });
                const version = c1.getDocVersion();
                send(c2, c1);
                assert.ok(!sameJSON(before, c1.getData("", { ids: true })), `${name}: the merge must change the data`);
                assert.notEqual(c1.getDocVersion(), version, `merging ${name} changed the data without bumping the version`);
            }
        });
    });

    describe("pathOf", () => {
        it("gives the JSON Pointer of an object or array, null for an unknown id", () => {
            const doc = minisync.create({ a: [{ x: 1 }, { "k/~": { y: 1 } }] });
            assert.equal(doc.pathOf(doc.getID()), "");
            assert.equal(doc.pathOf(doc.get("/a").getID()), "/a");
            assert.equal(doc.pathOf(doc.get("/a/1").getID()), "/a/1");
            assert.equal(doc.pathOf(doc.get("/a/1/k~1~0").getID()), "/a/1/k~1~0");
            const removed = doc.get("/a").shift();
            assert.equal(doc.pathOf(doc.get("/a/0/k~1~0").getID()), "/a/0/k~1~0");
            assert.equal(doc.pathOf(removed.getID()), null);
            assert.equal(doc.pathOf("unknown"), null);
        });
    });

    describe("applyPatch", () => {
        const failsWith = (reason: string) => (e: unknown) => (e instanceof PatchError) && (e.reason === reason);

        it("applies a batch, enqueues its message before returning, and returns its version", async () => {
            const doc = minisync.create({ rows: [{ text: "a" }, { text: "b" }], n: 1 });
            const s = open(doc);
            const rowId = doc.get("/rows/1").getID();
            const { version } = doc.applyPatch([
                { op: "replace", path: "/rows/0/text", value: "A" },
                { op: "add", path: "/rows/-", value: { text: "c" } },
                { op: "remove", path: "/n" },
                { op: "add", path: "/rows/0", value: 0 },
                { op: "copy", from: "/rows/3", path: "/copied" },
                { op: "test", path: "/rows/2/_s/id", value: rowId },
            ], { source: "tab-1", batchId: "b1" });
            assert.equal(version, doc.getDocVersion());
            await tick();
            const changes = s.changes();
            assert.equal(changes.length, 1);
            assert.equal(changes[0].source, "tab-1");
            assert.equal(changes[0].batchId, "b1");
            assert.equal(changes[0].version, version);
            assert.deepEqual(doc.getData(), {
                rows: [0, { text: "A" }, { text: "b" }, { text: "c" }], copied: { text: "c" },
            });
            assert.notEqual(doc.get("/copied").getID(), doc.get("/rows/3").getID());
            assertInStep(doc, s.messages);
        });

        it("enqueues its message before it returns, apart from edits made right after it", async () => {
            const doc = minisync.create({ a: 1 });
            const s = open(doc);
            const { version } = doc.applyPatch([{ op: "replace", path: "/a", value: 2 }], { source: "tab" });
            doc.getProxy().a = 3;
            await tick();
            assert.deepEqual(s.changes().map((m) => [m.source, m.version === version]), [["tab", true], ["local", false]]);
            assertInStep(doc, s.messages);
        });

        it("is an ordinary local edit without options, synced to peers", async () => {
            const [c1, c2] = synced({ rows: [{ text: "a" }] });
            const s = open(c1);
            c1.applyPatch([{ op: "add", path: "/rows/1", value: { text: "b" } }]);
            await tick();
            assert.equal(s.changes()[0].source, "local");
            assert.equal(s.changes()[0].batchId, undefined);
            send(c1, c2);
            assert.deepEqual(c2.getData(), { rows: [{ text: "a" }, { text: "b" }] });
        });

        it("sends pending proxy edits as their own message first", async () => {
            const doc = minisync.create({ a: 1, b: 1 });
            const s = open(doc);
            await tick();
            doc.getProxy().a = 2;
            doc.applyPatch([{ op: "replace", path: "/b", value: 2 }], { source: "tab", batchId: "x" });
            await tick();
            assert.deepEqual(s.changes().map((m) => [m.source, m.batchId, m.ops]), [
                ["local", undefined, [{ op: "replace", path: "/a", value: 2 }]],
                ["tab", "x", [{ op: "replace", path: "/b", value: 2 }]],
            ]);
            assertInStep(doc, s.messages);
        });

        it("leaves the document and its versions untouched on failure, and sends no message", async () => {
            const doc = minisync.create({ rows: [{ text: "a" }] });
            const s = open(doc);
            await tick();
            const before = json(doc.getChanges());
            assert.throws(() => doc.applyPatch([
                { op: "replace", path: "/rows/0/text", value: "b" },
                { op: "test", path: "/rows/0/text", value: "a" },
            ]), failsWith("test"));
            assert.throws(() => doc.applyPatch([
                { op: "add", path: "/x", value: 1 },
                { op: "remove", path: "/rows/5" },
            ]), (e) => failsWith("missing")(e) && ((e as PatchError).opIndex === 1));
            assert.deepEqual(json(doc.getChanges()), before);
            await quiet(s);
            assert.equal(s.changes().length, 0);
        });

        it("validates all or nothing with no stream open", () => {
            const doc = minisync.create({ a: 1, rows: [] });
            const version = doc.getDocVersion();
            assert.throws(() => doc.applyPatch([
                { op: "replace", path: "/a", value: 2 },
                { op: "add", path: "/rows/_s", value: 1 },
            ]), failsWith("forbidden"));
            assert.deepEqual(doc.getData(), { a: 1, rows: [] });
            assert.equal(doc.getDocVersion(), version);
            assert.equal(tracking(doc), false);
            const result = doc.applyPatch([{ op: "replace", path: "/a", value: 2 }]);
            assert.deepEqual(doc.getData(), { a: 2, rows: [] });
            assert.equal(result.version, doc.getDocVersion());
            assert.equal(tracking(doc), false);
        });

        it("resolves ids to the objects' current places", () => {
            const doc = minisync.create({ rows: [{ text: "a" }, { text: "b" }] });
            const id = doc.get("/rows/1").getID();
            doc.get("/rows").unshift({ text: "new" });
            doc.applyPatch([{ op: "replace", path: "/rows/1/text", value: "B", ids: { "/rows/1": id } }]);
            assert.deepEqual(doc.getData(), { rows: [{ text: "new" }, { text: "a" }, { text: "B" }] });
            assert.throws(() => doc.applyPatch([
                { op: "remove", path: "/rows/1", ids: { "/rows/1": "unknown" } },
            ]), failsWith("missing"));
        });

        it("copies through the document, so a copy and the objects in it are new objects", async () => {
            const doc = minisync.create({ rows: [{ text: "a", more: { x: 1 } }] });
            const s = open(doc);
            doc.applyPatch([{ op: "copy", from: "/rows/0", path: "/rows/-" }]);
            await tick();
            assert.deepEqual(doc.getData(), { rows: [{ text: "a", more: { x: 1 } }, { text: "a", more: { x: 1 } }] });
            assert.notEqual(doc.get("/rows/1").getID(), doc.get("/rows/0").getID());
            assert.notEqual(doc.get("/rows/1/more").getID(), doc.get("/rows/0/more").getID());
            assertInStep(doc, s.messages);
        });

        it("throws a PatchError for a malformed batch", () => {
            const doc = minisync.create({ a: 1 });
            for (const ops of [{ op: "add" }, [null], [42], [{ op: "add", path: "/b" }]]) {
                assert.throws(() => doc.applyPatch(ops as PatchOp[]), failsWith("invalid"), JSON.stringify(ops));
            }
            assert.deepEqual(doc.getData(), { a: 1 });
        });

        it("keeps the id of a moved object, and other clients merge it as a move", async () => {
            const [c1, c2] = synced({ a: [{ x: 1 }], b: [] });
            const id = c1.get("/a/0").getID();
            const s1 = open(c1);
            const s2 = open(c2);
            c1.applyPatch([{ op: "move", from: "/a/0", path: "/b/-" }]);
            assert.equal(c1.pathOf(id), "/b/0");
            await tick();
            assert.deepEqual(s1.changes()[0].ops, [{ op: "move", from: "/a/0", path: "/b/0" }]);
            send(c1, c2);
            await tick();
            assert.equal(c2.pathOf(id), "/b/0");
            assert.deepEqual(s2.changes()[0].ops, [{ op: "move", from: "/a/0", path: "/b/0" }]);
            assertInStep(c2, s2.messages);
        });

        it("moves a value between keys of an object and within an array", () => {
            const doc = minisync.create({ o: { k: { y: 1 } }, a: [1, 2, 3], p: "s" });
            const id = doc.get("/o/k").getID();
            doc.applyPatch([
                { op: "move", from: "/o/k", path: "/o/m" },
                { op: "move", from: "/a/0", path: "/a/2" },
                { op: "move", from: "/p", path: "/a/0" },
            ]);
            assert.deepEqual(doc.getData(), { o: { m: { y: 1 } }, a: ["s", 2, 3, 1] });
            assert.equal(doc.pathOf(id), "/o/m");
        });

        it("ignores _s in added values: new objects get ids from the document", () => {
            const doc = minisync.create({ rows: [{ text: "a" }] });
            const existing = doc.get("/rows/0").getID();
            doc.applyPatch([
                { op: "add", path: "/rows/-", value: { _s: { id: existing }, text: "b", inner: { _s: { id: "x" } } } },
                { op: "replace", path: "/rows/0", value: { _s: { id: "y" }, text: "c" } },
            ]);
            assert.deepEqual(doc.getData(), { rows: [{ text: "c" }, { text: "b", inner: {} }] });
            const ids = [doc.get("/rows/0").getID(), doc.get("/rows/1").getID(), doc.get("/rows/1/inner").getID()];
            for (const id of ids) assert.ok(![existing, "x", "y"].includes(id));
        });

        it("sends no message for a batch that changes nothing, and returns the current version", async () => {
            const doc = minisync.create({ a: 1 });
            const s = open(doc);
            await tick();
            const version = doc.getDocVersion();
            assert.deepEqual(doc.applyPatch([]), { version });
            assert.deepEqual(doc.applyPatch([{ op: "test", path: "/a", value: 1 }]), { version });
            await quiet(s);
            assert.equal(s.changes().length, 0);
        });

        it("sends the message of a patch in the same tick as opening a stream after the snapshot", async () => {
            const doc = minisync.create({ a: 1 });
            const s = open(doc);
            doc.applyPatch([{ op: "replace", path: "/a", value: 2 }], { source: "tab" });
            await tick();
            assert.deepEqual(s.messages.map((m) => m.type), ["snapshot", "change"]);
            assert.equal(s.changes()[0].source, "tab");
            assertInStep(doc, s.messages);
        });
    });

    describe("selections", () => {
        type Tree = { rows: { _s: { id: string }; text: string }[]; n: number };
        const rowsDoc = () => minisync.create({ rows: [{ text: "a" }, { text: "b" }], n: 1 });

        it("notifies once for the edits of one tick, in the next microtask", async () => {
            const doc = rowsDoc();
            const texts = doc.select((d: Tree) => d.rows.map((r) => r.text).join());
            let calls = 0;
            texts.subscribe(() => calls++);
            const proxy = doc.getProxy();
            proxy.rows[0].text = "A";
            proxy.rows[1].text = "B";
            assert.equal(calls, 0);
            await Promise.resolve();
            assert.equal(calls, 1);
            assert.equal(texts.get(), "A,B");
        });

        it("notifies before applyPatch returns, and for a merge in the next microtask", async () => {
            const doc = rowsDoc();
            const other = minisync.create(json(doc.getChanges()));
            const texts = doc.select((d: Tree) => d.rows.map((r) => r.text).join());
            let calls = 0;
            texts.subscribe(() => calls++);
            doc.applyPatch([{ op: "replace", path: "/rows/0/text", value: "A" }]);
            assert.equal(calls, 1);
            other.set("/rows/1/text", "B");
            send(other, doc);
            assert.equal(calls, 1);
            await Promise.resolve();
            assert.equal(calls, 2);
            assert.equal(texts.get(), "A,B");
        });

        it("doesn't notify for an edit elsewhere in the document", async () => {
            const doc = rowsDoc();
            const first = doc.select((d: Tree) => d.rows[0]);
            let calls = 0;
            first.subscribe(() => calls++);
            const before = first.get();
            doc.set("/n", 2);
            doc.set("/rows/1/text", "B");
            await tick();
            assert.equal(calls, 0);
            assert.equal(first.get(), before);
        });

        it("gives the current value without subscribers, also right after an edit", () => {
            const doc = rowsDoc();
            const first = doc.select((d: Tree) => d.rows[0].text);
            assert.equal(first.get(), "a");
            assert.equal(first.get(), "a");
            doc.getProxy().rows[0].text = "A";
            assert.equal(first.get(), "A");
            const rows = doc.select((d: Tree) => d.rows);
            assert.deepEqual(rows.get(), doc.getData("/rows", { ids: true }));
            assert.ok(Object.isFrozen(rows.get()));
        });

        it("gives list keys: an object's id, or new-<index> for a value without one", () => {
            const doc = rowsDoc();
            const rows = doc.select((d: Tree) => d.rows).get();
            assert.deepEqual(rows.map((row, i) => doc.keyOf(row, i)), rows.map((row) => row._s.id));
            assert.equal(doc.keyOf("text", 2), "new-2");
        });

        it("doesn't track without a subscribed selection, and the last unsubscribe ends tracking", async () => {
            const doc = rowsDoc();
            const first = doc.select((d: Tree) => d.rows[0].text);
            assert.equal(tracking(doc), false);
            first.get();
            doc.set("/n", 2);
            await tick();
            assert.equal(tracking(doc), false);
            const stop1 = first.subscribe(() => {});
            const stop2 = doc.select((d: Tree) => d.n).subscribe(() => {});
            assert.equal(tracking(doc), true);
            stop1();
            assert.equal(tracking(doc), true);
            stop2();
            assert.equal(tracking(doc), false);
            doc.set("/n", 3);
            await tick();
            assert.equal(tracking(doc), false);
        });

        it("shares one publisher with a stream, and either keeps working when the other closes", async () => {
            const doc = rowsDoc();
            const n = doc.select((d: Tree) => d.n);
            let calls = 0;
            const stop = n.subscribe(() => calls++);
            const s = open(doc);
            doc.set("/n", 2);
            await tick();
            assert.equal(calls, 1);
            assertInStep(doc, s.messages);
            await s.reader.cancel();
            assert.equal(tracking(doc), true);
            doc.set("/n", 3);
            await tick();
            assert.equal(calls, 2);
            assert.equal(n.get(), 3);
            const t = open(doc);
            stop();
            doc.set("/n", 4);
            await tick();
            assert.equal(calls, 2);
            assertInStep(doc, t.messages);
            await t.reader.cancel();
            assert.equal(tracking(doc), false);
        });
    });
});
