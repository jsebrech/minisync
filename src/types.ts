export type Version = string;
export type ClientID = string;
export type ObjectID = string;
export type Timestamp = string;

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
    /** the timestamp that latest update was generated */
    updated: Timestamp;
    /** the version of that latest update */
    version: Version;
}

/** Description of a peer (user that shares a document) */
export interface Peer {
    /** URL to the master index of that peer */
    url: string|null;
    /** The metadata for the last sync with this peer */
    latestUpdate: LatestUpdate|null;
    /** Human-visible description of this peer (copied from their master index) */
    label: string;
}

/** State of a Syncable object, array or Document */
export interface State {
    /** Unique id of this object as known to all peers */
    id: ObjectID;
    /** version of last update */
    u: Version;
    /** timestamp of last change (iso string) */
    t: Timestamp;
    /** for objects and arrays that were moved, their last move */
    m?: Move;
    /** true if this is the state for an array */
    a?: boolean;
    /** for arrays, list of removed objects */
    ri?: ArrayRemovedObject[];
    /**
     * version this object was created in (on this client),
     * if not set it was created in the first version of the document
     */
    c?: Version;
    /** for objects, the time and version each key was last set (a key without one wasn't set since the object was created) */
    k?: KeyStates;
    /** for objects, the time and version each removed key was removed */
    rk?: KeyStates;
}

/** time of a move (decides between concurrent moves), and the version it was made in */
export type Move = [Timestamp, Version];

/** time and version of the last change, by object key */
export interface KeyStates {
    [key: string]: [Timestamp, Version];
}

export interface DocumentState extends State {
    /** the document-level version */
    v?: Version;
    /** the client id for the local client managing the document */
    clientID?: ClientID;
    /** version-tracking for the versions known by remote clients */
    remote?: ClientState[];
    /** list of known peers we sync with */
    peers?: Peer[];
}

export interface ArrayRemovedObject {
    id: string; // object with this state object id
    t: string; // the time it was put in the array, a later placement puts it back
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
 * A value in a document as it is handed to the user: a JSON value, or a Syncable wrapping an object or array
 * (typed as any, so the user can use their data without casts)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the data is arbitrary JSON of the user
export type AnyValue = any;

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
    changes: AnyWithState|null;
    /** The peers the sending client syncs with, only in a full changes object */
    peers?: Peer[];
}

/** version of the format of changes objects (other versions are rejected) */
export const CHANGES_FORMAT_VERSION = 2;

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
