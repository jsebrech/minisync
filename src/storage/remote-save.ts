import type { Document } from "../document.ts";
import { log, logIDs } from "../helpers/logging.ts";
import { type ClientID, FORMAT_VERSION, ObjectDataType, type Peer, type Version } from "../types.ts";
import { ConflictError, RetiredError } from "./errors.ts";
import type { OwnFolder } from "./remote-folder.ts";
import { mergeClient } from "./remote-merge.ts";
import type { ClientIndex, MasterIndex, ProgressFunction, RemoteStore } from "./types.ts";

// Saving: what this user's clients write in the folder of a document (remote-folder.ts), for RemoteSync. First the part
// with the changes, then the client index that lists it, and last the master index, so that a save can stop anywhere.
// Retiring a client is here too, as it relies on that order.

// 1 MB
const DEFAULT_PART_SIZE_LIMIT = 1024 * 1024;

/**
 * Per document, store and path of the client's folder, the revision of the client index last written for that
 * document, to detect another document saving under the same client id (only when the store returns revisions). Kept per document
 * and path rather than per RemoteSync, so that several RemoteSyncs saving the same document in the same place (such
 * as two `inside` calls for the same document and folder) don't look like two writers.
 */
const clientIndexRevisions = new WeakMap<Document, WeakMap<RemoteStore, Map<string, string>>>();

export interface SaveRemoteOptions {
    /** human-readable name of the client doing the syncing (a save without it keeps the previous one) */
    clientName ?: string;
    /**
     * Human-readable name of this user, as peers see it (a save without it keeps the previous one, and the last
     * save with it wins, from any of the user's clients)
     */
    label ?: string;
    /**
     * The app's own metadata about the document, such as its type and title, kept in its master index (a save
     * without it keeps the previous one, and the last save with it wins). It replaces the whole object, so give
     * all of it at every save. minisync only keeps it: it is up to the app what is in it, and it should be small,
     * as every sync reads it
     */
    metadata ?: Record<string, unknown>;
    /** soft limit for the maximum size in bytes of a part saved to a remote store */
    partSizeLimit ?: number;
    /**
     * A progress function called to indicate completion while executing.
     * It is called with a parameter from 0 to 1.
     */
    onProgress?: ProgressFunction;
}

/** Saves a document to its folder for the current client, if changed (see `RemoteSync.saveRemote`) */
export async function saveDocument(
    folder: OwnFolder, document: Document, options: SaveRemoteOptions = {}
): Promise<ClientIndex|null> {
    const logSave = (result: "written"|"unchanged"|"failed", version?: Version, error?: unknown) =>
        log("debug", "remote: save", () => ({ ...logIDs(document), result, version, error }));
    try {
        const { onProgress } = options;
        const { clientIndex, ifRevision, missesOwnSave } = await openClientIndex(folder, document, options);
        onProgress?.(0.2); // 1 of 5 steps done
        if (missesOwnSave) await mergeOwnFiles(folder, document);
        if (clientIndex.latest && document.getDocVersion() <= clientIndex.latest) {
            // only what differs from the stored master index (usually nothing)
            if (await updateMasterIndex(folder, document, clientIndex, options, false)) {
                onProgress?.(1);
                logSave("unchanged", clientIndex.latest);
                return null;
            }
            // an earlier save didn't get to the master index: write the indexes again, without a part
        } else {
            await writePart(folder, document, clientIndex, options);
        }
        onProgress?.(0.4); // 2 of 5 steps done
        // update the client index and master index
        clientIndex.updated = new Date().toISOString();
        if (options.clientName) clientIndex.clientName = options.clientName;
        await writeClientIndex(folder, document, clientIndex, ifRevision);
        onProgress?.(0.6); // 3 of 5 steps done
        await updateMasterIndex(
            folder, document, clientIndex, options, true,
            () => onProgress?.(0.8)); // 4 of 5 steps done: the master index was read (retries don't count again)
        onProgress?.(1);
        logSave("written", clientIndex.latest);
        return clientIndex;
    } catch (e) {
        logSave("failed", document.getState().v, e);
        throw e;
    }
}

/**
 * Read the index of the document's client, or start a new one for its first save
 * @return ifRevision: what the index has to be at when it is written (see `PutFileOptions`);
 * missesOwnSave: whether the client saved something that the document doesn't have
 * @throws (writing nothing) RetiredError if the client was retired, and ConflictError if another document saves as
 * the same client
 */
async function openClientIndex(
    folder: OwnFolder, document: Document, { clientName }: SaveRemoteOptions
): Promise<{ clientIndex: ClientIndex, ifRevision: string|null|undefined, missesOwnSave: boolean }> {
    const clientID = document.getClientID();
    const stored = await folder.readClientIndex(clientID);
    if (!stored) {
        // a first save, or the files were deleted: then this save starts them again, unless the client was retired
        await folder.throwIfRetired(clientID);
        return { clientIndex: newClientIndex(clientID, clientName), ifRevision: null, missesOwnSave: false };
    }
    const { clientIndex, revision } = stored;
    // the client index has only one writer: this document. When someone else wrote it since this document did,
    // another document saves under the same client id, and saving would overwrite its parts.
    const lastWritten = lastWrittenRevision(document, folder);
    if (lastWritten !== undefined && revision !== undefined && revision !== lastWritten) {
        throw twoWritersError(document);
    }
    return {
        clientIndex,
        ifRevision: lastWritten ?? revision,
        // a later save than the document knows of. If it wrote that itself, only the end of that save failed
        missesOwnSave: lastWritten === undefined
            && clientIndex.latest > (document.getLastReceived(clientIndex.clientID) ?? "")
    };
}

/**
 * Merge what the document's own client saved to this store and the document misses, because it was restored from an
 * older copy (its changes since then get new versions, see `Document.rebaseEdits`)
 */
async function mergeOwnFiles(folder: OwnFolder, document: Document): Promise<void> {
    const clientID = document.getClientID();
    try {
        await mergeClient(document, folder, clientID);
    } catch (e) {
        // the files of a retired client can be deleted
        await folder.throwIfRetired(clientID);
        throw e;
    }
}

/** Write the document's changes to its latest part file, or to a new one, and update the client index for it */
async function writePart(
    folder: OwnFolder, document: Document, clientIndex: ClientIndex, { partSizeLimit }: SaveRemoteOptions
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
    await folder.writePart(document.getClientID(), writeToPart, dataStr);
    clientIndex.latest = writeToPart.toVersion;
}

/** Write the client index if it is still at a revision, and remember the revision that it gets */
async function writeClientIndex(
    folder: OwnFolder, document: Document, clientIndex: ClientIndex, ifRevision: string|null|undefined
): Promise<void> {
    const clientID = document.getClientID();
    try {
        rememberRevision(document, folder, await folder.writeClientIndex(clientID, clientIndex, ifRevision));
    } catch (e) {
        // not retried: the other writer's history can't be merged with this one
        // (or the client was retired, and its files deleted while it saved)
        if (e instanceof ConflictError) {
            await folder.throwIfRetired(clientID);
            throw twoWritersError(document);
        }
        // the write may have happened with its reply lost: the next save takes the revision it reads
        rememberRevision(document, folder, undefined);
        throw e;
    }
}

/** The revision of its client index that a document wrote last in a folder, undefined if that isn't known */
function lastWrittenRevision(document: Document, folder: OwnFolder): string|undefined {
    const path = folder.clientPath(document.getClientID()).join("/");
    return clientIndexRevisions.get(document)?.get(folder.store)?.get(path);
}

/** Remember the revision that a document wrote, or forget it when it isn't known */
function rememberRevision(document: Document, folder: OwnFolder, revision: string|undefined): void {
    let byStore = clientIndexRevisions.get(document);
    if (!byStore) clientIndexRevisions.set(document, byStore = new WeakMap());
    let byPath = byStore.get(folder.store);
    if (!byPath) byStore.set(folder.store, byPath = new Map());
    const path = folder.clientPath(document.getClientID()).join("/");
    if (revision === undefined) byPath.delete(path);
    else byPath.set(path, revision);
}

/**
 * Write a save into the master index: the names it was given, and the peers that were added to the document.
 * This completes the save, so from then on the document counts as saved up to that version.
 * @param written Whether the client's files were written: then it also gets a new entry, and is the latest update
 * @return false (writing nothing) if they weren't, and the master index misses an earlier save of the client,
 * because writing it failed then
 */
async function updateMasterIndex(
    folder: OwnFolder, document: Document, clientIndex: ClientIndex,
    { clientName, label, metadata }: SaveRemoteOptions,
    written: boolean, onFirstRead?: () => void
): Promise<boolean> {
    const { clientID, latest, updated } = clientIndex;
    const stored = await folder.writeMasterIndex((masterIndex, file) => {
        const client = masterIndex.clients[clientID];
        // a retired client never becomes a live client again, nor changes the user's label or peers
        if (client?.retired) throw new RetiredError(clientID);
        if (written) {
            // only this client writes its entry, keeping its name unless given
            // (a rename in a save without changes is only written there)
            masterIndex.clients[clientID] = {
                lastReceived: latest, label: clientName || client?.label || clientIndex.clientName, updated
            };
            // the save that commits last is the latest
            masterIndex.latestUpdate = { clientID, updated, version: latest };
        } else if (!(client?.lastReceived >= latest)) {
            return false;
        } else if (clientName) {
            client.label = clientName;
        }
        if (label !== undefined) masterIndex.label = label;
        if (metadata !== undefined) masterIndex.metadata = metadata;
        masterIndex.peers = peersToSave(document, file && masterIndex);
    }, onFirstRead);
    const entry = stored?.clients[clientID];
    if (!entry || !(entry.lastReceived >= latest)) return false;
    adoptPeers(document, stored.peers);
    document.getClientState(clientID).lastReceived = latest;
    return true;
}

/**
 * The peers for the master index: those it already has, and those that were added to the document since its last save.
 * The document's other peers don't count, as another device may have stopped following them.
 * @param masterIndex null if there is none: then the document's peers are all that is known
 */
export function peersToSave(document: Document, masterIndex: MasterIndex|null): Peer[] {
    const stored = masterIndex?.peers ?? [];
    const added = document.getPeers()
        .filter((peer) => (peer.unsaved || !masterIndex) && !stored.some((p) => p.url === peer.url))
        .map(({ url, latestUpdate, label }) => ({ url, latestUpdate, label }));
    return [...stored, ...added];
}

/** Give the document the peers of the master index, and keep those that were added while it was written */
export function adoptPeers(document: Document, saved: Peer[]): void {
    const added = document.getPeers().filter((peer) => peer.unsaved && !saved.some((p) => p.url === peer.url));
    document.setPeers([...saved, ...added]);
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

/** Marks a client as retired in the master index (see `RemoteSync.retireClient`) */
export async function retireClient(folder: OwnFolder, document: Document, clientID: ClientID): Promise<void> {
    const unable = `unable to retire client ${clientID} of document ${document.getID()}`;
    const ownID = document.getClientID();
    if (clientID === ownID) throw new Error(`${unable}: it is the document's own client`);
    await folder.writeMasterIndex(async (masterIndex, file) => {
        if (masterIndex.clients[clientID]?.retired) return false;
        // read after the master index: a save that writes its client index later has to write the master
        // index after this read too, so it either conflicts with the retirement or finds itself retired
        const [saved, clientIndex] = file ? await Promise.all([
            folder.getClientIndex(ownID), folder.getClientIndex(clientID)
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
        const received = document.getLastReceived(clientID);
        if (!received || received < latest) {
            throw new Error(`${unable}: the document's last save doesn't have everything the client saved. ` +
                "Merge it (mergeFromRemoteClients) and save (saveRemote), then retire it.");
        }
        const own = masterIndex.clients[ownID];
        if (!own) {
            throw new Error(`${unable}: the document isn't listed in the master index. ` +
                "Save it with changes first.");
        }

        // nothing is in the way: bring the document's own entry up to the saved chain (a save with nothing to write
        // doesn't write it), and retire the client
        if (own.lastReceived < saved.latest) {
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

/** Deletes the files of a retired client (see `RemoteSync.deleteRetiredClient`) */
export async function deleteRetiredClient(folder: OwnFolder, document: Document, clientID: ClientID): Promise<void> {
    const masterIndex = await folder.getMasterIndex();
    if (!masterIndex?.clients[clientID]?.retired) {
        throw new Error(`unable to delete the files of client ${clientID} of document ${document.getID()}: ` +
            "it is not retired from this store (retireClient retires it)");
    }
    await folder.deleteClientFiles(clientID);
}
