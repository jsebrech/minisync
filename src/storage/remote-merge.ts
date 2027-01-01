import { Document } from "../document.ts";
import { progressOfAll } from "../helpers/progress.ts";
import type { ChangesObject, ClientID, ObjectID } from "../types.ts";
import { MissingFileError, RetiredError } from "./errors.ts";
import type { DocumentFolder, SavedMasterIndex } from "./remote-folder.ts";
import type { ProgressFunction } from "./types.ts";

// Reading: from the files in the folder of a document (remote-folder.ts) to a Document, for RemoteSync. What a client
// saved is its chain: the changes of its part files, in order.

// =====================================================================================================================
// Creating a document from what was saved
// =====================================================================================================================

interface CreateOptions {
    /** restore as this client, from what it saved (by default a new client, from what the latest client saved) */
    asClient?: ClientID;
    /** the document that has to be there: with another one in the folder, it counts as missing */
    documentID?: ObjectID;
}

/** What is created, and the master index that was read for it */
interface CreatedDocument {
    document: Document;
    masterIndex: SavedMasterIndex;
}

/**
 * Create a document from the files in its folder
 * @throws MissingFileError if it isn't there, or misses a file, and RetiredError if `asClient` was retired
 */
export async function createFromFolder(folder: DocumentFolder, options: CreateOptions = {}): Promise<CreatedDocument> {
    try {
        return await readDocument(folder, options);
    } catch (e) {
        if (!(e instanceof MissingFileError)) throw e;
        // the MissingFileError can have transient reasons, try again
        return readDocument(folder, options);
    }
}

/** Read the master index, and create a document from the files of the client that it points to, or of `asClient` */
async function readDocument(
    folder: DocumentFolder, { asClient, documentID }: CreateOptions
): Promise<CreatedDocument> {
    const masterIndex = await folder.getSavedIndex();
    if (documentID !== undefined && masterIndex.documentID !== documentID) {
        throw new MissingFileError("the document is missing");
    }
    if (asClient && masterIndex.clients[asClient]?.retired) throw new RetiredError(asClient);
    // the first changes are the full document, and the others what changed after it
    const [first, ...rest] = await folder.readChain(asClient ?? masterIndex.latestUpdate.clientID);
    if (first === undefined) throw new Error("unable to restore documents, no changes data to restore from");
    const document = new Document(first, !!asClient);
    for (const changes of rest) document.applyChanges(changes);
    return { document, masterIndex };
}

// =====================================================================================================================
// Merging what others saved
// =====================================================================================================================

/** A client to merge, the folder that it saved to, and what to do when it can't be read */
interface ClientSource {
    folder: DocumentFolder;
    clientID: ClientID;
    skip: (error: unknown) => void;
}

/**
 * Merge what the document doesn't have yet of a client
 * @throws (merging nothing) if one of its files can't be read
 */
export async function mergeClient(document: Document, folder: DocumentFolder, clientID: ClientID): Promise<void> {
    applyNewer(document, await folder.readChain(clientID, document.getLastReceived(clientID)));
}

/**
 * Merge what the document doesn't have yet of several clients: they are all read at the same time, and then merged in
 * the order given. Those that can't be read are skipped
 */
export async function mergeClients(
    document: Document, sources: ClientSource[], onProgress: ProgressFunction
): Promise<void> {
    const progress = progressOfAll(sources.length, onProgress);
    const chains = await Promise.all(sources.map(async ({ folder, clientID, skip }, i) => {
        try {
            return await folder.readChain(clientID, document.getLastReceived(clientID), progress(i));
        } catch (e) {
            skip(e);
            return [];
        }
    }));
    applyNewer(document, chains.flat());
}

/**
 * Apply changes that were read from files, except what the document already has: while the files were read, it can have
 * received newer changes of that client another way (sent directly, for example). Applying the older ones after those
 * would set what was received back to an older version.
 */
function applyNewer(document: Document, chain: ChangesObject[]): void {
    for (const changes of chain) {
        const received = document.getLastReceived(changes.sentBy);
        if (!received || received < changes.fromVersion) document.applyChanges(changes);
    }
}
