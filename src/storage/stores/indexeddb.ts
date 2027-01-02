import type { FileData, FileHandle, Store } from "../types.ts";

const objectStore1 = "files";

interface IndexedDBFileWrapper {
    name: string;
    path: string;
    file: FileData;
}

/** Resolves with the request's result, or when a transaction is given, once that transaction completes.
 *  Rejects when the request fails, or when a given transaction aborts (even after the request succeeded). */
function request2promise<T>(req: IDBRequest<T>, tr?: IDBTransaction): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onerror = (e: Event) => {
            // prevent global error throw https://bugzilla.mozilla.org/show_bug.cgi?id=872873
            e.preventDefault();
            reject(req.error ?? new Error("IndexedDB request failed"));
        };
        req.onsuccess = () => {
            if (!tr) resolve(req.result);
        };
        if (tr) {
            tr.addEventListener("complete", () => resolve(req.result));
            tr.addEventListener("abort", () => reject(tr.error ?? new Error("IndexedDB transaction aborted")));
        }
    });
}

export class IndexedDBStore implements Store {

    /**
     * Return a handle to the indexeddb factory object
     */
    private static getIDB(): IDBFactory|undefined {
        try {
            if (typeof indexedDB !== "undefined") return indexedDB;
        } catch { /* ignore */ }
        return undefined;
    }

    private db?: IDBDatabase;

    /** database with name prefix will be used */
    readonly prefix: string;

    constructor(prefix: string = "minisync") {
        this.prefix = prefix;
        if (!IndexedDBStore.getIDB()) throw new Error("IndexedDB not supported here");
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        const db = await this.openDB();
        const s = await request2promise<IndexedDBFileWrapper|undefined>(
            db.transaction(objectStore1).objectStore(objectStore1).get(this.handleToKey(file))
        );
        return s ? s.file : null; /* not found */
    }

    public async putFile(file: FileData): Promise<FileHandle> {
        const db = await this.openDB();
        const tr = db.transaction(objectStore1, "readwrite");
        await request2promise(tr.objectStore(objectStore1)
            .put({
                name: file.fileName,
                path: file.path.join("/"),
                file
            }, this.handleToKey(file)), tr
        );
        return {
            path: file.path,
            fileName: file.fileName
        };
    }

    public async listFiles(path: string[]): Promise<FileHandle[]> {
        const db = await this.openDB();
        const pathStr = path.join("/");
        const keys = await request2promise(db.transaction(objectStore1)
            .objectStore(objectStore1)
            .index("path")
            .getAllKeys(IDBKeyRange.only(pathStr))
        );
        return keys.map((key) => ({
            path,
            fileName: (key as string).slice(pathStr.length + 1)
        }));
    }

    public async listFolders(path: string[]): Promise<FileHandle[]> {
        const db = await this.openDB();
        const pathStr = path.join("/");
        // the files below the folder: their paths start with its path and a slash (every file, at the root)
        const range = pathStr ? IDBKeyRange.bound(pathStr + "/", pathStr + "/\uffff") : undefined;
        const keys = await request2promise(db.transaction(objectStore1)
            .objectStore(objectStore1)
            .index("path")
            .getAllKeys(range)
        );
        // a subfolder's name is what comes after the path, up to the next slash; a file directly in the
        // folder has no slash there (at the root its key starts with one)
        const names = new Set<string>();
        for (const key of keys as string[]) {
            const rest = key.slice(pathStr ? pathStr.length + 1 : 0);
            const slash = rest.indexOf("/");
            if (slash > 0) names.add(rest.slice(0, slash));
        }
        return [...names].map((fileName) => ({ path, fileName }));
    }

    public async deleteFile(file: FileHandle): Promise<void> {
        const db = await this.openDB();
        const tr = db.transaction(objectStore1, "readwrite");
        await request2promise(tr.objectStore(objectStore1).delete(this.handleToKey(file)), tr);
    }

    public openDB(): Promise<IDBDatabase> {
        return new Promise((resolve, reject) => {
            if (this.db) {
                resolve(this.db);
            } else {
                const factory = IndexedDBStore.getIDB();
                if (!factory) throw new Error("IndexedDB not supported here");
                // initial db version is 1, request upgrade to version 2 to create the object store
                const req = factory.open(this.prefix, 1);
                req.onupgradeneeded = (e: IDBVersionChangeEvent) => {
                    if (e.newVersion === 1) {
                        const db = req.result;
                        const store = db.createObjectStore(objectStore1);
                        store.createIndex("path", "path", { unique: false });
                    }
                };
                req.onsuccess = () => {
                    this.db = req.result;
                    resolve(this.db);
                };
                req.onerror = () => {
                    reject(req.error ?? new Error(`unable to open IndexedDB database ${this.prefix}`));
                };
            }
        });
    }

    // Convert a FileHandle to an IndexedDB store key.
    private handleToKey(handle: FileHandle): string {
        return handle.path.join("/") + "/" + handle.fileName;
    }

}
