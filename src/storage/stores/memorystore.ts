import { ConflictError } from "../errors.ts";
import type { FileData, FileHandle, PutFileOptions, RemoteFileHandle, RemoteStore } from "../types.ts";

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
    /** per file, its revision and the contents it had at that revision (a file changed in `files` gets a new one) */
    private readonly revisions = new Map<string, { revision: string, contents: string }>();
    private nextRevision = 1;

    constructor(files: MemoryFolder = {}) {
        this.files = files;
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
            url: DATA_URI_PREFIX + btoa(file.contents),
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

    public async canDownloadUrl(url: string): Promise<boolean> {
        return url.startsWith("data:text") && !!(await this.downloadUrl(url));
    }

    public async downloadUrl(url: string): Promise<string> {
        return atob(url.substring(DATA_URI_PREFIX.length));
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
