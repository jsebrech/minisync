import { Document } from "../document.ts";
import { checkFormatVersion } from "../helpers/format-version.ts";
import { log, type LogDetails, logIDs, since } from "../helpers/logging.ts";
import {
    type ChangesObject, type ClientID, FORMAT_VERSION, type LatestUpdate, ObjectDataType, type ObjectID, type Peer,
    type Version
} from "../types.ts";
import { ConflictError, RetiredError } from "./errors.ts";
import type {
    ClientIndex, ClientIndexPart, ClientInfo, FileData, FileHandle, ListClientsOptions, MasterIndex, PeerInfo,
    ProgressFunction, RemoteClientIndex, RemoteStore
} from "./types.ts";

// 1 MB
const DEFAULT_PART_SIZE_LIMIT = 1024 * 1024;
// how many times the master index is written before a save gives up on conflicts with other saves
const MASTER_INDEX_ATTEMPTS = 3;
// the random wait before a retry is up to this many ms, doubling with each attempt: about one round trip to an online
// store, so that saves that conflicted (three devices or more) spread out over the time between reading and writing
const RETRY_DELAY = 250;

/**
 * Per document and store, the revision of the client index last written for that document, to detect another
 * document saving under the same client id (only when the store returns revisions). Kept per document rather than
 * per RemoteSync, so that several RemoteSyncs saving the same document don't look like two writers.
 */
const clientIndexRevisions = new WeakMap<Document, WeakMap<RemoteStore, string>>();

/**
 * Syncing documents to remote stores
 */
export class RemoteSync {

    /** the default store where we store documents */
    public readonly store: RemoteStore;
    /** the stores through which documents from peers are downloaded */
    public readonly allStores: RemoteStore[];

    constructor(store: RemoteStore, allStores: RemoteStore[] = [store]) {
        this.store = store;
        this.allStores = allStores;
    }

    /**
     * Saves a document to a remote store for the current client (if changed)
     * @param document The document to save
     * @param options Additional configuration options
     * @return the updated client index in case data was saved (or the master index had missed an earlier save),
     * null otherwise
     *
     * The remote store is organized like this:
     * - `documents/`
     *   - `document-{id}/`: all data for a specific document belonging to this store's user
     *     - `client-{id}/`; data for a specific client that the user has synced
     *       - `client-index.json`: index of data parts for this client
     *       - `part-00000XYZ.json`: a changes file for a particular range of versions uploaded by this client
     *       - `part-...`
     *    - `master-index.json`: the index for all the user's clients that have synced to this folder
     */
    public async saveRemote(
        document: Document, options: SaveRemoteOptions = {}
    ): Promise<RemoteClientIndex|null> {
        const logSave = (result: "written"|"unchanged"|"failed", version?: Version, error?: unknown) =>
            log("debug", "remote: save", () => ({ ...logIDs(document), result, version, error }));
        try {
            // what have we stored before?
            const clientIndexHandle = {
                path: pathFor(document.getID(), document.getClientID()),
                fileName: "client-index.json"
            };
            const clientIndexFile = await this.store.getFile(clientIndexHandle);
            let clientIndex = parseJsonAs<ClientIndex>(clientIndexFile, ObjectDataType.ClientIndex);
            // a first save, or a client whose files were deleted after it was retired: that one writes nothing
            if (!clientIndexFile) await this.throwIfRetired(document);
            // the client index has only one writer: this document. When someone else wrote it since this document did,
            // another document saves under the same client id, and saving would overwrite its parts.
            // (a missing client index is no other writer: its files were deleted, and this save starts them again)
            const revisions = clientIndexRevisions.get(document) ?? new WeakMap<RemoteStore, string>();
            clientIndexRevisions.set(document, revisions);
            const lastWritten = clientIndexFile ? revisions.get(this.store) : undefined;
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
            if (clientIndex.latest && document.getDocVersion() <= clientIndex.latest) {
                // only what differs from the stored master index (usually nothing)
                if (await this.refreshMasterIndex(document, clientIndex, options)) {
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
                revisions.delete(this.store);
                throw e;
            }
            if (savedClientIndex.revision !== undefined) {
                revisions.set(this.store, savedClientIndex.revision);
            } else {
                revisions.delete(this.store);
            }
            onProgress(0.6); // 3 of 5 steps done
            const masterIndexFile = await this.updateMasterIndex(
                document, clientIndex, savedClientIndex.url, options,
                () => onProgress(0.8)); // 4 of 5 steps done: the master index was read (retries don't count again)
            onProgress(1);
            logSave("written", clientIndex.latest);
            return { ...clientIndex, url: savedClientIndex.url, masterIndexUrl: masterIndexFile.url };
        } catch (e) {
            logSave("failed", document.getState().v, e);
            throw e;
        }
    }

    /**
     * Create a document by restoring it from the latest version in a store
     * @param documentID The document's ID
     * @param forClientID Instead of restoring the latest version as a new client,
     * restore as this client ID from that client's remote version
     * @throws if a part file of that client is missing (a chain with a gap would silently lose its changes)
     * @throws RetiredError if `forClientID` was retired
     */
    public async createFromRemote(
        documentID: ObjectID, forClientID ?: ObjectID
    ): Promise<Document> {
        // a part can go missing while it is read, when its client is deleted in the meantime:
        // then the master index is read again, once, as it then points to another client
        for (let attempt = 1; ; attempt++) {
            // get our master index and find the right client's index
            const masterIndex = await this.getMasterIndex(documentID);
            if (forClientID && masterIndex?.clients[forClientID]?.retired) throw new RetiredError(forClientID);
            const clientID = forClientID || masterIndex.latestUpdate!.clientID;
            const clientIndex = await this.getClientIndex(documentID, clientID);
            // get that client's data parts (changes object files), in parallel
            const files = clientIndex && await Promise.all(clientIndex.parts.map(async (part) => {
                const file = await this.store.getFile({
                    path: pathFor(documentID, clientIndex.clientID),
                    fileName: partFileName(part)
                });
                return file?.contents;
            }));
            if (!files || files.some((file) => !file)) {
                if (attempt < 2) continue;
                throw new Error(`unable to restore document ${documentID}: files of client ${clientID} are missing`);
            }
            // and reconstruct a document from those parts
            // (restored as that client if asked for, otherwise merged into a new client)
            const document = documentFromParts(files as string[], !!forClientID);
            // the master index has this user's latest peers (later parts are deltas, which have none)
            adoptPeers(document, masterIndex.peers ?? []);
            return document;
        }
    }

    /**
     * Create a document by restoring it from a remote url (of a master index file)
     * @param url The URL of the master index to restore from
     * @return A promise for a new Document instance, which is rejected if it is unable to restore from that url
     */
    public async createFromUrl(url: string): Promise<Document> {
        const store = await this.findStoreFor(url, this.allStores);
        if (!store) throw new Error(`unable to download ${url} as a document`);
        // get their master index
        const masterIndex = parseJsonAs<MasterIndex>(
            { path: [], fileName: url, contents: await store.downloadUrl(url) },
            ObjectDataType.MasterIndex
        );
        if (!masterIndex) throw new Error(`unable to parse master index at ${url}`);
        masterIndex.url = url;
        const client = masterIndex.clients[masterIndex.latestUpdate!.clientID];
        if (!client) throw new Error(`unable to parse master index at ${url}, latest updated client not found`);
        const clientIndex = parseJsonAs<ClientIndex>(
            { path: [], fileName: client.url, contents: await store.downloadUrl(client.url) },
            ObjectDataType.ClientIndex
        );
        if (!clientIndex) throw new Error(`unable to parse client index at ${client.url}`);
        // fetch in parallel
        const files = await Promise.all(clientIndex.parts.map(async (part) => part.url ? store.downloadUrl(part.url) : null));
        // merge those parts into a new client of our own
        const document = documentFromParts(files.filter((file) => file) as string[], false);
        // sync with them from now on
        document.addPeer(masterIndex);
        return document;
    }

    /**
     * Merge changes from this user's other clients in a remote store.
     * A client whose files can't be read is skipped (and logged): a later merge tries it again.
     * @param document The documet to merge changes into (this is modified by this operation!)
     * @param ProgressFunction A function called to indicate progress of this operation (optional).
     * @return The document after the changes are applied to it
     */
    public async mergeFromRemoteClients(
        document: Document,
        onProgress: ProgressFunction = defaultProgress
    ): Promise<Document> {
        const start = performance.now();
        // get master index to find a list of our clients
        const masterIndex = await this.getMasterIndex(document.getID());
        const clientStates = document.getClientStates();

        // filter to those clients we need to sync with (are newer than we've synced with), never a retired one
        const clients = Object.entries(masterIndex.clients).filter(([clientID, client]) => {
            if (client.retired) return false;
            const previous = clientStates.find((s) => s.clientID === clientID);
            return !previous || !previous.lastReceived || previous.lastReceived < client.lastReceived;
        }).map((v) => v[0]);

        // completed network operations
        let completed = 1;
        // total operations, includes fetch of getMasterIndex
        const total = 1 + clients.length;
        onProgress(0.5 * (completed / total));
        // fetch client indexes for those clients in parallel
        // note: we download only a subset of client indexes here, even though the master index may be out of date
        // (mid-update) because it would slow us down a lot and it should fix itself on the next sync.
        const clientIndexes = (await Promise.all(clients.map(async (clientID) => {
            try {
                const res = await this.getClientIndex(document.getID(), clientID);
                if (!res) throw new Error("the client index is missing");
                onProgress(0.5 * (++completed / total));
                return res;
            } catch (e) {
                return logSkipped(document, { client: clientID }, e); // ignore any client index we couldn't fetch
            }
        }))).filter((s) => !!s); // remove nulls
        onProgress(0.5);

        await this.mergeClients(document, clientIndexes, undefined,
            // second part = remaining 50% of work
            (completion: number) => onProgress(0.5 + 0.5 * completion));
        log("debug", "remote: merge", () => ({
            ...logIDs(document), from: "clients", listed: Object.keys(masterIndex.clients).length,
            newer: clients.length, duration: since(start),
        }));
        return document;
    }

    /**
     * Merge changes from other users
     * @param document The document to merge changes into (this is modified by this operation!)
     * @param onProgress A function called to indicate progress of this operation (optional).
     * @return The document after the changes are applied to it
     */
    public async mergeFromRemotePeers(
        document: Document,
        onProgress: ProgressFunction = defaultProgress
    ): Promise<Document> {
        const start = performance.now();
        const myMasterIndex = await this.getMasterIndex(document.getID());
        const myPeers = myMasterIndex.peers ?? [];

        let completed = 1; // 1 = fetch of master index
        let total = (1 + myPeers.length);
        onProgress(0.25 * (completed / total)); // first part = 25% of work
        // fetch the master index of every peer we can sync with (actually responds when we try to fetch it)
        const theirMasterIndexes = (await Promise.all(myPeers.map(async (peer, position) => {
            if (!peer.url) return null;
            try {
                const file = await this.getRemoteFile(peer.url, this.allStores);
                const theirMasterIndex = parseJsonAs<MasterIndex>(file, ObjectDataType.MasterIndex)!;
                onProgress(0.25 * (++completed / total));
                return { peer, theirMasterIndex };
            } catch (e) {
                // ignore any master index we couldn't fetch (its url isn't logged, as it gives access to its data)
                return logSkipped(document, { peer: position }, e);
            }
        }))).filter((s) => !!s); // remove nulls
        // refresh the labels that the peers changed (usually none, and then nothing is written)
        const labels = new Map(theirMasterIndexes
            .filter(({ peer, theirMasterIndex }) =>
                typeof theirMasterIndex.label === "string" && theirMasterIndex.label !== peer.label)
            .map(({ peer, theirMasterIndex }) => [peer.url, theirMasterIndex.label]));
        if (labels.size > 0) {
            await this.writeMasterIndex(document, (masterIndex) => {
                for (const peer of masterIndex.peers ?? []) peer.label = labels.get(peer.url) ?? peer.label;
            });
        }
        // filter to those peers we need to sync with (are newer than we've synced with)
        const peers = theirMasterIndexes
            .map(({ theirMasterIndex }) => theirMasterIndex)
            // have we already seen this version, then ignore it, otherwise sync with it
            .filter((theirMasterIndex) => !document.isNewerThan(theirMasterIndex.latestUpdate!));

        completed = 0;
        total = peers.length + 1; // include merge operation
        onProgress(0.25 + 0.25 * (completed / total)); // second part = 25% of work
        // for every peer, obtain the client index for the latest updated client of that peer
        // (this should already contain the clientState of the clients we know)
        // as well as the parts files and merge them into the document
        const clientIndexes = (await Promise.all(peers.map(async (peer) => {
            const client = peer.clients[peer.latestUpdate!.clientID];
            try {
                const file = await this.getRemoteFile(client.url, this.allStores);
                onProgress(0.25 + 0.25 * (++completed / total));
                const clientIndex = parseJsonAs<ClientIndex>(file, ObjectDataType.ClientIndex);
                if (!clientIndex) throw new Error("the client index is missing");
                return clientIndex;
            } catch (e) {
                // ignore any client index we couldn't fetch
                return logSkipped(document, { client: peer.latestUpdate?.clientID }, e);
            }
        }))).filter((s) => !!s); // remove nulls
        onProgress(0.5);

        await this.mergeClients(document, clientIndexes, this.allStores,
            // last part = remaining 50% of work
            (completion: number) => { onProgress(0.5 + 0.5 * completion); });
        log("debug", "remote: merge", () => ({
            ...logIDs(document), from: "peers", listed: myPeers.length, newer: peers.length, duration: since(start),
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
                url: entry?.url ?? "",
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
        const files = await this.store.listFiles(pathFor(document.getID(), clientID));
        const isClientIndex = (file: FileHandle) => file.fileName === "client-index.json";
        const results = await Promise.allSettled(
            files.filter((file) => !isClientIndex(file)).map((file) => this.store.deleteFile(file)));
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        // last, so that an interrupted call leaves a folder that is visibly not done
        for (const file of files.filter(isClientIndex)) await this.store.deleteFile(file);
    }

    /**
     * List the saved peers of a document (those with a url), with their latest labels, from the master index
     * (empty if the document was never saved to this store)
     */
    public async listPeers(document: Document): Promise<PeerInfo[]> {
        const masterIndex = await this.getMasterIndex(document.getID());
        return (masterIndex?.peers ?? [])
            .filter((peer) => peer.url !== null)
            .map((peer) => ({ url: peer.url!, label: peer.label }));
    }

    public async getMasterIndex(documentID: ObjectID): Promise<MasterIndex> {
        const file = await this.store.getFile({
            path: pathFor(documentID),
            fileName: "master-index.json"
        });
        return parseJsonAs<MasterIndex>(file, ObjectDataType.MasterIndex)!;
    }

    /**
     * Merge a series of remote clients into a document
     * @param document The document to merge the client data into
     * @param clientIndexes The data for the clients to merge
     * @param stores The stores to download the parts through, by their urls (for clients of peers).
     * Without it, the parts are read by path from the user's own store.
     * @param onProgress A function called to indicate progress of this operation (optional).
     * @return The document with the merged changes
     */
    public async mergeClients(
        document: Document,
        clientIndexes: ClientIndex[],
        stores?: RemoteStore[],
        onProgress: ProgressFunction = defaultProgress
    ): Promise<Document> {
        const clientStates = document.getClientStates();

        let completedClients = 0;
        const total = clientIndexes.length + 1; // include merge changes operation

        const changes = await Promise.all(clientIndexes.map(async (clientIndex) => {
            try {
                const previous = clientStates.find((s) => s.clientID === clientIndex.clientID);
                const parts =
                    clientIndex.parts.filter(
                        (part) => (!previous || !previous.lastReceived || previous.lastReceived < part.toVersion!)
                    );
                let completedParts = 0;
                // fetch in parallel (one that can't be read fails them all: applying the parts after a gap would set
                // lastReceived past changes that were never merged)
                const files = await Promise.all(parts.map(async (part) => {
                    const res = JSON.parse(await (stores
                        ? this.downloadPart(part, stores) : this.readPart(document.getID(), clientIndex.clientID, part)));
                    // here, so that a part in another version skips this client, instead of stopping the merge
                    checkFormatVersion(res);
                    onProgress((completedClients + (++completedParts / parts.length)) / total);
                    return res;
                }));
                onProgress(++completedClients / total);
                // for this client, we must merge these change parts
                return {
                    clientIndex,
                    parts: files
                };
            } catch (e) {
                return logSkipped(document, { client: clientIndex.clientID }, e); // for any error, skip this client
            }
        }));

        // merge all the parts into the document, sequentially by client, and then by part
        for (const change of changes) {
            if (!change) continue;
            for (const part of change.parts) {
                document.applyChanges(part);
            }
        }

        return document;
    }

    public async getClientIndex(documentID: ObjectID, clientID: ClientID): Promise<ClientIndex> {
        const file = await this.store.getFile({
            path: pathFor(documentID, clientID),
            fileName: "client-index.json"
        });
        return parseJsonAs<ClientIndex>(file, ObjectDataType.ClientIndex)!;
    }

    /** Read a part file of one of the user's own clients */
    private async readPart(documentID: ObjectID, clientID: ClientID, part: ClientIndexPart): Promise<string> {
        const file = await this.store.getFile({ path: pathFor(documentID, clientID), fileName: partFileName(part) });
        if (!file) throw new Error(`part ${part.id} is missing`);
        return file.contents;
    }

    /** Download a part file of a peer's client */
    private async downloadPart(part: ClientIndexPart, stores: RemoteStore[]): Promise<string> {
        if (!part.url) throw new Error(`part ${part.id} has no url`);
        return this.getRemoteFile(part.url, stores);
    }

    public async getRemoteFile(url: string, stores: RemoteStore[]): Promise<string> {
        const store = await this.findStoreFor(url, stores);
        if (!store) throw new Error("no compatible store");
        return store.downloadUrl(url);
    }

    /** Find the first of the given stores that can download a url (stores are asked in parallel) */
    private async findStoreFor(url: string, stores: RemoteStore[]): Promise<RemoteStore|undefined> {
        const canDownload = await Promise.all(stores.map((store) => store.canDownloadUrl(url)));
        return stores.find((_, i) => canDownload[i]);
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
                url: null,
                size: 0
            };
            clientIndex.parts.push(writeToPart);
        } else if (writeToPart.size > (partSizeLimit || DEFAULT_PART_SIZE_LIMIT)) {
            // part is full, start next part
            writeToPart = {
                id: writeToPart.id + 1,
                fromVersion: writeToPart.toVersion,
                toVersion: writeToPart.toVersion,
                url: null,
                size: 0
            };
            clientIndex.parts.push(writeToPart);
        }
        writeToPart.toVersion = document.getDocVersion();
        const dataStr = JSON.stringify(document.getChanges(writeToPart.fromVersion || undefined));
        writeToPart.size = dataStr.length;
        const remotePartFile = await this.store.putFile({
            path: pathFor(document.getID(), document.getClientID()),
            fileName: partFileName(writeToPart),
            contents: dataStr
        });
        writeToPart.url = remotePartFile.url;
        clientIndex.latest = writeToPart.toVersion;
    }

    /**
     * For a save without changes: write the client's name, the user's label and the peers that were added into the
     * master index, where they differ from the stored ones. The client's entry and the latest update stay as they are.
     * @return false (writing nothing) if the master index misses the client's last save, because writing it failed
     */
    private async refreshMasterIndex(
        document: Document, clientIndex: ClientIndex, { clientName, label }: SaveRemoteOptions
    ): Promise<boolean> {
        let upToDate = true;
        await this.writeMasterIndex(document, (masterIndex) => {
            const client = masterIndex.clients[clientIndex.clientID];
            // a retired client never changes the user's label or peers
            if (client?.retired) throw new RetiredError(clientIndex.clientID);
            upToDate = !!client && client.lastReceived >= clientIndex.latest;
            if (!upToDate) return false;
            const stored = masterIndex.peers ?? [];
            const renamed = !!clientName && client.label !== clientName;
            const relabeled = label !== undefined && masterIndex.label !== label;
            const peersAdded = document.getPeers().some((peer) => !stored.some((p) => p.url === peer.url));
            if (renamed) client.label = clientName;
            if (relabeled) masterIndex.label = label;
            if (peersAdded) {
                adoptPeers(document, stored);
                masterIndex.peers = peersToWrite(document, stored);
            }
            return renamed || relabeled || peersAdded;
        });
        return upToDate;
    }

    /** Merge a save into the master index (see `writeMasterIndex`) */
    private updateMasterIndex(
        document: Document, clientIndex: ClientIndex, clientIndexUrl: string, { clientName, label }: SaveRemoteOptions,
        onFirstRead: () => void
    ): Promise<MasterIndex> {
        return this.writeMasterIndex(document, (masterIndex) => {
            // a retired client never becomes a live client again
            if (masterIndex.clients[clientIndex.clientID]?.retired) throw new RetiredError(clientIndex.clientID);
            // update this client's info in the master index (only this client writes its entry),
            // keeping its name unless given (a rename in a save without changes is only written there)
            masterIndex.clients[clientIndex.clientID] = {
                url: clientIndexUrl,
                lastReceived: clientIndex.latest,
                label: clientName || masterIndex.clients[clientIndex.clientID]?.label || clientIndex.clientName,
                updated: clientIndex.updated
            };
            // the save that commits last is the latest
            masterIndex.latestUpdate = {
                clientID: clientIndex.clientID,
                updated: clientIndex.updated,
                version: clientIndex.latest
            };
            if (label !== undefined) masterIndex.label = label;
            adoptPeers(document, masterIndex.peers ?? []);
            masterIndex.peers = peersToWrite(document, masterIndex.peers ?? []);
        }, onFirstRead);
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
    ): Promise<MasterIndex> {
        const handle = { path: pathFor(document.getID()), fileName: "master-index.json" };
        for (let attempt = 1; ; attempt++) {
            const file = await this.store.getFile(handle);
            if (attempt === 1) onFirstRead?.();
            // if we've never written to this store for this client, create a fresh master index
            const masterIndex = parseJsonAs<MasterIndex>(file, ObjectDataType.MasterIndex) || newMasterIndex();
            if (await change(masterIndex, file) === false) return masterIndex;
            try {
                // null only for a missing file: one that exists without a revision is written unconditionally
                const saved = await this.store.putFile(
                    { ...handle, contents: JSON.stringify(masterIndex) },
                    { ifRevision: file ? file.revision : null });
                // if the file was published at a new url, save it again with that url embedded
                if (masterIndex.url !== saved.url) {
                    masterIndex.url = saved.url;
                    await this.store.putFile(
                        { ...handle, contents: JSON.stringify(masterIndex) },
                        { ifRevision: saved.revision });
                }
                return masterIndex;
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

/** Log that a client or peer is skipped, because it couldn't be read */
function logSkipped(document: Document, who: LogDetails, error: unknown): null {
    log("warn", "remote: skipped", () => ({ ...logIDs(document), ...who, error }));
    return null;
}

function defaultProgress() { /* do nothing */ }

function fileKnownAs(json: unknown, dataType: ObjectDataType): boolean {
    return (json as Partial<ChangesObject>|null)?._minisync?.dataType === dataType;
}

function parseJsonAs<T>(file: FileData|string|null, dataType: ObjectDataType): T|null {
    if (file === null) return null;
    const result = JSON.parse(typeof file === "string" ? file : file.contents);
    if (!fileKnownAs(result, dataType)) {
        switch (dataType) {
            case ObjectDataType.ClientIndex:
                throw errorFor(file, "not a client index file");
            case ObjectDataType.MasterIndex:
                throw errorFor(file, "not a master index file");
            default:
                throw errorFor(file, "unrecognized type: " + dataType);
        }
    }
    checkFormatVersion(result);
    return result as T;
}

/** The name of a part's file, in its client's folder */
function partFileName(part: ClientIndexPart): string {
    return "part-" + String(part.id).padStart(8, "0") + ".json";
}

function pathFor(documentID: ObjectID, clientID?: ClientID): string[] {
    const path = ["documents", "document-" + documentID];
    if (clientID) {
        path.push("client-" + clientID);
    }
    return path;
}

/** An error about a file, named by its path. One downloaded from a link is only its contents, which don't go in an error. */
function errorFor(file: FileHandle|string, message: string): Error {
    if (typeof file === "string") return new Error(message);
    return new Error(`Error at ${[...file.path, file.fileName].filter((s) => s).join("/")}: ${message}`);
}

/**
 * The document takes the peers of the master index, which has this user's latest peers and their latest labels:
 * the label of every stored peer, and the stored peers it didn't know (so that its next full changes carry them).
 * Done in saves and restores; elsewhere the labels of the document's peers can lag.
 */
function adoptPeers(document: Document, stored: Peer[]): void {
    const peers = document.getPeers();
    for (const peer of stored) {
        const known = peers.find((p) => p.url === peer.url);
        if (known) {
            known.label = peer.label;
        } else {
            document.addPeer(peer);
        }
    }
}

/**
 * The peers that a save writes to the master index: the document's peers, where for a peer in the stored index
 * its label comes from there and its latestUpdate is the newer of both (so that a document with an older label
 * can't write it back). Peers only in the document (added with addPeer, not saved yet) are written as they are.
 */
function peersToWrite(document: Document, stored: Peer[]): Peer[] {
    return document.getPeers().map((peer) => {
        const other = stored.find((p) => p.url === peer.url);
        if (!other) return peer;
        const latestUpdate = isNewer(other.latestUpdate, peer.latestUpdate) ? other.latestUpdate : peer.latestUpdate;
        return { url: peer.url, latestUpdate, label: other.label };
    });
}

function isNewer(a: LatestUpdate|null, b: LatestUpdate|null): boolean {
    return !!a && (!b || a.updated > b.updated);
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

function newMasterIndex(): MasterIndex {
    return {
        _minisync: {
            dataType: ObjectDataType.MasterIndex,
            version: FORMAT_VERSION
        },
        label: '',
        clients: {},
        peers: [],
        latestUpdate: null,
        url: null
    };
}

/**
 * Create a document from a client's part files (changes objects, the first one full, the others deltas)
 * @param parts The contents of the part files, in order
 * @param restore If true, restore as the client that saved the parts, otherwise merge into a new client
 */
function documentFromParts(parts: string[], restore: boolean): Document {
    const [first, ...rest] = parts;
    if (first === undefined) throw new Error("unable to restore documents, no changes data to restore from");
    const document = new Document(JSON.parse(first), restore);
    for (const part of rest) document.applyChanges(JSON.parse(part));
    return document;
}
