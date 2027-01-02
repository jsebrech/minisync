import { AuthorizationRequiredError, ConflictError, LinkAccessError, UnsupportedAccessError } from "../errors.ts";
import type { Access, FileData, FileHandle, PutFileOptions, RemoteStore } from "../types.ts";

// how many times a request is sent again when Dropbox limits the rate, and the longest wait (in seconds) it may ask for
const RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_AFTER = 60;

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

/** A shared link, with what it allows */
interface DropboxLinkResult {
    url: string;
    link_permissions: {
        effective_audience?: { ".tag": string },
        link_access_level?: { ".tag": string }
    };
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
    sharingCreateSharedLinkWithSettings(arg: {
        path: string,
        settings: { audience: { ".tag": "public" }, access: { ".tag": "viewer" } }
    }): Promise<unknown>;
    sharingListSharedLinks(arg: { path: string, direct_only: true }): Promise<{ result: { links: DropboxLinkResult[] } }>;
    sharingRevokeSharedLink(arg: { url: string }): Promise<unknown>;
    sharingGetSharedLinkMetadata(arg: { url: string }): Promise<unknown>;
    sharingGetSharedLinkFile(arg: { url: string, path: string }): Promise<{ result: DropboxFileResult }>;
}

/** Whether this is a link to a folder in Dropbox (such as the link of a shared document): decided by its shape */
export function isDropboxLink(link: string): boolean {
    return link.startsWith("https://www.dropbox.com/scl/fo/");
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

    public async putFile(file: FileData, options: PutFileOptions = {}): Promise<FileHandle> {
        const { ifRevision } = options;
        let response;
        try {
            response = await request(() => this.dropbox.filesUpload({
                path: this.pathToString(file.path) + file.fileName,
                contents: file.contents,
                mode: ifRevision === undefined ? { ".tag": "overwrite" }
                    : ifRevision === null ? { ".tag": "add" }
                    : { ".tag": "update", update: ifRevision },
                // without these, a conflict is saved under another name, and a deleted file isn't a conflict
                autorename: false,
                strict_conflict: true
            }));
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
            revision: response.result.rev
        };
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        try {
            const response = await request(() => this.dropbox.filesDownload({
                path: this.pathToString(file.path) + file.fileName
            }));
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
            await request(() => this.dropbox.filesDeleteV2({ path: this.pathToString(file.path) + file.fileName }));
        } catch (err) {
            // already gone
            if (errorSummaryOf(err).startsWith("path_lookup/not_found")) return;
            throw err;
        }
    }

    public async listFiles(path: string[]): Promise<FileHandle[]> {
        return (await this.listEntries(path))
            .filter((f) => f[".tag"] === "file")
            .map((f) => ({ path, fileName: f.name }));
    }

    public async listFolders(path: string[]): Promise<FileHandle[]> {
        return (await this.listEntries(path))
            .filter((f) => f[".tag"] === "folder")
            .map((f) => ({ path, fileName: f.name }));
    }

    /** The entries directly in a folder, following the pages of the reply; [] for a missing folder */
    private async listEntries(path: string[]): Promise<Array<{ ".tag": string, name: string }>> {
        let result: DropboxListFolderResult;
        try {
            ({ result } = await request(() => this.dropbox.filesListFolder({ path: this.folderToString(path) })));
        } catch (err) {
            // a missing folder
            if (errorSummaryOf(err).startsWith("path/not_found")) return [];
            throw err;
        }
        // a continue also gives what changed while the list was read: process the entries in order, a later one
        // replacing an earlier one, and a deleted one removing it (Dropbox ignores case in names)
        const entries = new Map<string, { ".tag": string, name: string }>();
        const collect = (page: Array<{ ".tag": string, name: string }>) => {
            for (const entry of page) {
                const key = entry.name.toLowerCase();
                if (entry[".tag"] === "deleted") entries.delete(key);
                else entries.set(key, entry);
            }
        };
        collect(result.entries);
        while (result.has_more) {
            const { cursor } = result;
            ({ result } = await request(() => this.dropbox.filesListFolderContinue({ cursor })));
            collect(result.entries);
        }
        return [...entries.values()];
    }

    public async shareFolder(path: string[], access: Access): Promise<string> {
        if (access.mode !== "link") throw new UnsupportedAccessError("Dropbox folders can only be shared by link");
        let refusal: unknown;
        try {
            await request(() => this.dropbox.sharingCreateSharedLinkWithSettings({
                path: this.folderToString(path),
                settings: { audience: { ".tag": "public" }, access: { ".tag": "viewer" } }
            }));
        } catch (err) {
            if (errorSummaryOf(err).startsWith("email_not_verified")) {
                throw new UnsupportedAccessError(
                    "to share, the user first has to verify their email address at Dropbox", { cause: err });
            }
            if (!/^(shared_link_already_exists|settings_error|access_denied|banned_member)/.test(errorSummaryOf(err))) throw err;
            refusal = err;
        }
        // the new link or the one it already had: a team's policy can narrow it, and the user can make others
        const link = (await this.linksOn(path)).find(isPublicViewer);
        if (link) return link.url;
        throw new UnsupportedAccessError("the folder can't be shared with anyone who has the link: this Dropbox " +
            "account doesn't allow it, or the folder already has a link with other settings", { cause: refusal });
    }

    public async unshareFolder(path: string[]): Promise<void> {
        for (const { url } of await this.linksOn(path)) {
            try {
                await request(() => this.dropbox.sharingRevokeSharedLink({ url }));
            } catch (err) {
                // already revoked
                if (!errorSummaryOf(err).startsWith("shared_link_not_found")) throw err;
            }
        }
    }

    public isValidLink(link: string): boolean {
        return isDropboxLink(link);
    }

    public async getLinkedFile(link: string, file: FileHandle): Promise<FileData|null> {
        try {
            const { result } = await request(() => this.dropbox.sharingGetSharedLinkFile({
                url: link, path: "/" + [...file.path, file.fileName].join("/")
            }));
            return { path: file.path, fileName: file.fileName, contents: await this.dataFromFileMeta(result) };
        } catch (err) {
            if (!isLinkRefused(err)) throw err;
        }
        // a missing file gives the same error as a link that was turned off
        try {
            await request(() => this.dropbox.sharingGetSharedLinkMetadata({ url: link }));
            return null;
        } catch (err) {
            throw isLinkRefused(err) ? new LinkAccessError(link, { cause: err }) : err;
        }
    }

    /** The links on a folder itself (not those on a folder that it is in) */
    private async linksOn(path: string[]): Promise<DropboxLinkResult[]> {
        try {
            const { result } = await request(() =>
                this.dropbox.sharingListSharedLinks({ path: this.folderToString(path), direct_only: true }));
            return result.links;
        } catch (err) {
            // a missing folder
            if (errorSummaryOf(err).startsWith("path/not_found")) return [];
            throw err;
        }
    }

    /**
     * Convert ["some", "path"] to "/<rootFolder>/some/path/"
     * @param path Array to convert
     */
    private pathToString(path: string[]) {
        return ["", this.rootFolder, ...path, ""].join("/").replace(/(\/)+/g, "/");
    }

    /** The same without the trailing slash, which Dropbox refuses for a folder */
    private folderToString(path: string[]) {
        return this.pathToString(path).replace(/\/$/, "");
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

/**
 * Make a request to Dropbox: sent again when Dropbox limits the rate (nothing was done then), and with an
 * AuthorizationRequiredError when the login ended (the SDK already tried to renew it)
 */
async function request<T>(send: () => Promise<T>): Promise<T> {
    for (let retries = 0; ; retries++) {
        try {
            return await send();
        } catch (err) {
            const { status, error } = (err ?? {}) as { status?: number, error?: { error?: unknown } };
            if (status === 401 || (status === 400 && error?.error === "invalid_grant")) {
                throw new AuthorizationRequiredError("Dropbox", { cause: err });
            }
            // from the body, as a browser can't read the Retry-After header
            const seconds = (error?.error as { retry_after?: number } | undefined)?.retry_after ?? 1;
            if (status !== 429 || retries >= RATE_LIMIT_RETRIES || seconds > MAX_RETRY_AFTER) throw err;
            await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        }
    }
}

/** Whether anyone with the link can view the folder, and not edit it */
function isPublicViewer({ link_permissions: permissions }: DropboxLinkResult): boolean {
    return permissions.effective_audience?.[".tag"] === "public" && permissions.link_access_level?.[".tag"] === "viewer";
}

/** Whether Dropbox refuses a link: it doesn't exist, or it can't be used (or not for that file) */
function isLinkRefused(err: unknown): boolean {
    return /^shared_link_(not_found|access_denied)/.test(errorSummaryOf(err));
}

/** The error summary of a Dropbox API error, such as "path/conflict/file/..", or "" */
function errorSummaryOf(err: unknown): string {
    const summary = (err as { status?: number, error?: { error_summary?: unknown } } | null)?.error?.error_summary;
    return (err as { status?: number } | null)?.status === 409 && typeof summary === "string" ? summary : "";
}
