import { ConflictError, LinkAccessError, UnsupportedAccessError } from "../errors.ts";
import type { Access, FileData, FileHandle, PutFileOptions, RemoteStore } from "../types.ts";

/** a link: the id of the store, the path of the folder, and the number of the share */
const LINK = /^memory:\/\/(\d+)\/([^?]*)\?share=(\d+)$/;
/** every MemoryStore, by its id in its links, so that a store can read another's links (as peers do) */
const stores = new Map<number, WeakRef<MemoryStore>>();
let nextStoreID = 1;

/** A folder in a MemoryStore: file names map to contents, folder names to nested folders */
export interface MemoryFolder {
    [name: string]: string | MemoryFolder;
}

/**
 * Memory-based store mostly useful for testing.
 * Its links (`memory://{store}/{path of the folder}?share={number}`) can be read through every MemoryStore, until the
 * folder is unshared. Sharing it again makes a link with another number.
 */
export class MemoryStore implements RemoteStore {
    readonly files: MemoryFolder;
    readonly #id = nextStoreID++;
    /** per file, its revision and the contents it had at that revision (a file changed in `files` gets a new one) */
    private readonly revisions = new Map<string, { revision: string, contents: string }>();
    private nextRevision = 1;
    /** the number of the share, per shared folder */
    private readonly shares = new Map<string, number>();
    private nextShare = 1;

    constructor(files: MemoryFolder = {}) {
        this.files = files;
        stores.set(this.#id, new WeakRef(this));
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        const stored = this.valueAtPath([...file.path, file.fileName]);
        if (typeof stored !== "string") return null; // not found
        return {
            path: file.path,
            fileName: file.fileName,
            contents: stored,
            revision: this.revisionOf(file, stored)
        };
    }

    public async putFile(file: FileData, options: PutFileOptions = {}): Promise<FileHandle> {
        // checked and written in the same synchronous step
        if (options.ifRevision !== undefined) {
            const stored = this.valueAtPath([...file.path, file.fileName]);
            const current = typeof stored === "string" ? this.revisionOf(file, stored) : null;
            if (current !== options.ifRevision) {
                throw new ConflictError(`${[...file.path, file.fileName].join("/")} was changed by someone else`);
            }
        }
        let folder = this.files;
        for (const part of file.path) {
            if (typeof folder[part] !== "object") folder[part] = {};
            folder = folder[part];
        }
        folder[file.fileName] = file.contents;
        const revision = String(this.nextRevision++);
        this.revisions.set(keyOf(file), { revision, contents: file.contents });
        return {
            path: file.path,
            fileName: file.fileName,
            revision
        };
    }

    public async listFiles(path: string[]): Promise<FileHandle[]> {
        const folder = this.valueAtPath(path);
        if (typeof folder !== "object") return [];
        return Object.keys(folder)
            .filter((key) => typeof folder[key] === "string")
            .map((fileName) => ({ path, fileName }));
    }

    public async listFolders(path: string[]): Promise<FileHandle[]> {
        const folder = this.valueAtPath(path);
        if (typeof folder !== "object") return [];
        return Object.keys(folder)
            .filter((key) => typeof folder[key] === "object")
            .map((fileName) => ({ path, fileName }));
    }

    public async deleteFile(file: FileHandle): Promise<void> {
        const folder = this.valueAtPath(file.path);
        if (typeof folder === "object" && typeof folder[file.fileName] === "string") delete folder[file.fileName];
        this.revisions.delete(keyOf(file));
    }

    public async shareFolder(path: string[], access: Access): Promise<string> {
        if (access.mode !== "link") throw new UnsupportedAccessError("a MemoryStore can only share by link");
        const folder = linkPathOf(path);
        const share = this.shares.get(folder) ?? this.nextShare++;
        this.shares.set(folder, share);
        return `memory://${this.#id}/${folder}?share=${share}`;
    }

    public async unshareFolder(path: string[]): Promise<void> {
        this.shares.delete(linkPathOf(path));
    }

    public isValidLink(link: string): boolean {
        return LINK.test(link);
    }

    public async getLinkedFile(link: string, file: FileHandle): Promise<FileData|null> {
        const [, id, folder, share] = LINK.exec(link) ?? [];
        const store = stores.get(Number(id))?.deref();
        if (!store || store.shares.get(folder) !== Number(share)) throw new LinkAccessError(link);
        const path = folder.split("/").filter((part) => part).map(decodeURIComponent);
        const found = await store.getFile({ path: [...path, ...file.path], fileName: file.fileName });
        return found && { path: file.path, fileName: file.fileName, contents: found.contents };
    }

    /** The revision of a file with these contents, a new one if it was changed outside the store */
    private revisionOf(file: FileHandle, contents: string): string {
        const known = this.revisions.get(keyOf(file));
        if (known && known.contents === contents) return known.revision;
        const revision = String(this.nextRevision++);
        this.revisions.set(keyOf(file), { revision, contents });
        return revision;
    }

    private valueAtPath(path: string[]): string | MemoryFolder | undefined {
        let result: string | MemoryFolder | undefined = this.files;
        for (const part of path) {
            if (typeof result !== "object") return undefined;
            result = result[part];
        }
        return result;
    }

}

function keyOf(file: FileHandle): string {
    return [...file.path, file.fileName].join("/");
}

/** The path of a folder, as it is in a link */
function linkPathOf(path: string[]): string {
    return path.map(encodeURIComponent).join("/");
}
