import { ConflictError } from "../errors.ts";
import type { FileData, FileHandle, PutFileOptions, RemoteFileHandle, RemoteStore } from "../types.ts";

const URL_PREFIX = "memory://";
/** every MemoryStore, by its id in its urls, so that a store can download another's urls (as peers do) */
const stores = new Map<number, WeakRef<MemoryStore>>();
let nextStoreID = 1;

/** A folder in a MemoryStore: file names map to contents, folder names to nested folders */
export interface MemoryFolder {
    [name: string]: string | MemoryFolder;
}

/**
 * Memory-based store mostly useful for testing.
 * Its urls (`memory://{store}/{path}`) refer to the file in its store: they download its current contents, and fail
 * once it is deleted.
 */
export class MemoryStore implements RemoteStore {
    readonly files: MemoryFolder;
    readonly #id = nextStoreID++;
    /** per file, its revision and the contents it had at that revision (a file changed in `files` gets a new one) */
    private readonly revisions = new Map<string, { revision: string, contents: string }>();
    private nextRevision = 1;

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

    public async putFile(file: FileData, options: PutFileOptions = {}): Promise<RemoteFileHandle> {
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
            url: URL_PREFIX + this.#id + "/" + [...file.path, file.fileName].map(encodeURIComponent).join("/"),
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

    public async deleteFile(file: FileHandle): Promise<void> {
        const folder = this.valueAtPath(file.path);
        if (typeof folder === "object" && typeof folder[file.fileName] === "string") delete folder[file.fileName];
        this.revisions.delete(keyOf(file));
    }

    public async canDownloadUrl(url: string): Promise<boolean> {
        return !!storeAndPathOf(url);
    }

    public async downloadUrl(url: string): Promise<string> {
        const target = storeAndPathOf(url);
        const file = target && await target.store.getFile(target.file);
        if (!file) throw new Error(`unable to download ${url}: no such file`);
        return file.contents;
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

/** The store and the file a MemoryStore url refers to, or null if it isn't one */
function storeAndPathOf(url: string): { store: MemoryStore, file: FileHandle } | null {
    if (!url.startsWith(URL_PREFIX)) return null;
    const [id, ...path] = url.slice(URL_PREFIX.length).split("/").map(decodeURIComponent);
    const store = stores.get(Number(id))?.deref();
    const fileName = path.pop();
    return store && fileName ? { store, file: { path, fileName } } : null;
}
