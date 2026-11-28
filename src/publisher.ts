/**
 * The Publisher: turns a sequence of published trees into streams of messages, a snapshot and then one change per
 * publish (the diff from the tree before). The Document and the Mirror both offer their stream() through one.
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
    /** called when the last open stream closes */
    onIdle?: () => void;
}

/**
 * Owns a published tree, its index, its version, and the streams open on it.
 * Each publish of a next tree sends the difference as a change on every stream.
 */
export class Publisher {
    private readonly docId: ObjectID;
    private tree: unknown;
    private currentVersion: Version;
    private treeIndex: TreeIndex;
    private readonly streams = new Set<ReadableStreamDefaultController<StreamMessage>>();
    private readonly lagLimit: number;
    private readonly onIdle?: () => void;

    constructor(docId: ObjectID, root: unknown, version: Version, opts: PublisherOptions = {}) {
        this.docId = docId;
        this.tree = root;
        this.currentVersion = version;
        this.treeIndex = TreeIndex.of(root);
        this.lagLimit = opts.lagLimit ?? 1000;
        this.onIdle = opts.onIdle;
    }

    get root(): unknown {
        return this.tree;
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

    /** the snapshot message of the current tree (sent as it is: the tree is frozen) */
    snapshot(): SnapshotMessage {
        return { type: "snapshot", docId: this.docId, version: this.currentVersion, data: this.tree };
    }

    /**
     * Make a next tree the current one, and send the change on every stream:
     * when there are ops, or when the version moved (then with empty ops)
     * @returns the message sent, null if none
     */
    publish(next: unknown, meta: PublishMeta): ChangeMessage|null {
        const { ops, changed, scan } = diff(this.tree, next);
        if (next !== this.tree) {
            this.treeIndex.update(next, scan);
            this.tree = next;
        }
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
        if (!this.streams.size) this.onIdle?.();
        return true;
    }

    /** end every stream */
    close(): void {
        for (const controller of [...this.streams]) {
            this.release(controller);
            controller.close();
        }
    }
}
