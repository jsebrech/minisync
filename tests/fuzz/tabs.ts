/**
 * The tabs of the fuzzer (--tabs 2): client A (c0) is an authority with two mirrored browser tabs, so tab edits, change
 * messages and peer merges interleave in every run. The network is perfect: it delivers every message in order, and
 * the runner lets it deliver everything after every step, so every step ends at a quiescent point.
 *
 * - TabWorld is what a run sets up: A's Document served through the reference authority (memory-transport.ts), one
 *   transport and Mirror per tab, and the observers: A and B each get a passive Mirror fed their stream directly, at
 *   once and in order. C keeps no stream, so merging without recording stays covered.
 * - tabActions makes the tab steps: edits by the tabs (plain ops built from the tab's own state, mirror.applyPatch)
 *   and, between them, edits made directly on A, all before the network delivers anything.
 * - TabWorld.check holds the invariants. A failure is a LayerError, naming the layer that went wrong first.
 *
 * Unlike peers.ts this module imports the library: main.ts imports it dynamically, once Date is patched.
 */
import type { Document } from "../../src/document.ts";
import { createMirror, type Mirror, PatchError, type RefreshDetail } from "../../src/mirror.ts";
import type { PatchOp } from "../../src/json/patch.ts";
import type { StreamMessage } from "../../src/publisher.ts";
import type { AnyValue, Transport } from "../../src/types.ts";
import { type MemoryAuthority, memoryAuthority, MemoryNetwork, memoryTransport } from "../support/memory-transport.ts";
import { applyToTree } from "../support/test-utils.ts";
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

/** The names of the tabs, which are also their client ids and their mirrors' source */
export const TABS = ["tab1", "tab2"];

// stringify with sorted keys, so key order doesn't count as a difference
const canonical = (v: unknown) => JSON.stringify(v, (_key, x) => (x && (typeof x === "object") && !Array.isArray(x))
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);

/**
 * A transport that feeds a Document's stream to a Mirror directly, at once and in order (no network). It counts its
 * connects: an observer connects once, and connecting again means its chain broke.
 */
class DirectTransport implements Transport {
    readonly messages: ReadableStream<StreamMessage>;
    connects = 0;
    private readonly doc: Document;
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
}

/** What the tabs did in a run (informative) */
export interface TabStats {
    edits: number;
    /** tab edits that didn't apply to the tab's own state when replayed (skipped) */
    skipped: number;
    refreshes: Record<string, number>;
    dropped: number;
}

export const emptyStats = (): TabStats => ({ edits: 0, skipped: 0, refreshes: {}, dropped: 0 });

/** The authority, its tabs and the observers of a run */
export class TabWorld {
    readonly network: MemoryNetwork;
    readonly authority: MemoryAuthority;
    readonly tabs: Mirror[];
    readonly stats = emptyStats();
    private readonly observers: Observer[];
    private readonly tabRefreshes: RefreshDetail[][];
    /** what each tab's own stream (mirror.stream(), what its UI reads) adds up to */
    private readonly tabStreams: { data: unknown; version: string|null; error: string|null }[];
    /** A's data (with ids) at each version it had after a step */
    private readonly stateAt = new Map<string, string>();
    /** what A's stream showed of the tabs' batches: their batch ids, and the markers of the rows they added */
    private readonly appliedBatches = new Set<string>();
    private readonly addedMarkers = new Set<string>();
    /** the state each tab wrote its next batch against, when it edited with nothing pending (else none) */
    private readonly bases = new Map<string, string>();
    /** invariants broken while the network delivered: in A's stream as its messages pass, and in the batches */
    private readonly errors: LayerError[] = [];
    /** the next marker of a row added in this run */
    private markers = 0;
    /** the tabs' refreshes up to the last check */
    private refreshesChecked = 0;
    /**
     * whether the step since the last check had edits of more than one actor (both tabs, or a tab and A) before the
     * network delivered: only then may a tab drop edits ("conflict", "rejected"). Set by the tab steps
     */
    concurrent = false;

    constructor(clients: Document[], seed: number) {
        const [a, b] = clients;
        this.network = new MemoryNetwork({ seed, maxDelay: 0 });
        this.authority = memoryAuthority(a);
        this.tabRefreshes = TABS.map(() => []);
        this.tabs = TABS.map((clientId, i) => {
            const transport = memoryTransport(this.authority, { network: this.network, clientId });
            const mirror = createMirror({ transport, source: clientId });
            mirror.addEventListener("refresh", (e) => {
                const detail = (e as CustomEvent<RefreshDetail>).detail;
                this.tabRefreshes[i].push(detail);
                this.stats.refreshes[detail.reason] = (this.stats.refreshes[detail.reason] ?? 0) + 1;
                this.stats.dropped += detail.dropped;
            });
            return mirror;
        });
        this.tabStreams = this.tabs.map((tab) => this.read(tab));
        this.observers = [
            this.observe("A", a, (message) => this.tapA(message)),
            this.observe("B", b),
        ];
        // a batch that arrives at the very state its tab wrote it against must apply: its tab applied it there
        const send = this.authority.send.bind(this.authority);
        this.authority.send = (client, batch) => {
            const base = this.bases.get(client);
            this.bases.delete(client);
            const atBase = (base !== undefined) && (base === canonical(this.authority.doc.getData("", { ids: true })));
            const result = send(client, batch);
            if (atBase) {
                result.catch((e: Error) => this.errors.push(new LayerError("tab",
                    `${client}'s batch ${batch.batchId} was refused by the state it was written against: ${e.message}`)));
            }
            return result;
        };
    }

    /**
     * A tab's edit (mirror.applyPatch). When the tab had nothing pending, its batch is written against its visible
     * state, which is remembered for the check in authority.send
     * @throws PatchError when the ops don't apply to the tab's state
     */
    edit(tab: number, ops: PatchOp[]): void {
        const mirror = this.tabs[tab];
        const base = (mirror.state.pending || mirror.state.inFlight) ? null : canonical(mirror.getData());
        mirror.applyPatch(ops);
        if ((base !== null) && mirror.state.pending) this.bases.set(TABS[tab], base);
    }

    /** a unique marker for a row added in this run */
    nextMarker(prefix: string): string {
        return prefix + (++this.markers);
    }

    /**
     * Let the network deliver everything (the observers are fed by the Documents' streams, in the same pass).
     * Bounded, so a protocol bug that keeps the network busy (a reconnect loop) fails the run instead of hanging it
     */
    async settle(): Promise<void> {
        await this.network.settle({ steps: 1000 });
        if (this.network.inFlight.length) this.errors.push(new LayerError("tab", "the network didn't settle in 1000 steps"));
    }

    /**
     * The invariants after every step (which ends at a quiescent point): the observers, then the tabs
     * @param clients the peers' Documents (A first)
     */
    check(clients: Document[]): void {
        const a = clients[0];
        if (this.errors.length) throw this.errors[0];
        for (const observer of this.observers) {
            if (observer.transport.connects !== 1 || observer.refreshes.length) {
                throw new LayerError("observer", `the chain of observer ${observer.name} broke`);
            }
            if (canonical(observer.mirror.getData()) !== canonical(observer.doc.getData("", { ids: true }))) {
                throw new LayerError("observer", `observer ${observer.name} differs from its Document`);
            }
        }
        const data = canonical(a.getData("", { ids: true }));
        this.stateAt.set(a.getDocVersion(), data);
        // a perfect network never breaks a chain, and without concurrent edits nothing can conflict or be refused
        const refreshes = this.tabRefreshes.flat();
        const recent = refreshes.slice(this.refreshesChecked);
        const concurrent = this.concurrent;
        this.refreshesChecked = refreshes.length;
        this.concurrent = false;
        for (const refresh of recent) {
            if ((refresh.reason === "transport") || !concurrent) {
                throw new LayerError("tab", `a tab refreshed ("${refresh.reason}", ${refresh.dropped} dropped) in a step ` +
                    (concurrent ? "on a perfect network" : "without concurrent edits"));
            }
        }
        this.tabs.forEach((tab, i) => {
            if (canonical(tab.getData()) !== data) throw new LayerError("tab", `${TABS[i]} differs from A`);
            const twice = nodeInTwoPlaces(tab.getData());
            if (twice) throw new LayerError("tab", `${TABS[i]} has one node in two places: ${twice}`);
            const stream = this.tabStreams[i];
            if (stream.error) throw new LayerError("tab", `${TABS[i]}'s own stream: ${stream.error}`);
            if (canonical(stream.data) !== data) throw new LayerError("tab", `${TABS[i]}'s own stream differs from what it shows`);
            const { confirmed, confirmedVersion } = tab.state;
            const expected = (confirmedVersion === null) ? undefined : this.stateAt.get(confirmedVersion);
            if (expected === undefined) {
                throw new LayerError("tab", `${TABS[i]} is at version ${confirmedVersion}, which A never had after a step`);
            }
            if (canonical(confirmed) !== expected) {
                throw new LayerError("tab", `${TABS[i]}'s confirmed state differs from A's at version ${confirmedVersion}`);
            }
        });
    }

    /** The invariants at the end, after a full peer sync: check(), and no batch is pending */
    checkEnd(clients: Document[]): void {
        this.check(clients);
        this.tabs.forEach((tab, i) => {
            if (tab.state.pending || tab.state.inFlight) throw new LayerError("tab", `${TABS[i]} still has a batch pending`);
        });
    }

    close(): void {
        for (const tab of this.tabs) tab.close();
        for (const observer of this.observers) observer.mirror.close();
    }

    /** read a tab's own stream, applying its changes to its snapshot (as JSON, as a UI on the other side of a wire) */
    private read(tab: Mirror): { data: unknown; version: string|null; error: string|null } {
        const view = { data: undefined as unknown, version: null as string|null, error: null as string|null };
        void (async () => {
            for await (const message of tab.stream()) {
                if (message.type === "snapshot") {
                    view.data = JSON.parse(JSON.stringify(message.data));
                } else if (message.prevVersion !== view.version) {
                    view.error ??= `its chain broke at ${message.prevVersion} (expected ${view.version})`;
                } else {
                    try {
                        view.data = applyToTree(view.data, JSON.parse(JSON.stringify(message.ops)) as PatchOp[]);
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
        const observer: Observer = { name, doc, transport, mirror, refreshes: [] };
        mirror.addEventListener("refresh", (e) => observer.refreshes.push((e as CustomEvent<RefreshDetail>).detail));
        return observer;
    }

    /** A's stream: no tab batch is applied twice, by its batch id and by the markers of the rows it added */
    private tapA(message: StreamMessage): void {
        if ((message.type !== "change") || !TABS.includes(message.source)) return;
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
    /** drawnOn: the tab's state the ops were drawn from (canonical): on that state they must apply */
    | { kind: "tab"; tab: number; ops: PatchOp[]; drawnOn: string }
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

/** Make the tab actions of a run */
export function tabActions(fuzz: TabContext): { tabStep: () => Step } {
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
            return [{ op: "move", from, path: `${afterRemoval(target.pointer, from)}/${int(length + 1)}` }];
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
        ? `${TABS[action.tab]}.applyPatch(${JSON.stringify(action.ops)})`
        : action.insert ? `c0.get("${action.array}").splice(${action.index}, 0, {"mk":"${action.insert}"})`
            : `c0.get("${action.array}").splice(${action.index}, 1)`;

    function perform(action: Action, clients: Document[], world: TabWorld): void {
        if (action.kind === "tab") {
            world.stats.edits++;
            const state = canonical(world.tabs[action.tab].getData());
            try {
                world.edit(action.tab, action.ops);
            } catch (e) {
                if (!(e instanceof PatchError)) throw e;
                // ops drawn from this very state must apply to it
                if (state === action.drawnOn) {
                    throw new LayerError("tab", `${TABS[action.tab]} refused an edit drawn from its own state: ${e.message}`);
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

    /** whether actions come from more than one actor (a tab, the other tab, A), so their edits are concurrent */
    const concurrent = (actions: Action[]) => new Set(actions.map((a) => (a.kind === "tab") ? a.tab : "a")).size > 1;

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
                    world.concurrent = concurrent(actions);
                    for (const action of actions) perform(action, clients, world);
                    return;
                }
                actions = [];
                for (let count = 1 + int(3); count > 0; count--) {
                    const action: Action|null = (random() < 0.2) ? drawDirect(clients[0], world) : ((tab) => {
                        const data = world.tabs[tab].getData();
                        const ops = drawEdit(data, world);
                        return ops && { kind: "tab" as const, tab, ops, drawnOn: canonical(data) };
                    })(int(TABS.length));
                    if (!action) continue;
                    actions.push(action);
                    world.concurrent = concurrent(actions);
                    perform(action, clients, world);
                }
            }
        };
    }

    return { tabStep };
}
