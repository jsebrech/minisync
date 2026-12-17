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
