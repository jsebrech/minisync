import { Document } from "../document.ts";
import { checkFormatVersion } from "../helpers/format-version.ts";
import { log, type LogDetails, logIDs, since } from "../helpers/logging.ts";
import {
    type ChangesObject, type ClientID, type DocumentPeer, FORMAT_VERSION, type LatestUpdate, ObjectDataType, type ObjectID, type Peer,
    type Version
} from "../types.ts";
import {
    AccessRequiredError, AuthorizationRequiredError, ConflictError, InvalidPeerError, LinkAccessError,
    MissingFileError, type ReadAttempt, RetiredError
} from "./errors.ts";
import type {
    Access, ClientIndex, ClientIndexPart, ClientInfo, FileData, FileHandle, LinkReader, ListClientsOptions, MasterIndex,
    PeerInfo, ProgressFunction, RemoteStore
} from "./types.ts";

// 1 MB
const DEFAULT_PART_SIZE_LIMIT = 1024 * 1024;
// how many times the master index is written before a save gives up on conflicts with other saves
const MASTER_INDEX_ATTEMPTS = 3;
// the random wait before a retry is up to this many ms, doubling with each attempt: about one round trip to an online
// store, so that saves that conflicted (three devices or more) spread out over the time between reading and writing
const RETRY_DELAY = 250;

/**
 * Per document, store and client index path, the revision of the client index last written for that document, to
 * detect another document saving under the same client id (only when the store returns revisions). Kept per document
 * and path rather than per RemoteSync, so that several RemoteSyncs saving the same document in the same place (such
 * as two `inside` calls for the same document and folder) don't look like two writers.
 */
const clientIndexRevisions = new WeakMap<Document, WeakMap<RemoteStore, Map<string, string>>>();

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

/**
 * Syncing documents to remote stores
 */
export class RemoteSync {

    /** the default store where we store documents */
    public readonly store: RemoteStore;
    /** what reads the links of peers: the first one that recognises a link and can read it is used */
    public readonly readers: LinkReader[];

    /** the folder that this sync's documents are in, and what comes before their ids and their clients' ids */
    private readonly folder: string;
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
        this.folder = options.folder ?? "documents";
        this.documentPrefix = options.documentPrefix ?? "document-";
        this.clientPrefix = options.clientPrefix ?? "client-";
        checkName("folder", this.folder, false);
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
        const folder = options.folder ?? "documents";
        const documentPrefix = options.documentPrefix ?? "document-";
        checkName("folder", folder, false);
        checkName("documentPrefix", documentPrefix, true);
        if (folder === ATTACHMENTS_FOLDER) {
            throw new Error(`a folder inside a document can't be called ${ATTACHMENTS_FOLDER}`);
        }
        if (folder.startsWith(this.clientPrefix)) {
            throw new Error(`a folder inside a document can't start with clientPrefix "${this.clientPrefix}", ` +
                "as a client's folder could then have its name");
        }
        const sync = new RemoteSync(this.store, this.readers, {
            folder, documentPrefix, clientPrefix: this.clientPrefix
        });
        sync.parent = {
            sync: this,
            documentID: typeof document === "string" ? document : document.getID(),
            document: typeof document === "string" ? undefined : document
        };
        return sync;
    }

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
        const logSave = (result: "written"|"unchanged"|"failed", version?: Version, error?: unknown) =>
            log("debug", "remote: save", () => ({ ...logIDs(document), result, version, error }));
        try {
            // what have we stored before?
            const clientIndexHandle = {
                path: this.pathFor(document.getID(), document.getClientID()),
                fileName: "client-index.json"
            };
            const clientIndexFile = await this.store.getFile(clientIndexHandle);
            let clientIndex = parseJsonAs<ClientIndex>(clientIndexFile, ObjectDataType.ClientIndex);
            // a first save, or a client whose files were deleted after it was retired: that one writes nothing
            if (!clientIndexFile) await this.throwIfRetired(document);
            // the client index has only one writer: this document. When someone else wrote it since this document did,
            // another document saves under the same client id, and saving would overwrite its parts.
            // (a missing client index is no other writer: its files were deleted, and this save starts them again)
            const key = [...clientIndexHandle.path, clientIndexHandle.fileName].join("/");
            let revisions = clientIndexRevisions.get(document);
            if (!revisions) clientIndexRevisions.set(document, revisions = new WeakMap());
            let byPath = revisions.get(this.store);
            if (!byPath) revisions.set(this.store, byPath = new Map());
            const lastWritten = clientIndexFile ? byPath.get(key) : undefined;
            if (lastWritten !== undefined && clientIndexFile?.revision !== undefined && clientIndexFile.revision !== lastWritten) {
                throw twoWritersError(document);
            }
            // written only if still at the revision read (or missing, for a new client), when the store supports that
            const ifRevision = lastWritten ?? (clientIndexFile ? clientIndexFile.revision : null);
            const onProgress = options.onProgress || defaultProgress;
            onProgress(0.2); // 1 of 5 steps done
            // if we've never written to this store for this client, create a fresh client index
            if (!clientIndex) {
                clientIndex = newClientIndex(document.getClientID(), options.clientName);
            }
            // a later save than the document knows of. If it wrote that itself, only the end of that save failed
            if (lastWritten === undefined && clientIndex.latest > (lastReceived(document, clientIndex.clientID) ?? "")) {
                await this.mergeOwnFiles(document);
            }
            if (clientIndex.latest && document.getDocVersion() <= clientIndex.latest) {
                // only what differs from the stored master index (usually nothing)
                if (await this.updateMasterIndex(document, clientIndex, options, false)) {
                    onProgress(1);
                    logSave("unchanged", clientIndex.latest);
                    return null;
                }
                // an earlier save didn't get to the master index: write the indexes again, without a part
            } else {
                await this.writePart(document, clientIndex, options);
            }
            onProgress(0.4); // 2 of 5 steps done
            // update the client index and master index
            clientIndex.updated = new Date().toISOString();
            if (options.clientName) clientIndex.clientName = options.clientName;
            let savedClientIndex;
            try {
                savedClientIndex = await this.store.putFile(
                    { ...clientIndexHandle, contents: JSON.stringify(clientIndex) }, { ifRevision });
            } catch (e) {
                // not retried: the other writer's history can't be merged with this one
                // (or the client was retired, and its files deleted while it saved)
                if (e instanceof ConflictError) {
                    await this.throwIfRetired(document);
                    throw twoWritersError(document);
                }
                // the write may have happened with its reply lost: the next save takes the revision it reads
                byPath.delete(key);
                throw e;
            }
            if (savedClientIndex.revision !== undefined) {
                byPath.set(key, savedClientIndex.revision);
            } else {
                byPath.delete(key);
            }
            onProgress(0.6); // 3 of 5 steps done
            await this.updateMasterIndex(
                document, clientIndex, options, true,
                () => onProgress(0.8)); // 4 of 5 steps done: the master index was read (retries don't count again)
            onProgress(1);
            logSave("written", clientIndex.latest);
            return clientIndex;
        } catch (e) {
            logSave("failed", document.getState().v, e);
            throw e;
        }
    }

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
        const link = await this.store.shareFolder(this.pathFor(document.getID()), access);
        await this.writeMasterIndex(document, (masterIndex) => {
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
        const link = await this.getSharedLink(documentID);
        // first, so that a failure after it leaves a document that looks shared but is private, not the other way around
        await this.store.unshareFolder(this.pathFor(documentID));
        let peers: Peer[] = [];
        await this.writeMasterIndex(document, (masterIndex, file) => {
            peers = [];
            if (!file) return false;
            // another device shared the document again in the meantime: the link and the peers are its own
            if (masterIndex.url !== null && masterIndex.url !== link) {
                peers = masterIndex.peers ?? [];
                return false;
            }
            masterIndex.url = null;
            masterIndex.peers = [];
        });
        document.setPeers(peers);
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
        const theirs = await readMasterIndex(this.linkedFiles(link));
        if (theirs.documentID !== document.getID()) throw new InvalidPeerError(link, "other-document");
        // the same person: their client that we know of is a client there (retired ones stay listed)
        const isSame = ({ url, latestUpdate }: Peer) =>
            url === link || (!!latestUpdate && Object.hasOwn(theirs.clients, latestUpdate.clientID));
        const added = { url: link, latestUpdate: theirs.latestUpdate, label: theirs.label };
        let saved: Peer[]|null = null;
        await this.writeMasterIndex(document, (masterIndex, file) => {
            if (masterIndex.clients[document.getClientID()]?.retired) throw new RetiredError(document.getClientID());
            if ([document.getClientID(), ...Object.keys(masterIndex.clients)].some((id) => Object.hasOwn(theirs.clients, id))) {
                throw new InvalidPeerError(link, "own-link");
            }
            saved = null;
            if (!file) return false;
            saved = masterIndex.peers = replacePeer(peersToSave(document, masterIndex), isSame, added);
        });
        // the document has it too, to be written by the first save if there is no master index yet
        document.setPeers(replacePeer(document.getPeers(), isSame, { ...added, unsaved: true }));
        if (saved) adoptPeers(document, saved);
    }

    /** The link of a shared document, null if it is private (or was never saved to this store) */
    public async getSharedLink(documentID: ObjectID): Promise<string|null> {
        const masterIndex = await this.getMasterIndex(documentID);
        return masterIndex?.url ?? null;
    }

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
        const { document, masterIndex } = await restoreFrom(this.ownFiles(documentID), forClientID, this.clientPrefix);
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
        const { document, masterIndex } = await restoreFrom(this.linkedFiles(url), undefined, this.clientPrefix);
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
        const covering = await this.coveringPeers(documentID);
        const errors: unknown[] = [];
        for (const { peer, prefix } of covering) {
            try {
                const { document } = await restoreFrom(
                    this.linkedFiles(peer.url, prefix), undefined, this.clientPrefix, documentID);
                // the peers of the lists above, not the source's own peers (see `inside`)
                document.setPeers(covering.filter((source) => source.direct).map((source) => source.peer));
                return document;
            } catch (e) {
                errors.push(e);
            }
        }
        const failed = errors.find((e): e is Error => e instanceof Error && !(e instanceof MissingFileError));
        if (failed) throw failed;
        throw new MissingFileError("the document is not in the drive, and none of the peers followed has it");
    }

    /**
     * Merge changes from this user's other clients in a remote store.
     * A client whose files can't be read is skipped (and logged): a later merge tries it again.
     * @param document The document to merge changes into (this is modified by this operation!)
     * @param onProgress A function called to indicate progress of this operation (optional).
     * @return The document after the changes are applied to it
     */
    public async mergeFromRemoteClients(
        document: Document,
        onProgress: ProgressFunction = defaultProgress
    ): Promise<Document> {
        const start = performance.now();
        // get master index to find a list of our clients
        // (none if the document was never saved to this store)
        const listed = Object.entries((await this.getMasterIndex(document.getID()))?.clients ?? {});
        const clientStates = document.getClientStates();

        // filter to those clients we need to sync with (are newer than we've synced with), never a retired one
        const clients = listed.filter(([clientID, client]) => {
            if (client.retired) return false;
            const previous = clientStates.find((s) => s.clientID === clientID);
            return !previous || !previous.lastReceived || previous.lastReceived < client.lastReceived;
        }).map((v) => v[0]);
        // our own files only have something new if the document was restored from an older copy. They go first, so that
        // its changes have their new versions before it is compared with what others received
        const ownID = document.getClientID();
        clients.sort((a, b) => Number(b === ownID) - Number(a === ownID));

        onProgress(0.1);
        const read = this.ownFiles(document.getID());
        // note: we read only a subset of the clients here, even though the master index may be out of date
        // (mid-update) because it would slow us down a lot and it should fix itself on the next sync.
        await mergeChains(document, clients.map((clientID) => ({
            read, clientID, skip: (e) => logSkipped(document, { client: clientID }, e)
        })), (completion) => onProgress(0.1 + 0.8 * completion), this.clientPrefix);
        onProgress(1);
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
        { onProgress = defaultProgress, onPeerError }: MergePeersOptions = {}
    ): Promise<Document> {
        const start = performance.now();
        // the document's own peers (also those that aren't saved yet), and those of the documents it is inside
        const covering = await this.coveringPeers(document.getID(), document);
        // (the link isn't logged, as it gives access to the data)
        const skip = (link: string, who: LogDetails, error: unknown) => {
            onPeerError?.(link, error);
            return logSkipped(document, who, error);
        };

        onProgress(0.1);
        const indexProgress = progressOfAll(covering.length, (completion) => onProgress(0.1 + 0.3 * completion));
        // fetch the master index of every peer, at the path where this document is behind their link
        const theirMasterIndexes = (await Promise.all(covering.map(async ({ peer, prefix, direct }, position) => {
            try {
                const read = this.linkedFiles(peer.url, prefix);
                // behind a link of the documents it is inside, a missing master index means they don't have this
                // document yet, which is not an error; behind a link to its own folder, it is
                const theirMasterIndex = direct ? await readMasterIndex(read) : await readMasterIndexIfPresent(read);
                if (!theirMasterIndex) {
                    indexProgress(position)(1);
                    return null;
                }
                if (!direct && theirMasterIndex.documentID !== document.getID()) {
                    // at this path behind their link is another document, not this one
                    return logSkipped(document, { peer: position },
                        new Error(`the master index there is of another document (${theirMasterIndex.documentID})`));
                }
                indexProgress(position)(1);
                return { peer, prefix, direct, position, theirMasterIndex };
            } catch (e) {
                return skip(peer.url, { peer: position }, e);
            }
        }))).filter((s) => !!s); // remove nulls
        // refresh the labels that the peers changed (usually none, and then nothing is written).
        // Only the document's own peers: the labels of the peers of the documents it is inside belong to their lists
        const labels = new Map(theirMasterIndexes
            .filter(({ direct, peer, theirMasterIndex }) =>
                direct && typeof theirMasterIndex.label === "string" && theirMasterIndex.label !== peer.label)
            .map(({ peer, theirMasterIndex }) => [peer.url, theirMasterIndex.label]));
        if (labels.size > 0) {
            const relabel = (peers: Peer[]) => {
                for (const peer of peers) peer.label = labels.get(peer.url) ?? peer.label;
            };
            relabel(document.getPeers());
            // (peers that aren't saved yet are not in there)
            await this.writeMasterIndex(document, (masterIndex, file) => {
                if (!file) return false;
                relabel(masterIndex.peers ?? []);
            });
        }
        // filter to those peers we need to sync with (are newer than we've synced with)
        const peers = theirMasterIndexes
            .filter(({ theirMasterIndex }) => !document.isNewerThan(theirMasterIndex.latestUpdate));

        onProgress(0.4);
        // for every peer, read the chain of the latest updated client of that peer
        // (this should already contain the clientState of the clients we know)
        await mergeChains(document, peers.map(({ peer, prefix, position, theirMasterIndex }) => {
            const { clientID } = theirMasterIndex.latestUpdate;
            return {
                read: this.linkedFiles(peer.url, prefix), clientID,
                skip: (e) => skip(peer.url, { peer: position, client: clientID }, e)
            };
        }), (completion) => onProgress(0.4 + 0.5 * completion), this.clientPrefix);
        onProgress(1);
        log("debug", "remote: merge", () => ({
            ...logIDs(document), from: "peers", listed: covering.length, newer: peers.length, duration: since(start),
        }));
        return document;
    }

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
        const unable = `unable to retire client ${clientID} of document ${document.getID()}`;
        const ownID = document.getClientID();
        if (clientID === ownID) throw new Error(`${unable}: it is the document's own client`);
        await this.writeMasterIndex(document, async (masterIndex, file) => {
            if (masterIndex.clients[clientID]?.retired) return false;
            // read after the master index: a save that writes its client index later has to write the master
            // index after this read too, so it either conflicts with the retirement or finds itself retired
            const [saved, clientIndex] = file ? await Promise.all([
                this.getClientIndex(document.getID(), ownID), this.getClientIndex(document.getID(), clientID)
            ]) : [null, null];
            // a merge after the save that brought nothing new leaves the version: the chain has what it received
            if (saved?.latest !== document.getDocVersion()) {
                throw new Error(`${unable}: the document has changes that aren't saved to this store. ` +
                    "Call saveRemote(document) first.");
            }
            const entry = masterIndex.clients[clientID];
            if (!entry && !clientIndex) {
                throw new Error(`${unable}: it is not a client of this store (peers' clients are not retired)`);
            }
            if (file?.revision === undefined) {
                throw new Error(`${unable}: the store gives no revision for the master index, ` +
                    "so a save of the client could overwrite the retirement");
            }
            // the client index is written before the master index, and can be ahead of it
            const latest = [entry?.lastReceived ?? "", clientIndex?.latest ?? ""].reduce((a, b) => a > b ? a : b);
            const received = document.getClientStates().find((state) => state.clientID === clientID)?.lastReceived;
            if (!received || received < latest) {
                throw new Error(`${unable}: the document's last save doesn't have everything the client saved. ` +
                    "Merge it (mergeFromRemoteClients) and save (saveRemote), then retire it.");
            }
            // the document's own entry, at least at the saved chain (a save with nothing to write doesn't write it)
            const own = masterIndex.clients[ownID];
            if (!own || own.lastReceived < saved.latest) {
                if (!own) {
                    throw new Error(`${unable}: the document isn't listed in the master index. ` +
                        "Save it with changes first.");
                }
                masterIndex.clients[ownID] = { ...own, lastReceived: saved.latest, updated: saved.updated };
            }
            masterIndex.clients[clientID] = {
                lastReceived: latest,
                label: entry?.label ?? clientIndex?.clientName ?? "",
                updated: entry?.updated ?? clientIndex?.updated ?? "",
                retired: { at: new Date().toISOString(), by: ownID }
            };
            // peers read only the latest update: never a retired client, nor an older chain of the document
            const update = masterIndex.latestUpdate;
            if (!update || update.clientID === clientID || (update.clientID === ownID && update.version < saved.latest)) {
                masterIndex.latestUpdate = { clientID: ownID, updated: saved.updated, version: saved.latest };
            }
        });
    }

    /**
     * Delete every file in the folder of a retired client (it stays listed as retired).
     * Safe to call again, also after an interrupted call: it deletes what is left.
     * @throws (deleting nothing) for a client that isn't retired
     */
    public async deleteRetiredClient(document: Document, clientID: ClientID): Promise<void> {
        const masterIndex = await this.getMasterIndex(document.getID());
        if (!masterIndex?.clients[clientID]?.retired) {
            throw new Error(`unable to delete the files of client ${clientID} of document ${document.getID()}: ` +
                "it is not retired from this store (retireClient retires it)");
        }
        const files = await this.store.listFiles(this.pathFor(document.getID(), clientID));
        const isClientIndex = (file: FileHandle) => file.fileName === "client-index.json";
        const results = await Promise.allSettled(
            files.filter((file) => !isClientIndex(file)).map((file) => this.store.deleteFile(file)));
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        // last, so that an interrupted call leaves a folder that is visibly not done
        for (const file of files.filter(isClientIndex)) await this.store.deleteFile(file);
    }

    /**
     * List the saved peers of a document, with their latest labels, from the master index
     * (empty if the document was never saved to this store)
     */
    public async listPeers(document: Document): Promise<PeerInfo[]> {
        const masterIndex = await this.getMasterIndex(document.getID());
        return (masterIndex?.peers ?? []).map(({ url, label }) => ({ url, label }));
    }

    public async getMasterIndex(documentID: ObjectID): Promise<MasterIndex> {
        return parseJsonAs<MasterIndex>(
            await this.ownFiles(documentID)(MASTER_INDEX), ObjectDataType.MasterIndex)!;
    }

    public async getClientIndex(documentID: ObjectID, clientID: ClientID): Promise<ClientIndex> {
        return parseJsonAs<ClientIndex>(
            await this.ownFiles(documentID)(clientIndexOf(clientID, this.clientPrefix)), ObjectDataType.ClientIndex)!;
    }

    /** The path of a document's folder in the store, and of a client's folder in it */
    private pathFor(documentID: ObjectID, clientID?: ClientID): string[] {
        const path = [...this.basePath(), this.documentPrefix + documentID];
        if (clientID) path.push(this.clientPrefix + clientID);
        return path;
    }

    /** The path of the folder that this sync's document folders are in */
    private basePath(): string[] {
        return this.parent ? [...this.parent.sync.pathFor(this.parent.documentID), this.folder] : [this.folder];
    }

    /**
     * The peers whose links cover a document's folder: its own peers, and (for a document made by `inside`) the
     * peers followed in the documents it is inside, recursively. Each comes with the path of this document's folder
     * behind their link, and whether their link points to this document's own folder (then a missing master index
     * behind it is an error) or to a folder that contains it (then it means they don't have this document yet).
     */
    private async coveringPeers(documentID: ObjectID, document?: Document): Promise<CoveringPeer[]> {
        const masterIndex = await this.getMasterIndex(documentID);
        // the document's own peers: those in its master index, and those added to the document since its last save.
        // Without the document (creating one), only the master index's
        const own = document ? peersToSave(document, masterIndex) : (masterIndex?.peers ?? []);
        const covering: CoveringPeer[] = own.map((peer) => ({ peer, prefix: [], direct: true }));
        if (this.parent) {
            // behind a link that covers the parent document, this document is in its folder, in this sync's folder
            const here = [this.folder, this.documentPrefix + documentID];
            const above = await this.parent.sync.coveringPeers(this.parent.documentID, this.parent.document);
            for (const { peer, prefix } of above) {
                covering.push({ peer, prefix: [...prefix, ...here], direct: false });
            }
        }
        return covering;
    }

    /** Reads the files of a document in the user's own store */
    private ownFiles(documentID: ObjectID): ReadFile {
        return ({ path, fileName }) => this.store.getFile({ path: [...this.pathFor(documentID), ...path], fileName });
    }

    /**
     * Reads the files of a document that someone shared, at `prefix` behind their link: the path of this document's
     * folder in the folder the link points to (empty for a link to the document's own folder)
     */
    private linkedFiles(link: string, prefix: string[] = []): ReadFile {
        return (file) => this.readLinked(link, { ...file, path: [...prefix, ...file.path] });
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
     * Merge what the document's own client saved to this store and the document misses, because it was restored from an
     * older copy (its changes since then get new versions, see `Document.rebaseEdits`)
     */
    private async mergeOwnFiles(document: Document): Promise<void> {
        const clientID = document.getClientID();
        try {
            applyNewer(document, await readChain(
                this.ownFiles(document.getID()), clientID, this.clientPrefix, lastReceived(document, clientID)));
        } catch (e) {
            // the files of a retired client can be deleted
            await this.throwIfRetired(document);
            throw e;
        }
    }

    /** Write the document's changes to its latest part file, or to a new one, and update the client index for it */
    private async writePart(
        document: Document, clientIndex: ClientIndex, { partSizeLimit }: SaveRemoteOptions
    ): Promise<void> {
        // determine the part file to write to (append latest or start new)
        // the document is chunked across multiple files to keep files reasonably sized for network transfer
        let writeToPart = clientIndex.parts.at(-1);
        if (!writeToPart) {
            // start first part
            writeToPart = {
                id: 0,
                fromVersion: null,
                toVersion: null,
                size: 0
            };
            clientIndex.parts.push(writeToPart);
        } else if (writeToPart.size > (partSizeLimit || DEFAULT_PART_SIZE_LIMIT)) {
            // part is full, start next part
            writeToPart = {
                id: writeToPart.id + 1,
                fromVersion: writeToPart.toVersion,
                toVersion: writeToPart.toVersion,
                size: 0
            };
            clientIndex.parts.push(writeToPart);
        }
        writeToPart.toVersion = document.getDocVersion();
        const dataStr = JSON.stringify(document.getChanges(writeToPart.fromVersion || undefined));
        writeToPart.size = dataStr.length;
        await this.store.putFile({
            path: this.pathFor(document.getID(), document.getClientID()),
            fileName: partFileName(writeToPart),
            contents: dataStr
        });
        clientIndex.latest = writeToPart.toVersion;
    }

    /**
     * Write a save into the master index: the names it was given, and the peers that were added to the document.
     * This completes the save, so from then on the document counts as saved up to that version.
     * @param written Whether the client's files were written: then it also gets a new entry, and is the latest update
     * @return false (writing nothing) if they weren't, and the master index misses an earlier save of the client,
     * because writing it failed then
     */
    private async updateMasterIndex(
        document: Document, clientIndex: ClientIndex, { clientName, label }: SaveRemoteOptions,
        written: boolean, onFirstRead?: () => void
    ): Promise<boolean> {
        const { clientID, latest, updated } = clientIndex;
        let upToDate = true;
        let peers: Peer[] = [];
        await this.writeMasterIndex(document, (masterIndex, file) => {
            const client = masterIndex.clients[clientID];
            // a retired client never becomes a live client again, nor changes the user's label or peers
            if (client?.retired) throw new RetiredError(clientID);
            upToDate = written || client?.lastReceived >= latest;
            if (!upToDate) return false;
            if (written) {
                // only this client writes its entry, keeping its name unless given
                // (a rename in a save without changes is only written there)
                masterIndex.clients[clientID] = {
                    lastReceived: latest, label: clientName || client?.label || clientIndex.clientName, updated
                };
                // the save that commits last is the latest
                masterIndex.latestUpdate = { clientID, updated, version: latest };
            } else if (clientName) {
                client.label = clientName;
            }
            if (label !== undefined) masterIndex.label = label;
            masterIndex.peers = peers = peersToSave(document, file && masterIndex);
        }, onFirstRead);
        if (upToDate) {
            adoptPeers(document, peers);
            document.getClientState(clientID).lastReceived = latest;
        }
        return upToDate;
    }

    /**
     * Read the master index (or start a new one), apply a change to it, and write it only if nobody wrote it in
     * between (when the store supports that). On a conflict with another write, start again, up to 3 attempts.
     * @param change Changes the index read in-place, given the file read (null if missing); called again on every
     * attempt. Returning false writes nothing, and throwing writes nothing and stops.
     * @param onFirstRead Called once the master index was first read
     */
    private async writeMasterIndex(
        document: Document,
        change: (masterIndex: MasterIndex, file: FileData|null) => boolean|void|Promise<boolean|void>,
        onFirstRead?: () => void
    ): Promise<void> {
        const handle = { ...MASTER_INDEX, path: this.pathFor(document.getID()) };
        for (let attempt = 1; ; attempt++) {
            const file = await this.store.getFile(handle);
            if (attempt === 1) onFirstRead?.();
            // if we've never written to this store for this client, create a fresh master index
            const masterIndex = parseJsonAs<MasterIndex>(file, ObjectDataType.MasterIndex) || newMasterIndex(document.getID());
            if (await change(masterIndex, file) === false) return;
            const contents = JSON.stringify(masterIndex);
            if (contents === file?.contents) return;
            try {
                // null only for a missing file: one that exists without a revision is written unconditionally
                await this.store.putFile(
                    { ...handle, contents },
                    { ifRevision: file ? file.revision : null });
                return;
            } catch (e) {
                if (!(e instanceof ConflictError) || attempt >= MASTER_INDEX_ATTEMPTS) throw e;
                await new Promise((resolve) => setTimeout(resolve, Math.random() * RETRY_DELAY * 2 ** (attempt - 1)));
            }
        }
    }

    /** Throws a RetiredError if the document's client was retired from the store */
    private async throwIfRetired(document: Document): Promise<void> {
        const masterIndex = await this.getMasterIndex(document.getID());
        if (masterIndex?.clients[document.getClientID()]?.retired) throw new RetiredError(document.getClientID());
    }

}

interface SaveRemoteOptions {
    /** human-readable name of the client doing the syncing (a save without it keeps the previous one) */
    clientName ?: string;
    /**
     * Human-readable name of this user, as peers see it (a save without it keeps the previous one, and the last
     * save with it wins, from any of the user's clients)
     */
    label ?: string;
    /** soft limit for the maximum size in bytes of a part saved to a remote store */
    partSizeLimit ?: number;
    /**
     * A progress function called to indicate completion while executing.
     * It is called with a parameter from 0 to 1.
     */
    onProgress?: ProgressFunction;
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
 * Reads a file of a document, by its path relative to the document's folder, null if it doesn't exist.
 * The files are the same for the user's own store and behind a link, so everything below reads either.
 */
type ReadFile = (file: FileHandle) => Promise<FileData|null>;

const MASTER_INDEX: FileHandle = { path: [], fileName: "master-index.json" };

function clientIndexOf(clientID: ClientID, clientPrefix: string): FileHandle {
    return { path: [clientPrefix + clientID], fileName: "client-index.json" };
}

/** Read the master index of a saved document */
async function readMasterIndex(read: ReadFile): Promise<MasterIndex & { latestUpdate: LatestUpdate }> {
    const masterIndex = parseJsonAs<MasterIndex>(await read(MASTER_INDEX), ObjectDataType.MasterIndex);
    if (!masterIndex?.latestUpdate) throw new MissingFileError("the document is missing");
    return { ...masterIndex, latestUpdate: masterIndex.latestUpdate };
}

/**
 * Read the master index behind a link that may not have the document: null if there is none, or nothing was saved
 * @throws if the file that is there isn't a master index, or can't be read
 */
async function readMasterIndexIfPresent(read: ReadFile): Promise<(MasterIndex & { latestUpdate: LatestUpdate })|null> {
    const masterIndex = parseJsonAs<MasterIndex>(await read(MASTER_INDEX), ObjectDataType.MasterIndex);
    if (!masterIndex?.latestUpdate) return null;
    return { ...masterIndex, latestUpdate: masterIndex.latestUpdate };
}

/**
 * Read what a client saved: its index, and its parts after a version (all of them without one), in order.
 * @throws if one can't be read: applying the parts after a gap would lose changes for good
 */
async function readChain(
    read: ReadFile, clientID: ClientID, clientPrefix: string,
    after?: Version|null, onProgress: ProgressFunction = defaultProgress
): Promise<ChangesObject[]> {
    const clientIndex = parseJsonAs<ClientIndex>(
        await read(clientIndexOf(clientID, clientPrefix)), ObjectDataType.ClientIndex);
    if (!clientIndex) throw new MissingFileError(`the index of client ${clientID} is missing`);
    const parts = clientIndex.parts.filter((part) => !after || after < part.toVersion!);
    const progress = progressOfAll(parts.length + 1, onProgress);
    progress(0)(1);
    return Promise.all(parts.map(async (part, i) => {
        const file = await read({ path: [clientPrefix + clientID], fileName: partFileName(part) });
        const changes = parseJsonAs<ChangesObject>(file, ObjectDataType.Changes);
        if (!changes) throw new MissingFileError(`part ${part.id} of client ${clientID} is missing`);
        progress(i + 1)(1);
        // the part can be newer than the index says, when the save stopped halfway. The client can use that version again
        // for other changes, so it doesn't count as received
        const fromVersion = part.toVersion!;
        const clientStates = changes.clientStates.filter((state) => state.clientID !== clientID);
        clientStates.push({ clientID, lastReceived: fromVersion });
        return { ...changes, fromVersion, clientStates };
    }));
}

/** Create a document from what the latest client saved, as a new client, or as the client that is asked for */
async function restoreFrom(
    read: ReadFile, forClientID?: ClientID, clientPrefix: string = "client-", expectedDocumentID?: ObjectID
): Promise<{ document: Document, masterIndex: MasterIndex & { latestUpdate: LatestUpdate } }> {
    // a file can go missing while it is read, when its client is deleted in the meantime:
    // then the master index is read again, once, as it then points to another client
    for (let attempt = 1; ; attempt++) {
        try {
            const masterIndex = await readMasterIndex(read);
            if (expectedDocumentID !== undefined && masterIndex.documentID !== expectedDocumentID) {
                throw new MissingFileError("the document is missing");
            }
            if (forClientID && masterIndex.clients[forClientID]?.retired) throw new RetiredError(forClientID);
            const chain = await readChain(read, forClientID ?? masterIndex.latestUpdate.clientID, clientPrefix);
            return { document: documentFromParts(chain, !!forClientID), masterIndex };
        } catch (e) {
            if (!(e instanceof MissingFileError) || attempt >= 2) throw e;
        }
    }
}

/** What a client saved, and what to do when it can't be read */
interface ChainSource {
    read: ReadFile;
    clientID: ClientID;
    skip: (error: unknown) => void;
}

/** Read what the document doesn't have yet of each client, all at the same time, and then merge it one by one */
async function mergeChains(
    document: Document, sources: ChainSource[], onProgress: ProgressFunction, clientPrefix: string
): Promise<void> {
    const progress = progressOfAll(sources.length, onProgress);
    const chains = await Promise.all(sources.map(async ({ read, clientID, skip }, i) => {
        try {
            return await readChain(read, clientID, clientPrefix, lastReceived(document, clientID), progress(i));
        } catch (e) {
            skip(e);
            return [];
        }
    }));
    applyNewer(document, chains.flat());
}

/** Which version of a client a document has, undefined if it has none */
function lastReceived(document: Document, clientID: ClientID): Version|undefined {
    return document.getClientStates().find((state) => state.clientID === clientID)?.lastReceived;
}

/**
 * Apply changes that were read from files, except what the document already has: while the files were read, it can have
 * received newer changes of that client another way (sent directly, for example). Applying the older ones after those
 * would set what was received back to an older version.
 */
function applyNewer(document: Document, chain: ChangesObject[]): void {
    for (const changes of chain) {
        const received = lastReceived(document, changes.sentBy);
        if (!received || received < changes.fromVersion) document.applyChanges(changes);
    }
}

/** Splits the progress of an operation over a number of equal parts, which can run at the same time */
function progressOfAll(count: number, onProgress: ProgressFunction): (part: number) => ProgressFunction {
    const completed = new Array<number>(count).fill(0);
    return (part) => (completion) => {
        completed[part] = completion;
        onProgress(completed.reduce((a, b) => a + b, 0) / count);
    };
}

/** Log that a client or peer is skipped, because it couldn't be read */
function logSkipped(document: Document, who: LogDetails, error: unknown): null {
    log("warn", "remote: skipped", () => ({ ...logIDs(document), ...who, error }));
    return null;
}

function defaultProgress() { /* do nothing */ }

/** What the files of each type are called in errors */
const FILE_TYPES: Record<ObjectDataType, string> = {
    [ObjectDataType.ClientIndex]: "client index",
    [ObjectDataType.MasterIndex]: "master index",
    [ObjectDataType.Changes]: "part",
};

function parseJsonAs<T>(file: FileData|null, dataType: ObjectDataType): T|null {
    if (file === null) return null;
    const result = JSON.parse(file.contents);
    if ((result as Partial<ChangesObject>|null)?._minisync?.dataType !== dataType) {
        throw errorFor(file, `not a ${FILE_TYPES[dataType]} file`);
    }
    checkFormatVersion(result);
    return result as T;
}

/** A peer whose link covers a document's folder, and where the document is behind that link */
interface CoveringPeer {
    peer: Peer;
    /** the path of the document's folder in the folder that the link points to */
    prefix: string[];
    /** whether the link points to the document's own folder (a missing master index behind it is an error) */
    direct: boolean;
}

/** The name of a part's file, in its client's folder */
function partFileName(part: ClientIndexPart): string {
    return "part-" + String(part.id).padStart(8, "0") + ".json";
}

/** An error about a file, named by its path (behind a link, its path in the shared folder) */
function errorFor(file: FileHandle, message: string): Error {
    return new Error(`Error at ${[...file.path, file.fileName].filter((s) => s).join("/")}: ${message}`);
}

/**
 * The peers for the master index: those it already has, and those that were added to the document since its last save.
 * The document's other peers don't count, as another device may have stopped following them.
 * @param masterIndex null if there is none: then the document's peers are all that is known
 */
function peersToSave(document: Document, masterIndex: MasterIndex|null): Peer[] {
    const stored = masterIndex?.peers ?? [];
    const added = document.getPeers()
        .filter((peer) => (peer.unsaved || !masterIndex) && !stored.some((p) => p.url === peer.url))
        .map(({ url, latestUpdate, label }) => ({ url, latestUpdate, label }));
    return [...stored, ...added];
}

/** Give the document the peers of the master index, and keep those that were added while it was written */
function adoptPeers(document: Document, saved: Peer[]): void {
    const added = document.getPeers().filter((peer) => peer.unsaved && !saved.some((p) => p.url === peer.url));
    document.setPeers([...saved, ...added]);
}

/** Put a peer in the place of those that are the same person, or at the end if there are none */
function replacePeer<P extends DocumentPeer>(peers: P[], isSame: (peer: Peer) => boolean, added: P): P[] {
    const place = peers.findIndex(isSame);
    const others = peers.filter((peer) => !isSame(peer));
    others.splice(place < 0 ? others.length : place, 0, added);
    return others;
}

function twoWritersError(document: Document): ConflictError {
    return new ConflictError(
        `another document saved ${document.getID()} under the same client id ${document.getClientID()} ` +
        "(two devices restored as the same client): its saves and this one overwrite each other. " +
        "Restart one of them from the store as a new client, with createFromRemote(documentID).");
}

function newClientIndex(clientID: ClientID, clientName?: string): ClientIndex {
    return {
        _minisync: {
            dataType: ObjectDataType.ClientIndex,
            version: FORMAT_VERSION
        },
        latest: '',
        updated: '',
        clientID,
        clientName: clientName ?? '',
        parts: []
    };
}

function newMasterIndex(documentID: ObjectID): MasterIndex {
    return {
        _minisync: {
            dataType: ObjectDataType.MasterIndex,
            version: FORMAT_VERSION
        },
        documentID,
        label: '',
        clients: {},
        peers: [],
        latestUpdate: null,
        url: null
    };
}

/**
 * Create a document from a client's part files (changes objects, the first one full, the others deltas)
 * @param parts The changes objects, in order
 * @param restore If true, restore as the client that saved the parts, otherwise merge into a new client
 */
function documentFromParts(parts: ChangesObject[], restore: boolean): Document {
    const [first, ...rest] = parts;
    if (first === undefined) throw new Error("unable to restore documents, no changes data to restore from");
    const document = new Document(first, restore);
    for (const part of rest) document.applyChanges(part);
    return document;
}
