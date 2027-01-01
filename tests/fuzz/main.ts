/**
 * Randomized convergence test: three clients make random edits and exchange changes, and now and then one of them
 * is replaced by a new client joining from a snapshot, then they synchronize without further edits until all of them
 * should have the same data.
 *
 * usage: npm run fuzz -- [--runs 1000] [--seed 1] [--steps 40] [--mode serial|concurrent] [--clock tick|same] [--moves 0.2]
 *                         [--joins 0.03] [--crossing 0] [--skew 90] [--tabs 0|2] [--run N] [--print]
 *
 * --mode serial      every edit is synchronized to all clients before the next edit
 * --mode concurrent  edits and synchronizations happen in random order (concurrent edits)
 * --clock tick       every step happens a second later (timestamps have a resolution of one second)
 * --clock same       everything happens in the same second
 * --moves            the share of edits that move an object or array (to another place, or in the same array or object)
 * --joins            the chance per peer step (in serial mode: per round of an edit and its syncs) that a client is
 *                    replaced by a new client, created from a full snapshot of its own (it rejoins) or of another
 *                    client (a new device joins, and the unsynced edits of the replaced client are lost). With tabs,
 *                    A (the authority) isn't replaced. Drawn from its own generator: --joins 0 replays the seeds of
 *                    before the joins
 * --crossing         the chance per peer step (in concurrent mode) that two clients both generate changes before
 *                    either applies them (crossing messages). At the end of a run A and B must also converge through
 *                    crossing messages only, before all clients sync one by one (which hides clients that keep swapping
 *                    their values). Drawn from its own generator: --crossing 0 replays the seeds of before it
 * --skew             the most seconds the clock of a client is ahead or behind (0: all clocks are the same).
 *                    In two of three runs, c1 and c2 get a random skew (c0 none), so every run count also covers skew.
 * --tabs 2           (the default) c0 is an authority with two mirrored tabs, and A and B have observers (tabs.ts).
 *                    Tab steps are added on top of the peer steps, which keep their count: in concurrent mode after
 *                    any step, in serial mode after an edit of c0 (before it is synchronized). Network steps (delivering,
 *                    and the faults: dropped connections, lost sends and replies, saves and restarts of the authority,
 *                    tabs closing) are added after any step, so steps don't end at a quiescent point
 * --tabs 0           no tabs and no observers: the runs of before the tabs, so old seeds replay
 * --run N            only run N of the seed's runs (0 is the first), as it is in a longer series: to replay a failing
 *                    run of the gate on its own, with the same options (the summary of a failure names it)
 * --print            print every run: its seed, its steps and its data after synchronizing (to compare two versions
 *                    of the fuzzer: the same seeds must give the same output)
 *
 * Every client with a stream open (all of them with --tabs 0; A and B with tabs, C keeps none) must have its data as
 * its published tree (what its streams were sent) after every step, so the changes the Document tracks for streams
 * are checked against every merge. With tabs, the tabs' and observers' invariants are checked after every step too.
 *
 * The first diverging run is minimized to the shortest list of steps that still diverges (removing network steps
 * first, then tab steps, then any step), and printed with the layer that diverged first: an observer (the recorder), a tab (the mirror or
 * the transport), or the peers (merging). Exits with an error code if any run diverged.
 *
 * This module has the CLI, the clock, the random generator, the runner, the minimizer and the checks.
 * The peer actions (edits and syncs) are in peers.ts, the tabs and their invariants in tabs.ts. The library is loaded
 * below, once Date is patched: no fuzz module imports it statically, except tabs.ts, which is itself loaded then.
 *
 * The runner is async: after every step it awaits a macrotask, so the Documents' flush and their stream deliveries
 * have run before the next step is drawn or checked. A run is generated and checked in one pass; a failing run is
 * replayed (by diverges) for its report and the minimizer, and the replay waits the same way, or it could see
 * another state than the run it replays; steps that wait for the network (the network steps) return a promise,
 * which is awaited too.
 */
import { parseArgs } from "node:util";
import type { Document } from "../../src/document.ts";
import { setClientID, sameJSON } from "../support/test-utils.ts";
import { peerActions, type Step } from "./peers.ts";

const { values: args } = parseArgs({
    options: {
        runs: { type: "string", default: "1000" },
        seed: { type: "string", default: "1" },
        steps: { type: "string", default: "40" },
        mode: { type: "string", default: "concurrent" },
        clock: { type: "string", default: "tick" },
        moves: { type: "string", default: "0.2" },
        joins: { type: "string", default: "0.03" },
        crossing: { type: "string", default: "0" },
        skew: { type: "string", default: "90" },
        tabs: { type: "string", default: "2" },
        run: { type: "string" },
        print: { type: "boolean", default: false }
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

const minisync = await import("../../src/minisync.ts");
const { SyncableArray } = await import("../../src/syncable.ts");
const { TabWorld, LayerError, tabActions, emptyStats } = await import("./tabs.ts");
type TabWorld = InstanceType<typeof TabWorld>;
// everything is logged, to a listener that keeps nothing: logging must not change anything, nor break a run
minisync.getLogger().level = "debug";
minisync.getLogger().addEventListener("log", (event) => event.preventDefault());
if (!["0", "2"].includes(args.tabs)) throw new Error("--tabs is 0 or 2");
const withTabs = args.tabs === "2";

let seed = 0;
// the seed of the current run, also used for the object ids
let runSeed = 0;
const random = () => ((seed = lcg(seed)) / 2147483648);
// the tab steps draw from their own generator, so they don't shift the draws of the peer steps
let tabSeed = 0;
const tabRandom = () => ((tabSeed = lcg(tabSeed)) / 2147483648);
// and so do the joins: without joins (--joins 0) a run is the same as before they existed
let joinSeed = 0;
const joinRandom = () => ((joinSeed = lcg(joinSeed)) / 2147483648);
// and the crossing steps: without them (--crossing 0) a run is the same as before they existed
let crossingSeed = 0;
const crossingRandom = () => ((crossingSeed = lcg(crossingSeed)) / 2147483648);
const json = (o: unknown) => JSON.parse(JSON.stringify(o));
// stringify with sorted keys, so key order doesn't count as a difference.
// Kept for the end-of-run comparison and the --print output; the per-step checks use sameJSON (cheaper)
const canonical = (v: unknown) => JSON.stringify(v, (_key, x) => (x && (typeof x === "object") && !Array.isArray(x))
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);
/**
 * Run a step, then let its async work run: the Documents' flush (a microtask), and what it enqueues on streams.
 * With tabs, what goes over the network waits for a network step, and the authority saves after every peer exchange
 * of A, a client joining from A's snapshot included (so a restart only loses what no peer has seen: see "Restarting
 * from a save" in docs/design.md), and B's
 * observer follows a client that replaced B.
 */
const runStep = async (step: Step, clients: Document[], tabs: TabWorld|null) => {
    await step.run(clients, tabs);
    if (tabs && step.join) tabs.rejoin(clients, step.join.client);
    // A's full changes given to a joining client are an exchange with a peer too
    if (tabs && ((step.sync && ((step.sync.from === 0) || (step.sync.to === 0))) || (step.join?.from === 0))) tabs.save();
    await new Promise<void>((resolve) => setImmediate(resolve));
};

const { randomEdit, syncStep, joinStep, crossingStep } = peerActions({
    random,
    tick,
    moves: Number(args.moves),
    isArray: (value) => value instanceof SyncableArray,
    create: (changes, clientID) => {
        const client = minisync.create(changes);
        setClientID(client, clientID);
        return client;
    },
});
const joins = Number(args.joins);
// in serial mode there are no concurrent edits, so nothing to cross
const crossing = (args.mode === "concurrent") ? Number(args.crossing) : 0;
const { tabStep, networkStep } = tabActions({ random: tabRandom, tick, isArray: (value) => value instanceof SyncableArray });

/** The tabs and observers of a run, on its clients (null without --tabs), once they have their first snapshot */
const createTabs = async (clients: Document[]): Promise<TabWorld|null> => {
    if (!withTabs) return null;
    const tabs = new TabWorld(clients, runSeed);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await tabs.settle();
    return tabs;
};

// the tabs run the library's async code (the Mirror reading its transport): an error nothing handles there is a
// failure, not something to lose
process.on("unhandledRejection", (e) => {
    console.error(`unhandled rejection (a bug in the library or the fuzzer):\n${(e instanceof Error) ? e.stack : String(e)}`);
    process.exit(1);
});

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

/** One in this many skips of a client's checks is verified against its data at the last check */
const SKIP_SAMPLE = 16;

/**
 * The checks of a run, shared by the single pass and the replays, so they check the same way: the streams (without
 * tabs, on every client; with tabs, A and B are streamed by their observers and A by the tabs, and C keeps none),
 * and after every step the index and the published tree of every client, and the tabs' invariants. A client whose
 * document and version are as they were at its last check is skipped: every change bumps the document version, so
 * its data, index and published tree can't have changed since they were checked. One in SKIP_SAMPLE skips is
 * verified against the data kept from its last check, so a change that didn't bump the version fails the run (the
 * invariant itself is pinned by the "bumps the version" tests in document.spec.ts).
 */
function stepChecker(clients: Document[], tabs: TabWorld|null) {
    const streams = new AbortController();
    if (!tabs) for (const client of clients) client.stream({ signal: streams.signal });
    const isStreamed = (at: number) => !tabs || (at < 2);
    const seen = new Set<string>();
    const lastChecked: { doc: Document; version: string; data?: unknown }[] = [];
    let skipped = 0;
    /** The checks after a step; a client that joined gets its stream first, from the caller */
    const check = () => {
        const due: number[] = [];
        for (let at = 0; at < clients.length; at++) {
            const client = clients[at];
            const version = client.getDocVersion();
            const last = lastChecked[at];
            if (last && (last.doc === client) && (last.version === version)) {
                if ((last.data !== undefined) && (++skipped % SKIP_SAMPLE === 0)
                    && !sameJSON(last.data, client.getData("", { ids: true }))) {
                    throw new Error(`${client.getClientID()} changed its data without bumping its version`);
                }
                continue;
            }
            due.push(at);
            lastChecked[at] = { doc: client, version };
        }
        for (const at of due) checkIndex(clients[at], seen);
        for (const at of due) {
            const client = clients[at];
            // the data at this check, kept to verify later skips against (checkPublished returns what it compared)
            lastChecked[at].data = isStreamed(at) ? checkPublished(client) : client.getData("", { ids: true });
        }
        tabs?.check(clients);
    };
    return { streams, isStreamed, check };
}

/**
 * Generate and run the steps of a random run, with the checks after every step and the end phase, so a run that
 * passes is executed once, not generated and then replayed. The checks draw no randomness, so the steps drawn are
 * the same as without them; a failing run is replayed by diverges, for its report and the minimizer.
 * @return the steps, and null if the run converged, otherwise what diverged
 */
async function generateAndCheck(steps: number): Promise<{ steps: Step[]; result: string[] | null }> {
    idSeed = runSeed;
    tabSeed = lcg(runSeed ^ 0x7ab5);
    joinSeed = lcg(runSeed ^ 0x101e);
    crossingSeed = lcg(runSeed ^ 0xc255);
    const clients = createClients();
    const tabs = await createTabs(clients);
    const checker = stepChecker(clients, tabs);
    const result: Step[] = [];
    let failure: string[] | null = null;
    const add = async (step: Step) => {
        result.push(step);
        try {
            await runStep(step, clients, tabs);
            if (!tabs && step.join) clients[step.join.client].stream({ signal: checker.streams.signal });
            checker.check();
        } catch (e) {
            failure = (e instanceof LayerError) ? [`diverged in ${e.layer}: ${e.message}`]
                : [`crashed: ${(e as Error).message}`];
            throw e;
        }
    };
    // with tabs, a network step after a step, more often than not
    const maybeNetwork = async () => {
        if (tabs && (tabRandom() < 0.6)) await add(networkStep());
    };
    // with tabs, a tab step after a step (in concurrent mode), half of the time
    const maybeTabs = async () => {
        if (tabs && (tabRandom() < 0.5)) await add(tabStep());
        await maybeNetwork();
    };
    // now and then a client is replaced by a new one, joining from a snapshot (with tabs, not A). Its id is new, and
    // fixed by the step's place in the run, so a replay (also a minimized one) resolves conflicts the same way
    const maybeJoin = async () => {
        if ((joins <= 0) || (joinRandom() >= joins)) return;
        const client = tabs ? 1 + Math.floor(joinRandom() * 2) : Math.floor(joinRandom() * 3);
        const from = Math.floor(joinRandom() * 3);
        await add(joinStep(client, from, `c${client}j${result.length}`));
        await maybeNetwork();
    };
    try {
        for (let i = 0; i < steps; i++) {
            await maybeJoin();
            if (args.mode === "serial") {
                const client = Math.floor(random() * 3);
                await add(randomEdit(clients, client));
                // the tabs edit A along with its edit, before it is synchronized
                if (tabs && (client === 0)) await add(tabStep());
                await maybeNetwork();
                for (let other = 0; other < 3; other++) if (other !== client) await add(syncStep(client, other));
                await maybeNetwork();
                for (let other = 0; other < 3; other++) if (other !== client) await add(syncStep(other, client));
                await maybeNetwork();
            } else if (random() < 0.5) {
                await add(randomEdit(clients, Math.floor(random() * 3)));
                await maybeTabs();
            } else if ((crossing > 0) && (crossingRandom() < crossing)) {
                // two clients both generate changes before either applies them
                const first = Math.floor(crossingRandom() * 3);
                const second = (first + 1 + Math.floor(crossingRandom() * 2)) % 3;
                await add(crossingStep(first, second));
                await maybeTabs();
            } else {
                const from = Math.floor(random() * 3);
                await add(syncStep(from, (from + 1 + Math.floor(random() * 2)) % 3));
                await maybeTabs();
            }
        }
    } catch (e) {
        // a step or check failed (recorded in failure by add), or drawing a step crashed: both fail the run
        if (!failure) {
            failure = (e instanceof LayerError) ? [`diverged in ${e.layer}: ${e.message}`]
                : [`crashed: ${(e as Error).message}`];
        }
    }
    if (!failure) failure = await finishRun(clients, tabs, checker);
    tabs?.close();
    if (tabs) addStats(tabs.stats);
    return { steps: result, result: failure };
}

/**
 * The end of a run: the network delivers everything, then the peers sync (through crossing messages only first,
 * when --crossing is on), and it is checked that they converged, that the published trees are their data, and that
 * a full snapshot restores to the same data.
 * @return null if they have the same data, otherwise their data or the error that occurred
 */
async function finishRun(clients: Document[], tabs: TabWorld|null,
    checker: ReturnType<typeof stepChecker>): Promise<string[] | null> {
    try {
        // the network delivers everything, then the peers sync (and the network delivers what each sync sends)
        await tabs?.settle();
        tabs?.check(clients);
        if (crossing > 0) {
            for (let round = 0; round < 6; round++) {
                await runStep(crossingStep(0, 1), clients, tabs);
                await tabs?.settle();
                tabs?.check(clients);
            }
            const [a, b] = clients.map((client) => canonical(client.getData()));
            if (a !== b) return [`c0 after crossing messages: ${a}`, `c1 after crossing messages: ${b}`];
        }
        for (let round = 0; round < 4; round++) {
            for (let from = 0; from < 3; from++) {
                for (let to = 0; to < 3; to++) {
                    if (from === to) continue;
                    await runStep(syncStep(from, to), clients, tabs);
                    await tabs?.settle();
                    tabs?.check(clients);
                }
            }
        }
        for (let at = 0; at < clients.length; at++) if (checker.isStreamed(at)) checkPublished(clients[at]);
        tabs?.checkEnd(clients);
        checker.streams.abort();
        const data = clients.map((client) => canonical(client.getData()));
        if ((data[0] !== data[1]) || (data[1] !== data[2])) return data;
        lastData = data[0];
        // a full snapshot must restore to the same data
        const restored = clients.map((client) => canonical(minisync.restore(json(client.getChanges())).getData()));
        if (restored.some((r, i) => r !== data[i])) {
            return [`same data: ${data[0]}`, ...restored.map((r, i) => `restored c${i}: ${r}`)];
        }
        return null;
    } catch (e) {
        if (e instanceof LayerError) return [`diverged in ${e.layer}: ${e.message}`];
        return [`crashed: ${(e as Error).message}`];
    }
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
 * @returns the data it compared, for the caller to keep
 */
function checkPublished(client: Document): unknown {
    const snapshot = client.getSnapshot().data;
    const data = client.getData("", { ids: true });
    if (!sameJSON(snapshot, data)) {
        throw new Error(`the published tree of ${client.getClientID()} is out of date`);
    }
    return data;
}

/** The data of the last run that converged */
let lastData = "";
/** What the tabs did in the runs (not in the minimizer's replays) */
const tabStats = emptyStats();

/**
 * Replay steps and synchronize all clients: for a failing run's report and the minimizer (a run that passed in the
 * single pass is not replayed)
 * @return null if they have the same data, otherwise their data or the error that occurred
 */
async function diverges(steps: Step[]): Promise<string[] | null> {
    startClock();
    idSeed = runSeed;
    let tabs: TabWorld|null = null;
    try {
        const clients = createClients();
        tabs = await createTabs(clients);
        // streams that aren't read: only their published tree is checked. With tabs, A and B are streamed by their
        // observers (and A by the tabs), and C keeps none
        // (a client that joins gets a stream too, and B's observer follows it)
        const checker = stepChecker(clients, tabs);
        tabs?.check(clients);
        for (const step of steps) {
            await runStep(step, clients, tabs);
            if (!tabs && step.join) clients[step.join.client].stream({ signal: checker.streams.signal });
            checker.check();
        }
        return await finishRun(clients, tabs, checker);
    } catch (e) {
        if (e instanceof LayerError) return [`diverged in ${e.layer}: ${e.message}`];
        return [`crashed: ${(e as Error).message}`];
    } finally {
        tabs?.close();
    }
}

function addStats(stats: typeof tabStats): void {
    tabStats.edits += stats.edits;
    tabStats.skipped += stats.skipped;
    tabStats.dropped += stats.dropped;
    for (const [reason, count] of Object.entries(stats.refreshes)) {
        tabStats.refreshes[reason] = (tabStats.refreshes[reason] ?? 0) + count;
    }
    for (const [kind, count] of Object.entries(stats.network)) {
        tabStats.network[kind] = (tabStats.network[kind] ?? 0) + count;
    }
}

/** The layer a failed run diverged in first: an observer, a tab, or the peers (or null if it didn't diverge) */
const layerOf = (result: string[] | null): string | null => result && (result[0].startsWith("crashed") ? null
    : (/^diverged in (\w+):/.exec(result[0])?.[1] ?? "peers"));

/** How a run fails: "diverged" in a layer, "crashed", or null if it doesn't fail */
async function failure(steps: Step[]): Promise<string | null> {
    const result = await diverges(steps);
    return result && (result[0].startsWith("crashed") ? "crashed" : `diverged in ${layerOf(result)}`);
}

/** Remove steps (only those that are removable) while the run still fails in the same way */
async function shrink(steps: Step[], kind: string | null, removable: (step: Step) => boolean): Promise<Step[]> {
    let positions = steps.flatMap((step, i) => removable(step) ? [i] : []);
    for (let size = Math.ceil(positions.length / 2); size >= 1; size = Math.floor(size / 2)) {
        for (let i = 0; i + size <= positions.length;) {
            const removed = new Set(positions.slice(i, i + size));
            const candidate = steps.filter((_, at) => !removed.has(at));
            if (await failure(candidate) === kind) {
                steps = candidate;
                positions = steps.flatMap((step, at) => removable(step) ? [at] : []);
            } else {
                i += size;
            }
        }
    }
    return steps;
}

/** Replace steps with smaller variants of them (a tab step without one of its actions) while the run still fails */
async function shrinkSteps(steps: Step[], kind: string | null): Promise<Step[]> {
    for (let i = 0; i < steps.length; i++) {
        for (let smaller = true; smaller;) {
            smaller = false;
            for (const variant of steps[i].variants?.() ?? []) {
                const candidate = [...steps.slice(0, i), variant, ...steps.slice(i + 1)];
                if (await failure(candidate) === kind) {
                    steps = candidate;
                    smaller = true;
                    break;
                }
            }
        }
    }
    return steps;
}

/**
 * Remove steps while the run still fails in the same way: network steps first, then tab steps, then the actions in
 * those, then any step
 */
async function minimize(steps: Step[]): Promise<Step[]> {
    const kind = await failure(steps);
    if (withTabs) {
        steps = await shrink(steps, kind, (step) => step.layer === "network");
        steps = await shrink(steps, kind, (step) => step.layer === "tab");
        steps = await shrinkSteps(steps, kind);
    }
    return shrink(steps, kind, () => true);
}

// with --run, only that run of the series (it has the same seed as in the series)
const first = (args.run === undefined) ? 0 : Number(args.run);
if (!Number.isInteger(first) || (first < 0)) throw new Error("--run is a run number: 0 or more");
const runs = (args.run === undefined) ? Number(args.runs) : 1;
let diverged = 0;
let crashed = 0;
let firstFailed: Step[] | null = null;
let firstFailedSeed = 0;
let firstFailedRun = 0;
let firstFailedResult: string[] | null = null;
for (let run = first; run < first + runs; run++) {
    seed = runSeed = Number(args.seed) * 100003 + run;
    startClock();
    const { steps, result } = await generateAndCheck(Number(args.steps));
    if (args.print) {
        console.log(`run ${runSeed}`);
        for (const step of steps) console.log("  " + step.description);
        for (const line of result ?? [lastData]) console.log("  = " + line);
    }
    if (result) {
        if (result[0].startsWith("crashed")) crashed++; else diverged++;
        if (!firstFailed) {
            firstFailed = steps;
            firstFailedSeed = runSeed;
            firstFailedRun = run;
            firstFailedResult = result;
        }
    }
}
console.log(`${runs} runs (${args.mode} edits, clock ${args.clock}, skew up to ${args.skew}s, joins ${joins}` +
    `${withTabs ? ", 2 tabs" : ""}): ${diverged} diverged, ${crashed} crashed`);
if (withTabs) {
    const reasons = Object.entries(tabStats.refreshes).map(([reason, count]) => `${reason} ${count}`).join(", ");
    console.log(`tabs: ${tabStats.edits} edits (${tabStats.skipped} skipped), refreshes: ${reasons || "none"}, ` +
        `${tabStats.dropped} batches dropped`);
    const network = Object.entries(tabStats.network).map(([kind, count]) => `${kind} ${count}`).join(", ");
    console.log(`network steps: ${network || "none"}`);
}
if (firstFailed) {
    console.log(`\nthe first failing run is run ${firstFailedRun}: replay it alone with --seed ${args.seed} ` +
        `--run ${firstFailedRun} (and the same other options)`);
    runSeed = firstFailedSeed;
    const replayed = await diverges(firstFailed);
    const skews = skew.map((s) => s / 1000 + "s").join(", ");
    if (!replayed) {
        // the failure didn't reproduce in a replay: it can depend on the run's object ids, which a replay
        // makes at a later time. Report the steps and the error as they happened, without minimizing
        console.log(`\nthe failure didn't reproduce in a replay; the steps and the error as they happened ` +
            `(clock skew of c0, c1, c2: ${skews}):`);
        for (const step of firstFailed) console.log("  " + step.description);
        for (const line of firstFailedResult ?? []) console.log("  " + line);
    } else {
        const steps = await minimize(firstFailed);
        console.log(`\nshortest failing steps of the first failing run (clock skew of c0, c1, c2: ${skews}):`);
        for (const step of steps) console.log("  " + step.description);
        const result = await diverges(steps);
        if (withTabs && layerOf(result)) console.log(`diverged first in: ${layerOf(result)}`);
        console.log("result after synchronizing:");
        for (const data of result ?? []) console.log("  " + data);
    }
    process.exitCode = 1;
}
