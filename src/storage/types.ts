import type { ChangesObjectVersion, ClientID, ISOTimestamp, Peer, Version } from "../types.ts";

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
     * it (see `PutFileOptions`). A store that can't compare revisions reliably leaves it out.
     */
    revision?: string;
}
/**
 * A descriptor for a published file in a remote store
 */
export interface RemoteFileHandle extends FileHandle {
    /** the published url of a file */
    url: string;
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
 * (and then also returns no revisions). A store must never report a conflict that didn't happen.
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
}

/**
 * Storage plugins that are able to publish files on the internet
 * should implement this API. Only RemoteStore instances
 * can be used to share minisync documents between clients of the same user,
 * and with clients of other users.
 */
export interface RemoteStore extends Store {
    /** Upload a file to a store and publish it */
    putFile(file: FileData, options?: PutFileOptions): Promise<RemoteFileHandle>;
    /** Detects whether the given URL can be downloaded by this store */
    canDownloadUrl(url: string): Promise<boolean>;
    /** Downloads the given URL and returns the enclosed data */
    downloadUrl(url: string): Promise<string>;
}

/** Description of a remote client */
export interface RemoteClient {
    /** URL to the client index of that client */
    url: string;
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

/**
 * Master index of all client representations of a document, as kept in a remote store
 */
export interface MasterIndex extends Peer {
    /** file format identifier */
    _minisync: ChangesObjectVersion;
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
/**
 * The client index appended with its published url and that of its master index
 */
export interface RemoteClientIndex extends ClientIndex {
    /** the url where the client index is published */
    url: string|null;
    /** url of the master index */
    masterIndexUrl: string|null;
}

export interface ClientIndexPart {
    /** unique identifier of the part, in ascending order */
    id: number;
    /* contains the data starting from this version */
    fromVersion: Version|null;
    /* ends at this version */
    toVersion: Version|null;
    /** url for remote download of the part */
    url: string|null;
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
    /** url of the peer's master index */
    url: string;
    /** the peer's own name for themselves (their `saveRemote`'s `label`) */
    label: string;
}

/**
 * Called to indicate the completion of the running operation.
 * Parameter is 0 to 1.
 */
export type ProgressFunction = (completion: number) => void;
