import type { DropboxClient } from "../../src/storage/index.ts";

interface Link { url: string, owner: string, path: string, audience: string, level: string, revoked: boolean }
interface Account {
    /** contents and revision by path, in lower case as Dropbox ignores case */
    files: Map<string, { name: string, contents: string, rev: string }>;
    /** the name of a folder with the case it was written with, by its lower-case path (Dropbox keeps the case) */
    folderNames: Map<string, string>;
    emailVerified: boolean;
    /** what a team's policy makes of a public link */
    audience: string;
}
interface ListPage { entries: Array<{ ".tag": string, name: string }>, cursor: string, has_more: boolean }

/** The error that the SDK throws for a refused request */
export function dropboxError(status: number, body: unknown): Error {
    return Object.assign(new Error(`Response failed with a ${status} code`), { name: "DropboxResponseError", status, error: body });
}
/** The error of an endpoint, such as "path/not_found" */
const refused = (summary: string) => dropboxError(409, { error_summary: summary + "/...", error: { ".tag": summary.split("/")[0] } });

/**
 * Dropbox in memory, for the calls that DropboxStore uses. It answers as the real one was seen to do
 * (the contract suite also runs on the real one, which keeps this one honest)
 */
export class FakeDropbox {
    /** how many requests were made */
    requests = 0;
    /** answer list requests in pages of at most this many entries (0: everything in one reply) */
    pageSize = 0;
    /** errors to give to the next requests, instead of an answer */
    readonly failures: Error[] = [];
    readonly links: Link[] = [];
    private readonly accounts = new Map<string, Account>();
    /** what a list cursor continues: the account, the folder's prefix, and the offset reached */
    private readonly listCursors = new Map<string, { account: Account, prefix: string, offset: number }>();
    private counter = 0;

    account(name: string): Account {
        let account = this.accounts.get(name);
        if (!account) {
            this.accounts.set(name, account = { files: new Map(), folderNames: new Map(), emailVerified: true, audience: "public" });
        }
        return account;
    }

    /** make a link outside of the app, as on Dropbox's website */
    addLink(owner: string, path: string, audience: string, level: string): Link {
        const id = String(++this.counter).padStart(4, "0");
        const url = `https://www.dropbox.com/scl/fo/id${id}/hash${id}?rlkey=key${id}&dl=0`;
        const link = { url, owner, path: path.toLowerCase(), audience, level, revoked: false };
        this.links.push(link);
        return link;
    }

    /** the SDK, logged in to an account (or with a login that ended) */
    client(name: string, { loggedIn = true } = {}): DropboxClient {
        const account = this.account(name);
        const files = account.files;
        const request = async () => {
            this.requests++;
            const failure = this.failures.shift();
            if (failure) throw failure;
            if (!loggedIn) throw dropboxError(401, { error_summary: "expired_access_token/...", error: { ".tag": "expired_access_token" } });
        };
        const isFolder = (path: string) => [...files.keys()].some((key) => key.startsWith(path.toLowerCase() + "/"));
        const checkPath = (path: string) => {
            if (!/^\/.*[^/]$/.test(path)) throw dropboxError(400, `Error in call: path: '${path}' did not match pattern`);
        };
        const describe = (link: Link) => ({
            url: link.url,
            link_permissions: { effective_audience: { ".tag": link.audience }, link_access_level: { ".tag": link.level } }
        });
        const directLinks = (path: string) =>
            this.links.filter((link) => !link.revoked && link.owner === name && link.path === path.toLowerCase());
        /** the owner's files, if the link works */
        const linkedFiles = (url: string) => {
            const link = this.links.find((l) => l.url === url);
            if (!link) throw refused("shared_link_not_found");
            if (link.revoked) throw refused("shared_link_access_denied");
            const owned = this.account(link.owner).files;
            if (![...owned.keys()].some((key) => key.startsWith(link.path + "/"))) throw refused("shared_link_not_found");
            return { link, owned };
        };
        return {
            filesUpload: async ({ path, contents, mode }) => {
                await request();
                checkPath(path);
                if (isFolder(path)) throw refused("path/conflict/folder");
                // remember the case of the folders in the path: Dropbox keeps it, and the keys are lower-case
                const segments = path.split("/").filter((segment) => segment);
                for (let i = 1; i < segments.length; i++) {
                    const folder = ("/" + segments.slice(0, i).join("/")).toLowerCase();
                    if (!account.folderNames.has(folder)) account.folderNames.set(folder, segments[i - 1]);
                }
                const key = path.toLowerCase();
                const current = files.get(key)?.rev;
                if ((mode[".tag"] === "add" && current) || (mode[".tag"] === "update" && mode.update !== current)) {
                    throw refused("path/conflict/file");
                }
                const rev = (++this.counter).toString(16).padStart(16, "0");
                files.set(key, { name: path.slice(path.lastIndexOf("/") + 1), contents, rev });
                return { result: { rev } };
            },
            filesDownload: async ({ path }) => {
                await request();
                checkPath(path);
                const file = files.get(path.toLowerCase());
                if (!file) throw refused(isFolder(path) ? "path/not_file" : "path/not_found");
                return { result: { rev: file.rev, fileBinary: new TextEncoder().encode(file.contents) } };
            },
            filesDeleteV2: async ({ path }) => {
                await request();
                checkPath(path);
                if (!files.delete(path.toLowerCase())) throw refused("path_lookup/not_found");
            },
            filesListFolder: async ({ path }) => {
                await request();
                checkPath(path);
                const prefix = path.toLowerCase() + "/";
                if (!isFolder(path)) throw refused("path/not_found");
                return { result: this.listPage(account, prefix, 0) };
            },
            filesListFolderContinue: async ({ cursor }) => {
                await request();
                const found = this.listCursors.get(cursor);
                if (!found) throw refused("path/not_found");
                this.listCursors.delete(cursor);
                return { result: this.listPage(found.account, found.prefix, found.offset) };
            },
            sharingCreateSharedLinkWithSettings: async ({ path, settings }) => {
                await request();
                checkPath(path);
                if (!account.emailVerified) throw refused("email_not_verified");
                if (!isFolder(path) && !files.has(path.toLowerCase())) throw refused("path/not_found");
                if (directLinks(path).length) throw refused("shared_link_already_exists");
                const audience = account.audience === "public" ? settings.audience[".tag"] : account.audience;
                return { result: describe(this.addLink(name, path, audience, settings.access[".tag"])) };
            },
            sharingListSharedLinks: async ({ path }) => {
                await request();
                checkPath(path);
                if (!isFolder(path) && !files.has(path.toLowerCase())) throw refused("path/not_found");
                return { result: { links: directLinks(path).map(describe) } };
            },
            sharingRevokeSharedLink: async ({ url }) => {
                await request();
                const link = this.links.find((l) => l.url === url);
                if (!link || link.revoked) throw refused("shared_link_not_found");
                link.revoked = true;
            },
            sharingGetSharedLinkMetadata: async ({ url }) => {
                await request();
                return { result: describe(linkedFiles(url).link) };
            },
            sharingGetSharedLinkFile: async ({ url, path }) => {
                await request();
                checkPath(path);
                const { link, owned } = linkedFiles(url);
                const file = owned.get(link.path + path.toLowerCase());
                if (!file) throw refused("shared_link_access_denied");
                return { result: { rev: file.rev, fileBinary: new TextEncoder().encode(file.contents) } };
            }
        };
    }

    /** One page of the entries directly in a folder, and a cursor for the next page if there is one */
    private listPage(account: Account, prefix: string, offset: number): ListPage {
        const entries = new Map<string, { ".tag": string, name: string }>();
        for (const [key, file] of account.files) {
            if (!key.startsWith(prefix)) continue;
            const [name, ...rest] = key.slice(prefix.length).split("/");
            if (rest.length) {
                // a folder: its name with the case it was written with (the keys are lower-case)
                entries.set(name, { ".tag": "folder", name: account.folderNames.get(prefix + name) ?? name });
            } else {
                entries.set(name, { ".tag": "file", name: file.name });
            }
        }
        const all = [...entries.values()];
        const size = this.pageSize || all.length || 1;
        const page = all.slice(offset, offset + size);
        const hasMore = offset + page.length < all.length;
        const cursor = hasMore ? `cursor-${++this.counter}` : "";
        if (hasMore) this.listCursors.set(cursor, { account, prefix, offset: offset + page.length });
        return { entries: page, cursor, has_more: hasMore };
    }
}
