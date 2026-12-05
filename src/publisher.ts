/**
 * The Publisher: turns a sequence of published trees into streams of messages, a snapshot and then one change per
 * publish (the diff from the tree before), and keeps the selections on them up to date.
 * The Document and the Mirror both offer their stream() and select() through one.
 */
import { diff } from "./json/diff.ts";
import type { PatchOp } from "./json/patch.ts";
import { TreeIndex } from "./json/tree.ts";
import type { AnyValue, ObjectID, Version } from "./types.ts";

// =====================================================================================================================
// 1. Stream messages
// =====================================================================================================================

/** The first message of a stream: the whole document */
export interface SnapshotMessage {
    type: "snapshot";
    docId: ObjectID;
    version: Version;
    /** getData('', {ids: true}) at `version` */
    data: AnyValue;
}

/** A change to the document, valid in the state at `prevVersion` */
export interface ChangeMessage {
    type: "change";
    docId: ObjectID;
    prevVersion: Version;
    version: Version;
    /** who made the change: "local", "remote", or a mirror's source */
    source: string;
    batchId?: string;
    /** the ids of the objects whose content changed (directly or below), ancestors included, never arrays */
    changed: ObjectID[];
    /** plain RFC 6902 ops, without ids */
    ops: PatchOp[];
}

export type StreamMessage = SnapshotMessage | ChangeMessage;

// =====================================================================================================================
// 2. The Publisher
// =====================================================================================================================

export interface PublishMeta {
    /** the version after the change */
    version: Version;
    source: string;
    batchId?: string;
    /** send nothing, and keep the version, when the next tree has no differences (the Mirror's streams) */
    onlyIfChanged?: boolean;
}

export interface PublisherOptions {
    /** a stream with more messages queued than this is errored with "lagging" (default 1000) */
    lagLimit?: number;
    /** called when the last open stream closes, or the last subscribed selection unsubscribes */
    onIdle?: () => void;
}

/**
 * Owns a published tree, its index, its version, and the streams and subscribed selections on it.
 * Each publish of a next tree sends the difference as a change on every stream, then updates the selections.
 */
export class Publisher {
    private readonly docId: ObjectID;
    private current: unknown;
    private currentVersion: Version;
    private treeIndex: TreeIndex;
    private readonly streams = new Set<ReadableStreamDefaultController<StreamMessage>>();
    private readonly selections = new Set<Selection<unknown>>();
    private readonly lagLimit: number;
    private readonly onIdle?: () => void;

    constructor(docId: ObjectID, root: unknown, version: Version, opts: PublisherOptions = {}) {
        this.docId = docId;
        this.current = root;
        this.currentVersion = version;
        this.treeIndex = TreeIndex.of(root);
        this.lagLimit = opts.lagLimit ?? 1000;
        this.onIdle = opts.onIdle;
    }

    get root(): unknown {
        return this.current;
    }

    /** the current tree (as root), for the selections on it */
    tree(): unknown {
        return this.root;
    }

    get version(): Version {
        return this.currentVersion;
    }

    /** the index of the current tree */
    get index(): TreeIndex {
        return this.treeIndex;
    }

    get streamCount(): number {
        return this.streams.size;
    }

    /** the open streams and the subscribed selections */
    get readerCount(): number {
        return this.streams.size + this.selections.size;
    }

    /** Update a selection after each publish (from its first subscriber on) */
    listen(selection: Selection<unknown>): void {
        this.selections.add(selection);
    }

    /** Stop updating a selection (its last subscriber left) */
    unlisten(selection: Selection<unknown>): void {
        if (this.selections.delete(selection)) this.idleCheck();
    }

    /** the snapshot message of the current tree (sent as it is: the tree is frozen) */
    snapshot(): SnapshotMessage {
        return { type: "snapshot", docId: this.docId, version: this.currentVersion, data: this.current };
    }

    /**
     * Make a next tree the current one, and send the change on every stream:
     * when there are ops, or when the version moved (then with empty ops)
     * @returns the message sent, null if none
     */
    publish(next: unknown, meta: PublishMeta): ChangeMessage|null {
        const { ops, changed, scan } = diff(this.current, next);
        const moved = next !== this.current;
        if (moved) {
            this.treeIndex.update(next, scan);
            this.current = next;
        }
        const message = this.send(ops, changed, meta);
        if (moved) for (const selection of [...this.selections]) selection.update();
        return message;
    }

    /** send a change on every stream, when there are ops or the version moved */
    private send(ops: PatchOp[], changed: ObjectID[], meta: PublishMeta): ChangeMessage|null {
        if (!ops.length && (meta.onlyIfChanged || (meta.version === this.currentVersion))) return null;
        const message: ChangeMessage = {
            type: "change", docId: this.docId, prevVersion: this.currentVersion, version: meta.version,
            source: meta.source,
            ...(meta.batchId !== undefined ? { batchId: meta.batchId } : {}),
            changed, ops,
        };
        this.currentVersion = meta.version;
        for (const controller of [...this.streams]) {
            if ((controller.desiredSize ?? 1) <= 0) {
                controller.error(new Error("lagging"));
                this.release(controller);
            } else {
                controller.enqueue(message);
            }
        }
        return message;
    }

    /**
     * A stream of the current tree as snapshot, then every change.
     * It ends when it is cancelled (or a for await loop over it is left) or the signal aborts.
     */
    stream(opts: { signal?: AbortSignal } = {}): ReadableStream<StreamMessage> {
        let controller: ReadableStreamDefaultController<StreamMessage>;
        return new ReadableStream<StreamMessage>({
            start: (c) => {
                controller = c;
                this.adopt(c, opts.signal);
            },
            cancel: () => {
                this.release(controller);
            },
        }, new CountQueuingStrategy({ highWaterMark: this.lagLimit }));
    }

    /**
     * Start a stream that was made elsewhere, as stream() starts its own: the snapshot, then every change, until it
     * is released or the signal aborts. The Mirror uses it for its streams opened before it had a tree (made with a
     * CountQueuingStrategy of the same lagLimit, so they lag as the others do).
     */
    adopt(controller: ReadableStreamDefaultController<StreamMessage>, signal?: AbortSignal): void {
        if (signal?.aborted) {
            controller.close();
            return;
        }
        controller.enqueue(this.snapshot());
        this.streams.add(controller);
        signal?.addEventListener("abort", () => {
            if (this.release(controller)) controller.close();
        }, { once: true });
    }

    /** Stop sending to a stream (its reader cancelled it). Returns false when it wasn't registered */
    release(controller: ReadableStreamDefaultController<StreamMessage>): boolean {
        if (!this.streams.delete(controller)) return false;
        this.idleCheck();
        return true;
    }

    private idleCheck(): void {
        if (!this.readerCount) this.onIdle?.();
    }

    /** end every stream, and stop updating the selections */
    close(): void {
        this.selections.clear();
        for (const controller of [...this.streams]) {
            this.release(controller);
            controller.close();
        }
    }
}

// =====================================================================================================================
// 3. Selections
// =====================================================================================================================

/** Where a selection reads its tree, and how it asks to be updated (a Publisher, or a Document) */
export interface SelectionSource {
    /** the current tree: frozen, unchanged parts are the same objects as in the tree before */
    tree(): unknown;
    /** update the selection after each change, until unlisten */
    listen(selection: Selection<unknown>): void;
    unlisten(selection: Selection<unknown>): void;
}

export interface SelectOptions<T> {
    /** whether two values of the selector are the same, so subscribers aren't told (default Object.is) */
    equals?: (a: T, b: T) => boolean;
}

/**
 * A value derived from a document's state by a selector, which tells its subscribers when it changed.
 * The selector runs once per state (so a derived array is the same object until the state changes) and gets the
 * state as a frozen tree with `_s: {id}` on every object, whose unchanged parts stay the same objects.
 * `get` and `subscribe` are bound, so they can be passed on as they are (to useSyncExternalStore, for example).
 */
export class Selection<T> {
    private readonly source: SelectionSource;
    private readonly selector: (tree: AnyValue) => T;
    private readonly equals: (a: T, b: T) => boolean;
    private readonly subscribers = new Set<{ fn: () => void }>();
    // the selector's result on the tree it last ran on, and the result the subscribers were last told of
    // (a get() in between can compute the next result before update() runs)
    private result: SelectionResult<T>|null = null;
    private seen: SelectionResult<T>|null = null;

    constructor(source: SelectionSource, selector: (tree: AnyValue) => T, opts: SelectOptions<T> = {}) {
        this.source = source;
        this.selector = selector;
        this.equals = opts.equals ?? Object.is;
    }

    /**
     * The selector's value on the current state
     * @throws what the selector threw on it
     */
    get = (): T => {
        const result = this.compute();
        if (result.failed) throw result.error;
        return result.value;
    };

    /**
     * Call fn after each change of the value (not at once). A selector that throws counts as a change: get() then
     * throws. An error fn throws is reported (reportError), and doesn't stop the others.
     * @returns the unsubscribe
     */
    subscribe = (fn: () => void): (() => void) => {
        const subscriber = { fn };
        if (!this.subscribers.size) {
            this.source.listen(this as Selection<unknown>);
            // the result to compare the next one with
            this.seen = this.compute();
        }
        this.subscribers.add(subscriber);
        return () => {
            if (this.subscribers.delete(subscriber) && !this.subscribers.size) {
                this.source.unlisten(this as Selection<unknown>);
            }
        };
    };

    /** The state changed: compute the value again, and tell the subscribers when it changed */
    update(): void {
        const result = this.compute();
        const seen = this.seen;
        if (seen && !seen.failed && !result.failed && (seen.value === result.value)) return;
        this.seen = result;
        for (const { fn } of [...this.subscribers]) {
            try {
                fn();
            } catch (e) {
                report(e);
            }
        }
    }

    /** the result on the current tree, with the value before when it equals it (so it stays the same object) */
    private compute(): SelectionResult<T> {
        const tree = this.source.tree();
        const before = this.result;
        if (before && (before.tree === tree)) return before;
        try {
            const value = this.selector(tree);
            const kept = (before && !before.failed && this.equals(before.value, value)) ? before.value : value;
            this.result = { tree, failed: false, value: kept };
        } catch (error) {
            this.result = { tree, failed: true, error };
        }
        return this.result;
    }
}

/** what a selector gave on a tree: its value, or the error it threw */
type SelectionResult<T> = { tree: unknown; failed: false; value: T } | { tree: unknown; failed: true; error: unknown };

/** report an error without throwing it at the caller */
function report(error: unknown): void {
    const reportError = (globalThis as { reportError?: (e: unknown) => void }).reportError;
    if (reportError) reportError(error);
    else queueMicrotask(() => { throw error; });
}
