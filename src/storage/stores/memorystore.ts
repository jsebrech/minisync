import type { FileData, FileHandle, RemoteFileHandle, RemoteStore } from "../types.ts";

const DATA_URI_PREFIX = "data:text/plain;base64,";

/** A folder in a MemoryStore: file names map to contents, folder names to nested folders */
export interface MemoryFolder {
    [name: string]: string | MemoryFolder;
}

/**
 * Memory-based store mostly useful for testing.
 */
export class MemoryStore implements RemoteStore {
    readonly files: MemoryFolder;

    constructor(files: MemoryFolder = {}) {
        this.files = files;
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        const stored = this.valueAtPath([...file.path, file.fileName]);
        if (typeof stored !== "string") return null; // not found
        return {
            path: file.path,
            fileName: file.fileName,
            contents: stored
        };
    }

    public async putFile(file: FileData): Promise<RemoteFileHandle> {
        let folder = this.files;
        for (const part of file.path) {
            if (typeof folder[part] !== "object") folder[part] = {};
            folder = folder[part];
        }
        folder[file.fileName] = file.contents;
        return {
            path: file.path,
            fileName: file.fileName,
            url: DATA_URI_PREFIX + btoa(file.contents)
        };
    }

    public async listFiles(path: string[]): Promise<FileHandle[]> {
        const folder = this.valueAtPath(path);
        if (typeof folder !== "object") return [];
        return Object.keys(folder)
            .filter((key) => typeof folder[key] === "string")
            .map((fileName) => ({ path, fileName }));
    }

    public async canDownloadUrl(url: string): Promise<boolean> {
        return url.startsWith("data:text") && !!(await this.downloadUrl(url));
    }

    public async downloadUrl(url: string): Promise<string> {
        return atob(url.substring(DATA_URI_PREFIX.length));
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
