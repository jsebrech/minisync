import type { NextcloudConnection } from "../../src/storage/index.ts";

interface File { contents: string, time: number }
export interface FakeLink {
    id: string, owner: string, path: string, token: string, url: string,
    share_type: number, permissions: number, expiration: string|null, password: string|null, folder: number
}
export interface FakeReply { status: number, body?: string }

const encoder = new TextEncoder();
const DAV_HEADERS = { "Content-Type": "application/xml; charset=utf-8" };

/**
 * A Nextcloud in memory, for the requests that NextcloudStore makes. It answers as the real one was seen to do, also
 * where that is odd (the contract suite runs on the real one too, which keeps this one honest). By default it answers
 * as in a browser: the replies that a browser can't read give a TypeError.
 */
export class FakeNextcloud {
    readonly server: string;
    /** the requests that were made, as "METHOD path" (those that a browser doesn't send are not in there) */
    readonly requests: string[] = [];
    /** what to answer to the next requests whose "METHOD path" starts with this, once each: a reply, or an error */
    readonly failures: Array<{ request: string, reply: FakeReply|Error, done?: boolean }> = [];
    readonly links: FakeLink[] = [];

    /** false for Node, which can read every reply, and asks for no permission */
    browser = true;
    /** whether the web server has the rule that answers the browser's check before a link is deleted */
    unshareRule = true;
    allowed = { files: true, sharing: true };
    /** false for a server that has /index.php in its addresses */
    prettyUrls = true;
    maintenance = false;
    offline = false;
    /** what the admin makes of links */
    policy: "allowed"|"refused"|"end-date" = "allowed";
    /** what a proxy that compresses makes of an ETag */
    changeETag = (etag: string) => etag;
    /** rewrite the hrefs in PROPFIND replies, as a server behind a proxy writes its own paths, not the proxy's */
    rewriteHrefs?: (href: string) => string;
    /** answers every conditional write as if nobody wrote in between: what happens to writes at the same moment */
    missesConflicts = false;

    private readonly files = new Map<string, File>();
    private readonly folders = new Map<string, number>();
    private counter = 0;

    constructor(server = "https://cloud.example.com") {
        this.server = server;
    }

    connection(user: string, password = "app-password"): NextcloudConnection {
        return { webdavUrl: `${this.server}/remote.php/dav/files/${encodeURIComponent(user)}/`, loginName: user, password };
    }

    /** make a link outside of the app, as on Nextcloud's website */
    addLink(owner: string, path: string, settings: Partial<FakeLink> = {}): FakeLink {
        const id = String(++this.counter);
        const token = "token" + id.padStart(10, "0");
        const link: FakeLink = {
            id, owner, path, token, url: `${this.server}${this.prettyUrls ? "" : "/index.php"}/s/${token}`,
            share_type: 3, permissions: 17, expiration: null, password: null,
            folder: this.folders.get(`${owner}/${path}`) ?? 0, ...settings
        };
        this.links.push(link);
        return link;
    }

    /** turn off a link on the website */
    removeLink(url: string): void {
        this.links.splice(this.links.findIndex((link) => link.url === url), 1);
    }

    /** delete a folder on the website, with everything in it */
    deleteFolder(owner: string, path: string): void {
        const folder = `${owner}/${path}`;
        for (const map of [this.files, this.folders]) {
            for (const key of map.keys()) if (key === folder || key.startsWith(folder + "/")) map.delete(key);
        }
    }

    readonly fetch: typeof fetch = async (input, init = {}) => {
        const url = new URL(input as string);
        const method = init.method ?? "GET";
        const headers = new Headers(init.headers);
        if (init.credentials !== "omit" || init.cache !== "no-store") throw new Error("cookies or a cache");
        if (this.offline || url.origin !== new URL(this.server).origin) throw new TypeError("offline");
        const path = url.href.slice(this.server.length).split("?")[0];
        const isSharing = path.startsWith("/index.php/apps/webapppassword/");
        if (path === "/status.php") {
            this.requests.push(`${method} ${path}`);
            return Response.json({ installed: true, maintenance: this.maintenance });
        }
        // the browser asks for permission first
        if (this.browser && method === "DELETE" && isSharing && !this.unshareRule) throw new TypeError("no permission");
        if (this.browser && !isSharing && !this.allowed.files) throw new TypeError("not allowed");
        this.requests.push(`${method} ${path}`);
        await Promise.resolve();
        const failure = this.failures.find((f) => !f.done && `${method} ${path}`.startsWith(f.request));
        if (failure) {
            failure.done = true;
            if (failure.reply instanceof Error) throw failure.reply;
            return new Response(failure.reply.body ?? "", { status: failure.reply.status });
        }
        if (this.maintenance) return this.unreadable(new Response("", { status: 503 }));
        const linked = /^\/public\.php\/dav\/files\/([^/]+)\/(.*)$/.exec(path);
        if (linked) return this.linked(method, linked[1], decodeURIComponent(linked[2]), headers);
        const user = this.login(headers);
        if (isSharing) {
            if (!user) return this.unreadable(Response.json({ message: "" }, { status: 401 }));
            return this.sharing(method, user, url, path, headers, init.body as URLSearchParams);
        }
        if (!user) return this.error(401, "NotAuthenticated");
        const prefix = `/remote.php/dav/files/${encodeURIComponent(user)}/`;
        if (!path.startsWith(prefix)) return this.error(404, "NotFound");
        const key = [user, ...path.slice(prefix.length).split("/").filter((s) => s).map(decodeURIComponent)].join("/");
        return this.dav(method, key, path, headers, init.body as string);
    };

    private login(headers: Headers): string|null {
        const encoded = /^Basic (.*)$/.exec(headers.get("Authorization") ?? "")?.[1] ?? "";
        const [user, password] = new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))).split(":");
        return password === "app-password" ? user : null;
    }

    /** a reply that a browser can't read, as it has no CORS headers */
    private unreadable(reply: Response): Response {
        if (this.browser) throw new TypeError("no CORS headers");
        return reply;
    }

    private error(status: number, exception: string, message = ""): Response {
        return new Response(`<d:error><s:exception>Sabre\\DAV\\Exception\\${exception}</s:exception>` +
            `<s:message>${message}</s:message></d:error>`, { status, headers: DAV_HEADERS });
    }

    private headersOf({ time }: File): Record<string, string> {
        // the size isn't in it, and neither is anything below a second
        return { "ETag": this.changeETag(`"${(time * 7919).toString(16)}"`), "Last-Modified": new Date(time * 1000).toUTCString() };
    }

    private dav(method: string, key: string, path: string, headers: Headers, body: string): Response {
        const file = this.files.get(key);
        if (method === "PUT") {
            if (this.folders.has(key)) return this.error(409, "Conflict");
            // (the folders are made before the condition is checked)
            const parents = key.split("/").slice(1, -1).map((_, i) => key.split("/").slice(0, i + 2).join("/"));
            if (!headers.has("X-NC-WebDAV-Auto-Mkcol") && !parents.every((p) => this.folders.has(p))) return this.error(409, "Conflict");
            for (const parent of parents) if (!this.folders.has(parent)) this.folders.set(parent, ++this.counter);
            const [match, noneMatch] = [headers.get("If-Match"), headers.get("If-None-Match")];
            const etag = file && `"${(file.time * 7919).toString(16)}"`;
            if (!this.missesConflicts && ((match && match !== etag) || (noneMatch === "*" && file))) {
                return this.error(412, "PreconditionFailed");
            }
            const saved = { contents: body, time: Number(headers.get("X-OC-MTime") ?? Math.floor(Date.now() / 1000)) };
            this.files.set(key, saved);
            return new Response(null, { status: file ? 204 : 201, headers: { "ETag": this.headersOf(saved).ETag } });
        }
        if (method === "PROPFIND") return this.propfind(key, path, headers);
        if (!file) return this.error(404, "NotFound");
        if (method === "GET") return new Response(encoder.encode(file.contents), { headers: this.headersOf(file) });
        this.files.delete(key);
        return new Response(null, { status: 204 });
    }

    private propfind(key: string, path: string, headers: Headers): Response {
        if (!this.folders.has(key)) return this.error(404, "NotFound");
        const depth = headers.get("Depth");
        if (depth !== "0" && depth !== "1") return this.error(403, "Forbidden");
        const types = this.links.filter((link) => `${link.owner}/${link.path}` === key)
            .map((link) => `<oc:share-type>${link.share_type}</oc:share-type>`);
        const own = `<oc:fileid>${this.folders.get(key)}</oc:fileid><oc:share-types>${types.join("")}</oc:share-types>`;
        const describe = (href: string, folder: boolean, more = "") => {
            const shown = this.rewriteHrefs?.(href) ?? href;
            return `<d:response><d:href>${shown.replaceAll("&", "&amp;").replaceAll("'", "&#039;")}</d:href><d:propstat><d:prop>` +
            (folder ? "<d:resourcetype><d:collection/></d:resourcetype>" : "<d:resourcetype/>") + more +
            "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>";
        };
        const inside = (map: Map<string, unknown>) => [...map.keys()]
            .filter((k) => k.startsWith(key + "/") && !k.slice(key.length + 1).includes("/"))
            .map((k) => path.replace(/\/?$/, "/") + encodeURIComponent(k.slice(key.length + 1)));
        const entries = [describe(path, true, own), ...(depth === "0" ? [] : [
            ...inside(this.folders).map((href) => describe(href + "/", true)),
            ...inside(this.files).map((href) => describe(href, false))
        ])];
        return new Response(`<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:">${entries.join("")}</d:multistatus>`,
            { status: 207, headers: DAV_HEADERS });
    }

    private linked(method: string, token: string, path: string, headers: Headers): Response {
        if (headers.has("Authorization")) throw new Error("a login was sent along with a link");
        const link = this.links.find((l) => l.token === token);
        if (!link || this.policy === "refused") {
            return this.error(503, "ServiceUnavailable", "Sabre\\DAV\\Exception\\NotFound: ");
        }
        if (link.password) return this.error(401, "NotAuthenticated");
        if (!this.folders.has(`${link.owner}/${link.path}`)) return this.error(404, "NotFound");
        if (method === "PROPFIND") {
            if (headers.get("X-Requested-With") !== "XMLHttpRequest") return this.error(401, "NotAuthenticated");
            return this.propfind(`${link.owner}/${link.path}`, `/public.php/dav/files/${token}/`, headers);
        }
        return this.dav(method, `${link.owner}/${link.path}/${path}`, path, headers, "");
    }

    private sharing(
        method: string, user: string, url: URL, path: string, headers: Headers, body: URLSearchParams|undefined
    ): Response {
        if (headers.get("OCS-APIRequest") !== "true") return this.unreadable(Response.json({ message: "CSRF check failed" }, { status: 412 }));
        const fail = (statuscode: number) => this.unreadable(Response.json({ ocs: { meta: { status: "failure", statuscode }, data: [] } }));
        const answer = (data: unknown) => this.allowed.sharing
            ? Response.json({ ocs: { meta: { status: "ok", statuscode: 100 }, data } }) : fail(403);
        const describe = (link: FakeLink) =>
            ({ ...link, path: "/" + link.path, item_source: link.folder, share_with: link.password, hide_download: 0 });
        if (method === "DELETE") {
            const link = this.links.find((l) => l.owner === user && l.id === path.split("/").at(-1));
            if (!link) return fail(404);
            this.removeLink(link.url);
            return answer([]);
        }
        const name = (method === "POST" ? body?.get("path") : url.searchParams.get("path"))?.replace(/^\//, "") ?? "";
        if (!this.folders.has(`${user}/${name}`)) return fail(404);
        if (method === "GET") {
            return answer(this.links.filter((link) => link.owner === user && link.path === name).map(describe));
        }
        if (this.policy === "refused") return fail(404);
        // (made also when the origin isn't allowed)
        return answer(describe(this.addLink(user, name, {
            share_type: Number(body?.get("shareType")), permissions: Number(body?.get("permissions")) | 16,
            expiration: this.policy === "end-date" || body?.get("expireDate") !== "" ? "2027-01-31 00:00:00" : null
        })));
    }
}
