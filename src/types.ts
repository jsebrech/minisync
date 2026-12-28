import type { PatchOp } from "./json/patch.ts";
import type { StreamMessage } from "./publisher.ts";

export type Version = string;
export type ClientID = string;
export type ObjectID = string;
/**
 * The time of a change inside a document, which merging compares as a string ("latest change wins"): UTC as
 * `YYYYMMDDhhmmss` (`dateToString`), or for the change of a key, a placement or a removal, followed by a counter
 * (`YYYYMMDDhhmmss.NNNN`, from `nextTime`) that makes each change later than the previous one, also within the same
 * second. Internal: the format is part of how merging works, and is kept short because every key carries one.
 */
export type Timestamp = string;
/**
 * A time in the store's files and in what `RemoteSync` returns (when a client saved, or was retired): ISO 8601 in
 * UTC to the millisecond, as `Date.toISOString()` gives it (`2026-12-13T17:39:42.123Z`), so `new Date(time)` reads it.
 * Always this width, so that times compare as strings too.
 */
export type ISOTimestamp = string;

/**
 * Which versions of the documet a remote client is aware of
 */
export interface ClientState {
    /** ID of the remote client */
    clientID: ClientID;
    /** Which version of us was last acknowledged as received by them, undefined if no such version */
    lastAcknowledged?: Version;
    /** Which version of them was last received by us, undefined if no such version */
    lastReceived?: Version;
}

export interface LatestUpdate {
    /** the client ID for a client latest update info (something we have or will sync with) */
    clientID: ClientID;
    /** when that latest update was saved */
    updated: ISOTimestamp;
    /** the version of that latest update */
    version: Version;
}

/** Description of a peer (user that shares a document) */
export interface Peer {
    /** The link to that peer's document */
    url: string;
    /** The metadata for the last sync with this peer */
    latestUpdate: LatestUpdate|null;
    /** Human-visible description of this peer (copied from their master index) */
    label: string;
}

/** A peer in the document's own list */
export interface DocumentPeer extends Peer {
    /** true until a save has written this peer to the master index, which has the list that counts */
    unsaved?: true;
}

/** State of an object or array in a document (its `_s`) */
export interface State {
    /** Unique id of this object as known to all peers */
    id: ObjectID;
    /** version of last update, null if it was never changed on this client (created by merging) */
    u: Version|null;
    /** timestamp of last change ("" if none yet) */
    t: Timestamp;
    /**
     * where this object was placed: when it was created (after the document) or moved to its place,
     * if not set it was created in the first version of the document
     */
    p?: Placement;
    /** for arrays, the objects removed from it */
    ri?: RemovedItems;
    /** for objects, the time and version each key was last set or removed (a key without one wasn't set since the object was created) */
    k?: KeyStates;
}

/**
 * the version an object was placed in (on this client), and if it was moved there, the time of the move
 * (which decides between concurrent moves)
 */
export type Placement = [Version, Timestamp?];

/** time and version of the last change of a key, true as third value if the key was removed */
export type KeyState = [Timestamp, Version, true?];

/** the last change of each key of an object, by key */
export interface KeyStates {
    [key: string]: KeyState;
}

/**
 * State of the document (the `_s` of its root object): also the bookkeeping of the local client.
 * It is kept in the data so the user's object doesn't get other keys, but it isn't sent as part of the `_s`
 * (a changes object has it in its own fields)
 */
export interface DocumentState extends State {
    /** the document-level version */
    v?: Version;
    /** the client id for the local client managing the document */
    clientID?: ClientID;
    /** version-tracking for the versions known by remote clients */
    remote?: ClientState[];
    /** list of known peers we sync with */
    peers?: DocumentPeer[];
}

/** the objects removed from an array, by id: the time they were put in the array (a later placement puts them back) */
export interface RemovedItems {
    [id: ObjectID]: Timestamp;
}

export interface AnyWithState {
    [index: string]: unknown;
    _s: State;
}

/** Where an object or array is in a document */
export interface Located {
    data: AnyWithState;
    /** null for the document */
    parent: AnyWithState|null;
    /** the key in the parent ("" in an array: a position changes, and isn't the same on all clients) */
    key: string;
}

export interface ArrayWithState extends Array<unknown> {
    [index: string]: unknown;
    _s: State;
}

/**
 * The `_s` of an object or array as it is sent in a changes object.
 * Only the key states changed since the version the changes are sent since are included.
 * An object or array in an array that didn't change is sent as a stub, with only its id.
 */
export type SentState = Partial<Omit<State, "id">> & {
    id: ObjectID;
    /** true for an array, which is sent as a SentArray */
    a?: true;
};

/** An object as it is sent in a changes object: its keys that changed, and its state */
export type SentObject = {
    [key: string]: unknown;
    _s: SentState;
};

/** An array as it is sent in a changes object: all of its values, or only the objects and arrays that changed in it */
export type SentArray = {
    _s: SentState;
    v: unknown[];
};

/**
 * A value in a document as it is handed to the user: a JSON value, or a Syncable wrapping an object or array
 * (typed as any, so the user can use their data without casts)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the data is arbitrary JSON of the user
export type AnyValue = any;

/** Options of getData() */
export interface DataOptions {
    /** give every object its id, as `_s: {id}` (arrays get none, JSON can't hold it) */
    ids?: boolean;
}

/**
 * JSON object that carries document changes between clients
 */
export interface ChangesObject {
    /** Allows identifying this as a ChangesObject when untyped */
    _minisync: ChangesObjectVersion;
    /** the document this is a changes object for */
    documentID: ObjectID;
    /** Which client sent these changes */
    sentBy: ClientID;
    /** The client's version the changes were taken from */
    fromVersion: Version;
    /** The state of all peers as known to that client */
    clientStates: ClientState[];
    /** The version starting from which changes are reported, null if starting from the beginning */
    changesSince: Version|null;
    /** The changes themselves */
    changes: SentObject|null;
    /** The peers the sending client syncs with, only in a full changes object */
    peers?: DocumentPeer[];
}

/** version of the format of everything minisync writes: changes objects and index files (other versions are rejected) */
export const FORMAT_VERSION = 2;

export const ObjectDataType = {
    // a changes object
    Changes: "CHANGES",
    // a master index in a remote store (index of all clients)
    MasterIndex: "MASTER-INDEX",
    // a client index in a remote store (index of file parts for one client)
    ClientIndex: "CLIENT-INDEX"
} as const;
export type ObjectDataType = typeof ObjectDataType[keyof typeof ObjectDataType];

export interface ChangesObjectVersion {
    dataType: ObjectDataType;
    /** format version, for future compatibility */
    version: number;
}

/** A batch of ops a mirror sends to its authority */
export interface PatchBatch {
    ops: PatchOp[];
    /** made by the mirror per batch, reused when it is resent */
    batchId: string;
    /** made by the mirror once per tab session */
    source: string;
}

/**
 * The link between a mirror and the authority that holds its Document (a service worker, or a server).
 * Minisync ships none: the app implements it for its wire (postMessage, WebSocket).
 * The rules:
 * 1. Messages come out in the order sent, unchanged, and none are lost silently: when any may have been lost,
 *    the transport reconnects, and the authority sends a new snapshot.
 * 2. A snapshot may come at any time, also without connect().
 * 3. send() resolves when the authority accepted the batch, rejects with a PatchError when it refused it,
 *    and with any other error when the outcome is unknown. It doesn't retry.
 * 4. After connect(), don't deliver an older snapshot that was still on its way: if the next snapshot doesn't have an
 *    edit that was already acknowledged, the mirror takes it as lost, and sends it again.
 * 5. close() ends `messages` for good.
 */
export interface Transport {
    /** every message the authority sends (from doc.stream()), over all reconnects */
    readonly messages: ReadableStream<StreamMessage>;
    /** ask the authority for a new stream, which starts with a snapshot on `messages` */
    connect(): void;
    /** the authority applies the batch: doc.applyPatch(ops, {source, batchId}) */
    send(batch: PatchBatch): Promise<void>;
    /** end `messages` */
    close(): void;
}

/** The options of Document.applyPatch: they only label its change message */
export interface PatchOptions {
    /** who made the change (default "local") */
    source?: string;
    /** passed on in the change message, so the mirror that sent the batch recognises it */
    batchId?: string;
}

/**
 * What the Document and the Mirror both offer, so UI code can work on either.
 * getData differs on purpose: the Document returns a fresh plain copy (with `_s: {id}` only when asked),
 * the Mirror its own frozen, shared nodes, which always carry `_s: {id}` (once confirmed).
 */
export interface PatchTarget {
    /** the value at a JSON Pointer ("" for the whole document), undefined if there is nothing there */
    getData(path?: string, opts?: DataOptions): AnyValue;
    /** the current JSON Pointer of an object, null if it isn't there */
    pathOf(id: ObjectID): string|null;
    /** the id of an object of this document (the Mirror: null for one not confirmed yet) */
    idOf(value: AnyValue): ObjectID|null;
    /**
     * apply JSON Patch ops, all or nothing (throws a PatchError). The Document takes options and returns its
     * version; on the Mirror it is the tab's own edit, without options, and returns nothing
     */
    applyPatch(ops: PatchOp[], opts?: PatchOptions): { version: Version }|void;
    /** a snapshot, then every change */
    stream(opts?: { signal?: AbortSignal }): ReadableStream<StreamMessage>;
    /** a key for an item of a list in a UI: its id, or `new-${index}` for one without (a Mirror's unconfirmed row) */
    keyOf(value: unknown, index: number): string;
}
