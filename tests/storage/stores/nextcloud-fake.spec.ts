import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

import * as minisync from "../../../src/minisync.ts";
import {
    type Access, AccessRequiredError, AuthorizationRequiredError, ConflictError, LinkAccessError, UnshareFailedError,
    MemoryStore, NextcloudLinks, NextcloudStore, RemoteSync, UnsupportedAccessError
} from "../../../src/storage/index.ts";
import { FakeNextcloud } from "../../support/fake-nextcloud.ts";
import { describeStoreContract } from "../../support/store-contract.ts";
import { MemoryStorage } from "../../support/test-utils.ts";

// without a server; the tests against a real one are in nextcloud.spec.ts

for (const browser of [true, false]) {
    const shared = new FakeNextcloud();
    shared.browser = browser;
    const { fetch } = shared;
    describeStoreContract(`NextcloudStore on a fake, ${browser ? "in a browser" : "in Node"}`, {
        createStore: () => new NextcloudStore(shared.connection("alice"), "minisync", { fetch }),
        createReader: () => new NextcloudLinks({ fetch, storage: new MemoryStorage() }),
        createUnauthorized: () => new NextcloudStore(shared.connection("alice", "revoked"), "minisync", { fetch }),
        otherLinks: [
            "https://cloud.example.com/", "https://cloud.example.com/s/", "https://cloud.example.com/s/token/file.json",
            "https://cloud.example.com/index.php/f/123", "https://cloud.example.com/s/token?x=1", "ftp://cloud.example.com/s/token",
            "https://user:password@cloud.example.com/s/token", "https://www.dropbox.com/scl/fo/abc/def?rlkey=x"
        ],
        linksNeedLogin: false,
        requests: () => shared.requests.length
    });
}

describe("storage - Nextcloud", () => {

    const byLink: Access = { mode: "link" };
    const path = ["folder"];
    const file = { path, fileName: "file.json" };
    const inLink = { path: [], fileName: "file.json" };

    let cloud: FakeNextcloud;
    let storage: MemoryStorage;
    let store: NextcloudStore;

    const storeOf = (user: string, options = {}) =>
        new NextcloudStore(cloud.connection(user), "minisync", { fetch: cloud.fetch, storage, ...options });
    const contents = async () => (await store.getFile(file))?.contents;
    /** The requests made during a call, also if it fails */
    const requestsOf = async (call: () => Promise<unknown>) => {
        const before = cloud.requests.length;
        await call().catch(() => {});
        return cloud.requests.slice(before);
    };

    beforeEach(async () => {
        cloud = new FakeNextcloud();
        storage = new MemoryStorage();
        store = storeOf("alice");
        await store.putFile({ ...file, contents: "1" });
    });

    it("refuses a connection that isn't to a WebDAV address", async () => {
        store.connection = { ...store.connection, webdavUrl: "https://cloud.example.com/" };
        await assert.rejects(store.getFile(file), /webdavUrl/);
    });

    it("uses a connection that was replaced", async () => {
        store.connection = cloud.connection("alice", "revoked");
        await assert.rejects(store.getFile(file), AuthorizationRequiredError);
        store.connection = cloud.connection("alice");
        assert.equal(await contents(), "1");
    });

    for (const server of ["https://cloud.example.com", "https://example.com/my/cloud"]) {
        it(`reads every form of a link to ${server}`, async () => {
            cloud = new FakeNextcloud(server);
            store = storeOf("alice");
            await store.putFile({ ...file, contents: "1" });
            const link = await store.shareFolder(path, byLink);
            for (const url of [link, link.replace("/s/", "/index.php/s/"), link + "/"]) {
                assert.equal((await store.getLinkedFile(url, inLink))?.contents, "1", url);
            }
        });
    }

    it("takes special characters in names, and in the login", async () => {
        store = storeOf("zoë & co");
        const names = ["a & b.json", "100%.json", "é#?.json", "it's <x>.json", "a+b.json", "a;b,c.json"];
        const folder = ["mé & you", "50% #1?"];
        for (const fileName of names) await store.putFile({ path: folder, fileName, contents: fileName });
        assert.deepEqual((await store.listFiles(folder)).map((f) => f.fileName).sort(), [...names].sort());
        for (const fileName of names) assert.equal((await store.getFile({ path: folder, fileName }))?.contents, fileName);
        const link = await store.shareFolder(folder, byLink);
        assert.equal((await store.getLinkedFile(link, { path: [], fileName: "a & b.json" }))?.contents, "a & b.json");
    });

    describe("folders", () => {

        it("lists the folders directly in a folder, without the folder itself", async () => {
            await store.putFile({ path: [...path, "sub"], fileName: "file.json", contents: "1" });
            await store.putFile({ path: [...path, "sub", "deeper"], fileName: "file.json", contents: "1" });
            assert.deepEqual((await store.listFolders(path)).map((f) => f.fileName), ["sub"]);
            assert.deepEqual(await store.listFolders(["missing"]), []);
        });

        it("leaves out the folder itself, also when the webdavUrl has no slash at the end", async () => {
            const connection = cloud.connection("alice");
            const slashless = new NextcloudStore(
                { ...connection, webdavUrl: connection.webdavUrl.replace(/\/$/, "") },
                "minisync", { fetch: cloud.fetch, storage });
            await slashless.putFile({ path: [...path, "sub"], fileName: "file.json", contents: "1" });
            assert.deepEqual((await slashless.listFolders(path)).map((f) => f.fileName), ["sub"]);
        });

        it("leaves out the folder itself, also when the server writes its own paths in the reply", async () => {
            // a proxy serves Nextcloud under another path that the server doesn't know about
            cloud.rewriteHrefs = (href) => href.replace("/remote.php/dav/files/alice/", "/srv/dav/alice/");
            await store.putFile({ path: [...path, "sub"], fileName: "file.json", contents: "1" });
            assert.deepEqual((await store.listFolders(path)).map((f) => f.fileName), ["sub"]);
        });

    });

    describe("files", () => {

        it("notices an outdated revision for writes in the same second, in any order", async () => {
            mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
            try {
                const revisions = [];
                for (let i = 0; i < 3; i++) revisions.push((await store.putFile({ ...file, contents: "a" + i })).revision);
                const read = (await store.getFile(file))!.revision;
                assert.equal(read, revisions[2]);
                for (const ifRevision of revisions.slice(0, 2)) {
                    await assert.rejects(store.putFile({ ...file, contents: "x" }, { ifRevision }), ConflictError);
                }
                // by another device, after reading it
                const other = storeOf("alice");
                const { revision } = await other.putFile({ ...file, contents: "b" }, { ifRevision: read });
                await assert.rejects(store.putFile({ ...file, contents: "x" }, { ifRevision: read }), ConflictError);
                await store.putFile({ ...file, contents: "c" }, { ifRevision: revision });
                assert.equal(await contents(), "c");
            } finally {
                mock.timers.reset();
            }
        });

        for (const [how, change] of [
            ["W/ in front", (etag: string) => "W/" + etag],
            ["-gzip at the end", (etag: string) => etag.replace(/"$/, "-gzip\"")]
        ] as const) {
            it(`understands an ETag that a proxy changed, with ${how}`, async () => {
                cloud.changeETag = change;
                const revision = (await store.getFile(file))!.revision;
                const written = await store.putFile({ ...file, contents: "2" }, { ifRevision: revision });
                await store.putFile({ ...file, contents: "3" }, { ifRevision: written.revision });
                assert.equal(await contents(), "3");
            });
        }

        it("tries again while the file is locked, with the same condition", async () => {
            const { revision } = (await store.getFile(file))!;
            cloud.failures.push({ request: "PUT", reply: { status: 423 } }, { request: "PUT", reply: { status: 423 } });
            await store.putFile({ ...file, contents: "2" }, { ifRevision: revision });
            cloud.failures.push({ request: "PUT", reply: { status: 423 } });
            await assert.rejects(store.putFile({ ...file, contents: "3" }, { ifRevision: revision }), ConflictError);
            cloud.failures.push({ request: "GET", reply: { status: 423 } }, { request: "DELETE", reply: { status: 423 } });
            assert.equal(await contents(), "2");
            await store.deleteFile(file);
            assert.equal(await contents(), undefined);
        });

        it("gives up on a file that stays locked, which is no conflict", async () => {
            cloud.failures.push(...Array.from({ length: 20 }, () => ({ request: "PUT", reply: { status: 423 } })));
            const requests = await requestsOf(() => assert.rejects(store.putFile({ ...file, contents: "2" }), { status: 423 }));
            assert.ok(requests.length < 10);
        });

        it("tries again when folders are made at the same moment", async () => {
            cloud.failures.push({ request: "PUT", reply: { status: 403 } }, { request: "PUT", reply: { status: 404 } });
            await store.putFile({ ...file, path: ["new"], contents: "2" });
            assert.equal((await store.getFile({ ...file, path: ["new"] }))?.contents, "2");
        });

        it("refuses a revision that isn't its own, instead of ignoring it", async () => {
            for (const ifRevision of ["", "0123abc"]) {
                await assert.rejects(store.putFile({ ...file, contents: "2" }, { ifRevision }), ConflictError);
            }
            assert.equal(await contents(), "1");
        });

        it("passes on other errors", async () => {
            cloud.failures.push({ request: "PUT", reply: { status: 507 } });
            await assert.rejects(store.putFile({ ...file, contents: "2" }), { status: 507 });
            // a folder in the way
            await assert.rejects(store.putFile({ path: [], fileName: "folder", contents: "2" }), { status: 409 });
        });

    });

    describe("shareFolder", () => {

        it("makes a link for reading, without an end date", async () => {
            const url = await store.shareFolder(path, byLink);
            assert.deepEqual(cloud.links.map((l) => [l.url, l.path, l.share_type, l.permissions, l.expiration]),
                [[url, "minisync/folder", 3, 17, null]]);
        });

        it("never gives out a link that lets others edit, needs a password or ends", async () => {
            for (const settings of [
                { permissions: 31 }, { permissions: 4 }, { password: "secret" }, { expiration: "2030-01-01 00:00:00" }, { share_type: 0 }
            ]) cloud.addLink("alice", "minisync/folder", settings);
            const url = await store.shareFolder(path, byLink);
            assert.equal(url, cloud.links.at(-1)!.url);
            assert.equal(cloud.links.length, 6);
        });

        it("makes no request for another way of sharing", async () => {
            const access = { mode: "people" } as unknown as Access;
            assert.deepEqual(await requestsOf(() => assert.rejects(store.shareFolder(path, access), UnsupportedAccessError)), []);
        });

        it("creates nothing when the origin isn't allowed for sharing", async () => {
            cloud.allowed.sharing = false;
            await assert.rejects(store.shareFolder(path, byLink), (error) =>
                error instanceof UnsupportedAccessError && /doesn't allow this app/.test(error.message));
            assert.deepEqual(cloud.links, []);
        });

        for (const browser of [true, false]) {
            it(`says that the server refuses links, ${browser ? "in a browser" : "in Node"}`, async () => {
                cloud.browser = browser;
                cloud.policy = "refused";
                await assert.rejects(store.shareFolder(path, byLink), (error) =>
                    error instanceof UnsupportedAccessError && /doesn't allow links/.test(error.message));
            });
        }

        for (const unshareRule of [true, false]) {
            it(`refuses a link with an end date, ${unshareRule ? "and deletes it" : "also if it can't be deleted"}`, async () => {
                Object.assign(cloud, { unshareRule, policy: "end-date" });
                await assert.rejects(store.shareFolder(path, byLink), (error) =>
                    error instanceof UnsupportedAccessError && /end date/.test(error.message));
                assert.equal(cloud.links.length, unshareRule ? 0 : 1);
            });
        }

        it("passes on a network error", async () => {
            const { fetch } = cloud;
            store = storeOf("alice", { fetch: (async (url: string, init) => {
                if (init?.method === "POST") cloud.offline = true;
                return fetch(url, init);
            }) as typeof fetch });
            await assert.rejects(store.shareFolder(path, byLink), TypeError);
        });

    });

    describe("unshareFolder", () => {

        const panel = () => `https://cloud.example.com/apps/files/sharinglinks/${cloud.links[0].folder}?opendetails=true`;

        it("turns off every public link on the folder, and nothing else", async () => {
            cloud.addLink("alice", "minisync/folder", { permissions: 31 });
            cloud.addLink("alice", "minisync/folder", { password: "secret" });
            const kept = [cloud.addLink("alice", "minisync/folder", { share_type: 0 }), cloud.addLink("alice", "minisync/other")];
            await store.unshareFolder(path);
            assert.deepEqual(cloud.links, kept);
        });

        it("sends the user to Nextcloud when the browser can't, and finishes after that", async () => {
            cloud.unshareRule = false;
            const url = await store.shareFolder(path, byLink);
            for (let i = 0; i < 2; i++) {
                await assert.rejects(store.unshareFolder(path), (error) => {
                    assert.ok(error instanceof UnshareFailedError, String(error));
                    assert.equal(error.url, panel());
                    assert.ok(!error.message.includes("http"));
                    return true;
                });
            }
            assert.equal((await store.getLinkedFile(url, inLink))?.contents, "1");
            cloud.removeLink(url);
            await store.unshareFolder(path);
        });

        it("gives the address with /index.php only if the server uses that: Nextcloud's page needs the same form", async () => {
            Object.assign(cloud, { unshareRule: false, prettyUrls: false });
            await store.shareFolder(path, byLink);
            await assert.rejects(store.unshareFolder(path), { url: panel().replace("/apps/", "/index.php/apps/") });
        });

        it("keeps a document marked as shared until it is unshared", async () => {
            cloud.unshareRule = false;
            const alice = new RemoteSync(store);
            const doc = minisync.create({ foo: "A" });
            const link = await alice.share(doc);
            await assert.rejects(alice.unshare(doc), UnshareFailedError);
            assert.equal(await alice.getSharedLink(doc.getID()), link);
            cloud.removeLink(link);
            await alice.unshare(doc);
            assert.equal(await alice.getSharedLink(doc.getID()), null);
        });

        it("notices that the link was deleted when the reply got lost", async () => {
            const link = await store.shareFolder(path, byLink);
            const { fetch } = cloud;
            store = storeOf("alice", { fetch: (async (url: string, init) => {
                const reply = await fetch(url, init);
                if (init?.method === "DELETE") throw new TypeError("lost");
                return reply;
            }) as typeof fetch });
            await store.unshareFolder(path);
            await assert.rejects(store.getLinkedFile(link, inLink), LinkAccessError);
        });

        it("gives the error of the second lookup when that fails", async () => {
            await store.shareFolder(path, byLink);
            const { fetch } = cloud;
            store = storeOf("alice", { fetch: (async (url: string, init) => {
                if (init?.method === "DELETE") cloud.offline = true;
                return fetch(url, init);
            }) as typeof fetch });
            await assert.rejects(store.unshareFolder(path), TypeError);
        });

        it("doesn't need the share API for a folder that has no link", async () => {
            cloud.allowed.sharing = false;
            cloud.addLink("alice", "minisync/folder", { share_type: 0 });
            for (const folder of [path, ["missing"]]) {
                const requests = await requestsOf(() => store.unshareFolder(folder));
                assert.equal(requests.length, 1);
                assert.match(requests[0], /^PROPFIND \/remote\.php\//);
                await store.unshareFolder(folder);
            }
        });

        it("asks the share API when WebDAV doesn't tell whether there is a link", async () => {
            const link = await store.shareFolder(path, byLink);
            const body = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/x/</d:href><d:propstat><d:prop><oc:share-types/></d:prop>" +
                "<d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response></d:multistatus>";
            cloud.failures.push({ request: "PROPFIND /remote.php", reply: { status: 207, body } });
            await store.unshareFolder(path);
            await assert.rejects(store.getLinkedFile(link, inLink), LinkAccessError);
        });

        it("has nothing to turn off for a missing folder", async () => {
            await store.unshareFolder(["missing"]);
            await new RemoteSync(store).unshare(minisync.create({}));
        });

        it("asks for a new login after one request", async () => {
            store.connection = cloud.connection("alice", "revoked");
            for (const call of [() => store.unshareFolder(path), () => store.shareFolder(path, byLink)]) {
                assert.equal((await requestsOf(() => assert.rejects(call, AuthorizationRequiredError))).length, 1);
                await assert.rejects(call, AuthorizationRequiredError);
            }
        });

    });

    describe("getLinkedFile", () => {

        const DEAD = "https://cloud.example.com/s/dead";
        const refused = (link: string) => (error: unknown) =>
            error instanceof LinkAccessError && error.link === link && !error.message.includes(link);

        it("makes one request for a file, and a second one only for a missing file", async () => {
            const link = await store.shareFolder(path, byLink);
            assert.equal((await requestsOf(() => store.getLinkedFile(link, inLink))).length, 1);
            assert.equal((await requestsOf(() => store.getLinkedFile(link, { ...inLink, fileName: "missing" }))).length, 2);
        });

        it("refuses a link whose folder is gone, and one with a password", async () => {
            const link = await store.shareFolder(path, byLink);
            cloud.deleteFolder("alice", "minisync/folder");
            await assert.rejects(store.getLinkedFile(link, inLink), refused(link));
            const { url } = cloud.addLink("alice", "minisync/folder", { password: "secret" });
            await assert.rejects(store.getLinkedFile(url, inLink), refused(url));
        });

        it("passes on other errors, and tries again after them", async () => {
            const link = await store.shareFolder(path, byLink);
            for (const reply of [{ status: 500, body: "Reached maximum delay" }, { status: 503, body: "" }, { status: 500 }]) {
                cloud.failures.push({ request: "GET /public.php", reply });
                await assert.rejects(store.getLinkedFile(link, inLink), { name: "NextcloudError", status: reply.status });
            }
            // not even when the second request gives the error
            cloud.failures.push({ request: "PROPFIND /public.php", reply: { status: 500 } });
            await assert.rejects(store.getLinkedFile(link, { ...inLink, fileName: "missing" }), { status: 500 });
            assert.equal((await store.getLinkedFile(link, inLink))?.contents, "1");
        });

        it("tries a refused link once per half hour, also with another store and after a reload", async () => {
            mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
            try {
                const attempt = (reader: { getLinkedFile: NextcloudLinks["getLinkedFile"] }) =>
                    requestsOf(() => assert.rejects(reader.getLinkedFile(DEAD, inLink), refused(DEAD)));
                assert.equal((await attempt(store)).length, 1);
                assert.equal((await attempt(store)).length, 0);
                assert.equal((await attempt(new NextcloudLinks({ fetch: cloud.fetch, storage }))).length, 0);
                // another browser, so only the storage remembers it
                assert.equal((await attempt(storeOf("bob", { storage: new MemoryStorage() }))).length, 1);
                mock.timers.tick(30 * 60 * 1000 - 1);
                assert.equal((await attempt(store)).length, 0);
                mock.timers.tick(1);
                await assert.rejects(store.getLinkedFile(DEAD + "2", inLink), LinkAccessError);
                assert.ok(!Object.keys(JSON.parse(storage.getItem(storage.key(0)!)!) as object).includes(DEAD), "old entries are removed");
                assert.equal((await attempt(store)).length, 1);
            } finally {
                mock.timers.reset();
            }
        });

        it("remembers refused links in memory when the storage is full, broken or missing", async () => {
            const full = new MemoryStorage();
            full.setItem = () => { throw new Error("full"); };
            const broken = new MemoryStorage();
            broken.getItem = () => "{";
            broken.setItem = () => { throw new Error("not allowed"); };
            for (const [i, storage] of [full, broken, undefined].entries()) {
                const link = `https://cloud.example.com/s/memory${i}`;
                const links = new NextcloudLinks({ fetch: cloud.fetch, storage });
                const attempt = () => requestsOf(() => assert.rejects(links.getLinkedFile(link, inLink), LinkAccessError));
                assert.deepEqual([(await attempt()).length, (await attempt()).length], [1, 0]);
            }
        });

    });

    describe("without a reply", () => {

        const calls = () => [
            () => store.getFile(file), () => store.putFile({ ...file, contents: "2" }), () => store.listFiles(path),
            () => store.shareFolder(path, byLink), () => store.unshareFolder(path),
            () => store.getLinkedFile("https://cloud.example.com/s/token", inLink)
        ];

        it("passes on the network error when offline", async () => {
            cloud.offline = true;
            for (const call of calls()) await assert.rejects(call, TypeError, String(call));
        });

        it("says that the server is in maintenance", async () => {
            cloud.maintenance = true;
            for (const call of calls()) await assert.rejects(call, /in maintenance/, String(call));
        });

        it("says that the server doesn't allow the app", async () => {
            cloud.allowed = { files: false, sharing: false };
            for (const call of calls()) {
                await assert.rejects(call, (error) =>
                    error instanceof UnsupportedAccessError && /doesn't allow this app/.test(error.message), String(call));
            }
        });

        it("doesn't take another page for the server's status", async () => {
            store = storeOf("alice", { fetch: (async (url: string) => {
                if (url.endsWith("/status.php")) return new Response("<html>Log in to the wifi</html>");
                throw new TypeError("no CORS headers");
            }) as typeof fetch });
            await assert.rejects(store.getFile(file), TypeError);
        });

    });

    it("a user of another store follows with only NextcloudLinks", async () => {
        const alice = new RemoteSync(store);
        const doc = minisync.create({ foo: ["A"] });
        const link = await alice.share(doc);
        const memory = new MemoryStore();
        const bob = new RemoteSync(memory, [memory, new NextcloudLinks({ fetch: cloud.fetch, storage })]);
        const joined = await bob.createFromUrl(link);
        doc.get("/foo").push("B");
        await alice.saveRemote(doc);
        await bob.mergeFromRemotePeers(joined, { onPeerError: (_, error) => { throw error; } });
        assert.deepEqual(joined.getData(), { foo: ["A", "B"] });
        await alice.unshare(doc);
        await assert.rejects(bob.createFromUrl(link), AccessRequiredError);
    });

    it("repairs the master index when saves at the same moment lost an update", async () => {
        const remotes = [new RemoteSync(store), new RemoteSync(storeOf("alice"))];
        const first = minisync.create({ foo: [{ text: "A" }] });
        await remotes[0].saveRemote(first);
        const docs = [first, await remotes[1].createFromRemote(first.getID())];
        await remotes[1].saveRemote(docs[1]);
        docs.forEach((doc, i) => doc.get("/foo").push({ text: "edit" + i }));
        cloud.missesConflicts = true;
        await Promise.all(docs.map((doc, i) => remotes[i].saveRemote(doc)));
        cloud.missesConflicts = false;
        const upToDate = async () => {
            const { clients } = (await remotes[0].getMasterIndex(first.getID()))!;
            return docs.filter((doc) => clients[doc.getClientID()].lastReceived === doc.getDocVersion()).length;
        };
        assert.equal(await upToDate(), 1, "one update is lost");
        // without new edits
        for (const [i, doc] of docs.entries()) await remotes[i].saveRemote(doc);
        assert.equal(await upToDate(), 2);
        for (const [i, doc] of docs.entries()) await remotes[i].mergeFromRemoteClients(doc);
        assert.deepEqual(docs[0].getData(), docs[1].getData());
        assert.equal((docs[0].getData() as { foo: object[] }).foo.length, 3);
    });

});
