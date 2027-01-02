import {
    AuthorizationRequiredError, ConflictError, LinkAccessError, UnshareFailedError, UnsupportedAccessError
} from "../errors.ts";
import type { Access, FileData, FileHandle, LinkReader, PutFileOptions, RemoteStore } from "../types.ts";

// how many times a request is sent again when another one is in its way, and the wait before the first of those (in ms,
// doubling each time)
const BUSY_RETRIES = 5;
const BUSY_DELAY = 100;
// how long a refused link isn't tried again: Nextcloud blocks an address after 10 tries in this time
const REFUSED_LINK_TIME = 30 * 60 * 1000;
const REFUSED_LINKS_KEY = "minisync-nextcloud-refused-links";

const PUBLIC_LINK = 3;
// the rights of a link: to read, and those to change, create and delete
const READ = 1;
const WRITE = 2 | 4 | 8;

// what to tell about a folder, and about what is in it
const PROPERTIES = "<d:propfind xmlns:d=\"DAV:\" xmlns:oc=\"http://owncloud.org/ns\"><d:prop>" +
    "<d:resourcetype/><oc:fileid/><oc:share-types/></d:prop></d:propfind>";

export interface NextcloudConnection {
    /** the user's WebDAV address, which ends with their user ID: https://cloud.example.com/remote.php/dav/files/alice/ */
    webdavUrl: string;
    loginName: string;
    /** an app password */
    password: string;
}

export interface NextcloudOptions {
    fetch?: typeof fetch;
    /** where refused links are remembered (default: `localStorage` if there is one, otherwise in memory) */
    storage?: Storage;
}

/** A link on a folder, as the share API gives it */
interface Share {
    id: string|number;
    share_type: number;
    permissions: number;
    expiration: string|null;
    password?: string|null;
    share_with?: string|null;
    hide_download?: number|boolean;
    url: string;
}

/** Makes a request, without cookies or a cache */
type Send = (url: string, init?: RequestInit) => Promise<Response>;

/** A request that Nextcloud refused, with its status */
class NextcloudError extends Error {
    readonly status: number;

    constructor(status: number, message = `Nextcloud refused the request, with status ${status}`) {
        super(message);
        this.name = "NextcloudError";
        this.status = status;
    }
}

/** Reads the links that Nextcloud users share. This needs no account, so no connection either */
export class NextcloudLinks implements LinkReader {

    private readonly send: Send;
    private readonly refused: RefusedLinks;

    constructor(options: NextcloudOptions = {}) {
        this.send = sendWith(options);
        this.refused = new RefusedLinks(options.storage ?? defaultStorage());
    }

    public isValidLink(link: string): boolean {
        return parseLink(link) !== null;
    }

    public async getLinkedFile(link: string, file: FileHandle): Promise<FileData|null> {
        const parsed = parseLink(link);
        if (!parsed || this.refused.has(link)) throw new LinkAccessError(link);
        const { server, token } = parsed;
        const folder = `${server}/public.php/dav/files/${token}/`;
        const url = folder + encodePath([...file.path, file.fileName]);
        const response = await request(this.send, server, url);
        if (response.ok) return { path: file.path, fileName: file.fileName, contents: await response.text() };
        if (response.status !== 404) throw await this.errorOf(link, response);
        // the file is missing, or the whole folder is
        const found = await request(this.send, server, folder, {
            method: "PROPFIND", headers: { "Depth": "0", "X-Requested-With": "XMLHttpRequest" }
        });
        if (found.ok) return null;
        throw await this.errorOf(link, found);
    }

    /** The error for a refused request, which remembers a refused link */
    private async errorOf(link: string, response: Response): Promise<Error> {
        const { status } = response;
        const body = await response.text();
        // turned off or never existed (a 503 without this is another problem), a missing folder, or with a password
        if ((status === 503 && body.includes("NotFound")) || status === 404 || status === 401) {
            this.refused.add(link);
            return new LinkAccessError(link, { cause: new NextcloudError(status) });
        }
        if (status === 500 && body.includes("Reached maximum delay")) {
            return new NextcloudError(status,
                "Nextcloud blocks all links for this internet address for a while, after too many that don't work");
        }
        return new NextcloudError(status);
    }

}

/**
 * Keeps files in a Nextcloud, over WebDAV. In a browser, this needs the WebAppPassword add-on on the server, with the
 * app's origin in its lists for WebDAV and for sharing.
 */
export class NextcloudStore implements RemoteStore {

    /** can be replaced, after logging in again */
    connection: NextcloudConnection;
    readonly rootFolder: string;
    private readonly send: Send;
    private readonly links: NextcloudLinks;
    /** the modification time (in seconds) that was last given to a file, by its path */
    private readonly lastWritten = new Map<string, number>();

    /**
     * Instantiate a Nextcloud-backed store
     * @param connection The user's WebDAV address, and an app password
     * @param rootFolder The root folder inside of which all paths for store operations are located
     */
    constructor(connection: NextcloudConnection, rootFolder: string = "minisync", options: NextcloudOptions = {}) {
        this.connection = connection;
        this.rootFolder = rootFolder;
        this.send = sendWith(options);
        this.links = new NextcloudLinks(options);
    }

    public async putFile(file: FileData, { ifRevision }: PutFileOptions = {}): Promise<FileHandle> {
        const path = this.pathOf([...file.path, file.fileName]);
        const [replacedTime, replacedETag] = ifRevision?.split(" ") ?? [];
        if (typeof ifRevision === "string" && !replacedETag) throw new ConflictError("the revision isn't one of this store");
        // the ETag only changes when the modification time does, in whole seconds: so each version gets a later one
        const time = Math.max(
            Math.floor(Date.now() / 1000), Number(replacedTime ?? 0) + 1, (this.lastWritten.get(path) ?? 0) + 1);
        this.lastWritten.set(path, time);
        const headers: Record<string, string> = {
            "Content-Type": "application/octet-stream", "X-NC-WebDAV-Auto-Mkcol": "1", "X-OC-MTime": String(time)
        };
        if (replacedETag) headers["If-Match"] = replacedETag;
        if (ifRevision === null) headers["If-None-Match"] = "*";
        const response = await this.request(path, { method: "PUT", headers, body: file.contents });
        if (!response) throw new NextcloudError(404);
        return { path: file.path, fileName: file.fileName, ...revisionOf(response, time) };
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        const response = await this.request(this.pathOf([...file.path, file.fileName]));
        if (!response) return null;
        const time = Date.parse(response.headers.get("Last-Modified") ?? "") / 1000;
        return {
            path: file.path, fileName: file.fileName, contents: await response.text(), ...revisionOf(response, time)
        };
    }

    public async deleteFile(file: FileHandle): Promise<void> {
        await this.request(this.pathOf([...file.path, file.fileName]), { method: "DELETE" });
    }

    public async listFiles(path: string[]): Promise<FileHandle[]> {
        const response = await this.describeFolder(path, "1");
        return response ? parseFileNames(await response.text()).map((fileName) => ({ path, fileName })) : [];
    }

    public async listFolders(path: string[]): Promise<FileHandle[]> {
        const response = await this.describeFolder(path, "1");
        return response ? parseFolderNames(await response.text()).map((fileName) => ({ path, fileName })) : [];
    }

    public async shareFolder(path: string[], access: Access): Promise<string> {
        if (access.mode !== "link") throw new UnsupportedAccessError("Nextcloud folders can only be shared by link");
        if (!await this.lookUp(path)) throw new NextcloudError(404, "the folder to share doesn't exist");
        // always before making one: a server that doesn't allow this app to share makes it, and only then refuses to show it
        const links = await this.linksOn(path);
        const existing = links.find(isPublicViewer);
        if (existing) return existing.url;
        let created: Share;
        try {
            created = await this.shares<Share>("?format=json", {
                method: "POST",
                // an empty end date avoids one that is only the admin's default
                body: new URLSearchParams({
                    path: this.shareNameOf(path), shareType: String(PUBLIC_LINK), permissions: String(READ), expireDate: ""
                })
            });
        } catch (err) {
            const cause = await explain(this.send, this.server, err);
            // (the reason can't be read in a browser, but looking up the links worked)
            if (cause instanceof UnsupportedAccessError || (cause instanceof NextcloudError && cause.status < 500)) {
                throw new UnsupportedAccessError("this Nextcloud server doesn't allow links that anyone can open", { cause });
            }
            throw cause;
        }
        if (isPublicViewer(created)) return created.url;
        // it would stop working by itself, or need a password. A browser may not be able to delete it
        await this.deleteShare(created).catch(() => {});
        throw new UnsupportedAccessError(created.expiration
            ? "this Nextcloud server only allows links with an end date"
            : "this Nextcloud server doesn't allow links that anyone can open");
    }

    public async unshareFolder(path: string[]): Promise<void> {
        if (!(await this.lookUp(path))?.hasLink) return;
        const links = await this.linksOn(path);
        let unanswered: unknown;
        for (const link of links) {
            try {
                await this.deleteShare(link);
            } catch (err) {
                if (isReply(err)) throw err;
                unanswered = err;
            }
        }
        if (!unanswered) return;
        // the browser wasn't allowed to send it, or only the reply was lost
        const folder = await this.lookUp(path);
        if (!folder?.hasLink) return;
        // Nextcloud's page only recognises the address in the form that the server uses itself, as it does in its links
        const prefix = /\/index\.php\/s\/[^/]+$/.test(links[0].url) ? "/index.php" : "";
        throw new UnshareFailedError(
            `${this.server}${prefix}/apps/files/sharinglinks/${folder.id}?opendetails=true`, { cause: unanswered });
    }

    public isValidLink(link: string): boolean {
        return this.links.isValidLink(link);
    }

    public getLinkedFile(link: string, file: FileHandle): Promise<FileData|null> {
        return this.links.getLinkedFile(link, file);
    }

    /** The address of the server, without a slash at the end */
    private get server(): string {
        const server = /^(https?:\/\/.+?)\/remote\.php\//.exec(this.connection.webdavUrl)?.[1];
        if (!server) throw new Error("the connection's webdavUrl isn't the WebDAV address of a Nextcloud user");
        return server;
    }

    private get authorization(): string {
        const { loginName, password } = this.connection;
        const bytes = new TextEncoder().encode(`${loginName}:${password}`);
        return "Basic " + btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    }

    /** The names in the path of a file or folder, from the top of the user's files */
    private namesOf(path: string[]): string[] {
        return [...this.rootFolder.split("/"), ...path].filter((name) => name);
    }

    private pathOf(path: string[]): string {
        return encodePath(this.namesOf(path));
    }

    /** What the share API calls a folder, such as "/minisync/some/path" */
    private shareNameOf(path: string[]): string {
        return "/" + this.namesOf(path).join("/");
    }

    /** Make a request for a file or folder: null if it is missing, and an error for any other refusal */
    private async request(path: string, init: RequestInit = {}): Promise<Response|null> {
        const response = await request(this.send, this.server, this.connection.webdavUrl.replace(/\/*$/, "/") + path, {
            ...init, headers: { ...init.headers as Record<string, string>, "Authorization": this.authorization }
        });
        const { ok, status } = response;
        if (ok) return response;
        if (status === 404) return null;
        if (status === 401) throw new AuthorizationRequiredError("Nextcloud", { cause: new NextcloudError(status) });
        // (only a write has a condition)
        if (status === 412) throw new ConflictError(`${decodeURIComponent(path)} was changed by someone else`);
        throw new NextcloudError(status);
    }

    /** Ask for a folder (depth 0), also with what is in it (depth 1): null if it is missing */
    private describeFolder(path: string[], depth: "0"|"1"): Promise<Response|null> {
        return this.request(this.pathOf(path) + "/", {
            method: "PROPFIND", headers: { "Depth": depth, "Content-Type": "application/xml" }, body: PROPERTIES
        });
    }

    /**
     * The id of a folder, and whether it has a public link: null if there is no such folder. This is asked before
     * anything of the share API, whose errors (such as for a login that ended) can't be read in a browser
     */
    private async lookUp(path: string[]): Promise<{ id: string, hasLink: boolean }|null> {
        const response = await this.describeFolder(path, "0");
        if (!response) return null;
        const xml = await response.text();
        return {
            id: /<(?:[\w-]+:)?fileid>(\d+)</.exec(xml)?.[1] ?? "",
            // (also if the server doesn't tell, which gives a 404 for the property: the share API knows for sure)
            hasLink: new RegExp(`<(?:[\\w-]+:)?share-type>${PUBLIC_LINK}<|HTTP/[\\d.]+ 404`).test(xml)
        };
    }

    /** Make a request to the share API. An error of it can't be read in a browser: then this throws what fetch throws */
    private async shares<T>(path: string, init: RequestInit = {}): Promise<T> {
        const response = await this.send(`${this.server}/index.php/apps/webapppassword/api/v1/shares${path}`, {
            ...init, headers: { "Authorization": this.authorization, "OCS-APIRequest": "true" }
        });
        const reply = await response.json().catch(() => null) as
            { ocs?: { meta: { statuscode: number }, data: T } }|null;
        // an error of the API itself has HTTP status 200
        const status = response.ok ? reply?.ocs?.meta.statuscode ?? 500 : response.status;
        if (status === 401 || status === 997) {
            throw new AuthorizationRequiredError("Nextcloud", { cause: new NextcloudError(status) });
        }
        if (!reply?.ocs || (status !== 100 && status !== 200)) throw new NextcloudError(status);
        return reply.ocs.data;
    }

    /** The public links on a folder itself */
    private async linksOn(path: string[]): Promise<Share[]> {
        try {
            const shares = await this.shares<Share[]>(`?format=json&path=${encodeURIComponent(this.shareNameOf(path))}`);
            return shares.filter((share) => share.share_type === PUBLIC_LINK);
        } catch (err) {
            throw await explain(this.send, this.server, err);
        }
    }

    private async deleteShare({ id }: Share): Promise<void> {
        try {
            await this.shares(`/${encodeURIComponent(id)}?format=json`, { method: "DELETE" });
        } catch (err) {
            // already gone
            if (!(err instanceof NextcloudError) || err.status !== 404) throw err;
        }
    }

}

/**
 * The links that were refused in the last half hour. They are kept in the browser's storage, so that loading the page
 * again doesn't try them again, and in memory only when that isn't possible.
 */
class RefusedLinks {

    /** for all stores, as those share the block too */
    private static readonly inMemory = new Map<string, number>();
    private readonly storage: Storage|null;

    constructor(storage: Storage|null) {
        this.storage = storage;
    }

    public has(link: string): boolean {
        return isRecent(this.read().get(link)) || isRecent(RefusedLinks.inMemory.get(link));
    }

    public add(link: string): void {
        const recent = [...this.read().set(link, Date.now())].filter(([, time]) => isRecent(time));
        try {
            if (!this.storage) throw new Error("no storage");
            this.storage.setItem(REFUSED_LINKS_KEY, JSON.stringify(Object.fromEntries(recent)));
        } catch {
            // there is none, it is full, or it isn't allowed
            RefusedLinks.inMemory.set(link, Date.now());
        }
    }

    private read(): Map<string, number> {
        try {
            const stored = JSON.parse(this.storage?.getItem(REFUSED_LINKS_KEY) ?? "{}") as Record<string, number>|null;
            return new Map(Object.entries(stored ?? {}));
        } catch {
            return new Map();
        }
    }

}

/** Whether a link was refused in the last half hour (a time in the future is from before the clock was changed) */
function isRecent(time: number|undefined): boolean {
    const age = Date.now() - (time ?? NaN);
    return age >= 0 && age < REFUSED_LINK_TIME;
}

/** The browser's storage. Reading the property can throw, and in Node it only works with an option */
function defaultStorage(): Storage|null {
    try {
        return typeof document === "undefined" ? null : globalThis.localStorage;
    } catch {
        return null;
    }
}

function sendWith(options: NextcloudOptions): Send {
    // (called without a `this`, as a browser requires)
    return (url, init) => (options.fetch ?? globalThis.fetch)(url, { ...init, credentials: "omit", cache: "no-store" });
}

/**
 * Make a request for a file or folder: sent again while another request is in its way, and with an error that says why
 * there was no reply, if that can be found out
 */
async function request(send: Send, server: string, url: string, init: RequestInit = {}): Promise<Response> {
    // for a write, a 403 or 404 can come from another client that makes the same folders at this moment
    const busy = init.method === "PUT" ? [403, 404, 423] : [423];
    for (let retries = 0; ; retries++) {
        let response;
        try {
            response = await send(url, init);
        } catch (err) {
            throw await explain(send, server, err);
        }
        if (!busy.includes(response.status) || retries >= BUSY_RETRIES) return response;
        await new Promise((resolve) => setTimeout(resolve, BUSY_DELAY * 2 ** retries * (0.5 + Math.random() / 2)));
    }
}

/**
 * The error to give for one that a request gave. A browser reports a server that doesn't allow the app, or that is in
 * maintenance, in the same way as one that can't be reached. But any site can read the server's status.
 */
async function explain(send: Send, server: string, err: unknown): Promise<unknown> {
    if (isReply(err)) return err;
    let status;
    try {
        status = await (await send(server + "/status.php")).json() as { installed?: boolean, maintenance?: boolean }|null;
    } catch {
        return err;
    }
    // something else answered, such as the login page of a wifi network
    if (typeof status?.installed !== "boolean") return err;
    if (status.maintenance) return new Error("the Nextcloud server is in maintenance", { cause: err });
    const origin = (globalThis.location as Location|undefined)?.origin ?? "the app's origin";
    return new UnsupportedAccessError("this Nextcloud server doesn't allow this app: its admin has to add " +
        `${origin} to both lists of origins of the WebAppPassword add-on`, { cause: err });
}

/** Whether an error comes from a reply of the server, and not from a request without one */
function isReply(err: unknown): boolean {
    return err instanceof NextcloudError || err instanceof AuthorizationRequiredError;
}

/** A revision is the modification time in seconds and the ETag, with a space between them: none if the server didn't give both */
function revisionOf(response: Response, time: number): { revision?: string } {
    // a proxy that compresses changes the ETag, and Nextcloud doesn't recognise it then
    const etag = response.headers.get("ETag")?.replace(/^W\//, "").replace(/-(gzip|br|zstd|deflate)"$/, "\"");
    return etag && Number.isFinite(time) ? { revision: `${time} ${etag}` } : {};
}

/** The server and the token in a link: https://cloud.example.com/s/token, also with /index.php or in a sub-folder */
function parseLink(link: string): { server: string, token: string }|null {
    // (the sub-folder is optional and lazy, or it would take the /index.php)
    const match = /^(https?:\/\/[^/?#@\s\\]+(?:\/[^?#\s\\]+?)??)(?:\/index\.php)?\/s\/([\w-]+)\/?$/.exec(link);
    return match && { server: match[1], token: match[2] };
}

function encodePath(names: string[]): string {
    return names.map(encodeURIComponent).join("/");
}

/** Whether anyone with the link can view the folder for as long as it is shared, and not change it */
function isPublicViewer(share: Share): boolean {
    return share.share_type === PUBLIC_LINK && (share.permissions & READ) !== 0 && (share.permissions & WRITE) === 0
        && !share.expiration && !share.password && !share.share_with && !share.hide_download;
}

/** The names of the files (not the folders) in the reply to a PROPFIND: Node has no parser for XML */
function parseFileNames(xml: string): string[] {
    const names = [];
    for (const [, response] of xml.matchAll(/<(?:[\w-]+:)?response\b[^>]*>(.*?)<\/(?:[\w-]+:)?response>/gs)) {
        const href = /<(?:[\w-]+:)?href\b[^>]*>([^<]*)</.exec(response)?.[1].trim();
        if (!href || /<(?:[\w-]+:)?collection\b/.test(response)) continue;
        names.push(decodeURIComponent(decodeEntities(href.slice(href.lastIndexOf("/") + 1))));
    }
    return names;
}

/**
 * The names of the folders (not the files) in the reply to a PROPFIND, without the folder itself. Its href is the
 * shortest, as every other one starts with it (comparing with the address of the request doesn't work: a proxy can
 * serve the server under another path that it doesn't know about)
 */
function parseFolderNames(xml: string): string[] {
    const hrefs: string[] = [];
    for (const [, response] of xml.matchAll(/<(?:[\w-]+:)?response\b[^>]*>(.*?)<\/(?:[\w-]+:)?response>/gs)) {
        if (!/<(?:[\w-]+:)?collection\b/.test(response)) continue;
        const href = /<(?:[\w-]+:)?href\b[^>]*>([^<]*)</.exec(response)?.[1].trim();
        if (href) hrefs.push(decodeURIComponent(decodeEntities(href)).replace(/\/+$/, ""));
    }
    const shortest = Math.min(...hrefs.map((href) => href.length));
    return hrefs.filter((href) => href.length > shortest)
        .map((href) => href.slice(href.lastIndexOf("/") + 1));
}

function decodeEntities(text: string): string {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
    return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex?: string, decimal?: string, name?: string) =>
        name ? named[name.toLowerCase()] : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(decimal)));
}
