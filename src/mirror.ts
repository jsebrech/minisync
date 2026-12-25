/**
 * The Mirror: a tab's plain JSON copy of a document that an authority (a service worker, or a server) holds.
 * It is its own bundle (dist/minisync-mirror.js), without the merge code: it imports nothing of the Document.
 *
 * ```
 *   reducer ──applyPatch(ops)──► Mirror ──transport.send(batch)──► authority: doc.applyPatch(ops, {source, batchId})
 *   UI ◄──mirror.stream()─────── Mirror ◄──transport.messages───── authority: doc.stream()
 * ```
 *
 * What it keeps
 * - `confirmed`: the authority's state at `confirmedVersion`, built only from its snapshots and change messages,
 *   applied in order as they are.
 * - `pending`: this tab's batches the authority hasn't confirmed yet, in order. At most one is in flight (sent, not
 *   yet both acknowledged and confirmed), and edits made meanwhile gather in one queued batch after it.
 * - The visible state (getData, and the mirror's own streams): `confirmed` with `pending` re-applied on top, each
 *   batch resolved by the ids of its objects. Its nodes are kept wherever they are deep-equal to the ones before
 *   ("diff into place"), so unchanged rows keep their identity.
 *
 * When the mirror can't keep its edits (the authority rejected one, a change made one impossible, or the connection
 * broke in a way that leaves their fate unknown) the document wins: it drops them, shows what the authority has,
 * and dispatches "refresh".
 */
import { log, type LogDetails } from "./helpers/logging.ts";
import { diff } from "./json/diff.ts";
import { child, type Container, copyData, deepEqual, deepFreeze, isContainer, isObject, keyOf } from "./json/helpers.ts";
import { applyOps, PatchError, type PatchOp } from "./json/patch.ts";
import { ARRAY_INDEX, parsePointer } from "./json/pointer.ts";
import { nodeID, TreeIndex } from "./json/tree.ts";
import { type ChangeMessage, Publisher, type SelectOptions, Selection, type SnapshotMessage, type StreamMessage } from "./publisher.ts";
import type { AnyValue, DataOptions, ObjectID, PatchTarget, Transport, Version } from "./types.ts";

export { PatchError };
// what the mirror logs, for debugging (this bundle's own logger: the Document's has another)
export { getLogger, setLogger } from "./helpers/logging.ts";
export type { ConsoleLogger, LogDetails, LogEntry, Logger, LogLevel } from "./helpers/logging.ts";
export { keyOf, shallowEqual } from "./json/helpers.ts";
export type { PatchErrorReason, PatchOp } from "./json/patch.ts";
export type { ChangeMessage, SelectOptions, Selection, SnapshotMessage, StreamMessage } from "./publisher.ts";
export type { PatchBatch, PatchTarget, Transport } from "./types.ts";

/** Why the mirror threw away its unconfirmed edits, or replaced its state from a snapshot */
export type RefreshReason =
    /** something went wrong at the transport level: a broken version chain, or a send that failed unexpectedly */
    | "transport"
    /** the authority refused a batch */
    | "rejected"
    /** a pending batch no longer applied after a change */
    | "conflict"
    /** the app called mirror.refresh() */
    | "manual";

/** Why the mirror asked for a snapshot, in the log: more precise than the RefreshReason it leads to */
type ConnectReason = "first" | "manual" | "broken chain" | "change failed" | "stream failed" | "send failed" |
    "edit missing";

/** The detail of the mirror's "refresh" event */
export interface RefreshDetail {
    reason: RefreshReason;
    /** the number of batches of unconfirmed edits that were dropped */
    dropped: number;
}

export interface MirrorOptions {
    transport: Transport;
    /** who this tab is, in the batches it sends and their change messages (default: random, per mirror) */
    source?: string;
    /** a stream of the mirror with more messages queued than this is errored with "lagging" (default 1000) */
    lagLimit?: number;
}

/**
 * A batch of this tab's edits. Its status goes queued → sent → acked or failed (a resend makes it sent again).
 * Separately, it is in `pending` until it is confirmed or dropped. Once sent, it is the mirror's `inFlight` batch
 * until it has left `pending` and is no longer sent; only then does the next one go out.
 */
interface Batch {
    batchId: string;
    /** anchored by identity, without _s in their values */
    ops: PatchOp[];
    /**
     * queued: not sent yet, so later edits join it. sent: its send is out. acked: its send resolved, so the authority
     * applied it. failed: its send failed; without a PatchError, whether it applied is unknown
     */
    status: "queued" | "sent" | "acked" | "failed";
    /** the confirmed version when it was last sent */
    baseVersion?: Version;
    /**
     * set by a snapshot without it, since it was last sent. missing: that can be from before the batch was applied.
     * asked: it was acked, and a snapshot from after that is on its way, which decides
     */
    doubt?: "missing" | "asked";
}

/** Create a mirror of the document an authority holds, which connects through the transport at once */
export function createMirror(opts: MirrorOptions): Mirror {
    return new Mirror(opts);
}

/**
 * A tab's plain JSON copy of a document held by an authority. Local edits (applyPatch) show at once and are sent
 * in the background; the authority's changes come in through the transport. Its data is frozen and structurally
 * shared, and its objects carry `_s: {id}` once the authority confirmed them.
 * Dispatches "refresh" (a CustomEvent with a RefreshDetail) when it drops unconfirmed edits or takes a new snapshot.
 */
export class Mirror extends EventTarget implements PatchTarget {
    /** who this tab is, in its batches and their change messages */
    readonly source: string;
    /** resolves when the first snapshot arrived (before that the mirror has no data) */
    readonly ready: Promise<void>;
    private readonly transport: Transport;
    private readonly lagLimit: number;
    private resolveReady!: () => void;

    // the authority's state
    private confirmed: unknown = undefined;
    private confirmedIndex: TreeIndex|null = null;
    private confirmedVersion: Version|null = null;
    /** known from the first snapshot */
    private documentID: ObjectID|undefined = undefined;
    // this tab's edits: unconfirmed, and the one sent last until it is done
    private pending: Batch[] = [];
    private inFlight: Batch|null = null;
    private batchCount = 0;
    // the visible state, and the mirror's own streams (versioned by the mirror's own counter)
    private publisher: Publisher|null = null;
    private counter = 0;
    // the chain broke: change messages are ignored until the next snapshot
    private awaitingSnapshot = false;
    // why the mirror asked for a snapshot, for the refresh it may cause
    private snapshotReason: RefreshReason|null = null;
    private closed = false;
    /** the streams opened before the first snapshot, and their signals */
    private readonly early = new Map<ReadableStreamDefaultController<StreamMessage>, AbortSignal|undefined>();
    private reader: ReadableStreamDefaultReader<StreamMessage>|null = null;

    constructor(opts: MirrorOptions) {
        super();
        this.transport = opts.transport;
        this.source = opts.source ?? randomSource();
        this.lagLimit = opts.lagLimit ?? 1000;
        this.ready = new Promise((resolve) => { this.resolveReady = resolve; });
        this.transport.connect();
        log("debug", "mirror: connect", () => this.logDetails({ reason: "first" satisfies ConnectReason }));
        void this.read();
    }

    // =================================================================================================================
    // PatchTarget
    // =================================================================================================================

    /**
     * The value at a pointer in the visible state: the mirror's own frozen, shared node (not a copy), with `_s: {id}`
     * on every confirmed object, whatever opts says. undefined if there is nothing there (or no snapshot yet).
     * @throws for a malformed pointer
     */
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- {ids} is ignored: the nodes always carry _s
    getData(path = "", opts?: DataOptions): AnyValue {
        let value: unknown = this.publisher?.root;
        for (const token of parsePointer(path)) {
            if (!isContainer(value)) return undefined;
            if (Array.isArray(value) && !ARRAY_INDEX.test(token)) return undefined;
            value = child(value, token);
        }
        return value;
    }

    /** The current pointer of an object in the visible state, null if it isn't there */
    pathOf(id: ObjectID): string|null {
        return this.publisher?.index.pathOf(id) ?? null;
    }

    /**
     * The id of an object of the mirror's data (its `_s.id`)
     * @returns null for an object the authority hasn't confirmed yet
     * @throws for anything that isn't an object (arrays carry no id)
     */
    idOf(value: AnyValue): ObjectID|null {
        if (!isObject(value)) throw new Error("only an object has an id");
        return nodeID(value) ?? null;
    }

    /**
     * This tab's edit: shown at once, then sent to the authority. All or nothing.
     * `_s` in added values is ignored (only the authority makes ids).
     * @throws PatchError when the ops don't apply to the visible state (and nothing changed),
     * an Error before the first snapshot or after close()
     */
    applyPatch(ops: PatchOp[]): void {
        if (this.closed) throw new Error("the mirror is closed");
        const publisher = this.publisher;
        if (!publisher) throw new Error("the mirror has no data yet");
        const { root, annotated } = applyOps(publisher.root, publisher.index, ops, { annotate: true });
        const stripped = annotated!.map((op) => (op.value === undefined) ? op : { ...op, value: copyData(op.value) });
        let batch: Batch|undefined;
        // a batch of only tests isn't sent: the authority sends no change message for it, so it is never confirmed
        if (stripped.some((op) => op.op !== "test")) {
            batch = this.pending.at(-1);
            if (batch?.status === "queued") {
                batch.ops.push(...stripped);
            } else {
                batch = { batchId: `b${++this.batchCount}`, ops: stripped, status: "queued" };
                this.pending.push(batch);
            }
        }
        this.publish(root, { source: this.source, batchId: batch?.batchId });
        this.sendNext();
    }

    /**
     * A stream of the visible state: a snapshot, then every change, local edits included. Its versions are the
     * mirror's own counter, not the authority's. Opened before the first snapshot, it starts when that arrives.
     */
    stream(opts: { signal?: AbortSignal } = {}): ReadableStream<StreamMessage> {
        if (this.publisher) return this.publisher.stream(opts);
        // no snapshot yet: the stream is started (adopted by the publisher) when it arrives
        const { signal } = opts;
        let controller!: ReadableStreamDefaultController<StreamMessage>;
        const stream = new ReadableStream<StreamMessage>({
            start: (c) => {
                controller = c;
                if (this.closed || signal?.aborted) c.close();
                else this.early.set(c, signal);
            },
            cancel: () => {
                this.early.delete(controller);
                this.publisher?.release(controller);
            },
        }, new CountQueuingStrategy({ highWaterMark: this.lagLimit }));
        signal?.addEventListener("abort", () => {
            if (this.early.delete(controller)) controller.close();
        }, { once: true });
        return stream;
    }

    /**
     * A value derived from the visible state by a selector, which tells its subscribers when it changed (see
     * Selection). The selector gets the visible state: frozen, with `_s: {id}` on every confirmed object.
     * @param selector the value from the tree, run again only when the visible state changed
     * @param opts equals: whether two values are the same, so subscribers aren't told (default Object.is)
     * @throws before the first snapshot (await ready first)
     */
    select<T>(selector: (tree: AnyValue) => T, opts?: SelectOptions<T>): Selection<T> {
        if (!this.publisher) throw new Error("the mirror has no data yet");
        return new Selection(this.publisher, selector, opts);
    }

    /**
     * A key for an item of a list in a UI (of a selection): its id, or `new-${index}` for a row the authority hasn't
     * confirmed yet (it has no id). The key changes once, when the row is confirmed
     * @param value the item
     * @param index its index in the list
     */
    keyOf(value: unknown, index: number): string {
        return keyOf(value, index);
    }

    // =================================================================================================================
    // Lifecycle
    // =================================================================================================================

    /** Take a new snapshot from the authority (for example on pageshow, after the page was frozen) */
    refresh(): void {
        if (!this.closed) this.requestSnapshot("manual", "manual");
    }

    /** Stop: the mirror's streams end, unconfirmed edits are discarded, the transport is closed */
    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.pending = [];
        this.inFlight = null;
        this.publisher?.close();
        for (const controller of this.early.keys()) controller.close();
        this.early.clear();
        // the transport first: closing it ends its messages, which a transport may do in a way that fails on a
        // stream its reader already cancelled. Then the reader, for a transport that doesn't end them
        this.transport.close();
        void this.reader?.cancel().catch(() => {});
        this.resolveReady();
    }

    /** @internal the bookkeeping, for the fuzzer and the specs */
    get state(): {
        confirmed: unknown; confirmedVersion: Version|null; pending: number; inFlight: boolean; batchIds: string[];
    } {
        return {
            confirmed: this.confirmed, confirmedVersion: this.confirmedVersion,
            pending: this.pending.length, inFlight: !!this.inFlight, batchIds: this.pending.map((b) => b.batchId),
        };
    }

    // =================================================================================================================
    // Reading the transport
    // =================================================================================================================

    private async read(): Promise<void> {
        let messages = this.transport.messages;
        while (!this.closed) {
            const reader = this.reader = messages.getReader();
            try {
                for (;;) {
                    const { value, done } = await reader.read();
                    if (done || this.closed) return;
                    if (value.type === "snapshot") this.onSnapshot(value);
                    else this.onChange(value);
                }
            } catch (error) {
                if (this.closed) return;
                // like a broken chain: start again from a snapshot, and go on reading
                this.requestSnapshot("transport", "stream failed", { ignoreChanges: true, details: { error } });
                reader.releaseLock();
                const next = this.transport.messages;
                // the same errored stream can't be read again
                if (next === messages) return;
                messages = next;
            }
        }
    }

    private onChange(message: ChangeMessage): void {
        if (this.awaitingSnapshot || !this.confirmedIndex) return;
        const versionBefore = this.confirmedVersion;
        if (message.prevVersion !== versionBefore) {
            this.requestSnapshot("transport", "broken chain",
                { ignoreChanges: true, details: { expected: versionBefore, received: message.prevVersion } });
            return;
        }
        let next: unknown;
        try {
            next = applyOps(this.confirmed, this.confirmedIndex, message.ops, { withMeta: true }).root;
        } catch (error) {
            // a change that doesn't apply to what came before it: the same as a broken chain
            this.requestSnapshot("transport", "change failed", { ignoreChanges: true, details: { error } });
            return;
        }
        this.confirmedIndex.update(next, diff(this.confirmed, next).scan);
        this.confirmed = next;
        this.confirmedVersion = message.version;
        log("debug", "mirror: change", () => this.logDetails({
            versionBefore, version: message.version, changeSource: message.source, batchId: message.batchId,
        }));
        // this tab's own batch leaves pending
        if (message.source === this.source) this.pending = this.pending.filter((b) => b.batchId !== message.batchId);
        const dropped = this.rebase({ source: message.source, batchId: message.batchId }, "all");
        if (dropped) this.dispatchRefresh("conflict", dropped);
        this.sendNext();
    }

    private onSnapshot(message: SnapshotMessage): void {
        const { version } = message;
        this.documentID = message.docId;
        log("debug", "mirror: snapshot", () => this.logDetails({ version }));
        this.awaitingSnapshot = false;
        const reason = this.snapshotReason ?? "transport";
        this.snapshotReason = null;
        const inFlight = (this.inFlight && this.pending.includes(this.inFlight)) ? this.inFlight : null;
        // the same version with other data: the authority restarted, lost the changes up to this version, and counted
        // up through it again. Then it moved on, like any other snapshot of another version
        if (this.publisher && (version === this.confirmedVersion) && deepEqual(message.data, this.confirmed)) {
            // nothing changed. A send that failed can't have applied: the authority didn't move. One that was acked is
            // resent only if this snapshot is from after that: then the authority restarted, and lost it
            if ((inFlight?.status === "failed") || (inFlight?.doubt === "asked")) {
                this.send(inFlight);
            } else if (inFlight) {
                inFlight.doubt = "missing";
                this.askIfLost(inFlight);
            }
            return;
        }
        this.confirmed = deepFreeze(message.data);
        this.confirmedIndex = TreeIndex.of(this.confirmed);
        this.confirmedVersion = version;
        if (!this.publisher) {
            // the first snapshot
            const publisher = this.publisher =
                new Publisher(message.docId, this.confirmed, String(this.counter), { lagLimit: this.lagLimit });
            for (const [controller, signal] of this.early) publisher.adopt(controller, signal);
            this.early.clear();
            this.resolveReady();
            return;
        }
        let dropped = 0;
        if (inFlight?.status === "acked") {
            // it applied: it is in the snapshot, or its change message comes after it
            this.pending = this.pending.filter((b) => b !== inFlight);
        } else if (inFlight && (inFlight.baseVersion !== version)) {
            // the authority moved on since it was sent: it may or may not be in the snapshot
            this.pending = this.pending.filter((b) => b !== inFlight);
            dropped++;
        } else if (inFlight?.status === "failed") {
            // the authority didn't move since it was sent, so it wasn't applied
            this.send(inFlight);
        }
        dropped += this.rebase({ source: "snapshot" }, "fromFailed");
        this.dispatchRefresh(reason, dropped);
        this.sendNext();
    }

    // =================================================================================================================
    // Sending
    // =================================================================================================================

    /**
     * The in-flight batch is done once it left pending (confirmed or dropped) and its send is no longer out: then
     * send the next one. So the next batch goes out only once the one before it was both acknowledged and confirmed.
     */
    private sendNext(): void {
        const inFlight = this.inFlight;
        if (inFlight && (inFlight.status !== "sent") && !this.pending.includes(inFlight)) this.inFlight = null;
        if (this.closed || this.inFlight || this.awaitingSnapshot || !this.pending.length) return;
        this.send(this.pending[0]);
    }

    private send(batch: Batch): void {
        batch.baseVersion = this.confirmedVersion!;
        batch.status = "sent";
        batch.doubt = undefined;
        this.inFlight = batch;
        // a send that throws is a send that failed
        const request = { ops: batch.ops, batchId: batch.batchId, source: this.source };
        new Promise<void>((resolve) => resolve(this.transport.send(request)))
            .then(() => this.onSendAck(batch), (e: unknown) => this.onSendFailed(batch, e));
        log("debug", "mirror: send", () => this.logDetails({
            batchId: batch.batchId, ops: batch.ops.length, baseVersion: batch.baseVersion,
        }));
    }

    private onSendAck(batch: Batch): void {
        if ((batch !== this.inFlight) || this.closed) return;
        batch.status = "acked";
        this.askIfLost(batch);
        this.sendNext();
    }

    /**
     * An acked batch that a snapshot didn't have: its change message is still to come, or the authority lost it in a
     * restart, and then nothing comes. A new snapshot tells, as it is from after the ack (rule 4 of Transport)
     */
    private askIfLost(batch: Batch): void {
        if ((batch.status !== "acked") || (batch.doubt !== "missing") || !this.pending.includes(batch)) return;
        batch.doubt = "asked";
        this.requestSnapshot("transport", "edit missing");
    }

    private onSendFailed(batch: Batch, error: unknown): void {
        if ((batch !== this.inFlight) || this.closed) return;
        batch.status = "failed";
        log("debug", "mirror: send failed", () => this.logDetails({
            batchId: batch.batchId, outcome: (error instanceof PatchError) ? "refused" : "unknown", error,
        }));
        if (this.pending.includes(batch) && (error instanceof PatchError)) {
            // the document wins: the queued batch may depend on the rejected one
            const dropped = this.pending.length;
            this.pending = [];
            this.rebase({ source: this.source, batchId: batch.batchId }, "all");
            this.dispatchRefresh("rejected", dropped);
        } else if (this.pending.includes(batch)) {
            // the outcome is unknown: a snapshot will tell
            this.requestSnapshot("transport", "send failed", { details: { error } });
        }
        // otherwise it applied (its change message came), or it was given up on already
        this.sendNext();
    }

    /**
     * Ask the authority for a new snapshot
     * @param reason for the refresh it may cause
     * @param cause for the log
     * @param opts ignoreChanges: the chain broke, change messages are ignored until the snapshot.
     * details: more for the log
     */
    private requestSnapshot(
        reason: RefreshReason, cause: ConnectReason,
        { ignoreChanges = false, details = {} }: { ignoreChanges?: boolean; details?: LogDetails } = {}
    ): void {
        if (ignoreChanges) this.awaitingSnapshot = true;
        this.snapshotReason ??= reason;
        this.transport.connect();
        // a change that can't be applied points to a bug
        log((cause === "change failed") ? "warn" : "debug", "mirror: connect",
            () => this.logDetails({ reason: cause, ...details }));
    }

    /** the details of a log entry, with what every entry of this mirror has */
    private logDetails(details: LogDetails): LogDetails {
        return { source: this.source, documentID: this.documentID, ...details };
    }

    // =================================================================================================================
    // The state: confirmed, and the visible state built from it
    // =================================================================================================================

    /**
     * Apply the pending batches on top of confirmed again, and publish the result.
     * @param drop what to drop when a batch no longer applies: all pending (after a change), or that batch and
     * those after it (after a snapshot)
     * @returns the number of batches dropped
     */
    private rebase(meta: { source: string; batchId?: string }, drop: "all" | "fromFailed"): number {
        let dropped = 0;
        let root: unknown;
        for (;;) {
            const ops = this.pending.flatMap((b) => b.ops);
            try {
                root = ops.length ? applyOps(this.confirmed, this.confirmedIndex!, ops).root : this.confirmed;
                break;
            } catch (e) {
                if (!(e instanceof PatchError)) throw e;
                let failed = 0;
                for (let at = e.opIndex; at >= this.pending[failed].ops.length; failed++) {
                    at -= this.pending[failed].ops.length;
                }
                dropped += this.pending.splice((drop === "all") ? 0 : failed).length;
            }
        }
        this.publish(reconcile(root, this.publisher!.root, this.publisher!.index), meta);
        return dropped;
    }

    /** publish a next visible state on the mirror's streams, moving its counter only when something differs */
    private publish(next: unknown, meta: { source: string; batchId?: string }): void {
        const message = this.publisher!.publish(next, {
            version: String(this.counter + 1), source: meta.source, batchId: meta.batchId, onlyIfChanged: true,
        });
        if (message) this.counter++;
    }

    private dispatchRefresh(reason: RefreshReason, dropped: number): void {
        log("debug", "mirror: refresh", () => this.logDetails({ reason, dropped }));
        this.dispatchEvent(new CustomEvent<RefreshDetail>("refresh", { detail: { reason, dropped } }));
    }
}

// =====================================================================================================================
// Helpers
// =====================================================================================================================

function randomSource(): string {
    const random = globalThis.crypto?.randomUUID?.();
    return random ?? `m-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

/**
 * Returns next, with every node that is deep-equal to its shown counterpart replaced by that counterpart, so the UI
 * can tell unchanged rows by `===`. The counterpart is the shown node with the same id, or else the one at the same key.
 *
 * Putting a shown node back by key goes wrong when next already holds that node elsewhere: it was moved there, and
 * next shares it by reference. Then one node would be in two places. This needs a node without an id (an array, or an
 * object without `_s`) that a move took elsewhere, and an equal node at its old key, which can be written there or
 * shift there. Moving the last of `[[], [1], []]` to the front puts the first `[]` at the moved one's key, for example.
 * The pass can't know this when it puts the node back, because the other place may be in a part of next it hasn't
 * reached. Indexing next first would cost a full walk on every reconcile. So the pass records what it put back and
 * checks afterwards. When a node is in two places (or when equal nodes swapped, which the check can't tell apart), it
 * runs again with those nodes banned from being put back by key.
 */
function reconcile(next: unknown, counterpart: unknown, shown: TreeIndex): unknown {
    const pass = new Reconcile(shown, new Set());
    const result = pass.node(next, counterpart);
    const twice = pass.reusedByKey.filter((node) => pass.holds(node));
    return twice.length ? new Reconcile(shown, new Set(twice)).node(next, counterpart) : result;
}

/** One pass of reconcile */
class Reconcile {
    /**
     * The containers without an id that the pass went through in next (a subtree it reused as it is, by its root).
     * Those are the only ones that can hold a node put back by key elsewhere: that node hangs below its nearest
     * ancestor with an id through nodes without one, and that ancestor isn't in next by reference (ids are unique)
     */
    private readonly visited = new Set<Container>();
    /** the shown nodes put back by key (without an id, so they could be anywhere in next as well) */
    readonly reusedByKey: Container[] = [];
    private readonly shown: TreeIndex;
    /** shown nodes not to put back by key: next holds them elsewhere */
    private readonly banned: Set<Container>;

    constructor(shown: TreeIndex, banned: Set<Container>) {
        this.shown = shown;
        this.banned = banned;
    }

    /** whether next holds a shown node: the pass went through it, or through a shown node without an id that holds it */
    holds(node: Container): boolean {
        for (let current: Container|undefined = node; current; current = this.shown.linkOf(current)?.parent) {
            if (this.visited.has(current)) return true;
        }
        return false;
    }

    node(next: unknown, counterpart: unknown): unknown {
        // numbers, strings and the like compare by value: nothing to reuse
        if (!isContainer(next)) return next;
        const id = nodeID(next);
        if (id === undefined) this.visited.add(next);

        const found = (id !== undefined) ? this.shown.nodeOf(id) : counterpart;
        if (found === next) return found;
        const prev = ((id === undefined) && isContainer(found) && this.banned.has(found)) ? undefined : found;
        // only an old node of the same kind (object or array, same id) can be equal to it, or have children to compare
        const sameKind = isContainer(prev) && (Array.isArray(prev) === Array.isArray(next)) && (nodeID(prev) === id);

        // next equals prev when they have the same keys and every child came out as prev's own child
        let equal = sameKind && (Object.keys(next).length === Object.keys(prev).length);
        let copy: Container|null = null;
        for (const key of Object.keys(next)) {
            // the state holds only the id, which sameKind already compared
            if (key === "_s") continue;
            const prevChild = sameKind ? child(prev, key) : undefined;
            const nextChild = (next as Record<string, unknown>)[key];
            const kept = this.node(nextChild, prevChild);
            if (equal && ((kept !== prevChild) || !Object.hasOwn(prev as object, key))) equal = false;
            if (kept !== nextChild) {
                copy ??= Array.isArray(next) ? next.slice() : { ...next };
                (copy as Record<string, unknown>)[key] = kept;
            }
        }
        if (equal) {
            if (id === undefined) this.reusedByKey.push(prev as Container);
            return prev;
        }
        return copy ? Object.freeze(copy) : next;
    }
}
