/**
 * Randomized convergence test: three clients make random edits and exchange changes,
 * then synchronize without further edits until all of them should have the same data.
 *
 * usage: npm run fuzz -- [--runs 1000] [--seed 1] [--steps 40] [--mode serial|concurrent] [--clock tick|same] [--moves 0.2]
 *                         [--skew 90]
 *
 * --mode serial      every edit is synchronized to all clients before the next edit
 * --mode concurrent  edits and synchronizations happen in random order (concurrent edits)
 * --clock tick       every step happens a second later (timestamps have a resolution of one second)
 * --clock same       everything happens in the same second
 * --moves            the share of edits that move an object or array (to another place, or in the same array or object)
 * --skew             the most seconds the clock of a client is ahead or behind (0: all clocks are the same).
 *                    In two of three runs, c1 and c2 get a random skew (c0 none), so every run count also covers skew.
 *
 * Every client keeps a stream open, and after every step its published tree (what its streams were sent) must be
 * its data, so the changes the Document tracks for streams are checked against every merge.
 *
 * The first diverging run is minimized to the shortest list of steps that still diverges, and printed.
 * Exits with an error code if any run diverged.
 */
import { parseArgs } from "node:util";
import type { Document } from "../src/document.ts";
import type { AnyValue } from "../src/types.ts";
import { setClientID } from "../src/tests/test-utils.ts";

const { values: args } = parseArgs({
    options: {
        runs: { type: "string", default: "1000" },
        seed: { type: "string", default: "1" },
        steps: { type: "string", default: "40" },
        mode: { type: "string", default: "concurrent" },
        clock: { type: "string", default: "tick" },
        moves: { type: "string", default: "0.2" },
        skew: { type: "string", default: "90" }
    }
});

// fake clock, installed before loading minisync: the time of the client of the current step,
// which is the time of the run plus the skew of that client's clock
let now = Date.UTC(2026, 0, 1);
let skew = [0, 0, 0];
let clockOf = 0;
const clientTime = () => now + skew[clockOf];
const RealDate = Date;
globalThis.Date = class extends RealDate {
    constructor(...dateArgs: unknown[]) {
        if (dateArgs.length) super(...(dateArgs as [number])); else super(clientTime());
    }
    public static now() { return clientTime(); }
} as DateConstructor;
/** A step happens on a client (an edit, or merging a sync): it uses the clock of that client */
const tick = (client: number) => {
    if (args.clock === "tick") now += 1000;
    clockOf = client;
};
// start the clock of a run or a replay of it, well after the previous one: like a real clock it never goes back,
// object ids are made from the time, and the ids of a second must not be made again
// (the times of a replay differ from the run, but only the differences between them decide conflicts).
// The skew of a client is fixed for a run (so its clock doesn't go back either), and made from the seed of the run,
// so a replay has the same skew
const MAX_SKEW = Number(args.skew) * 1000;
const startClock = () => {
    now += 100 * 1000 + 2 * MAX_SKEW;
    clockOf = 0;
    let n = lcg(runSeed ^ 0x5eed);
    const next = () => (n = lcg(n)) / 2147483648;
    const skewed = (MAX_SKEW > 0) && (next() < 2 / 3);
    // whole seconds, so clients can also be exactly as fast
    skew = [0, 1, 2].map((client) => (skewed && client) ? Math.round((next() * 2 - 1) * MAX_SKEW / 1000) * 1000 : 0);
};

// linear congruential generator of 31 bit numbers, in 32 bit integer math (larger numbers would lose precision,
// and then the numbers can repeat in a short cycle, so making an unused object id never ends)
const lcg = (n: number) => ((Math.imul(n, 1103515245) + 12345) & 0x7fffffff);

// deterministic object ids, so replaying a run gives the same ids
let idSeed = 0;
Object.defineProperty(globalThis.crypto, "getRandomValues", {
    value: <T extends ArrayBufferView | null>(array: T): T => {
        const values = array as unknown as Uint32Array;
        for (let i = 0; i < values.length; i++) {
            idSeed = lcg(idSeed);
            values[i] = idSeed;
        }
        return array;
    }
});

const minisync = await import("../src/minisync.ts");
const { SyncableArray } = await import("../src/syncable.ts");
minisync.defaultLogger().level = "none";

/** A step in a run: an edit on one client, or a synchronization from one client to another */
interface Step {
    description: string;
    run: (clients: Document[]) => void;
}

let seed = 0;
// the seed of the current run, also used for the object ids
let runSeed = 0;
const random = () => ((seed = lcg(seed)) / 2147483648);
const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)];
const json = (o: unknown) => JSON.parse(JSON.stringify(o));
// stringify with sorted keys, so key order doesn't count as a difference
const canonical = (v: unknown) => JSON.stringify(v, (_key, x) => (x && (typeof x === "object") && !Array.isArray(x))
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);

/** Whether every value in a (sparse) value also occurs in the other value (the values of an array, in any position) */
function isSubset(part: unknown, whole: unknown): boolean {
    if (!part || (typeof part !== "object")) return part === whole;
    if (!whole || (typeof whole !== "object")) return false;
    if (Array.isArray(part)) return part.every((value) => (whole as unknown[]).some((other) => isSubset(value, other)));
    return Object.keys(part).every((key) =>
        Object.hasOwn(whole, key) && isSubset((part as Record<string, unknown>)[key], (whole as Record<string, unknown>)[key]));
}

function createClients(): Document[] {
    const c0 = minisync.create({
        a: [1, { o: 0 }], b: { x: 0 }, c: 1,
        // a larger array, a map with many keys, and deeper nesting
        l: Array.from({ length: 30 }, (_, i) => (i % 3) ? i : { o: i }),
        m: Object.fromEntries(Array.from({ length: 10 }, (_, i) => ["k" + i, (i % 2) ? i : { x: i }])),
        n: { d: { e: [{ o: 1, f: { x: 1 } }], g: { x: 1 } } }
    });
    // fixed client ids, so conflicts are resolved the same way when replaying a run
    setClientID(c0, "c0");
    const clients = [c0, minisync.create(json(c0.getChanges())), minisync.create(json(c0.getChanges()))];
    setClientID(clients[1], "c1");
    setClientID(clients[2], "c2");
    return clients;
}

function syncStep(from: number, to: number): Step {
    return {
        description: `sync c${from} -> c${to}`,
        run: (clients) => {
            tick(to);
            const changes = clients[from].getChangesForClient(clients[to].getClientID());
            // a delta never contains more than everything
            if (changes.changes && !isSubset(changes.changes, clients[from].getChanges().changes)) {
                throw new Error(`delta from c${from} to c${to} has values that a full snapshot doesn't have`);
            }
            clients[to].applyChanges(json(changes));
        }
    };
}

/** Pick a random path to edit: a top-level key, or a path to an object or array nested inside of it */
function randomPath(doc: Document): string {
    let path = "/" + pick(["a", "b", "c", "l", "m", "n"]);
    let value = doc.get(path);
    for (let depth = 0; (depth < 4) && (random() < 0.4); depth++) {
        if (!value || (typeof value.get !== "function")) break;
        const keys: string[] = isArray(value)
            ? Array.from({ length: value.length }, (_, i) => String(i))
            : Object.keys(value.getData());
        const nested = keys.filter((key) => {
            const child = value.get(pointerTo(key));
            return child && (typeof child.get === "function");
        });
        if (!nested.length) break;
        const key = pick(nested);
        path += pointerTo(key);
        value = value.get(pointerTo(key));
    }
    return path;
}

/** Whether a value is a SyncableArray */
const isArray = (value: AnyValue): boolean => value instanceof SyncableArray;

/** The JSON Pointer of a key, relative to its object or array */
const pointerTo = (key: string): string => "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");

/** Remove the value at a path (only for paths that end in an object key) */
function removePath(doc: Document, path: string): void {
    const [parentPath, key] = splitPath(path);
    const parent = doc.get(parentPath);
    if (parent && (typeof parent.remove === "function") && !isArray(parent)) {
        parent.remove(key);
    }
}

/** Split a path in the path of its parent ("" for the document) and its key or array index */
function splitPath(path: string): [string, string] {
    const slash = path.lastIndexOf("/");
    return [path.slice(0, slash), path.slice(slash + 1).replaceAll("~1", "/").replaceAll("~0", "~")];
}

/** Whether a path ends in an array index */
const isIndexPath = (doc: Document, path: string): boolean => isArray(doc.get(splitPath(path)[0]));

/** Whether a path is inside another path (or the same) */
const isInside = (path: string, other: string) => (path === other) || path.startsWith(other + "/");

/**
 * Make a random move of an object or array: in the same array or object, or into another one
 * (null if the path isn't an object or array)
 */
function randomMove(clients: Document[], client: number, from: string): Step | null {
    const doc = clients[client];
    const value = doc.get(from);
    if (!value || (typeof value.get !== "function")) return null;
    const [parent] = splitPath(from);
    // half of the moves stay in the same parent (reordering an array, or renaming a key)
    let to = (random() < 0.5) ? parent : randomPath(doc);
    if (to !== "") {
        const container = doc.get(to);
        if (!container || (typeof container.get !== "function")) to = "";
    }
    if ((to !== "") && isInside(to, from)) return null;
    const target = (to === "") ? doc : doc.get(to);
    const toArray = isArray(target);
    const position = toArray ? Math.floor(random() * (target.length + 1)) : 0;
    const key = toArray ? "" : pick(["x", "y", "k" + Math.floor(random() * 15), "mv"]);
    const description = toArray ? `move("${from}", "${to}", ${position})` : `move("${from}", "${to}", "${key}")`;
    const [parentPath, last] = splitPath(from);
    const inArray = isIndexPath(doc, from);
    return {
        description: `c${client}.${description}`,
        run: (cs) => {
            tick(client);
            const d = cs[client];
            // when replaying, the move is skipped if the paths no longer resolve to an object or array
            const moved = d.get(from);
            const destination = (to === "") ? d : d.get(to);
            if (!moved || (typeof moved.get !== "function") || !destination || (typeof destination.get !== "function")) return;
            if (isArray(destination) !== toArray) return;
            const source = d.get(parentPath);
            // remove it, then put it in the other place (which moves it)
            const removed = inArray ? source.splice(Number(last), 1)[0] : source.remove(last);
            if (toArray) {
                destination.splice(Math.min(position, destination.length), 0, removed);
            } else {
                destination.set(pointerTo(key), removed);
            }
        }
    };
}

/** Make a random edit step, based on the current data of the client */
function randomEdit(clients: Document[], client: number): Step {
    const key = randomPath(clients[client]);
    if (random() < Number(args.moves)) {
        const move = randomMove(clients, client, key);
        if (move) return move;
    }
    const current = clients[client].get(key);
    const r = random();
    const edit = (description: string, run: (doc: Document) => void): Step => ({
        description: `c${client}.${description}`,
        run: (cs) => { tick(client); run(cs[client]); }
    });
    // removing a value, object or array (afterwards it is set again with the edits below)
    if (current !== undefined && !isIndexPath(clients[client], key) && random() < 0.1) {
        return edit(`remove("${key}")`, (doc) => removePath(doc, key));
    }
    // edits that refer to an index are skipped when replaying if the index no longer exists
    const array = (doc: Document) => {
        const value = doc.get(key);
        return isArray(value) ? value : null;
    };
    if (isArray(current)) {
        const index = Math.floor(random() * current.length);
        const value = pick<unknown>([1, 2, "x", { o: Math.floor(random() * 9) }, { o: 1, f: { x: 2 } }]);
        const number = Math.floor(random() * 9);
        const replacement = pick<unknown>([5, "s", { x: 1 }, [1, { o: 2 }]]);
        // changes through the proxy that only native arrays have
        if (random() < 0.15) {
            const length = Math.floor(random() * 40);
            const other = Math.floor(random() * current.length);
            const [description, run] = pick<[string, (proxy: AnyValue) => void]>([
                [`length = ${length}`, (proxy) => { proxy.length = length; }],
                [`fill(${JSON.stringify(value)}, ${index}, ${index + 2})`, (proxy) => proxy.fill(structuredClone(value), index, index + 2)],
                [`copyWithin(${index}, ${other})`, (proxy) => proxy.copyWithin(index, other)],
                [`delete [${index}]`, (proxy) => { delete proxy[index]; }],
                ["sort()", (proxy) => proxy.sort()]
            ]);
            return edit(`get("${key}").getProxy().${description}`, (doc) => { const a = array(doc); if (a) run(a.getProxy()); });
        }
        if (r < 0.05) {
            const values = Array.from({ length: 10 }, (_, i) => (i % 2) ? i : { o: i });
            return edit(`get("${key}").push(...${JSON.stringify(values)})`,
                (doc) => array(doc)?.push(...structuredClone(values)));
        } else if (r < 0.3) {
            return edit(`get("${key}").push(${JSON.stringify(value)})`,
                (doc) => array(doc)?.push(structuredClone(value)));
        } else if ((r < 0.5) && current.length) {
            return edit(`get("${key}").splice(${index}, 1)`,
                (doc) => { if (index < (array(doc)?.length ?? 0)) array(doc).splice(index, 1); });
        } else if ((r < 0.7) && current.length) {
            return edit(`set("${key}/${index}", ${number})`,
                (doc) => { if (index < (array(doc)?.length ?? 0)) doc.set(`${key}/${index}`, number); });
        } else if (r < 0.8) {
            return edit(`set("${key}", [])`, (doc) => doc.set(key, []));
        } else {
            return edit(`set("${key}", ${JSON.stringify(replacement)})`,
                (doc) => doc.set(key, structuredClone(replacement)));
        }
    } else if (current && (typeof current.get === "function")) {
        // the map gets many keys, the other objects a few
        const property = key.startsWith("/m") ? "k" + Math.floor(random() * 15) : pick(["x", "y"]);
        const number = Math.floor(random() * 9);
        const nested = pick<unknown>([{ x: number }, { x: 1, y: { z: number } }, [number, { o: 1 }]]);
        const replacement = pick<unknown>([[1, 2], [{ o: 1 }, 3], 7]);
        // edits on the object are skipped when replaying if it is no longer an object
        const object = (doc: Document) => {
            const value = doc.get(key);
            return (value && (typeof value.get === "function") && !isArray(value)) ? value : null;
        };
        if (r < 0.4) {
            return edit(`set("${key}/${property}", ${number})`,
                (doc) => { if (object(doc)) doc.set(`${key}/${property}`, number); });
        } else if (r < 0.55) {
            return edit(`set("${key}/${property}", ${JSON.stringify(nested)})`,
                (doc) => { if (object(doc)) doc.set(`${key}/${property}`, structuredClone(nested)); });
        } else if (r < 0.75) {
            return edit(`get("${key}").remove("${property}")`, (doc) => object(doc)?.remove(property));
        } else {
            return edit(`set("${key}", ${JSON.stringify(replacement)})`,
                (doc) => doc.set(key, structuredClone(replacement)));
        }
    } else {
        const value = pick<unknown>([1, "s", { x: 1 }, [1, 2], [{ o: 1 }, "p"], []]);
        return edit(`set("${key}", ${JSON.stringify(value)})`, (doc) => doc.set(key, structuredClone(value)));
    }
}

/** Generate and run the steps of a random run (it ends early at a step that crashes) */
function generateRun(steps: number): Step[] {
    idSeed = runSeed;
    const clients = createClients();
    const result: Step[] = [];
    const add = (step: Step) => { result.push(step); step.run(clients); };
    try {
        for (let i = 0; i < steps; i++) {
            if (args.mode === "serial") {
                const client = Math.floor(random() * 3);
                add(randomEdit(clients, client));
                for (let other = 0; other < 3; other++) if (other !== client) add(syncStep(client, other));
                for (let other = 0; other < 3; other++) if (other !== client) add(syncStep(other, client));
            } else if (random() < 0.5) {
                add(randomEdit(clients, Math.floor(random() * 3)));
            } else {
                const from = Math.floor(random() * 3);
                add(syncStep(from, (from + 1 + Math.floor(random() * 2)) % 3));
            }
        }
    } catch {
        // the run crashed, replaying it reports the error
    }
    return result;
}

/**
 * Check that every object is in one place in the document,
 * and that looking up objects by id finds every object in the document, and no others
 * @param client
 * @param seen The ids of all objects seen before (also those that were removed since)
 */
function checkIndex(client: Document, seen: Set<string>): void {
    const present = new Map<string, unknown>();
    const walk = (value: unknown): void => {
        if (!value || (typeof value !== "object")) return;
        const state = (value as { _s: { id: string } })._s;
        if (present.has(state.id)) throw new Error(`${state.id} is in two places on ${client.getClientID()}`);
        present.set(state.id, value);
        for (const [key, child] of Object.entries(value)) if (key !== "_s") walk(child);
    };
    walk(client.getInternalData());
    for (const id of present.keys()) seen.add(id);
    for (const id of seen) {
        const found = client.getByID(id)?.getInternalData() ?? null;
        if (found !== (present.get(id) ?? null)) throw new Error(`getByID(${id}) on ${client.getClientID()} is out of date`);
    }
}

/**
 * Check that the published tree of a client (with a stream open) is its data
 */
function checkPublished(client: Document): void {
    if (canonical(client.getSnapshot().data) !== canonical(client.getData("", { ids: true }))) {
        throw new Error(`the published tree of ${client.getClientID()} is out of date`);
    }
}

/**
 * Replay steps and synchronize all clients
 * @return null if they have the same data, otherwise their data or the error that occurred
 */
function diverges(steps: Step[]): string[] | null {
    startClock();
    idSeed = runSeed;
    try {
        const clients = createClients();
        // streams that aren't read: only their published tree is checked
        const streams = new AbortController();
        for (const client of clients) client.stream({ signal: streams.signal });
        const seen = new Set<string>();
        for (const step of steps) {
            step.run(clients);
            for (const client of clients) {
                checkIndex(client, seen);
                checkPublished(client);
            }
        }
        for (let round = 0; round < 4; round++) {
            for (let from = 0; from < 3; from++) {
                for (let to = 0; to < 3; to++) if (from !== to) syncStep(from, to).run(clients);
            }
        }
        for (const client of clients) checkPublished(client);
        streams.abort();
        const data = clients.map((client) => canonical(client.getData()));
        if ((data[0] !== data[1]) || (data[1] !== data[2])) return data;
        // a full snapshot must restore to the same data
        const restored = clients.map((client) => canonical(minisync.restore(json(client.getChanges())).getData()));
        if (restored.some((r, i) => r !== data[i])) {
            return [`same data: ${data[0]}`, ...restored.map((r, i) => `restored c${i}: ${r}`)];
        }
        return null;
    } catch (e) {
        return [`crashed: ${(e as Error).message}`];
    }
}

/** How a run fails: "diverged", "crashed", or null if it doesn't fail */
function failure(steps: Step[]): string | null {
    const result = diverges(steps);
    return result && (result[0].startsWith("crashed") ? "crashed" : "diverged");
}

/** Remove steps while the run still fails in the same way */
function minimize(steps: Step[]): Step[] {
    const kind = failure(steps);
    for (let size = Math.ceil(steps.length / 2); size >= 1; size = Math.floor(size / 2)) {
        for (let i = 0; i + size <= steps.length;) {
            const candidate = [...steps.slice(0, i), ...steps.slice(i + size)];
            if (failure(candidate) === kind) steps = candidate; else i += size;
        }
    }
    return steps;
}

const runs = Number(args.runs);
let diverged = 0;
let crashed = 0;
let firstFailed: Step[] | null = null;
let firstFailedSeed = 0;
for (let run = 0; run < runs; run++) {
    seed = runSeed = Number(args.seed) * 100003 + run;
    startClock();
    const steps = generateRun(Number(args.steps));
    const result = diverges(steps);
    if (result) {
        if (result[0].startsWith("crashed")) crashed++; else diverged++;
        if (!firstFailed) {
            firstFailed = steps;
            firstFailedSeed = runSeed;
        }
    }
}
console.log(`${runs} runs (${args.mode} edits, clock ${args.clock}, skew up to ${args.skew}s): ` +
    `${diverged} diverged, ${crashed} crashed`);
if (firstFailed) {
    runSeed = firstFailedSeed;
    const steps = minimize(firstFailed);
    console.log(`\nshortest failing steps of the first failing run (clock skew of c0, c1, c2: ${skew.map((s) => s / 1000 + "s").join(", ")}):`);
    for (const step of steps) console.log("  " + step.description);
    console.log("result after synchronizing:");
    for (const data of diverges(steps) ?? []) console.log("  " + data);
    process.exitCode = 1;
}
