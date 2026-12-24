import { ConflictError } from "../errors.ts";
import type { FileData, FileHandle, PutFileOptions, RemoteFileHandle, RemoteStore } from "../types.ts";

/** A downloaded file: in node the SDK returns a fileBinary, in the browser a fileBlob */
interface DropboxFileResult {
    rev?: string;
    fileBinary?: Uint8Array | string;
    fileBlob?: { text(): Promise<string> };
}

interface DropboxListFolderResult {
    entries: Array<{ ".tag": string, name: string }>;
    cursor: string;
    has_more: boolean;
}

/**
 * The subset of the Dropbox SDK's `Dropbox` class that DropboxStore uses.
 * Pass an instance of the SDK's `Dropbox` class (https://github.com/dropbox/dropbox-sdk-js).
 */
export interface DropboxClient {
    filesUpload(arg: {
        path: string,
        contents: string,
        mode: { ".tag": "overwrite" } | { ".tag": "add" } | { ".tag": "update", update: string },
        autorename?: boolean,
        strict_conflict?: boolean
    }): Promise<{ result: { rev: string } }>;
    filesDownload(arg: { path: string }): Promise<{ result: DropboxFileResult }>;
    filesDeleteV2(arg: { path: string }): Promise<unknown>;
    filesListFolder(arg: { path: string }): Promise<{ result: DropboxListFolderResult }>;
    filesListFolderContinue(arg: { cursor: string }): Promise<{ result: DropboxListFolderResult }>;
    sharingCreateSharedLink(arg: { path: string }): Promise<{ result: { url: string } }>;
    sharingGetSharedLinkMetadata(arg: { url: string }): Promise<{ result: unknown }>;
    sharingGetSharedLinkFile(arg: { url: string }): Promise<{ result: DropboxFileResult }>;
}

export class DropboxStore implements RemoteStore {

    readonly dropbox: DropboxClient;
    readonly rootFolder: string;

    /**
     * Instantiate a dropbox-backed store
     * @param dropbox An instance of the Dropbox Javascript SDK's Dropbox class
     * @param rootFolder The root folder inside of which all paths for store operations are located.
     */
    constructor(
        dropbox: DropboxClient, rootFolder: string = "minisync") {
        this.dropbox = dropbox;
        this.rootFolder = rootFolder;
    }

    public async putFile(file: FileData, options: PutFileOptions = {}): Promise<RemoteFileHandle> {
        const { ifRevision } = options;
        let response;
        try {
            response = await this.dropbox.filesUpload({
                path: this.pathToString(file.path) + file.fileName,
                contents: file.contents,
                mode: ifRevision === undefined ? { ".tag": "overwrite" }
                    : ifRevision === null ? { ".tag": "add" }
                    : { ".tag": "update", update: ifRevision },
                // without these, a conflict is saved under another name, and a deleted file isn't a conflict
                autorename: false,
                strict_conflict: true
            });
        } catch (err) {
            // a conflict with a file (not with a folder in the way)
            if (errorSummaryOf(err).startsWith("path/conflict/file")) {
                throw new ConflictError(`${file.path.join("/")}/${file.fileName} was changed by someone else`);
            }
            throw err;
        }
        return {
            path: file.path,
            fileName: file.fileName,
            url: await this.publishFile(file),
            revision: response.result.rev
        };
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        try {
            const response = await this.dropbox.filesDownload({
                path: this.pathToString(file.path) + file.fileName
            });
            return {
                path: file.path,
                fileName: file.fileName,
                contents: await this.dataFromFileMeta(response.result),
                revision: response.result.rev
            };
        } catch (err) {
            // a missing file or folder (other errors, such as restricted content, are not a missing file)
            if (errorSummaryOf(err).startsWith("path/not_found")) return null;
            throw err;
        }
    }

    public async deleteFile(file: FileHandle): Promise<void> {
        try {
            await this.dropbox.filesDeleteV2({ path: this.pathToString(file.path) + file.fileName });
        } catch (err) {
            // already gone
            if (errorSummaryOf(err).startsWith("path_lookup/not_found")) return;
            throw err;
        }
    }

    public async listFiles(path: string[]): Promise<FileHandle[]> {
        let result: DropboxListFolderResult;
        try {
            // without the trailing slash, which Dropbox refuses for a folder
            ({ result } = await this.dropbox.filesListFolder({ path: this.pathToString(path).replace(/\/$/, "") }));
        } catch (err) {
            // a missing folder
            if (errorSummaryOf(err).startsWith("path/not_found")) return [];
            throw err;
        }
        const entries = [...result.entries];
        while (result.has_more) {
            ({ result } = await this.dropbox.filesListFolderContinue({ cursor: result.cursor }));
            entries.push(...result.entries);
        }
        return entries
            .filter((f) => f[".tag"] === "file")
            .map((f) => ({ path, fileName: f.name }));
    }

    /** Detects whether the given URL can be downloaded by this store */
    public async canDownloadUrl(url: string): Promise<boolean> {
        if (!url.startsWith("https://www.dropbox.com")) return false;
        try {
            const response = await this.dropbox.sharingGetSharedLinkMetadata({ url });
            return !!response.result;
        } catch {
            return false;
        }
    }

    /** Downloads the given URL and returns the enclosed data */
    public async downloadUrl(url: string): Promise<string> {
        const response = await this.dropbox.sharingGetSharedLinkFile({ url });
        return this.dataFromFileMeta(response.result);
    }

    /** Create a public URL for a file */
    private async publishFile(file: FileHandle): Promise<string> {
        const response = await this.dropbox.sharingCreateSharedLink({
            path: this.pathToString(file.path) + file.fileName
        });
        return response.result.url;
    }

    /**
     * Convert ["some", "path"] to "/<rootFolder>/some/path/"
     * @param path Array to convert
     */
    private pathToString(path: string[]) {
        return ["", this.rootFolder, ...path, ""].join("/").replace(/(\/)+/g, "/");
    }

    /**
     * Extract the file contents from a dropbox API response
     * @param file The file's metadata
     */
    private async dataFromFileMeta(file: DropboxFileResult): Promise<string> {
        // in node it returns a fileBinary (a Buffer)
        if (file.fileBinary) {
            return typeof file.fileBinary === "string" ? file.fileBinary : new TextDecoder().decode(file.fileBinary);
        // in browser it returns a fileBlob
        } else if (file.fileBlob) {
            return file.fileBlob.text();
        } else {
            throw new Error("no fileBinary or fileBlob in response");
        }
    }

}

/** The error summary of a Dropbox API error, such as "path/conflict/file/..", or "" */
function errorSummaryOf(err: unknown): string {
    const summary = (err as { status?: number, error?: { error_summary?: unknown } } | null)?.error?.error_summary;
    return (err as { status?: number } | null)?.status === 409 && typeof summary === "string" ? summary : "";
}
