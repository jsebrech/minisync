/**
 * Benchmark of delta sizes and merge times for outline-shaped documents,
 * as a flat array of rows and as a map of rows keyed by id,
 * and of what streams cost: on a Document, with no stream and with one unread (the timings of before phase 7, kept
 * as they were so they compare across runs), and then with one stream read, one fanned out to 1000 subscribers, and
 * 1 and 1000 selections; on a Mirror, a local edit until its readers have it, and the round trip until it is
 * confirmed. And of what debug logging costs in a merge: with it off, and with it on (as apps are told to leave it)
 * with a listener.
 *
 * usage: npm run bench -- [--rows 10000]
 */
import { parseArgs } from "node:util";
import type { Document } from "../../src/document.ts";
import { createMirror, type Mirror } from "../../src/mirror.ts";
import type { StreamMessage } from "../../src/publisher.ts";
import { MemoryNetwork, memoryAuthority, memoryTransport } from "../support/memory-transport.ts";

const { values: args } = parseArgs({
    options: {
        rows: { type: "string", default: "10000" }
    }
});
const rows = Number(args.rows);

const minisync = await import("../../src/minisync.ts");
minisync.getLogger().level = "none";

const json = (o: unknown) => JSON.parse(JSON.stringify(o));
const size = (o: unknown) => JSON.stringify(o).length;
const results: [string, string][] = [];
const report = (name: string, value: string) => results.push([name, value]);
const time = <T>(run: () => T): [T, number] => {
    const start = performance.now();
    const result = run();
    return [result, performance.now() - start];
};

/** Delta from a peer that is up to date with the document, after making an edit */
function deltaAfter(doc: Document, edit: (doc: Document) => void): unknown {
    const version = doc.getDocVersion();
    edit(doc);
    return doc.getChanges(version);
}

// flat array of rows
{
    const data = Array.from({ length: rows }, (_, i) => ({ text: `row number ${i}`, level: 1 + (i % 3), done: false }));
    const doc = minisync.create({ rows: data });
    const peer = minisync.create(json(doc.getChanges()));
    // bring the peer in sync both ways, so deltas only contain the edits
    doc.applyChanges(json(peer.getChangesForClient(doc.getClientID())));
    report("array: full snapshot", `${size(doc.getChanges())} bytes`);
    report("array: delta after editing 1 row", `${size(deltaAfter(doc, (d) => d.get(`/rows/${rows - 1}`).set("/text", "x")))} bytes`);
    report("array: delta after inserting 1 row",
        `${size(deltaAfter(doc, (d) => d.get("/rows").splice(10, 0, { text: "new", level: 2, done: false })))} bytes`);
    const changes = json(doc.getChangesForClient(peer.getClientID()));
    const [, ms] = time(() => peer.applyChanges(changes));
    report("array: merge into peer", `${ms.toFixed(0)} ms`);
    report("array: echo of that merge", `${size(peer.getChangesForClient(doc.getClientID()))} bytes`);
}

// map of rows keyed by id
{
    const data: Record<string, unknown> = {};
    for (let i = 0; i < rows; i++) data["r" + i] = { text: `row number ${i}`, parent: null, order: String(i) };
    const doc = minisync.create({ rows: data });
    const peer = minisync.create(json(doc.getChanges()));
    doc.applyChanges(json(peer.getChangesForClient(doc.getClientID())));
    // set every key once, so all keys have a key time
    for (let i = 0; i < rows; i++) doc.get("/rows").set("/r" + i, { text: `row ${i}`, parent: null, order: String(i) });
    peer.applyChanges(json(doc.getChangesForClient(peer.getClientID())));
    doc.applyChanges(json(peer.getChangesForClient(doc.getClientID())));
    report("map: full snapshot", `${size(doc.getChanges())} bytes`);
    report("map: delta after editing 1 row", `${size(deltaAfter(doc, (d) => d.get("/rows/r5").set("/text", "x")))} bytes`);
    report("map: delta after inserting 1 row",
        `${size(deltaAfter(doc, (d) => d.get("/rows").set("/new", { text: "new", parent: "r3", order: "3V" })))} bytes`);
    const changes = json(doc.getChangesForClient(peer.getClientID()));
    const [, ms] = time(() => peer.applyChanges(changes));
    report("map: merge into peer", `${ms.toFixed(0)} ms`);
}

// the layouts of the stream timings: their data, and the path of the text of the row that edit i changes
const row = (i: number) => ({ text: `row number ${i}`, level: 1 + (i % 3), done: false });
const layouts: [string, () => object, (i: number) => string][] = [
    ["flat array", () => ({ rows: Array.from({ length: rows }, (_, i) => row(i)) }), (i) => `/rows/${i % rows}/text`],
    ["sections of 100", () => ({
        sections: Array.from({ length: Math.ceil(rows / 100) }, (_, s) => ({
            rows: Array.from({ length: Math.min(100, rows - s * 100) }, (_, i) => row(s * 100 + i)),
        })),
    }), (i) => `/sections/${(i * 7) % Math.ceil(rows / 100)}/rows/${i % Math.min(100, rows)}/text`],
];

// streams: the time of an edit of one row, and of a merge of one row from a peer (with their flush),
// without a stream and with one open (unread)
{
    const edits = 50;
    for (const [name, data, path] of layouts) {
        for (const streaming of [false, true]) {
            const doc = minisync.create(data());
            const controller = new AbortController();
            if (streaming) doc.stream({ signal: controller.signal });
            // warm up
            for (let i = 0; i < 5; i++) {
                doc.set(path(i), "warm " + i);
                doc.flush();
            }
            const [, ms] = time(() => {
                for (let i = 0; i < edits; i++) {
                    doc.set(path(i * 13), "edit " + i);
                    doc.flush();
                }
            });
            report(`${name}: edit 1 row, ${streaming ? "1 stream" : "no stream"}`, `${(ms / edits).toFixed(2)} ms`);
            // a merge of one edited row from a peer that is up to date (with its flush)
            const peer = minisync.create(json(doc.getChanges()));
            doc.applyChanges(json(peer.getChangesForClient(doc.getClientID())));
            doc.flush();
            const merges = 20;
            let mergeMs = 0;
            for (let i = 0; i < merges; i++) {
                peer.set(path(i * 17), "peer " + i);
                const delta = json(peer.getChangesForClient(doc.getClientID()));
                mergeMs += time(() => {
                    doc.applyChanges(delta);
                    doc.flush();
                })[1];
            }
            controller.abort();
            report(`${name}: merge 1 row, ${streaming ? "1 stream" : "no stream"}`, `${(mergeMs / merges).toFixed(2)} ms`);
        }
    }
}

// streams that are read: the time of an edit of one row, and of a merge of one row from a peer, until every reader
// has it, on a Document and on a Mirror. Ways of listening:
// - no stream (on a Mirror; the Document's are above)
// - 1 stream, read: one stream, and a reader that does nothing with the messages
// - 1000 subscribers: one stream fanned out to 1000 subscribers, one per row, as the row component of the readme:
//   each checks `changed` for the id of its row, and on a match reads its row (pathOf, then getData).
//   Subscriber i watches the row of edit i, so every edit is watched. (In sections of 100, those are 100 rows,
//   each watched by about 10 subscribers.)
// - 1 selection, 1000 selections: selections of the rows of the subscribers above (by their path), each read again
//   by its subscriber when it changed. Every selector runs on every change.
{
    type Listening = "no stream" | "1 stream, read" | "1000 subscribers" | "1 selection" | "1000 selections";
    const listenings = ["1 stream, read", "1000 subscribers", "1 selection", "1000 selections"] as const;
    const edits = 50;
    const merges = 20;
    // how many times a subscriber's row changed and it read the row (reported, which also shows the work was done)
    let seen = 0;

    /** Open a stream and read it until the signal aborts, handing every message to the subscribers */
    const listen = (target: Document | Mirror, listening: Listening, signal: AbortSignal, path: (i: number) => string) => {
        if (listening === "no stream") return;
        // the path of the row of edit i: the object that holds the text at path(i)
        const rowPath = (i: number) => path(i * 13).replace(/\/[^/]*$/, "");
        const rowID = (i: number) => (target.getData(rowPath(i), { ids: true }) as { _s: { id: string } })._s.id;
        if ((listening === "1 selection") || (listening === "1000 selections")) {
            for (let i = 0; i < ((listening === "1 selection") ? 1 : 1000); i++) {
                const tokens = rowPath(i).split("/").slice(1);
                const selection = target.select((tree) => tokens.reduce((node, key) => node[key], tree));
                const stop = selection.subscribe(() => {
                    selection.get();
                    seen++;
                });
                signal.addEventListener("abort", stop, { once: true });
            }
            return;
        }
        const ids = (listening === "1 stream, read") ? [] : Array.from({ length: 1000 }, (_, i) => rowID(i));
        const subscribers = ids.map((id) => (msg: StreamMessage) => {
            if ((msg.type !== "change") || !msg.changed.includes(id)) return;
            const path = target.pathOf(id);
            if (path !== null) {
                target.getData(path);
                seen++;
            }
        });
        void (async () => {
            for await (const msg of target.stream({ signal })) for (const fn of subscribers) fn(msg);
        })();
    };
    // let the stream readers have what was enqueued: a later macrotask runs after every microtask
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    /** The time of a step until the readers have what it enqueued */
    const timeAsync = async (run: () => void | Promise<void>): Promise<number> => {
        const start = performance.now();
        await run();
        await settle();
        return performance.now() - start;
    };
    const ms = (total: number, count: number) => `${(total / count).toFixed(2)} ms` + (seen ? `, ${seen} rows read` : "");

    for (const [name, data, path] of layouts) {
        // the Document
        for (const listening of listenings) {
            const doc = minisync.create(data());
            const controller = new AbortController();
            listen(doc, listening, controller.signal, path);
            await settle();
            // warm up
            for (let i = 0; i < 5; i++) await timeAsync(() => { doc.set(path(i), "warm " + i); doc.flush(); });
            seen = 0;
            let editMs = 0;
            for (let i = 0; i < edits; i++) {
                editMs += await timeAsync(() => { doc.set(path(i * 13), "edit " + i); doc.flush(); });
            }
            report(`${name}: edit 1 row, ${listening}`, ms(editMs, edits));
            // a merge of one edited row (of the edits above) from a peer that is up to date
            const peer = minisync.create(json(doc.getChanges()));
            doc.applyChanges(json(peer.getChangesForClient(doc.getClientID())));
            doc.flush();
            await settle();
            seen = 0;
            let mergeMs = 0;
            for (let i = 0; i < merges; i++) {
                peer.set(path(i * 13), "peer " + i);
                const delta = json(peer.getChangesForClient(doc.getClientID()));
                mergeMs += await timeAsync(() => { doc.applyChanges(delta); doc.flush(); });
            }
            controller.abort();
            report(`${name}: merge 1 row, ${listening}`, ms(mergeMs, merges));
        }
        // a Mirror of a Document, through the reference transport. "edit" is a local edit until the mirror's readers
        // have it. "round trip" is from there until the authority confirmed it: the authority applies it, its change
        // message comes back and the mirror reconciles. It includes the reference network's own cost (a macrotask
        // per step, and JSON both ways), so it is an indication, not the library's cost alone.
        for (const listening of ["no stream", ...listenings] as const) {
            const network = new MemoryNetwork({ seed: 1, maxDelay: 0 });
            const authority = memoryAuthority(minisync.create(data()));
            const mirror = createMirror({ transport: memoryTransport(authority, { network, clientId: "tab" }), source: "tab" });
            await network.settle();
            await mirror.ready;
            const controller = new AbortController();
            listen(mirror, listening, controller.signal, path);
            await settle();
            const edit = (i: number, text: string) => mirror.applyPatch([{ op: "replace", path: path(i), value: text }]);
            for (let i = 0; i < 5; i++) {
                await timeAsync(() => edit(i, "warm " + i));
                await network.settle();
            }
            seen = 0;
            let editMs = 0;
            let confirmMs = 0;
            for (let i = 0; i < edits; i++) {
                editMs += await timeAsync(() => edit(i * 13, "edit " + i));
                confirmMs += await timeAsync(() => network.settle());
            }
            controller.abort();
            mirror.close();
            report(`${name}: mirror edit 1 row, ${listening}`, ms(editMs, edits));
            seen = 0;
            report(`${name}: mirror round trip 1 row, ${listening}`, ms(confirmMs, edits));
        }
    }
}

// debug logging: the same merges with it off and on, of one row, and of a conflicting edit of every row (medians)
{
    const logger = minisync.getLogger();
    const median = (times: number[]) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
    const merges = (data: object, edited: number, repeat: number): number => {
        const doc = minisync.create(data);
        const saved = json(doc.getChanges());
        const joined = json(minisync.create(saved).getChanges());
        const times: number[] = [];
        for (let i = 0; i < repeat; i++) {
            const [local, remote] = [minisync.restore(json(saved)), minisync.restore(json(joined))];
            local.applyChanges(json(remote.getChangesForClient(local.getClientID())));
            remote.applyChanges(json(local.getChangesForClient(remote.getClientID())));
            for (let r = 0; r < edited; r++) {
                remote.set(`/rows/r${r}`, "remote");
                if (edited > 1) local.set(`/rows/r${r}`, "local");
            }
            const delta = json(remote.getChangesForClient(local.getClientID()));
            times.push(time(() => local.applyChanges(delta))[1]);
        }
        return median(times);
    };
    const data = { rows: Object.fromEntries(Array.from({ length: rows }, (_, i) => ["r" + i, row(i)])) };
    for (const logging of [false, true]) {
        const listening = new AbortController();
        let kept: unknown = null;
        logger.level = logging ? "debug" : "none";
        logger.addEventListener("log", (event) => {
            kept = (event as CustomEvent).detail;
            event.preventDefault();
        }, { signal: listening.signal });
        const name = `debug logging ${logging ? "on" : "off"}`;
        report(`map: merge 1 row, ${name}`, `${merges(data, 1, 9).toFixed(2)} ms`);
        report(`map: merge ${rows} conflicting rows, ${name}`, `${merges(data, rows, 9).toFixed(2)} ms`);
        listening.abort();
        if (!!kept !== logging) throw new Error("logging isn't as the bench needs it");
    }
    logger.level = "none";
}

console.log(`${rows} rows`);
for (const [name, value] of results) console.log(`  ${name.padEnd(60)} ${value}`);
