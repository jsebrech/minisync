/**
 * The tabs of the fuzzer (--tabs 2): client A (c0) is an authority with two mirrored browser tabs, so tab edits, change
 * messages and peer merges interleave in every run. The network is unreliable, and the authority and the tabs come and
 * go: the network steps deliver what is due, hold messages back, drop connections and lose sends or replies, and the
 * authority saves and restarts, and tabs close and new ones open. Steps don't end at a quiescent point anymore.
 *
 * - TabWorld is what a run sets up: A's Document served through the reference authority (memory-transport.ts), one
 *   transport and Mirror per tab, and the observers: A and B each get a passive Mirror fed their stream directly, at
 *   once and in order. C keeps no stream, so merging without recording stays covered.
 * - tabActions makes the tab steps (edits by the tabs, plain ops built from the tab's own state, mirror.applyPatch,
 *   and edits made directly on A between them) and the network steps (the faults, and delivering).
 * - TabWorld.check holds the invariants. A failure is a LayerError, naming the layer that went wrong first.
 *
 * Unlike peers.ts this module imports the library: main.ts imports it dynamically, once Date is patched.
 */
import type { Document } from "../../src/document.ts";
import { createMirror, type Mirror, PatchError, type RefreshDetail } from "../../src/mirror.ts";
import type { PatchOp } from "../../src/json/patch.ts";
import type { StreamMessage } from "../../src/publisher.ts";
import type { AnyValue, Transport } from "../../src/types.ts";
import {
    type MemoryAuthority, memoryAuthority, MemoryNetwork, memoryTransport, type MemoryTransport,
} from "../support/memory-transport.ts";
import { applyToTree, sameData, sameJSON } from "../support/test-utils.ts";
import type { Step } from "./peers.ts";

/** The layer an invariant is about: an observer (the recorder), a tab (mirror or transport) */
export type Layer = "observer" | "tab";

/** An invariant that doesn't hold, and the layer it is about */
export class LayerError extends Error {
    readonly layer: Layer;
    constructor(layer: Layer, message: string) {
        super(message);
        this.layer = layer;
    }
}

/** The number of tabs open at once. A tab that closes is replaced by a new one, in the same slot */
export const TAB_COUNT = 2;
/** The most steps the network holds a message back */
const MAX_DELAY = 20;

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
// linear congruential generator of 31 bit numbers (as main.ts)
const lcg = (n: number) => ((Math.imul(n, 1103515245) + 12345) & 0x7fffffff);

/**
 * A transport that feeds a Document's stream to a Mirror directly, at once and in order (no network). It counts its
 * connects: an observer connects once, and once more per Document it follows after that (retarget: a restart of the
 * authority, a client that replaced B); any other connect means its chain broke.
 */
class DirectTransport implements Transport {
    readonly messages: ReadableStream<StreamMessage>;
    connects = 0;
    private doc: Document;
    private readonly tap: (message: StreamMessage) => void;
    private controller!: ReadableStreamDefaultController<StreamMessage>;
    private current: AbortController|null = null;

    constructor(doc: Document, tap: (message: StreamMessage) => void = () => {}) {
        this.doc = doc;
        this.tap = tap;
        this.messages = new ReadableStream({ start: (controller) => { this.controller = controller; } });
    }

    connect(): void {
        this.connects++;
        this.current?.abort();
        const connection = this.current = new AbortController();
        void this.forward(this.doc.stream({ signal: connection.signal }), connection);
    }

    /**
     * follow another Document (the authority's after it restarted, or a client that replaced B): a new stream, which
     * starts with a snapshot
     */
    retarget(doc: Document): void {
        this.doc = doc;
        this.connect();
    }

    send(): Promise<void> {
        return Promise.reject(new Error("an observer doesn't edit"));
    }

    close(): void {
        this.current?.abort();
        this.current = null;
        try {
            this.controller.close();
        } catch {
            // already closed
        }
    }

    private async forward(stream: ReadableStream<StreamMessage>, connection: AbortController): Promise<void> {
        for await (const message of stream) {
            if (connection !== this.current) return;
            this.tap(message);
            this.controller.enqueue(message);
        }
    }
}

/** A passive mirror of a Document, and what it saw */
interface Observer {
    name: string;
    doc: Document;
    transport: DirectTransport;
    mirror: Mirror;
    refreshes: RefreshDetail[];
    /**
     * the Documents it followed after the first (the authority's restarts for A, the clients that replaced B), and
     * how many of those followed lost changes (each one refresh, the others none): a restart that lost changes, or a
     * new client whose snapshot isn't the observer's state at its version
     */
    restarts: number;
    lossyRestarts: number;
}

/** What a tab's own stream (mirror.stream(), what its UI reads) adds up to */
interface View {
    data: unknown;
    version: string|null;
    error: string|null;
}

/** A tab: its mirror and transport, and what the checks keep of it */
interface Tab {
    /** its client id, which is also its mirror's source */
    id: string;
    mirror: Mirror;
    transport: MemoryTransport;
    view: View;
    /** its pending batches at the last look (see TabWorld.account) */
    pending: Set<string>;
}

/** What the tabs and the network did in a run (informative) */
export interface TabStats {
    edits: number;
    /** tab edits that didn't apply to the tab's own state when replayed (skipped) */
    skipped: number;
    refreshes: Record<string, number>;
    dropped: number;
    /** the network steps, per kind */
    network: Record<string, number>;
}

export const emptyStats = (): TabStats => ({ edits: 0, skipped: 0, refreshes: {}, dropped: 0, network: {} });

/** The authority, its tabs and the observers of a run */
export class TabWorld {
    readonly network: MemoryNetwork;
    readonly authority: MemoryAuthority;
    readonly stats = emptyStats();
    private readonly slots: Tab[];
    /** the tabs that closed (their mirrors are closed at the end) */
    private readonly gone: Tab[] = [];
    /** the closed tabs the authority hasn't pruned yet, and how many change messages A had sent when they closed */
    private unpruned: { id: string; after: number }[] = [];
    /** the change messages A sent in the run (in all its lives) */
    private changesA = 0;
    private tabCount = 0;
    private readonly observers: Observer[];
    /** A's data (with ids) at each version it published since it (re)started, built from its stream.
     *  The trees are copy-on-write, so a stored one stays valid */
    private stateAt = new Map<string, unknown>();
    private treeA: { version: string|null; data: unknown } = { version: null, data: undefined };
    /** what A's stream showed of the tabs' batches since it (re)started: their batch ids, the markers of the rows */
    private appliedBatches = new Set<string>();
    private addedMarkers = new Set<string>();
    /** the same at the last save, and A's version then */
    private saved = { version: "", batches: new Set<string>(), markers: new Set<string>() };
    /** the tabs' batches the authority applied, in any of its lives ("tab/batchId") */
    private readonly everApplied = new Set<string>();
    /** the state each batch was written against, for a batch made when its tab had nothing pending ("tab/batchId").
     *  A frozen node of the tab's mirror, so it stays valid */
    private readonly bases = new Map<string, unknown>();
    /** invariants broken between the checks: in A's stream as its messages pass, in the batches, in the refreshes */
    private readonly errors: LayerError[] = [];
    /** the next marker of a row added in this run */
    private markers = 0;
    /** the network's delays, drawn from their own generator */
    private delaySeed: number;

    constructor(clients: Document[], seed: number) {
        const [a, b] = clients;
        this.delaySeed = lcg(seed ^ 0xde1a);
        this.network = new MemoryNetwork({ seed });
        // half of what goes over the network arrives in the next step, the rest is held back up to MAX_DELAY steps
        this.network.delay = () => (this.delayRandom() < 0.5) ? 0 : 1 + Math.floor(this.delayRandom() * MAX_DELAY);
        this.authority = memoryAuthority(a, { liveClients: () => this.slots.map((tab) => tab.id) });
        this.saved.version = a.getDocVersion();
        this.slots = [];
        for (let i = 0; i < TAB_COUNT; i++) this.slots.push(this.openTab(i));
        this.observers = [
            this.observe("A", a, (message) => this.tapA(message)),
            this.observe("B", b),
        ];
        // a batch that arrives at the very state its tab wrote it against must apply: its tab applied it there
        const send = this.authority.send.bind(this.authority);
        this.authority.send = (client, batch) => {
            const key = `${client}/${batch.batchId}`;
            const base = this.bases.get(key);
            const atBase = (base !== undefined) && sameJSON(base, this.authority.doc.getData("", { ids: true }));
            const result = send(client, batch);
            result.then(() => this.everApplied.add(key), (e: unknown) => {
                // a plain error isn't a refusal: the client had no open stream (the authority restarted)
                if (atBase && (e instanceof PatchError)) {
                    this.errors.push(new LayerError("tab",
                        `${client}'s batch ${batch.batchId} was refused by the state it was written against: ${e.message}`));
                }
            });
            return result;
        };
    }

    /** The mirrors of the open tabs, by slot */
    get tabs(): Mirror[] {
        return this.slots.map((tab) => tab.mirror);
    }

    /** The client id of the tab in a slot */
    tabId(slot: number): string {
        return this.slots[slot].id;
    }

    /**
     * A tab's edit (mirror.applyPatch). A batch made when its tab had nothing pending is written against the tab's
     * visible state, which is remembered for the check in authority.send
     * @throws PatchError when the ops don't apply to the tab's state
     */
    edit(slot: number, ops: PatchOp[]): void {
        const tab = this.slots[slot];
        const { mirror } = tab;
        const base = mirror.state.pending ? null : mirror.getData();
        mirror.applyPatch(ops);
        const batchId = mirror.state.batchIds.at(-1);
        if ((base !== null) && (batchId !== undefined)) this.bases.set(`${tab.id}/${batchId}`, base);
        this.account(tab, 0);
    }

    /** a unique marker for a row added in this run */
    nextMarker(prefix: string): string {
        return prefix + (++this.markers);
    }

    // =================================================================================================================
    // The network steps
    // =================================================================================================================

    /** Let the network deliver for a number of steps (what is due in them arrives) */
    async deliver(steps: number): Promise<void> {
        await this.network.settle({ steps });
    }

    /**
     * Let the network deliver everything, to a quiescent point. Bounded, so a protocol bug that keeps the network busy
     * (a reconnect loop) fails the run instead of hanging it
     */
    async settle(): Promise<void> {
        await this.network.settle({ steps: 1000 });
        if (this.network.inFlight.length) this.errors.push(new LayerError("tab", "the network didn't settle in 1000 steps"));
    }

    /** A tab's connection drops: what it has in flight is lost, and it reconnects */
    drop(slot: number): void {
        this.slots[slot].transport.drop();
    }

    /** The network loses the first send or reply in flight of a tab (if there is one) */
    lose(slot: number, kind: "send" | "reply"): void {
        this.network.lose(this.slots[slot].id, kind);
    }

    save(): void {
        this.authority.save();
        this.saved = {
            version: this.authority.doc.getDocVersion(),
            batches: new Set(this.appliedBatches),
            markers: new Set(this.addedMarkers),
        };
    }

    /**
     * The authority restarts from its last save. The peers go on with the restored Document (clients[0]), which may
     * have lost changes they already received. A's observer follows it, and must not refresh when nothing was lost
     */
    restart(clients: Document[]): void {
        const lossless = this.authority.doc.getDocVersion() === this.saved.version;
        this.authority.restart();
        clients[0] = this.authority.doc;
        // A's history starts again at the save
        this.stateAt = new Map();
        this.treeA = { version: null, data: undefined };
        this.appliedBatches = new Set(this.saved.batches);
        this.addedMarkers = new Set(this.saved.markers);
        // A's observer follows the authority. It is always up to date, so it checks at every restart that lost nothing
        // that an up-to-date mirror doesn't refresh (the snapshot is of the state it has)
        const [observer] = this.observers;
        observer.restarts++;
        if (!lossless) observer.lossyRestarts++;
        observer.doc = this.authority.doc;
        observer.transport.retarget(this.authority.doc);
    }

    /**
     * A peer was replaced by a new client, created from a snapshot (a join step: only B and C are replaced, A is the
     * authority). B's observer follows the new Document, as A's follows a restart. Its mirror takes the new snapshot,
     * which refreshes it, unless it has that state at that version already (the versions of the new Document count
     * from 1 again)
     */
    rejoin(clients: Document[], client: number): void {
        if (client === 0) throw new Error("the authority isn't replaced by a join");
        if (client !== 1) return;
        const observer = this.observers[1];
        const doc = clients[1];
        const { confirmed, confirmedVersion } = observer.mirror.state;
        observer.restarts++;
        if ((confirmedVersion !== doc.getDocVersion()) || !sameJSON(confirmed, doc.getData("", { ids: true }))) {
            observer.lossyRestarts++;
        }
        observer.doc = doc;
        observer.transport.retarget(doc);
    }

    /** A tab closes, without a word to the authority (which prunes it later), and a new tab opens in its slot */
    reopen(slot: number): void {
        const tab = this.slots[slot];
        tab.transport.vanish();
        this.gone.push(tab);
        this.unpruned.push({ id: tab.id, after: this.changesA });
        this.slots[slot] = this.openTab(slot);
    }

    // =================================================================================================================
    // The invariants
    // =================================================================================================================

    /** Whether the run is at a quiescent point: nothing in flight on the network (then no batch may be waiting) */
    get quiescent(): boolean {
        return !this.network.inFlight.length;
    }

    /**
     * The invariants after every step: the observers and the tabs' own streams always, the tabs against A at a
     * quiescent point
     * @param clients the peers' Documents (A first)
     */
    check(clients: Document[]): void {
        const a = clients[0];
        if (this.errors.length) throw this.errors[0];
        for (const observer of this.observers) {
            if (observer.transport.connects !== 1 + observer.restarts) {
                throw new LayerError("observer", `the chain of observer ${observer.name} broke`);
            }
            // one refresh per restart that lost changes (it takes the older snapshot, with nothing to drop), and none
            // for the others: the snapshot is of the state it has
            if ((observer.refreshes.length !== observer.lossyRestarts) || observer.refreshes.some((r) => r.dropped)) {
                throw new LayerError("observer", `observer ${observer.name} refreshed ${observer.refreshes.length} times ` +
                    `in ${observer.restarts} restarts of which ${observer.lossyRestarts} lost changes`);
            }
            if (!sameJSON(observer.mirror.getData(), observer.doc.getData("", { ids: true }))) {
                throw new LayerError("observer", `observer ${observer.name} differs from its Document`);
            }
        }
        const data = a.getData("", { ids: true });
        if (!sameJSON(this.stateAt.get(a.getDocVersion()), data)) {
            throw new LayerError("observer", `A's stream doesn't add up to A at its version ${a.getDocVersion()}`);
        }
        for (const tab of this.slots) {
            this.account(tab, 0);
            const shown = tab.mirror.getData();
            const twice = nodeInTwoPlaces(shown);
            if (twice) throw new LayerError("tab", `${tab.id} has one node in two places: ${twice}`);
            if (tab.view.error) throw new LayerError("tab", `${tab.id}'s own stream: ${tab.view.error}`);
            if (!sameJSON(tab.view.data, shown)) {
                throw new LayerError("tab", `${tab.id}'s own stream differs from what it shows`);
            }
        }
        // a closed tab is pruned at A's next change message (liveClients), and no later
        const connected = this.authority.clients();
        for (const gone of this.unpruned.filter((g) => this.changesA > g.after)) {
            if (connected.includes(gone.id)) {
                throw new LayerError("tab", `${gone.id} closed, but A's next change message didn't prune it`);
            }
        }
        this.unpruned = this.unpruned.filter((g) => this.changesA <= g.after);
        if (!this.quiescent) return;
        for (const tab of this.slots) {
            if (!connected.includes(tab.id)) throw new LayerError("tab", `${tab.id} has no stream at the authority`);
            const { confirmed, confirmedVersion, pending, inFlight } = tab.mirror.state;
            if (pending || inFlight) {
                throw new LayerError("tab", `${tab.id} has a batch pending, with nothing in flight on the network`);
            }
            if (!sameJSON(tab.mirror.getData(), data)) throw new LayerError("tab", `${tab.id} differs from A`);
            const expected = (confirmedVersion === null) ? undefined : this.stateAt.get(confirmedVersion);
            if (expected === undefined) {
                throw new LayerError("tab", `${tab.id} is at version ${confirmedVersion}, which A didn't publish since it started`);
            }
            if (!sameJSON(confirmed, expected)) {
                throw new LayerError("tab", `${tab.id}'s confirmed state differs from A's at version ${confirmedVersion}`);
            }
        }
    }

    /** The invariants at the end, after delivering everything and a full peer sync: check(), at a quiescent point */
    checkEnd(clients: Document[]): void {
        if (!this.quiescent) throw new LayerError("tab", "the network still has messages in flight at the end");
        this.check(clients);
    }

    close(): void {
        for (const tab of [...this.slots, ...this.gone]) tab.mirror.close();
        for (const observer of this.observers) observer.mirror.close();
    }

    // =================================================================================================================
    // Setting up, and watching
    // =================================================================================================================

    private delayRandom(): number {
        return (this.delaySeed = lcg(this.delaySeed)) / 2147483648;
    }

    /** a new tab in a slot: its transport, its mirror (which connects at once), and what the checks watch */
    private openTab(slot: number): Tab {
        const id = `tab${++this.tabCount}`;
        const transport = memoryTransport(this.authority, { network: this.network, clientId: id });
        const mirror = createMirror({ transport, source: id });
        const tab: Tab = { id, mirror, transport, view: this.read(mirror), pending: new Set() };
        mirror.addEventListener("refresh", (e) => {
            // a tab that closed is gone: what it still does doesn't count
            if (this.slots[slot] !== tab) return;
            const detail = (e as CustomEvent<RefreshDetail>).detail;
            this.stats.refreshes[detail.reason] = (this.stats.refreshes[detail.reason] ?? 0) + 1;
            this.stats.dropped += detail.dropped;
            this.account(tab, detail.dropped);
        });
        return tab;
    }

    /**
     * Every tab batch is confirmed or counted as dropped: of the batches that left the tab's pending since the last
     * look, those the authority never applied must be counted in `dropped` (the refresh that ends the look), and
     * `dropped` can't count more batches than left. Called after every edit, refresh and check, so a batch is seen
     * pending before it leaves.
     */
    private account(tab: Tab, dropped: number): void {
        const now = new Set(tab.mirror.state.batchIds);
        const left = [...tab.pending].filter((batchId) => !now.has(batchId));
        const lost = left.filter((batchId) => !this.everApplied.has(`${tab.id}/${batchId}`));
        tab.pending = now;
        if (lost.length > dropped) {
            this.errors.push(new LayerError("tab", `${tab.id} gave up on batch ${lost.join(", ")} without counting it ` +
                `in a refresh (${dropped} dropped)`));
        } else if (dropped > left.length) {
            this.errors.push(new LayerError("tab", `${tab.id} counted ${dropped} batches dropped, but only ${left.length} left`));
        }
    }

    /** read a tab's own stream, applying its changes to its snapshot (as JSON, as a UI on the other side of a wire) */
    private read(tab: Mirror): View {
        const view: View = { data: undefined, version: null, error: null };
        void (async () => {
            for await (const message of tab.stream()) {
                if (message.type === "snapshot") {
                    view.data = json(message.data);
                } else if (message.prevVersion !== view.version) {
                    view.error ??= `its chain broke at ${message.prevVersion} (expected ${view.version})`;
                } else {
                    try {
                        view.data = applyToTree(view.data, json<PatchOp[]>(message.ops));
                    } catch (e) {
                        view.error ??= `a change didn't apply: ${(e as Error).message}`;
                    }
                }
                view.version = message.version;
            }
        })().catch((e: unknown) => { view.error ??= `it errored: ${(e as Error).message}`; });
        return view;
    }

    private observe(name: string, doc: Document, tap?: (message: StreamMessage) => void): Observer {
        const transport = new DirectTransport(doc, tap);
        const mirror = createMirror({ transport, source: `observer-${name}` });
        const observer: Observer = { name, doc, transport, mirror, refreshes: [], restarts: 0, lossyRestarts: 0 };
        mirror.addEventListener("refresh", (e) => observer.refreshes.push((e as CustomEvent<RefreshDetail>).detail));
        return observer;
    }

    /**
     * A's stream: A's state at every version it publishes (its snapshot, with each change applied to the state of its
     * prevVersion), and no tab batch is applied twice, by its batch id and by the markers of the rows it added
     */
    private tapA(message: StreamMessage): void {
        if (message.type === "snapshot") {
            this.treeA = { version: message.version, data: json(message.data) };
        } else {
            if (message.prevVersion !== this.treeA.version) {
                this.errors.push(new LayerError("observer", `A's stream broke its chain at ${message.prevVersion}`));
            }
            this.treeA = { version: message.version, data: applyToTree(this.treeA.data, json<PatchOp[]>(message.ops)) };
            this.changesA++;
        }
        this.stateAt.set(message.version, this.treeA.data);
        if ((message.type !== "change") || !message.source.startsWith("tab")) return;
        const batch = `${message.source}/${message.batchId}`;
        if (this.appliedBatches.has(batch)) {
            this.errors.push(new LayerError("tab", `batch ${batch} was applied twice`));
        }
        this.appliedBatches.add(batch);
        for (const op of message.ops) {
            for (const marker of markersIn(op.value)) {
                if (this.addedMarkers.has(marker)) {
                    this.errors.push(new LayerError("tab", `the row marked ${marker} was added twice`));
                }
                this.addedMarkers.add(marker);
            }
        }
    }
}

/** The first object or array that is in two places in a tree (as "pointer === pointer"), or null */
function nodeInTwoPlaces(root: unknown): string|null {
    const seen = new Map<object, string>();
    const walk = (value: unknown, pointer: string): string|null => {
        if (!value || (typeof value !== "object")) return null;
        const other = seen.get(value);
        if (other !== undefined) return `${pointer} === ${other}`;
        seen.set(value, pointer);
        for (const [key, child] of Object.entries(value)) {
            const found = (key === "_s") ? null : walk(child, `${pointer}/${escape(key)}`);
            if (found) return found;
        }
        return null;
    };
    return walk(root, "");
}

/** The markers (mk) of the rows in a value */
function markersIn(value: unknown): string[] {
    if (!value || (typeof value !== "object")) return [];
    const own = (!Array.isArray(value) && (typeof (value as { mk?: unknown }).mk === "string"))
        ? [(value as { mk: string }).mk] : [];
    return [...own, ...Object.entries(value).filter(([key]) => key !== "_s").flatMap(([, v]) => markersIn(v))];
}

/** What the tab actions take from the run */
export interface TabContext {
    /** the random generator of the tab actions (separate from the peers', so their draws don't shift) */
    random: () => number;
    /** advance the clock for a step on a client, and use that client's clock */
    tick: (client: number) => void;
    /** whether a value is a SyncableArray */
    isArray: (value: AnyValue) => boolean;
}

/** One action of a tab step, drawn when the run is generated and replayed as it is */
type Action =
    /** drawnOn: the tab's state the ops were drawn from (a frozen node): on that state they must apply */
    | { kind: "tab"; tab: number; ops: PatchOp[]; drawnOn: unknown }
    | { kind: "a"; array: string; index: number; insert: string|null };

const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");

/**
 * Where a container is once the array element at `removed` is taken out: RFC 6902 reads a move's path after the
 * removal, so a container after it in the same array moves up by one
 */
function afterRemoval(pointer: string, removed: string): string {
    const slash = removed.lastIndexOf("/");
    const array = removed.slice(0, slash + 1);
    const index = Number(removed.slice(slash + 1));
    if (!pointer.startsWith(array)) return pointer;
    const [token, ...rest] = pointer.slice(array.length).split("/");
    return (Number(token) > index) ? [array + String(Number(token) - 1), ...rest].join("/") : pointer;
}

/** Every object and array in a value, with its pointer (not those under _s) */
function containers(value: unknown, pointer = ""): { pointer: string; node: object }[] {
    if (!value || (typeof value !== "object")) return [];
    return [{ pointer, node: value }, ...Object.entries(value)
        .filter(([key]) => (key !== "_s"))
        .flatMap(([key, child]) => containers(child, `${pointer}/${escape(key)}`))];
}

/** Make the tab steps and the network steps of a run */
export function tabActions(fuzz: TabContext): { tabStep: () => Step; networkStep: () => Step } {
    const { random, tick, isArray } = fuzz;
    const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)];
    const int = (below: number) => Math.floor(random() * below);

    /** a new row, with a unique marker (sometimes with a nested row) */
    const row = (world: TabWorld): object => (random() < 0.7)
        ? { mk: world.nextMarker("t") }
        : { mk: world.nextMarker("t"), r: [1, { mk: world.nextMarker("t") }] };

    /** A random edit of a tab, as plain ops built from its own state: null if there is nothing to edit */
    function drawEdit(data: unknown, world: TabWorld): PatchOp[]|null {
        const all = containers(data);
        const arrays = all.filter((c) => Array.isArray(c.node)) as { pointer: string; node: unknown[] }[];
        const objects = all.filter((c) => !Array.isArray(c.node));
        const filled = arrays.filter((c) => c.node.length);
        const r = random();
        if (r < 0.3) {
            // set a key: a number, or a new object
            const object = pick(objects);
            const key = pick(["x", "y", "t" + int(5)]);
            const value = (random() < 0.8) ? int(9) : row(world);
            return [{ op: "add", path: `${object.pointer}/${key}`, value }];
        } else if (r < 0.6) {
            // insert a row
            if (!arrays.length) return null;
            const array = pick(arrays);
            const index = int(array.node.length + 1);
            const at = ((index === array.node.length) && (random() < 0.5)) ? "-" : String(index);
            return [{ op: "add", path: `${array.pointer}/${at}`, value: row(world) }];
        } else if (r < 0.75) {
            // remove a row, or a key
            if ((random() < 0.5) && filled.length) {
                const array = pick(filled);
                return [{ op: "remove", path: `${array.pointer}/${int(array.node.length)}` }];
            }
            const withKeys = objects.filter((c) => Object.keys(c.node).some((k) => k !== "_s"));
            if (!withKeys.length) return null;
            const object = pick(withKeys);
            const key = pick(Object.keys(object.node).filter((k) => k !== "_s"));
            return [{ op: "remove", path: `${object.pointer}/${escape(key)}` }];
        } else {
            // move a row, within its array or into another one
            if (!filled.length) return null;
            const source = pick(filled);
            const from = `${source.pointer}/${int(source.node.length)}`;
            const others = arrays.filter((c) => (c.pointer !== from) && !c.pointer.startsWith(from + "/"));
            const target = ((random() < 0.5) || !others.length) ? source : pick(others);
            const length = (target === source) ? source.node.length - 1 : target.node.length;
            const path = `${afterRemoval(target.pointer, from)}/${int(length + 1)}`;
            // RFC 6902 forbids a from that is a prefix of the path: afterRemoval shifts a target inside the next
            // element of the same array into the moved element's own place, which would move it into itself
            if (path.startsWith(`${from}/`)) return null;
            return [{ op: "move", from, path }];
        }
    }

    /** A random edit made directly on A: insert or remove a row in an array, which shifts the tabs' indices */
    function drawDirect(a: Document, world: TabWorld): Action|null {
        const arrays = containers(a.getData()).filter((c) => Array.isArray(c.node)) as { pointer: string; node: unknown[] }[];
        if (!arrays.length) return null;
        const array = pick(arrays);
        const insert = (!array.node.length || (random() < 0.6)) ? world.nextMarker("a") : null;
        return { kind: "a", array: array.pointer, index: int(array.node.length + (insert ? 1 : 0)), insert };
    }

    const describe = (action: Action) => (action.kind === "tab")
        ? `tabs[${action.tab}].applyPatch(${JSON.stringify(action.ops)})`
        : action.insert ? `c0.get("${action.array}").splice(${action.index}, 0, {"mk":"${action.insert}"})`
            : `c0.get("${action.array}").splice(${action.index}, 1)`;

    function perform(action: Action, clients: Document[], world: TabWorld): void {
        if (action.kind === "tab") {
            world.stats.edits++;
            const data = world.tabs[action.tab].getData();
            // when replaying, the tab in the slot may not have its first snapshot yet
            if (data === undefined) {
                world.stats.skipped++;
                return;
            }
            try {
                world.edit(action.tab, action.ops);
            } catch (e) {
                if (!(e instanceof PatchError)) throw e;
                // ops drawn from this very state must apply to it. The comparison ignores _s: a replay makes
                // its object ids at a later time than the run that drew the ops, and ids must not hide a refusal
                if (sameData(data, action.drawnOn)) {
                    throw new LayerError("tab", `${world.tabId(action.tab)} refused an edit drawn from its own state: ${e.message}`);
                }
                // when replaying a shorter run, the ops may not apply to the tab's state anymore
                world.stats.skipped++;
            }
        } else {
            // skipped when replaying if the array is gone or too short
            const array = clients[0].get(action.array);
            if (!isArray(array) || (action.index > array.length - (action.insert ? 0 : 1))) return;
            if (action.insert) array.splice(action.index, 0, { mk: action.insert });
            else array.splice(action.index, 1);
        }
    }

    /**
     * A tab step: one to three actions (a tab's edit, or an edit directly on A), made back to back before the network
     * delivers. The actions are drawn when the step first runs (when the run is generated), each from the state the
     * ones before it left, and replayed as they are after that (or, given, are those of a step being minimized).
     * Its variants are the step without one of its actions, for the minimizer.
     */
    function tabStep(recorded?: Action[]): Step {
        let actions: Action[]|null = recorded ?? null;
        return {
            layer: "tab",
            get description() {
                return actions ? actions.map(describe).join("; ") : "(tab step not drawn)";
            },
            variants: () => ((actions?.length ?? 0) < 2) ? []
                : actions!.map((_, skip) => tabStep(actions!.filter((_a, i) => i !== skip))),
            run: (clients, world) => {
                if (!world) throw new Error("a tab step needs the tabs");
                tick(0);
                if (actions) {
                    for (const action of actions) perform(action, clients, world);
                    return;
                }
                actions = [];
                for (let count = 1 + int(3); count > 0; count--) {
                    const action: Action|null = (random() < 0.2) ? drawDirect(clients[0], world) : ((tab) => {
                        const data = world.tabs[tab].getData();
                        // a new tab has no data until its first snapshot
                        const ops = (data === undefined) ? null : drawEdit(data, world);
                        return ops && { kind: "tab" as const, tab, ops, drawnOn: data };
                    })(int(TAB_COUNT));
                    if (!action) continue;
                    actions.push(action);
                    perform(action, clients, world);
                }
            }
        };
    }

    /**
     * A network step, drawn when it is made: the network delivers for 1 to 20 steps (what it held back arrives then),
     * or everything (a quiescent point); a tab's connection drops, or the network loses a send or a reply; the authority
     * saves, or (rarely) restarts from its last save (half of the time right after saving); (rarely) a tab closes, and
     * a new one opens (what it sent before is on the wire, and still arrives).
     */
    function networkStep(): Step {
        const r = random();
        const slot = int(TAB_COUNT);
        const step = (kind: string, description: string, run: (clients: Document[], world: TabWorld) => unknown): Step => ({
            layer: "network",
            description,
            run: async (clients, world) => {
                if (!world) throw new Error("a network step needs the tabs");
                world.stats.network[kind] = (world.stats.network[kind] ?? 0) + 1;
                await run(clients, world);
            },
        });
        if (r < 0.45) {
            const steps = 1 + int(MAX_DELAY);
            return step("deliver", `network.deliver(${steps})`, (_, world) => world.deliver(steps));
        } else if (r < 0.7) {
            return step("settle", "network.settle()", (_, world) => world.settle());
        } else if (r < 0.79) {
            return step("drop", `tabs[${slot}].drop()`, (_, world) => world.drop(slot));
        } else if (r < 0.85) {
            const kind = (random() < 0.5) ? "send" : "reply";
            return step("lose", `network.lose(tabs[${slot}], "${kind}")`, (_, world) => world.lose(slot, kind));
        } else if (r < 0.94) {
            return step("save", "authority.save()", (_, world) => world.save());
        } else if (r < 0.97) {
            // half of the restarts come right after a save, so they lose nothing (and an up-to-date tab sees nothing)
            if (random() < 0.5) {
                return step("save+restart", "authority.save(); authority.restart()", (clients, world) => {
                    world.save();
                    world.restart(clients);
                });
            }
            return step("restart", "authority.restart()", (clients, world) => world.restart(clients));
        } else {
            return step("reopen", `tabs[${slot}] closes, a new tab opens`, (_, world) => world.reopen(slot));
        }
    }

    return { tabStep, networkStep };
}
