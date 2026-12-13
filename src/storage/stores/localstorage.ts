import type { FileData, FileHandle, Store } from "../types.ts";

export class LocalStorageStore implements Store {
    readonly prefix: string;

    constructor(prefix: string = "minisync") {
        this.prefix = prefix;
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        const stored = window.localStorage.getItem(this.prefix + "//" + this.encode(file));
        if (stored === null) return null;
        return {
            path: file.path,
            fileName: file.fileName,
            contents: stored
        };
    }

    public async putFile(file: FileData): Promise<FileHandle> {
        window.localStorage.setItem(this.prefix + "//" + this.encode(file), file.contents);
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
        window.localStorage.removeItem(this.prefix + "//" + this.encode(file));
    }

    private allKeys(): string[] {
        const result: string[] = [];
        for (let i = 0, len = localStorage.length; i < len; ++i) {
            const name = localStorage.key(i);
            if (name !== null) result.push(name);
        }
        return result;
    }

    private encode(what: FileHandle): string {
        return what.path.join("/") + "/" + what.fileName;
    }
}
