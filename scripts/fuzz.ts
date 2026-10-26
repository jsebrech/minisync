/**
 * Randomized convergence test: three clients make random edits and exchange changes,
 * then synchronize without further edits until all of them should have the same data.
 *
 * usage: npm run fuzz -- [--runs 1000] [--seed 1] [--steps 40] [--mode serial|concurrent] [--clock tick|same]
 *
 * --mode serial      every edit is synchronized to all clients before the next edit
 * --mode concurrent  edits and synchronizations happen in random order (concurrent edits)
 * --clock tick       every step happens a second later (timestamps have a resolution of one second)
 * --clock same       everything happens in the same second
 *
 * The first diverging run is minimized to the shortest list of steps that still diverges, and printed.
 * Exits with an error code if any run diverged.
 */
import { parseArgs } from "node:util";
import type { Document } from "../src/document.ts";
import { setClientID } from "../src/test-utils.ts";

const { values: args } = parseArgs({
    options: {
        runs: { type: "string", default: "1000" },
        seed: { type: "string", default: "1" },
        steps: { type: "string", default: "40" },
        mode: { type: "string", default: "concurrent" },
        clock: { type: "string", default: "tick" }
    }
});

// fake clock, installed before loading minisync
let now = Date.UTC(2026, 0, 1);
const RealDate = Date;
globalThis.Date = class extends RealDate {
    constructor(...dateArgs: unknown[]) {
        if (dateArgs.length) super(...(dateArgs as [number])); else super(now);
    }
    public static now() { return now; }
} as DateConstructor;
const tick = () => { if (args.clock === "tick") now += 1000; };
// start the clock of a run or a replay of it
// (with the same clock, each one starts a second later, because there are only 2^15 object ids per second)
let start = now;
const startClock = () => {
    now = start;
    if (args.clock === "same") start += 1000;
};

// deterministic object ids, so replaying a run gives the same ids
let idSeed = 0;
Object.defineProperty(globalThis.crypto, "getRandomValues", {
    value: <T extends ArrayBufferView | null>(array: T): T => {
        const values = array as unknown as Uint32Array;
        for (let i = 0; i < values.length; i++) {
            idSeed = (idSeed * 1103515245 + 12345) % 2147483648;
            values[i] = idSeed;
        }
        return array;
    }
});

const minisync = await import("../src/minisync.ts");
minisync.defaultLogger().level = "none";

/** A step in a run: an edit on one client, or a synchronization from one client to another */
interface Step {
    description: string;
    run: (clients: Document[]) => void;
}

let seed = 0;
// the seed of the current run, also used for the object ids
let runSeed = 0;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)];
const json = (o: unknown) => JSON.parse(JSON.stringify(o));
// stringify with sorted keys, so key order doesn't count as a difference
const canonical = (v: unknown) => JSON.stringify(v, (_key, x) => (x && (typeof x === "object") && !Array.isArray(x))
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);

function createClients(): Document[] {
    const c0 = minisync.from({ a: [1, { o: 0 }], b: { x: 0 }, c: 1 });
    // fixed client ids, so conflicts are resolved the same way when replaying a run
    setClientID(c0, "c0");
    const clients = [c0, minisync.from(json(c0.getChanges())), minisync.from(json(c0.getChanges()))];
    setClientID(clients[1], "c1");
    setClientID(clients[2], "c2");
    return clients;
}

function syncStep(from: number, to: number): Step {
    return {
        description: `sync c${from} -> c${to}`,
        run: (clients) => {
            tick();
            clients[to].applyChanges(json(clients[from].getChangesForClient(clients[to].getClientID())));
        }
    };
}

/** Make a random edit step, based on the current data of the client */
function randomEdit(clients: Document[], client: number): Step {
    const key = pick(["a", "b", "c"]);
    const current = clients[client].get(key);
    const r = random();
    const edit = (description: string, run: (doc: Document) => void): Step => ({
        description: `c${client}.${description}`,
        run: (cs) => { tick(); run(cs[client]); }
    });
    // removing a value, object or array (afterwards it is set again with the edits below)
    if (current !== undefined && random() < 0.1) {
        return edit(`remove("${key}")`, (doc) => doc.remove(key));
    }
    // edits that refer to an index are skipped when replaying if the index no longer exists
    const array = (doc: Document) => {
        const value = doc.get(key);
        return (value && typeof value.length === "function") ? value : null;
    };
    if (current && (typeof current.length === "function")) {
        const index = Math.floor(random() * current.length());
        const value = pick<unknown>([1, 2, "x", { o: Math.floor(random() * 9) }]);
        const number = Math.floor(random() * 9);
        const replacement = pick<unknown>([5, "s", { x: 1 }, [1, { o: 2 }]]);
        if (r < 0.3) {
            return edit(`get("${key}").push(${JSON.stringify(value)})`,
                (doc) => array(doc)?.push(structuredClone(value)));
        } else if ((r < 0.5) && current.length()) {
            return edit(`get("${key}").splice(${index}, 1)`,
                (doc) => { if (index < (array(doc)?.length() ?? 0)) array(doc).splice(index, 1); });
        } else if ((r < 0.7) && current.length()) {
            return edit(`set("${key}[${index}]", ${number})`,
                (doc) => { if (index < (array(doc)?.length() ?? 0)) doc.set(`${key}[${index}]`, number); });
        } else if (r < 0.8) {
            return edit(`set("${key}", [])`, (doc) => doc.set(key, []));
        } else {
            return edit(`set("${key}", ${JSON.stringify(replacement)})`,
                (doc) => doc.set(key, structuredClone(replacement)));
        }
    } else if (current && (typeof current.get === "function")) {
        const property = pick(["x", "y"]);
        const number = Math.floor(random() * 9);
        const replacement = pick<unknown>([[1, 2], [{ o: 1 }, 3], 7]);
        // edits on the object are skipped when replaying if it is no longer an object
        const object = (doc: Document) => {
            const value = doc.get(key);
            return (value && (typeof value.get === "function") && (typeof value.length !== "function")) ? value : null;
        };
        if (r < 0.5) {
            return edit(`set("${key}.${property}", ${number})`,
                (doc) => { if (object(doc)) doc.set(`${key}.${property}`, number); });
        } else if (r < 0.7) {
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
 * Replay steps and synchronize all clients
 * @return null if they have the same data, otherwise their data or the error that occurred
 */
function diverges(steps: Step[]): string[] | null {
    startClock();
    idSeed = runSeed;
    try {
        const clients = createClients();
        for (const step of steps) step.run(clients);
        for (let round = 0; round < 4; round++) {
            for (let from = 0; from < 3; from++) {
                for (let to = 0; to < 3; to++) if (from !== to) syncStep(from, to).run(clients);
            }
        }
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
console.log(`${runs} runs (${args.mode} edits, clock ${args.clock}): ${diverged} diverged, ${crashed} crashed`);
if (firstFailed) {
    runSeed = firstFailedSeed;
    const steps = minimize(firstFailed);
    console.log("\nshortest failing steps of the first failing run:");
    for (const step of steps) console.log("  " + step.description);
    console.log("result after synchronizing:");
    for (const data of diverges(steps) ?? []) console.log("  " + data);
    process.exitCode = 1;
}
