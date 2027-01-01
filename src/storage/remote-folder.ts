import { checkFormatVersion } from "../helpers/format-version.ts";
import { progressOfAll } from "../helpers/progress.ts";
import {
    type ChangesObject, type ClientID, FORMAT_VERSION, type LatestUpdate, ObjectDataType, type ObjectID, type Version
} from "../types.ts";
import { ConflictError, MissingFileError, RetiredError } from "./errors.ts";
import type {
    ClientIndex, ClientIndexPart, FileData, FileHandle, MasterIndex, ProgressFunction, RemoteStore
} from "./types.ts";

// The files of one document: what they are called, and how to read and write them. What is in them for the document is
// for remote-merge.ts (reading them into it) and remote-save.ts (writing it to them).

// how many times the master index is written before a save gives up on conflicts with other saves
const MASTER_INDEX_ATTEMPTS = 3;
// the random wait before a retry is up to this many ms, doubling with each attempt: about one round trip to an online
// store, so that saves that conflicted (three devices or more) spread out over the time between reading and writing
const RETRY_DELAY = 250;

const MASTER_INDEX = "master-index.json";
const CLIENT_INDEX = "client-index.json";

/** Reads a file by its path in the user's own store or behind a link, null if it doesn't exist */
type ReadFile = (file: FileHandle) => Promise<FileData|null>;

/** The master index of a document that was saved */
export type SavedMasterIndex = MasterIndex & { latestUpdate: LatestUpdate };

/**
 * The folder that a document is saved in, to read from: in the user's own store (see `OwnFolder`) or behind a link.
 * The files in it are the same in both places. It knows their names, and nothing about who shares what with whom.
 */
export class DocumentFolder {

    /** the path of the folder, in the store or in the folder that the link points to */
    public readonly path: string[];
    private readonly clientPrefix: string;
    private readonly read: ReadFile;

    constructor(read: ReadFile, path: string[], clientPrefix: string) {
        this.read = read;
        this.path = path;
        this.clientPrefix = clientPrefix;
    }

    /** The folder of a document inside this one, by its path in this folder */
    public inside(path: string[]): DocumentFolder {
        return new DocumentFolder(this.read, [...this.path, ...path], this.clientPrefix);
    }

    /** The path of a client's folder in this one */
    public clientPath(clientID: ClientID): string[] {
        return [...this.path, this.clientPrefix + clientID];
    }

    /** The master index, null if there is none */
    public async getMasterIndex(): Promise<MasterIndex|null> {
        return parseJsonAs<MasterIndex>(await this.read(this.masterIndexFile()), ObjectDataType.MasterIndex);
    }

    /** The index of a client, null if there is none */
    public async getClientIndex(clientID: ClientID): Promise<ClientIndex|null> {
        return parseJsonAs<ClientIndex>(
            await this.read(this.clientFile(clientID, CLIENT_INDEX)), ObjectDataType.ClientIndex);
    }

    /** The master index of a document that was saved, null if there is none, or nothing was saved */
    public async findSavedIndex(): Promise<SavedMasterIndex|null> {
        const masterIndex = await this.getMasterIndex();
        return masterIndex?.latestUpdate ? { ...masterIndex, latestUpdate: masterIndex.latestUpdate } : null;
    }

    /**
     * The master index of a document that has to be there
     * @throws MissingFileError if there is none, or nothing was saved
     */
    public async getSavedIndex(): Promise<SavedMasterIndex> {
        const masterIndex = await this.findSavedIndex();
        if (!masterIndex) throw new MissingFileError("the document is missing");
        return masterIndex;
    }

    /**
     * Read what a client saved: its index, and its parts after a version (all of them without one), in order.
     * @throws if one can't be read: applying the parts after a gap would lose changes for good
     */
    public async readChain(
        clientID: ClientID, after?: Version|null, onProgress?: ProgressFunction
    ): Promise<ChangesObject[]> {
        const clientIndex = await this.getClientIndex(clientID);
        if (!clientIndex) throw new MissingFileError(`the index of client ${clientID} is missing`);
        const parts = clientIndex.parts.filter((part) => !after || after < part.toVersion!);
        const progress = progressOfAll(parts.length + 1, onProgress);
        progress(0)(1);
        return Promise.all(parts.map(async (part, i) => {
            const file = await this.read(this.clientFile(clientID, partFileName(part)));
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

    protected masterIndexFile(): FileHandle {
        return { path: this.path, fileName: MASTER_INDEX };
    }

    protected clientFile(clientID: ClientID, fileName: string): FileHandle {
        return { path: this.clientPath(clientID), fileName };
    }

}

/** The folder of a document in the user's own store, which can also be written */
export class OwnFolder extends DocumentFolder {

    public readonly store: RemoteStore;
    public readonly documentID: ObjectID;

    constructor(store: RemoteStore, path: string[], clientPrefix: string, documentID: ObjectID) {
        super((file) => store.getFile(file), path, clientPrefix);
        this.store = store;
        this.documentID = documentID;
    }

    /**
     * Read the master index (or start a new one), apply a change to it, and write it only if nobody wrote it in
     * between (when the store supports that). On a conflict with another write, start again, up to 3 attempts.
     * @param change Changes the index read in-place, given the file read (null if missing); called again on every
     * attempt. Returning false (before changing anything) writes nothing, and throwing writes nothing and stops.
     * @param onFirstRead Called once the master index was first read
     * @return The master index as it is stored now, also if nothing was written; null if there is none
     */
    public async writeMasterIndex(
        change: (masterIndex: MasterIndex, file: FileData|null) => boolean|void|Promise<boolean|void>,
        onFirstRead?: () => void
    ): Promise<MasterIndex|null> {
        const handle = this.masterIndexFile();
        for (let attempt = 1; ; attempt++) {
            const file = await this.store.getFile(handle);
            if (attempt === 1) onFirstRead?.();
            // if we've never written to this store for this client, create a fresh master index
            const masterIndex = parseJsonAs<MasterIndex>(file, ObjectDataType.MasterIndex) || newMasterIndex(this.documentID);
            if (await change(masterIndex, file) === false) return file && masterIndex;
            const contents = JSON.stringify(masterIndex);
            if (contents === file?.contents) return masterIndex;
            try {
                // null only for a missing file: one that exists without a revision is written unconditionally
                await this.store.putFile(
                    { ...handle, contents },
                    { ifRevision: file ? file.revision : null });
                return masterIndex;
            } catch (e) {
                if (!(e instanceof ConflictError) || attempt >= MASTER_INDEX_ATTEMPTS) throw e;
                await new Promise((resolve) => setTimeout(resolve, Math.random() * RETRY_DELAY * 2 ** (attempt - 1)));
            }
        }
    }

    /** Throws a RetiredError if a client was retired from the store */
    public async throwIfRetired(clientID: ClientID): Promise<void> {
        if ((await this.getMasterIndex())?.clients[clientID]?.retired) throw new RetiredError(clientID);
    }

    /** The index of a client with its revision (if the store gives one), null if there is none */
    public async readClientIndex(clientID: ClientID): Promise<{ clientIndex: ClientIndex, revision?: string }|null> {
        const file = await this.store.getFile(this.clientFile(clientID, CLIENT_INDEX));
        const clientIndex = parseJsonAs<ClientIndex>(file, ObjectDataType.ClientIndex);
        return clientIndex && { clientIndex, revision: file?.revision };
    }

    /**
     * Write the index of a client, if it is still at a revision (see `PutFileOptions`)
     * @return its new revision, if the store gives one
     */
    public async writeClientIndex(
        clientID: ClientID, clientIndex: ClientIndex, ifRevision: string|null|undefined
    ): Promise<string|undefined> {
        const { revision } = await this.store.putFile(
            { ...this.clientFile(clientID, CLIENT_INDEX), contents: JSON.stringify(clientIndex) }, { ifRevision });
        return revision;
    }

    /** Write a part file of a client */
    public async writePart(clientID: ClientID, part: ClientIndexPart, contents: string): Promise<void> {
        await this.store.putFile({ ...this.clientFile(clientID, partFileName(part)), contents });
    }

    /** Delete every file of a client. After an interrupted call, calling it again deletes what is left */
    public async deleteClientFiles(clientID: ClientID): Promise<void> {
        const files = await this.store.listFiles(this.clientPath(clientID));
        const isClientIndex = (file: FileHandle) => file.fileName === CLIENT_INDEX;
        const results = await Promise.allSettled(
            files.filter((file) => !isClientIndex(file)).map((file) => this.store.deleteFile(file)));
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        // last, so that an interrupted call leaves a folder that is visibly not done
        for (const file of files.filter(isClientIndex)) await this.store.deleteFile(file);
    }

}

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

/** The name of a part's file, in its client's folder */
function partFileName(part: ClientIndexPart): string {
    return "part-" + String(part.id).padStart(8, "0") + ".json";
}

/** An error about a file, named by its path (behind a link, its path in the shared folder) */
function errorFor(file: FileHandle, message: string): Error {
    return new Error(`Error at ${[...file.path, file.fileName].filter((s) => s).join("/")}: ${message}`);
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
