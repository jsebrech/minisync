/**
 * Benchmark of delta sizes and merge times for outline-shaped documents,
 * as a flat array of rows and as a map of rows keyed by id.
 *
 * usage: npm run bench -- [--rows 10000]
 */
import { parseArgs } from "node:util";
import type { Document } from "../src/document.ts";

const { values: args } = parseArgs({
    options: {
        rows: { type: "string", default: "10000" }
    }
});
const rows = Number(args.rows);

const minisync = await import("../src/minisync.ts");
minisync.defaultLogger().level = "none";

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

// streams: the time of an edit of one row, and of a merge of one row from a peer (with their flush),
// without a stream and with one open (unread)
{
    const row = (i: number) => ({ text: `row number ${i}`, level: 1 + (i % 3), done: false });
    const layouts: [string, () => object, (i: number) => string][] = [
        ["flat array", () => ({ rows: Array.from({ length: rows }, (_, i) => row(i)) }), (i) => `/rows/${i % rows}/text`],
        ["sections of 100", () => ({
            sections: Array.from({ length: Math.ceil(rows / 100) }, (_, s) => ({
                rows: Array.from({ length: Math.min(100, rows - s * 100) }, (_, i) => row(s * 100 + i)),
            })),
        }), (i) => `/sections/${(i * 7) % Math.ceil(rows / 100)}/rows/${i % Math.min(100, rows)}/text`],
    ];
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

console.log(`${rows} rows`);
for (const [name, value] of results) console.log(`  ${name.padEnd(40)} ${value}`);
