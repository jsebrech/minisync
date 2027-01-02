import type { FileData, FileHandle, Store } from "../types.ts";

export class LocalStorageStore implements Store {
    readonly prefix: string;
    private readonly storage: Storage;

    constructor(prefix: string = "minisync", storage?: Storage) {
        this.prefix = prefix;
        const resolved = storage ?? globalThis.localStorage;
        if (!resolved) throw new Error("localStorage not supported here");
        this.storage = resolved;
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        const stored = this.storage.getItem(this.prefix + "//" + this.encode(file));
        if (stored === null) return null;
        return {
            path: file.path,
            fileName: file.fileName,
            contents: stored
        };
    }

    public async putFile(file: FileData): Promise<FileHandle> {
        this.storage.setItem(this.prefix + "//" + this.encode(file), file.contents);
        return {
            path: file.path,
            fileName: file.fileName
        };
    }

    public async listFiles(path: string[]): Promise<FileHandle[]> {
        const internalPath = this.prefix + "//" + path.join("/") + "/";
        return this.allKeys()
            .filter((key) => key.startsWith(internalPath) && !key.slice(internalPath.length).includes("/"))
            .map((key) => ({ path, fileName: key.slice(internalPath.length) }));
    }

    public async listFolders(path: string[]): Promise<FileHandle[]> {
        // the folders are implicit in the keys: a file in a subfolder has its name up to the next slash.
        // (at the root the keys start at the prefix itself, as a root file's key has an extra slash)
        const internalPath = this.prefix + "//" + path.join("/") + (path.length ? "/" : "");
        const names = new Set<string>();
        for (const key of this.allKeys()) {
            if (!key.startsWith(internalPath)) continue;
            const rest = key.slice(internalPath.length);
            const slash = rest.indexOf("/");
            if (slash > 0) names.add(rest.slice(0, slash));
        }
        return [...names].map((fileName) => ({ path, fileName }));
    }

    public async deleteFile(file: FileHandle): Promise<void> {
        this.storage.removeItem(this.prefix + "//" + this.encode(file));
    }

    private allKeys(): string[] {
        const result: string[] = [];
        for (let i = 0, len = this.storage.length; i < len; ++i) {
            const name = this.storage.key(i);
            if (name !== null) result.push(name);
        }
        return result;
    }

    private encode(what: FileHandle): string {
        return what.path.join("/") + "/" + what.fileName;
    }
}
