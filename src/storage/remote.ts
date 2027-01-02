import type { Document } from "../document.ts";
import { log, type LogDetails, logIDs, since } from "../helpers/logging.ts";
import { progressOfAll } from "../helpers/progress.ts";
import { idPattern } from "../helpers/uid.ts";
import type { ClientID, DocumentPeer, ObjectID, Peer } from "../types.ts";
import {
    AccessRequiredError, AuthorizationRequiredError, InvalidPeerError, LinkAccessError, MissingFileError,
    type ReadAttempt, RetiredError
} from "./errors.ts";
import { DocumentFolder, OwnFolder, type SavedMasterIndex } from "./remote-folder.ts";
import { createFromFolder, mergeClients } from "./remote-merge.ts";
import {
    adoptPeers, deleteRetiredClient, peersToSave, retireClient, saveDocument, type SaveRemoteOptions
} from "./remote-save.ts";
import type {
    Access, ClientIndex, ClientInfo, FileData, FileHandle, LinkReader, ListClientsOptions, MasterIndex, PeerInfo,
    ProgressFunction, RemoteStore
} from "./types.ts";

// RemoteSync: syncing through cloud drives. This file decides who reads and writes what: which folders a document has
// (in the user's own drive, and in those of peers), which clients and peers to merge, and who is followed. The work is
// done in:
// - remote-folder.ts: the files in the folder of one document
// - remote-merge.ts: from those files to a document
// - remote-save.ts: from a document to those files
// The storage design, with the terms used here, is in docs/design.md.

/** What a folder or prefix of the layout may look like: lower-case letters, digits, `-` and `_` (Dropbox ignores case) */
const NAME_PATTERN = /^[a-z0-9_-]+$/;

/** The folder in a document's folder that attachments live in (see the attachments plan); no other folder may use it */
const ATTACHMENTS_FOLDER = "attachments";

function checkName(kind: string, name: string, allowEmpty: boolean): void {
    if (!name) {
        if (!allowEmpty) throw new Error(`${kind} can't be empty`);
        return;
    }
    if (!NAME_PATTERN.test(name)) {
        throw new Error(`${kind} "${name}" may only have lower-case letters, digits, - and _`);
    }
}

/** The options of `RemoteSync`: the names of the folders in the store (see `inside` for the names inside a document) */
export interface RemoteSyncOptions {
    /** the folder that the documents are in (default "documents"); the same on all of a user's devices */
    folder?: string;
    /** what comes before a document's id in the name of its folder (default "document-", may be empty) */
    documentPrefix?: string;
    /**
     * what comes before a client's id in the name of its folder (default "client-", can't be empty);
     * the same for everyone, as others read these folders behind every link
     */
    clientPrefix?: string;
}

/** The options of `RemoteSync.inside`: the names of the folders inside a document (the same for everyone) */
export interface InsideOptions {
    /** the folder inside the document that its documents are in (default "documents") */
    folder?: string;
    /** what comes before a document's id in the name of its folder (default "document-", may be empty) */
    documentPrefix?: string;
}

interface ShareOptions extends SaveRemoteOptions {
    /** who can read the document (default: anyone with the link) */
    access?: Access;
}

interface MergePeersOptions {
    /** A progress function called to indicate completion while executing, with a parameter from 0 to 1 */
    onProgress?: ProgressFunction;
    /** Called for each peer that was skipped, because its link or a file behind it can't be read */
    onPeerError?: (link: string, error: unknown) => void;
}

/**
 * Syncing documents to remote stores
 */
export class RemoteSync {

    /** the default store where we store documents */
    public readonly store: RemoteStore;
    /** what reads the links of peers: the first one that recognises a link and can read it is used */
    public readonly readers: LinkReader[];

    /** the folder that this sync's documents are in, and what comes before their ids and their clients' ids */
    private readonly folderName: string;
    private readonly documentPrefix: string;
    private readonly clientPrefix: string;
    /**
     * Set for a sync made by `inside`: the document that this sync's documents are inside, and its sync.
     * The peers followed in it are followed in this sync's documents too, as its link covers their folders.
     */
    private parent?: { sync: RemoteSync, documentID: ObjectID, document?: Document };

    constructor(store: RemoteStore, readers: LinkReader[] = [store], options: RemoteSyncOptions = {}) {
        this.store = store;
        this.readers = readers;
        this.folderName = options.folder ?? "documents";
        this.documentPrefix = options.documentPrefix ?? "document-";
        this.clientPrefix = options.clientPrefix ?? "client-";
        checkName("folder", this.folderName, false);
        checkName("documentPrefix", this.documentPrefix, true);
        checkName("clientPrefix", this.clientPrefix, false);
        // a client's folder is next to the attachments folder in every document's folder, so their names can't mix
        if (ATTACHMENTS_FOLDER.startsWith(this.clientPrefix)) {
            throw new Error(`clientPrefix "${this.clientPrefix}" would let a client's folder be called ${ATTACHMENTS_FOLDER}`);
        }
    }

    /**
     * A sync for the documents inside another document's folder: they are saved in that folder, and its link covers
     * them. The peers followed in the document are followed in these too (read from its master index in the drive,
     * or from the document itself if it was never saved); the documents here have a list of their own peers as well,
     * for sharing one of them separately. The names are the same for everyone, as others look for these documents by
     * them behind the document's link.
     * @param document The document, or only its id (for someone who doesn't have it: then there are only the
     * documents' own peers)
     * @param options The names of the folder inside the document and of the documents' folders in it
     */
    public inside(document: Document|ObjectID, options: InsideOptions = {}): RemoteSync {
        const sync = new RemoteSync(this.store, this.readers, {
            folder: options.folder, documentPrefix: options.documentPrefix, clientPrefix: this.clientPrefix
        });
        if (sync.folderName === ATTACHMENTS_FOLDER) {
            throw new Error(`a folder inside a document can't be called ${ATTACHMENTS_FOLDER}`);
        }
        if (sync.folderName.startsWith(this.clientPrefix)) {
            throw new Error(`a folder inside a document can't start with clientPrefix "${this.clientPrefix}", ` +
                "as a client's folder could then have its name");
        }
        sync.parent = {
            sync: this,
            documentID: typeof document === "string" ? document : document.getID(),
            document: typeof document === "string" ? undefined : document
        };
        return sync;
    }

    // =================================================================================================================
    // Listing the documents in the drive
    // =================================================================================================================

    /**
     * List the ids of the documents in the drive, in one request: the folders in this sync's folder whose name is
     * the documentPrefix and an id (folders with another name are left out). For a sync made by `inside`, the
     * documents inside that document's folder.
     */
    public async listDocuments(): Promise<ObjectID[]> {
        const folders = await this.store.listFolders(this.documentsPath());
        return folders.map((folder) => folder.fileName)
            .filter((name) => name.startsWith(this.documentPrefix))
            .map((name) => name.slice(this.documentPrefix.length))
            .filter((id) => idPattern.test(id));
    }

    // =================================================================================================================
    // Saving
    // =================================================================================================================

    /**
     * Saves a document to a remote store for the current client (if changed)
     * @param document The document to save
     * @param options Additional configuration options
     * @return the updated client index in case data was saved (or the master index had missed an earlier save),
     * null otherwise
     *
     * The remote store is organized like this (the names are the options of the constructor, here the defaults):
     * - `documents/`
     *   - `document-{id}/`: all data for a specific document belonging to this store's user
     *     - `client-{id}/`; data for a specific client that the user has synced
     *       - `client-index.json`: index of data parts for this client
     *       - `part-00000XYZ.json`: a changes file for a particular range of versions uploaded by this client
     *       - `part-...`
     *    - `master-index.json`: the index for all the user's clients that have synced to this folder
     * Documents made by `inside` are in a folder inside another document's folder, and their clients' folders are in
     * their own folder, with the same names.
     *
     * The files are private, unless the document is shared (see `share`).
     *
     * If the document was restored from an older copy than what this client saved here, it first merges what it misses.
     */
    public async saveRemote(
        document: Document, options: SaveRemoteOptions = {}
    ): Promise<ClientIndex|null> {
        return saveDocument(this.ownFolder(document.getID()), document, options);
    }

    // =================================================================================================================
    // Creating a document from what was saved
    // =================================================================================================================

    /**
     * Create a document by restoring it from the latest version in a store
     * @param documentID The document's ID
     * @param forClientID Instead of restoring the latest version as a new client,
     * restore as this client ID from that client's remote version
     * @throws if a file of that client is missing (a chain with a gap would silently lose its changes)
     * @throws RetiredError if `forClientID` was retired
     */
    public async createFromRemote(
        documentID: ObjectID, forClientID ?: ObjectID
    ): Promise<Document> {
        const { document, masterIndex } = await createFromFolder(this.ownFolder(documentID), { asClient: forClientID });
        // the master index has this user's peers: those in the parts are older
        document.setPeers(masterIndex.peers ?? []);
        return document;
    }

    /**
     * Create a document from the link of a document that someone shared, as a new client that follows them
     * @param url The link
     * @throws AccessRequiredError if the link can't be read (or another error: see `readLinked`)
     */
    public async createFromUrl(url: string): Promise<Document> {
        const { document, masterIndex } = await createFromFolder(this.linkedFolder(url));
        // sync with them from now on (the first save adds them to the peers that this user already has)
        document.setPeers([
            { url, latestUpdate: masterIndex.latestUpdate, label: masterIndex.label, unsaved: true }
        ]);
        return document;
    }

    /**
     * Create a document that this user doesn't have yet, from the user's own drive or from the peers whose links
     * cover its folder: its own peers (if its master index is in the drive), and the peers followed in the documents
     * it is inside (see `inside`), whose links cover its folder. Useful for a document that someone else added to a
     * document that this user follows. The new document is a new client; its own peers are the ones in its master
     * index in the drive (usually none yet), not the peers of the documents it is inside.
     * @param documentID The document's ID
     * @throws if none of them has the document, or what they have can't be read (the first such error)
     */
    public async createFromPeers(documentID: ObjectID): Promise<Document> {
        // the user's own drive first: another device may have saved the document there
        try {
            return await this.createFromRemote(documentID);
        } catch (e) {
            if (!(e instanceof MissingFileError)) throw e;
        }
        const peerFolders = await this.peerFolders(documentID);
        const errors: unknown[] = [];
        for (const { folder } of peerFolders) {
            try {
                const { document } = await createFromFolder(folder, { documentID });
                // the peers of the lists above, not the source's own peers (see `inside`)
                document.setPeers(peerFolders.filter(({ ownPeer }) => ownPeer).map(({ peer }) => peer));
                return document;
            } catch (e) {
                errors.push(e);
            }
        }
        const failed = errors.find((e): e is Error => e instanceof Error && !(e instanceof MissingFileError));
        if (failed) throw failed;
        throw new MissingFileError("the document is not in the drive, and none of the peers followed has it");
    }

    // =================================================================================================================
    // Merging what others saved
    // =================================================================================================================

    /**
     * Merge changes from this user's other clients in a remote store.
     * A client whose files can't be read is skipped (and logged): a later merge tries it again.
     * @param document The document to merge changes into (this is modified by this operation!)
     * @param onProgress A function called to indicate progress of this operation (optional).
     * @return The document after the changes are applied to it
     */
    public async mergeFromRemoteClients(
        document: Document,
        onProgress?: ProgressFunction
    ): Promise<Document> {
        const start = performance.now();
        // get master index to find a list of our clients
        // (none if the document was never saved to this store)
        const listed = Object.entries((await this.getMasterIndex(document.getID()))?.clients ?? {});
        // filter to those clients we need to sync with (are newer than we've synced with), never a retired one
        const clients = listed.filter(([clientID, client]) => {
            if (client.retired) return false;
            const received = document.getLastReceived(clientID);
            return !received || received < client.lastReceived;
        }).map((v) => v[0]);
        // our own files only have something new if the document was restored from an older copy. They go first, so that
        // its changes have their new versions before it is compared with what others received
        const ownID = document.getClientID();
        clients.sort((a, b) => Number(b === ownID) - Number(a === ownID));

        onProgress?.(0.1);
        const folder = this.ownFolder(document.getID());
        // note: we read only a subset of the clients here, even though the master index may be out of date
        // (mid-update) because it would slow us down a lot and it should fix itself on the next sync.
        await mergeClients(document, clients.map((clientID) => ({
            folder, clientID, skip: (e) => logSkipped(document, { client: clientID }, e)
        })), (completion) => onProgress?.(0.1 + 0.8 * completion));
        onProgress?.(1);
        log("debug", "remote: merge", () => ({
            ...logIDs(document), from: "clients", listed: listed.length,
            newer: clients.length, duration: since(start),
        }));
        return document;
    }

    /**
     * Merge changes from other users.
     * A peer that can't be read is skipped (and logged): a later merge tries it again.
     * For a document made by `inside`, this reads both its own peers and the peers followed in the documents it is
     * inside (see `inside`): behind their links, this document is at the path of its folder in theirs. A peer who
     * doesn't have the document yet is skipped without an error.
     * @param document The document to merge changes into (this is modified by this operation!)
     * @param options.onProgress A function called to indicate progress of this operation
     * @param options.onPeerError A function called with the link of each peer that was skipped, and why:
     * an `AccessRequiredError` when the link can't be read, or the error of what is behind it
     * @return The document after the changes are applied to it
     */
    public async mergeFromRemotePeers(
        document: Document,
        { onProgress, onPeerError }: MergePeersOptions = {}
    ): Promise<Document> {
        const start = performance.now();
        // the document's own peers (also those that aren't saved yet), and those of the documents it is inside
        const peerFolders = await this.peerFolders(document.getID(), document);
        // (the link isn't logged, as it gives access to the data)
        const skip: SkipPeer = (link, who, error) => {
            onPeerError?.(link, error);
            logSkipped(document, who, error);
        };

        onProgress?.(0.1);
        const indexes = await readPeerIndexes(
            document, peerFolders, skip, (completion) => onProgress?.(0.1 + 0.3 * completion));
        await this.refreshLabels(document, indexes);
        // filter to those peers we need to sync with (are newer than we've synced with)
        const newer = indexes.filter(({ masterIndex }) => !document.isNewerThan(masterIndex.latestUpdate));

        onProgress?.(0.4);
        // for every peer, read the chain of the latest updated client of that peer
        // (this should already contain the clientState of the clients we know)
        await mergeClients(document, newer.map(({ peer, folder, position, masterIndex }) => {
            const { clientID } = masterIndex.latestUpdate;
            return {
                folder, clientID,
                skip: (e) => skip(peer.url, { peer: position, client: clientID }, e)
            };
        }), (completion) => onProgress?.(0.4 + 0.5 * completion));
        onProgress?.(1);
        log("debug", "remote: merge", () => ({
            ...logIDs(document), from: "peers", listed: peerFolders.length, newer: newer.length, duration: since(start),
        }));
        return document;
    }

    /**
     * Keep the labels that the peers changed (usually none, and then nothing is written). Only of the document's own
     * peers: the labels of the peers of the documents it is inside belong to their lists
     */
    private async refreshLabels(document: Document, indexes: PeerIndex[]): Promise<void> {
        const labels = new Map(indexes
            .filter(({ ownPeer, peer, masterIndex }) =>
                ownPeer && typeof masterIndex.label === "string" && masterIndex.label !== peer.label)
            .map(({ peer, masterIndex }) => [peer.url, masterIndex.label]));
        if (labels.size === 0) return;
        const relabel = (peers: Peer[]) => {
            for (const peer of peers) peer.label = labels.get(peer.url) ?? peer.label;
        };
        relabel(document.getPeers());
        // (peers that aren't saved yet are not in there)
        await this.ownFolder(document.getID()).writeMasterIndex((masterIndex, file) => {
            if (!file) return false;
            relabel(masterIndex.peers ?? []);
        });
    }

    // =================================================================================================================
    // Sharing, and following peers
    // =================================================================================================================

    /**
     * Share a document: save it (also the unsaved edits), and make it readable for others, with everything that any of
     * this user's clients save from then on. Calling it again gives the same link, and a new one if the old one was
     * turned off at the provider.
     *
     * Who can read the document also sees the links of the peers that this user follows, and the names of the devices.
     * @param options Who can read it (by default anyone with the link), and the options of `saveRemote`
     * @return The link, for `createFromUrl` or `addPeer` of the others
     * @throws UnsupportedAccessError if the store or the account can't share this way
     */
    public async share(
        document: Document, { access = { mode: "link" }, ...options }: ShareOptions = {}
    ): Promise<string> {
        await this.saveRemote(document, options);
        const folder = this.ownFolder(document.getID());
        const link = await this.store.shareFolder(folder.path, access);
        await folder.writeMasterIndex((masterIndex) => {
            masterIndex.url = link;
        });
        return link;
    }

    /**
     * Stop sharing a document: turn off its link, and stop following all peers. Others keep the copy they have.
     * When it fails halfway, the link is already off, and calling it again finishes it.
     */
    public async unshare(document: Document): Promise<void> {
        const documentID = document.getID();
        const folder = this.ownFolder(documentID);
        const link = await this.getSharedLink(documentID);
        // first, so that a failure after it leaves a document that looks shared but is private, not the other way around
        await this.store.unshareFolder(folder.path);
        const stored = await folder.writeMasterIndex((masterIndex, file) => {
            if (!file) return false;
            // another device shared the document again in the meantime: the link and the peers are its own
            if (masterIndex.url !== null && masterIndex.url !== link) return false;
            masterIndex.url = null;
            masterIndex.peers = [];
        });
        document.setPeers(stored?.peers ?? []);
    }

    /** The link of a shared document, null if it is private (or was never saved to this store) */
    public async getSharedLink(documentID: ObjectID): Promise<string|null> {
        const masterIndex = await this.getMasterIndex(documentID);
        return masterIndex?.url ?? null;
    }

    /**
     * Follow someone who shared this document: `mergeFromRemotePeers` merges what they save from then on. It is written
     * to the store right away, for all of the user's devices, or at the first save of a document that was never saved.
     * If the same person was followed through another link, the new link takes its place.
     * @param link Their link, which `share` gave them
     * @throws (changing nothing) AccessRequiredError if the link can't be read (or another error: see `readLinked`),
     * InvalidPeerError if it is to another document, or the user's own, and RetiredError for a retired client
     */
    public async addPeer(document: Document, link: string): Promise<void> {
        const theirs = await this.linkedFolder(link).getSavedIndex();
        if (theirs.documentID !== document.getID()) throw new InvalidPeerError(link, "other-document");
        // the same person: their client that we know of is a client there (retired ones stay listed)
        const isSame = ({ url, latestUpdate }: Peer) =>
            url === link || (!!latestUpdate && Object.hasOwn(theirs.clients, latestUpdate.clientID));
        const added = { url: link, latestUpdate: theirs.latestUpdate, label: theirs.label };
        const stored = await this.ownFolder(document.getID()).writeMasterIndex((masterIndex, file) => {
            if (masterIndex.clients[document.getClientID()]?.retired) throw new RetiredError(document.getClientID());
            if ([document.getClientID(), ...Object.keys(masterIndex.clients)].some((id) => Object.hasOwn(theirs.clients, id))) {
                throw new InvalidPeerError(link, "own-link");
            }
            if (!file) return false;
            masterIndex.peers = replacePeer(peersToSave(document, masterIndex), isSame, added);
        });
        // the document has it too, to be written by the first save if there is no master index yet
        document.setPeers(replacePeer(document.getPeers(), isSame, { ...added, unsaved: true }));
        if (stored) adoptPeers(document, stored.peers);
    }

    /**
     * List the saved peers of a document, with their latest labels, from the master index
     * (empty if the document was never saved to this store)
     */
    public async listPeers(document: Document): Promise<PeerInfo[]> {
        const masterIndex = await this.getMasterIndex(document.getID());
        return (masterIndex?.peers ?? []).map(({ url, label }) => ({ url, label }));
    }

    // =================================================================================================================
    // This user's clients
    // =================================================================================================================

    /**
     * List this user's clients of a document, with their names and when they last saved, from the master index
     * (empty if the document was never saved to this store)
     * @param options.includeRetired Also list the retired clients, after the others, with when and by whom
     */
    public async listClients(
        document: Document, { includeRetired = false }: ListClientsOptions = {}
    ): Promise<ClientInfo[]> {
        const masterIndex = await this.getMasterIndex(document.getID());
        const clients: ClientInfo[] = Object.entries(masterIndex?.clients ?? {}).map(([clientID, client]) => ({
            clientID, label: client.label, ours: clientID === document.getClientID(), updated: client.updated,
            ...(client.retired ? { retired: { ...client.retired } } : {})
        }));
        // the retired ones after the others
        return [
            ...clients.filter((client) => !client.retired),
            ...(includeRetired ? clients.filter((client) => client.retired) : [])
        ];
    }

    /**
     * Retire one of this user's clients from the store: its entry in the master index is marked as retired,
     * nobody reads it from then on, and its next save throws a `RetiredError`. Deletes nothing.
     *
     * Only when the document's saved chain has everything the client saved (merge it with `mergeFromRemoteClients`
     * and `saveRemote` first), so that its data stays in a chain that readers read: the document has nothing
     * unsaved, and has received everything the client saved. Retiring a client that is already retired does nothing.
     * @throws (retiring nothing) with unsaved edits, when the document doesn't have the client's data, for the
     * document's own client, for a client id that isn't one of this store's (such as a peer's), and for a store
     * that gives no revisions (without conditional writes, a save of the client could undo the retirement)
     */
    public async retireClient(document: Document, clientID: ClientID): Promise<void> {
        return retireClient(this.ownFolder(document.getID()), document, clientID);
    }

    /**
     * Delete every file in the folder of a retired client (it stays listed as retired).
     * Safe to call again, also after an interrupted call: it deletes what is left.
     * @throws (deleting nothing) for a client that isn't retired
     */
    public async deleteRetiredClient(document: Document, clientID: ClientID): Promise<void> {
        return deleteRetiredClient(this.ownFolder(document.getID()), document, clientID);
    }

    // =================================================================================================================
    // The indexes, as they are stored
    // =================================================================================================================

    /** The master index of a document in the user's own store, null if it was never saved there */
    public async getMasterIndex(documentID: ObjectID): Promise<MasterIndex|null> {
        return this.ownFolder(documentID).getMasterIndex();
    }

    /** The index of one of the user's clients of a document in their own store, null if it never saved there */
    public async getClientIndex(documentID: ObjectID, clientID: ClientID): Promise<ClientIndex|null> {
        return this.ownFolder(documentID).getClientIndex(clientID);
    }

    // =================================================================================================================
    // Where documents are: in the user's own store, and behind the links of peers
    // =================================================================================================================

    /** The path of the folder that this sync's documents are in */
    private documentsPath(): string[] {
        const base = this.parent ? this.parent.sync.ownFolder(this.parent.documentID).path : [];
        return [...base, this.folderName];
    }

    /** The folder of a document in the user's own store: the one place that decides where documents are */
    private ownFolder(documentID: ObjectID): OwnFolder {
        return new OwnFolder(
            this.store, [...this.documentsPath(), this.documentPrefix + documentID], this.clientPrefix, documentID);
    }

    /** The folder of a document that someone shared */
    private linkedFolder(link: string): DocumentFolder {
        return new DocumentFolder((file) => this.readLinked(link, file), [], this.clientPrefix);
    }

    /**
     * Read a file behind a link, with the first reader that recognises the link and can read it
     * @throws the error that says what the user can do about it: an `AuthorizationRequiredError` if a reader needs a
     * new login, else a network or server error (or an `UnsupportedAccessError`) of a reader as it is, else an
     * `AccessRequiredError`
     */
    private async readLinked(link: string, file: FileHandle): Promise<FileData|null> {
        const attempts: ReadAttempt[] = [];
        for (const reader of this.readers) {
            if (!reader.isValidLink(link)) continue;
            try {
                return await reader.getLinkedFile(link, file);
            } catch (error) {
                attempts.push({ reader, error });
            }
        }
        const { error } = attempts.find((attempt) => attempt.error instanceof AuthorizationRequiredError)
            ?? attempts.find((attempt) => !(attempt.error instanceof LinkAccessError))
            ?? { error: new AccessRequiredError(link, attempts) };
        throw error;
    }

    /**
     * The folders that this document has in the drives of others: of its own peers, and (for a document made by
     * `inside`) of the peers followed in the documents it is inside, recursively, as their links cover it too
     * @param document Without it (when creating it), its own peers are only those in the master index
     */
    private async peerFolders(documentID: ObjectID, document?: Document): Promise<PeerFolder[]> {
        const masterIndex = await this.getMasterIndex(documentID);
        // those in the master index, and those added to the document since its last save
        const ownPeers = document ? peersToSave(document, masterIndex) : (masterIndex?.peers ?? []);
        const folders: PeerFolder[] = ownPeers.map(
            (peer) => ({ peer, folder: this.linkedFolder(peer.url), ownPeer: true }));
        if (this.parent) {
            // behind a link that covers the parent document, this document is in its folder, in this sync's folder
            const here = [this.folderName, this.documentPrefix + documentID];
            const above = await this.parent.sync.peerFolders(this.parent.documentID, this.parent.document);
            for (const { peer, folder } of above) {
                folders.push({ peer, folder: folder.inside(here), ownPeer: false });
            }
        }
        return folders;
    }

}

// =====================================================================================================================
// Helpers
// =====================================================================================================================

/** A peer, and the folder that the document has in their drive */
interface PeerFolder {
    peer: Peer;
    /** the document's folder behind the peer's link */
    folder: DocumentFolder;
    /**
     * Whether the peer is followed in the document itself: their link is then to this folder. Otherwise they are
     * followed in a document that this one is inside, and may not have this one yet
     */
    ownPeer: boolean;
}

/** A peer who has the document, with their master index of it */
interface PeerIndex extends PeerFolder {
    /** the peer's place in the list, to log instead of the link (which gives access to the data) */
    position: number;
    masterIndex: SavedMasterIndex;
}

/** Called for a peer that can't be read, with their link, what to log about them, and why */
type SkipPeer = (link: string, who: LogDetails, error: unknown) => void;

/** Read the master indexes of peers, all at the same time, leaving out those that don't have the document */
async function readPeerIndexes(
    document: Document, peerFolders: PeerFolder[], skip: SkipPeer, onProgress: ProgressFunction
): Promise<PeerIndex[]> {
    const progress = progressOfAll(peerFolders.length, onProgress);
    const indexes = await Promise.all(peerFolders.map(async (peerFolder, position): Promise<PeerIndex|null> => {
        const { peer, folder, ownPeer } = peerFolder;
        try {
            // it is an error if a link to the document has none, but not if a link to what it is inside has none
            const masterIndex = ownPeer ? await folder.getSavedIndex() : await folder.findSavedIndex();
            if (masterIndex && !ownPeer && masterIndex.documentID !== document.getID()) {
                // at this path behind their link is another document, not this one
                logSkipped(document, { peer: position },
                    new Error(`the master index there is of another document (${masterIndex.documentID})`));
                return null;
            }
            progress(position)(1);
            return masterIndex && { ...peerFolder, position, masterIndex };
        } catch (e) {
            skip(peer.url, { peer: position }, e);
            return null;
        }
    }));
    return indexes.filter((index) => index !== null);
}

/** Log that a client or peer is skipped, because it couldn't be read */
function logSkipped(document: Document, who: LogDetails, error: unknown): void {
    log("warn", "remote: skipped", () => ({ ...logIDs(document), ...who, error }));
}

/** Put a peer in the place of those that are the same person, or at the end if there are none */
function replacePeer<P extends DocumentPeer>(peers: P[], isSame: (peer: Peer) => boolean, added: P): P[] {
    const place = peers.findIndex(isSame);
    const others = peers.filter((peer) => !isSame(peer));
    others.splice(place < 0 ? others.length : place, 0, added);
    return others;
}

