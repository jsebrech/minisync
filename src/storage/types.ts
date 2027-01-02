import type { ChangesObjectVersion, ClientID, ISOTimestamp, LatestUpdate, ObjectID, Peer, Version } from "../types.ts";

/**
 * A descriptor for a file in a store
 */
export interface FileHandle {
    /** when joined with a separator this array makes a folder path */
    path: string[];
    /** the filename inside the path that the file is stored as */
    fileName: string;
    /**
     * The store's revision of the file, set by `getFile` and `putFile` when the store can make a write conditional on
     * it (see `PutFileOptions`). A store that can't detect an outdated revision leaves it out.
     */
    revision?: string;
}
/**
 * The data and metadata for a file in a store
 */
export interface FileData extends FileHandle {
    contents: string;
}

/**
 * Options for writing a file.
 *
 * Conditions are best effort: a store enforces `ifRevision` when its backend can, and ignores it otherwise
 * (and then also returns no revisions). It may miss a conflict in rare cases, such as two writes that arrive at the
 * same moment, but it must never report a conflict that didn't happen.
 */
export interface PutFileOptions {
    /**
     * Write only if the file is still at this revision (a string, from `getFile` or `putFile`),
     * or only if the file doesn't exist (`null`). Left out, the file is written unconditionally.
     * A failed condition throws a `ConflictError`, and writes nothing.
     */
    ifRevision?: string | null;
}

/**
 * All storage plugins must implement this API.
 *
 * It implements a basic async files and folders API
 * that should be mappable to local and remote storage API's.
 *
 * Stores that only implement this API can be used only for saving data private to an individual client,
 * and cannot be used to share data between clients.
 */
export interface Store {
    /** Upload a file to a store (privately) */
    putFile(file: FileData, options?: PutFileOptions): Promise<FileHandle>;
    /** Download a file from a store, returns null if no such file exists */
    getFile(file: FileHandle): Promise<FileData|null>;
    /** Delete a file from a store; deleting a file that doesn't exist succeeds */
    deleteFile(file: FileHandle): Promise<void>;
    /** List the files directly in a folder (not those in its subfolders); a missing folder gives [] */
    listFiles(path: string[]): Promise<FileHandle[]>;
    /** List the folders directly in a folder (not those in its subfolders); a missing folder gives [] */
    listFolders(path: string[]): Promise<FileHandle[]>;
}

/** Reads files in folders that others shared */
export interface LinkReader {
    /** Whether this is one of the provider's links: decided by its shape, without a request */
    isValidLink(link: string): boolean;
    /**
     * Read a file in the linked folder (`path` is relative to that folder), returns null if no such file exists
     * @throws LinkAccessError if the provider refuses the link
     */
    getLinkedFile(link: string, file: FileHandle): Promise<FileData|null>;
}

/** Who can read a shared folder: anyone with the link */
export type Access = { mode: "link" };

/**
 * Storage plugins that can share a folder should implement this API. Only RemoteStore instances can be used to share
 * minisync documents between clients of the same user, and with clients of other users.
 *
 * Files are private, until their folder (or one it is in) is shared.
 */
export interface RemoteStore extends Store, LinkReader {
    /**
     * Make a folder readable, with everything in it now and later, and return its link
     * (the existing one, if it has one)
     * @throws UnsupportedAccessError if the store or the account can't share this way
     */
    shareFolder(path: string[], access: Access): Promise<string>;
    /** Make a folder private again: its link stops working (does nothing if it already is private) */
    unshareFolder(path: string[]): Promise<void>;
}

/** Description of a remote client */
export interface RemoteClient {
    /** The version we've last seen of this client */
    lastReceived: Version;
    /** Human-visible description of this client */
    label: string;
    /** When the client last saved */
    updated: ISOTimestamp;
    /**
     * Only for a retired client: when, and by which client (nobody reads a retired client, and it never saves
     * again; never cleared)
     */
    retired?: { at: ISOTimestamp, by: ClientID };
}

/** Group of remote client descriptions, indexed by client id */
export interface RemoteClients {
    [key: string]: RemoteClient;
}

/** Master index of all client representations of a document, as kept in a remote store */
export interface MasterIndex {
    /** file format identifier */
    _minisync: ChangesObjectVersion;
    /** the link to the document's folder while the document is shared, and otherwise null */
    url: string|null;
    /** Human-visible description of this user, as peers see it */
    label: string;
    /** the client that saved last (null only before the first save) */
    latestUpdate: LatestUpdate|null;
    /** the document this is the index of */
    documentID: ObjectID;
    /**
     * The app's own metadata about the document, such as its type and title (set by `saveRemote`'s `metadata`,
     * kept by a save without it, and replaced as a whole by the last save with it). minisync only keeps it; it is
     * up to the app what is in it
     */
    metadata?: Record<string, unknown>;
    /** List of all the clients of this peer, the retired ones included */
    clients: RemoteClients;
    /** List of all the other peers' clients this peer knows */
    peers: Peer[];
}

/**
 * Client index of parts belonging to a particular client in a remote store
 */
export interface ClientIndex {
    /** file format identifier */
    _minisync: ChangesObjectVersion;
    /** version that was last saved for this client */
    latest: Version;
    /** when the last save with changes occurred */
    updated: ISOTimestamp;
    /** ID of the client that owns this folder */
    clientID: ClientID;
    /** user-readable description of the client */
    clientName: string;
    /** the data parts that are saved for this client */
    parts: ClientIndexPart[];
}
export interface ClientIndexPart {
    /** unique identifier of the part, in ascending order */
    id: number;
    /* contains the data starting from this version */
    fromVersion: Version|null;
    /* ends at this version */
    toVersion: Version|null;
    /** size in bytes (indicative) */
    size: number;
}

/** A client of this user, as `RemoteSync.listClients` lists it */
export interface ClientInfo {
    clientID: ClientID;
    /** the client's name, from the last save that gave one (`saveRemote`'s `clientName`) */
    label: string;
    /** true for the client of the document it was listed for */
    ours: boolean;
    /** when it last saved */
    updated: ISOTimestamp;
    /** only with `includeRetired`, for a retired client: when it was retired, and by which client */
    retired?: { at: ISOTimestamp, by: ClientID };
}

/** Options for `RemoteSync.listClients` */
export interface ListClientsOptions {
    /** also list the retired clients, after the others (default false) */
    includeRetired?: boolean;
}

/** A peer (another user sharing the document), as `RemoteSync.listPeers` lists it */
export interface PeerInfo {
    /** the link to the peer's document */
    url: string;
    /** the peer's own name for themselves (their `saveRemote`'s `label`) */
    label: string;
}

/**
 * Called to indicate the completion of the running operation.
 * Parameter is 0 to 1.
 */
export type ProgressFunction = (completion: number) => void;
