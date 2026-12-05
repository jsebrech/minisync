import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Publisher, Selection, type ChangeMessage, type StreamMessage } from "../src/publisher.ts";
import { shallowEqual } from "../src/json/helpers.ts";
import { applyToTree as apply, deepFreeze, row } from "./support/test-utils.ts";

describe("Publisher", () => {

    const tree = deepFreeze({ _s: { id: "root" }, rows: [row("a", "A")] });

    async function take(stream: ReadableStream<StreamMessage>, count: number): Promise<StreamMessage[]> {
        const reader = stream.getReader();
        const result: StreamMessage[] = [];
        while (result.length < count) {
            const { value, done } = await reader.read();
            if (done) break;
            result.push(value);
        }
        reader.releaseLock();
        return result;
    }

    it("starts a stream with the current tree as snapshot", async () => {
        const publisher = new Publisher("doc", tree, "v1");
        const [snapshot] = await take(publisher.stream(), 1);
        assert.deepEqual(snapshot, { type: "snapshot", docId: "doc", version: "v1", data: tree });
        assert.equal((snapshot as { data: unknown }).data, tree);
    });

    it("sends each publish as a change whose ops give the new tree, in a version chain", async () => {
        const publisher = new Publisher("doc", tree, "v1");
        const s1 = publisher.stream();
        const s2 = publisher.stream();
        const t2 = apply(tree, [{ op: "add", path: "/rows/-", value: row("b", "B") }]);
        const t3 = apply(t2, [{ op: "replace", path: "/rows/0/text", value: "A!" }]);
        publisher.publish(t2, { version: "v2", source: "local" });
        publisher.publish(t3, { version: "v3", source: "tab", batchId: "b1" });
        assert.equal(publisher.root, t3);
        assert.equal(publisher.index.pathOf("b"), "/rows/1");
        for (const stream of [s1, s2]) {
            const [snapshot, c2, c3] = await take(stream, 3) as [StreamMessage, ChangeMessage, ChangeMessage];
            assert.equal(snapshot.type, "snapshot");
            assert.deepEqual([c2.prevVersion, c2.version, c3.prevVersion, c3.version], ["v1", "v2", "v2", "v3"]);
            assert.equal(c2.source, "local");
            assert.equal(c2.batchId, undefined);
            assert.deepEqual([c3.source, c3.batchId], ["tab", "b1"]);
            assert.deepEqual(apply(apply(tree, c2.ops), c3.ops), t3);
            assert.deepEqual(c3.changed.sort(), ["a", "root"]);
        }
    });

    it("sends a version move without changes as empty ops, and nothing when nothing moved", async () => {
        const publisher = new Publisher("doc", tree, "v1");
        const stream = publisher.stream();
        assert.equal(publisher.publish(tree, { version: "v1", source: "local" }), null);
        const message = publisher.publish(apply(tree, []), { version: "v2", source: "remote" });
        assert.deepEqual(message, { type: "change", docId: "doc", prevVersion: "v1", version: "v2",
            source: "remote", changed: [], ops: [] });
        const [, change] = await take(stream, 2);
        assert.deepEqual(change, message);
    });

    it("errors a stream that isn't read past the cap, while the other carries on", async () => {
        const publisher = new Publisher("doc", tree, "0", { lagLimit: 3 });
        const lagging = publisher.stream();
        const reading = publisher.stream();
        const received: StreamMessage[] = [];
        const done = (async () => {
            for await (const message of reading) {
                received.push(message);
                if (received.length === 6) break;
            }
        })();
        let current: unknown = tree;
        for (let i = 1; i <= 5; i++) {
            current = apply(current, [{ op: "add", path: "/rows/-", value: i }]);
            publisher.publish(current, { version: String(i), source: "local" });
            await new Promise((resolve) => setImmediate(resolve));
        }
        await done;
        assert.equal(received.length, 6);
        await assert.rejects(lagging.getReader().read(), /lagging/);
        assert.equal(publisher.streamCount, 0);
    });

    it("unregisters a stream on cancel, break and abort", async () => {
        let idle = 0;
        const publisher = new Publisher("doc", tree, "v1", { onIdle: () => idle++ });
        const cancelled = publisher.stream();
        const broken = publisher.stream();
        const controller = new AbortController();
        const aborted = publisher.stream({ signal: controller.signal });
        assert.equal(publisher.streamCount, 3);

        await cancelled.cancel();
        assert.equal(publisher.streamCount, 2);
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- leaves after the snapshot
        for await (const _ of broken) break;
        assert.equal(publisher.streamCount, 1);
        controller.abort();
        assert.equal(publisher.streamCount, 0);
        assert.equal(idle, 1);
        const rest = await take(aborted, 5);
        assert.deepEqual(rest.map((m) => m.type), ["snapshot"]);

        const late = new AbortController();
        late.abort();
        publisher.stream({ signal: late.signal });
        assert.equal(publisher.streamCount, 0);
    });

    it("keeps finding the objects inside an array that moved, after the place it came from was looked into", () => {
        // the removed key a is looked into before a is found again by reference, under the moved object n
        const prev = deepFreeze({ _s: { id: "root" }, a: [1, row("v", "V")], b: { _s: { id: "b" } }, n: { _s: { id: "n" } } });
        const publisher = new Publisher("doc", prev, "v1");
        const next = deepFreeze({ _s: { id: "root" }, b: { _s: { id: "b" }, y: { _s: { id: "n" }, y: prev.a } } });
        publisher.publish(next, { version: "v2", source: "local" });
        assert.equal(publisher.index.pathOf("v"), "/b/y/y/1");
        assert.equal(publisher.index.pathOf("n"), "/b/y");
    });

    describe("Selection", () => {

        type Tree = { rows: { text: string }[] };
        const publish = (publisher: Publisher, ops: Parameters<typeof apply>[1]) =>
            publisher.publish(apply(publisher.root, ops), { version: "v", source: "local" });
        const setText = (text: string) => [{ op: "replace" as const, path: "/rows/0/text", value: text }];
        const addRow = [{ op: "add" as const, path: "/rows/-", value: row("b", "B") }];

        it("runs the selector once per tree, so a derived value is the same object on one tree", () => {
            const publisher = new Publisher("doc", tree, "v1");
            let runs = 0;
            const texts = new Selection(publisher, (d: Tree) => { runs++; return d.rows.map((r) => r.text); });
            const first = texts.get();
            assert.deepEqual(first, ["A"]);
            assert.equal(texts.get(), first);
            assert.equal(runs, 1);
            publish(publisher, addRow);
            assert.deepEqual(texts.get(), ["A", "B"]);
            assert.equal(runs, 2);
        });

        it("notifies its subscribers when its value changed, not when it is equal", () => {
            const publisher = new Publisher("doc", tree, "v1");
            const first = new Selection(publisher, (d: Tree) => d.rows[0]);
            const count = new Selection(publisher, (d: Tree) => d.rows.length);
            const calls: string[] = [];
            first.subscribe(() => calls.push("first"));
            count.subscribe(() => calls.push("count"));
            publish(publisher, addRow);
            assert.deepEqual(calls, ["count"]);
            publish(publisher, setText("A!"));
            assert.deepEqual(calls, ["count", "first"]);
            assert.equal(first.get().text, "A!");
        });

        it("keeps its value with a custom equals, such as shallowEqual for a derived array", () => {
            const publisher = new Publisher("doc", tree, "v1");
            const rows = new Selection(publisher, (d: Tree) => d.rows.filter(() => true), { equals: shallowEqual });
            let calls = 0;
            rows.subscribe(() => calls++);
            const before = rows.get();
            publish(publisher, [{ op: "add", path: "/other", value: 1 }]);
            assert.equal(calls, 0);
            assert.equal(rows.get(), before);
            publish(publisher, addRow);
            assert.equal(calls, 1);
            assert.equal(rows.get().length, 2);
        });

        it("notifies when its selector throws, throws from get(), and gives a value again once it works", () => {
            const publisher = new Publisher("doc", tree, "v1");
            const second = new Selection(publisher, (d: Tree) => {
                if (!d.rows[1]) throw new Error("no second row");
                return d.rows[1].text;
            });
            let calls = 0;
            second.subscribe(() => calls++);
            assert.throws(() => second.get(), /no second row/);
            publish(publisher, addRow);
            assert.equal(calls, 1);
            assert.equal(second.get(), "B");
            publish(publisher, [{ op: "remove", path: "/rows/1" }]);
            assert.equal(calls, 2);
            assert.throws(() => second.get(), /no second row/);
        });

        it("notifies also when a subscriber of another selection read it first", () => {
            const publisher = new Publisher("doc", tree, "v1");
            const first = new Selection(publisher, (d: Tree) => d.rows[0].text);
            const count = new Selection(publisher, (d: Tree) => d.rows.length);
            const calls: string[] = [];
            first.subscribe(() => calls.push(`first ${first.get()}`));
            count.subscribe(() => calls.push(`count ${count.get()}`));
            // a subscriber of first reads count before count is updated (a framework rendering both at once)
            first.subscribe(() => count.get());
            publish(publisher, [...setText("A!"), ...addRow]);
            assert.deepEqual(calls, ["first A!", "count 2"]);
        });

        it("stops notifying after unsubscribe, and counts each subscribe of the same function apart", () => {
            const publisher = new Publisher("doc", tree, "v1");
            const text = new Selection(publisher, (d: Tree) => d.rows[0].text);
            let calls = 0;
            const fn = () => calls++;
            const stop1 = text.subscribe(fn);
            const stop2 = text.subscribe(fn);
            publish(publisher, setText("1"));
            assert.equal(calls, 2);
            stop1();
            stop1();
            publish(publisher, setText("2"));
            assert.equal(calls, 3);
            stop2();
            publish(publisher, setText("3"));
            assert.equal(calls, 3);
            assert.equal(text.get(), "3");
        });

        it("keeps the publisher busy while a selection has subscribers, and goes on after one throws", () => {
            let idle = 0;
            const publisher = new Publisher("doc", tree, "v1", { onIdle: () => idle++ });
            const text = new Selection(publisher, (d: Tree) => d.rows[0].text);
            const global = globalThis as { reportError?: (e: unknown) => void };
            const saved = global.reportError;
            const errors: unknown[] = [];
            global.reportError = (e) => errors.push(e);
            try {
                const stopBad = text.subscribe(() => { throw new Error("bad subscriber"); });
                let calls = 0;
                const stop = text.subscribe(() => calls++);
                assert.equal(publisher.readerCount, 1);
                publish(publisher, setText("1"));
                assert.equal(calls, 1);
                assert.equal(errors.length, 1);
                stopBad();
                assert.equal(idle, 0);
                stop();
                assert.equal(publisher.readerCount, 0);
                assert.equal(idle, 1);
            } finally {
                global.reportError = saved;
            }
        });
    });
});
