import type * as Minisync from "../../src/minisync.ts";
import type { NextcloudConnection } from "../../src/storage/index.ts";

// runs in the browser, in a page of browser.ts, on the store as it is built

/** What browser.ts gives the page */
export interface PageConfig {
    /** false for the page on an origin that the servers don't allow */
    allowed: boolean;
    /** the connections to each of the servers, and whether an app can turn off links there */
    servers: Array<{ connection: NextcloudConnection, unshareRule: boolean }>;
    /** the page to go to after this one */
    next: string|null;
}
/** What the page sends for each check, without an error if it succeeded */
export interface PageResult { name: string, error?: string }

const post = (path: string, body: unknown) => fetch(path, { method: "POST", body: JSON.stringify(body) });

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

/** Give the error of a call, which has to be of this type */
async function errorOf<E extends Error>(call: Promise<unknown>, type: abstract new (...args: never[]) => E): Promise<E> {
    const error = await call.then(() => null, (e: unknown) => e);
    assert(error instanceof type, `expected ${type.name}, got ${String(error)}`);
    return error;
}

async function check(name: string, run: () => Promise<void>): Promise<void> {
    const result: PageResult = { name };
    try {
        await run();
    } catch (error) {
        result.error = error instanceof Error ? `${error.stack}\ncause: ${String(error.cause)}` : String(error);
    }
    await post("/result", result);
}

const config = await (await fetch("/config")).json() as PageConfig;
const address = "/minisync.js";
const minisync = await import(address) as typeof Minisync;
const {
    AuthorizationRequiredError, ConflictError, LinkAccessError, UnshareFailedError, NextcloudLinks, NextcloudStore, RemoteSync,
    UnsupportedAccessError
} = minisync.storage;
const byLink = { mode: "link" } as const;
const root = "minisync-browser-" + Date.now();

for (const [i, { connection, unshareRule }] of config.servers.entries()) {
    const store = new NextcloudStore(connection, root);
    const path = ["some folder"];
    const file = { path, fileName: "é & file.json" };
    const inLink = { path: [], fileName: file.fileName };
    const on = ` (server ${i + 1})`;

    if (!config.allowed) {
        await check("says that the origin isn't allowed" + on, async () => {
            for (const call of [store.getFile(file), store.putFile({ ...file, contents: "1" }), store.shareFolder(path, byLink)]) {
                const { message } = await errorOf(call, UnsupportedAccessError);
                assert(message.includes(location.origin), "the origin is missing in: " + message);
            }
        });
        continue;
    }

    await check("saves, reads, lists and deletes, and notices conflicts" + on, async () => {
        const { revision } = await store.putFile({ ...file, contents: "1" }, { ifRevision: null });
        assert(revision, "no revision");
        assert((await store.getFile(file))?.revision === revision, "another revision when reading");
        await store.putFile({ ...file, contents: "2" }, { ifRevision: revision });
        await errorOf(store.putFile({ ...file, contents: "3" }, { ifRevision: revision }), ConflictError);
        assert((await store.getFile(file))?.contents === "2", "not what was written");
        await store.putFile({ path, fileName: "other.json", contents: "1" });
        assert((await store.listFiles(path)).length === 2, "not all files are listed");
        await store.putFile({ path: [...path, "Sub Folder"], fileName: "inner.json", contents: "1" });
        assert((await store.listFolders(path)).map((f) => f.fileName).join() === "Sub Folder", "not all folders are listed");
        assert((await store.listFiles([...path, "Sub Folder"])).map((f) => f.fileName).join() === "inner.json", "not listed inside");
        assert((await store.listFolders([...path, "Sub Folder"])).length === 0, "a file listed as a folder");
        assert((await store.listFolders(["missing"])).length === 0, "not a missing folder");
        await store.deleteFile({ path: [...path, "Sub Folder"], fileName: "inner.json" });
        await store.deleteFile({ path, fileName: "other.json" });
        assert((await store.listFiles(path)).map((f) => f.fileName).join() === file.fileName, "not deleted");
        assert(await store.getFile({ path, fileName: "other.json" }) === null, "not missing");
        assert((await store.listFiles(["missing"])).length === 0, "not a missing folder");
    });

    await check("asks for a new login" + on, async () => {
        const ended = new NextcloudStore({ ...connection, password: "wrong" }, root);
        await errorOf(ended.getFile(file), AuthorizationRequiredError);
        await errorOf(ended.shareFolder(path, byLink), AuthorizationRequiredError);
        await errorOf(ended.unshareFolder(path), AuthorizationRequiredError);
    });

    await check("shares, and reads the link without an account" + on, async () => {
        const link = await store.shareFolder(path, byLink);
        assert(await store.shareFolder(path, byLink) === link, "another link");
        const links = new NextcloudLinks();
        assert((await links.getLinkedFile(link, inLink))?.contents === "2", "not the file");
        assert(await links.getLinkedFile(link, { path: [], fileName: "missing.json" }) === null, "not missing");
        await store.unshareFolder(["missing"]);
        const dead = link.replace(/[^/]+$/, "deadlink1234567");
        await errorOf(links.getLinkedFile(dead, inLink), LinkAccessError);
        assert(JSON.stringify(localStorage).includes("deadlink1234567"), "the link isn't remembered");
    });

    await check((unshareRule ? "unshares right away" : "unshares after the user did it on Nextcloud's page") + on, async () => {
        const remote = new RemoteSync(store);
        const doc = minisync.create({ foo: "A" });
        const link = await remote.share(doc);
        const inDocument = { path: [], fileName: "master-index.json" };
        if (!unshareRule) {
            const { url } = await errorOf(remote.unshare(doc), UnshareFailedError);
            assert(/^http:\/\/[^/]+\/apps\/files\/sharinglinks\/\d+\?opendetails=true$/.test(url), "not the sharing panel: " + url);
            assert(await remote.getSharedLink(doc.getID()) === link, "not shared anymore");
            assert(await store.getLinkedFile(link, inDocument), "the link doesn't work anymore");
            assert((await post("/stop-sharing", { server: i, link })).ok, "the link can't be removed");
        }
        await remote.unshare(doc);
        assert(await remote.getSharedLink(doc.getID()) === null, "still shared");
        await errorOf(store.getLinkedFile(link, inDocument), LinkAccessError);
    });
}

if (config.next) location.href = config.next;
else await post("/done", null);
