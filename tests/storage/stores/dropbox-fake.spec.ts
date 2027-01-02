import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { Dropbox } from "dropbox";

import * as minisync from "../../../src/minisync.ts";
import {
    type Access, AuthorizationRequiredError, DropboxStore, isDropboxLink, LinkAccessError, RemoteSync,
    UnsupportedAccessError
} from "../../../src/storage/index.ts";
import { dropboxError, FakeDropbox } from "../../support/fake-dropbox.ts";
import { describeStoreContract } from "../../support/store-contract.ts";

// without an account; the tests against a real one are in dropbox.spec.ts

const shared = new FakeDropbox();

describeStoreContract("DropboxStore on a fake", {
    createStore: () => new DropboxStore(shared.client("alice")),
    createReader: () => new DropboxStore(shared.client("bob")),
    createUnauthorized: () => new DropboxStore(shared.client("alice", { loggedIn: false })),
    otherLinks: [
        "https://www.dropbox.com/", "https://www.dropbox.com/scl/fi/abc/file.json?rlkey=x",
        "https://www.dropbox.com.example.com/scl/fo/abc/def?rlkey=x", "http://www.dropbox.com/scl/fo/abc/def?rlkey=x"
    ],
    requests: () => shared.requests,
    // listing must follow the pages of a reply, so the fake answers them two entries at a time
    smallPages: () => { shared.pageSize = 2; }
});

describe("storage - Dropbox", () => {

    const byLink: Access = { mode: "link" };
    const path = ["folder"];
    const file = { path: [], fileName: "file.json" };

    let dropbox: FakeDropbox;
    let store: DropboxStore;

    beforeEach(async () => {
        dropbox = new FakeDropbox();
        store = new DropboxStore(dropbox.client("alice"));
        await store.putFile({ path, fileName: "file.json", contents: "1" });
    });

    it("recognises links to folders, also without a store", () => {
        assert.equal(isDropboxLink("https://www.dropbox.com/scl/fo/abc/def?rlkey=x&dl=0"), true);
        assert.equal(isDropboxLink("https://example.com/scl/fo/abc"), false);
    });

    it("saves privately", async () => {
        assert.deepEqual(dropbox.links, []);
    });

    describe("shareFolder", () => {

        const unsupported = (message: RegExp) => (error: unknown) => {
            assert.ok(error instanceof UnsupportedAccessError, String(error));
            assert.match(error.message, message);
            return true;
        };

        it("makes a public link for viewing", async () => {
            const url = await store.shareFolder(path, byLink);
            assert.deepEqual(dropbox.links.map((l) => [l.url, l.path, l.audience, l.level]),
                [[url, "/minisync/folder", "public", "viewer"]]);
        });

        it("says that the email address has to be verified", async () => {
            dropbox.account("alice").emailVerified = false;
            await assert.rejects(store.shareFolder(path, byLink), unsupported(/verify.*email/i));
        });

        for (const summary of ["settings_error/not_authorized/..", "access_denied/..", "banned_member/.."]) {
            it(`says that the account can't share, for ${summary}`, async () => {
                dropbox.failures.push(dropboxError(409, { error_summary: summary }));
                await assert.rejects(store.shareFolder(path, byLink), unsupported(/account/));
            });
        }

        it("refuses a link that a team's policy narrows, which unshareFolder turns off", async () => {
            dropbox.account("alice").audience = "team";
            await assert.rejects(store.shareFolder(path, byLink), unsupported(/account/));
            await store.unshareFolder(path);
            assert.ok(dropbox.links.every((link) => link.revoked));
        });

        it("never gives out a link that lets others edit, or that is not public", async () => {
            const own = [
                dropbox.addLink("alice", "/minisync/folder", "public", "editor"),
                dropbox.addLink("alice", "/minisync/folder", "team", "viewer")
            ];
            await assert.rejects(store.shareFolder(path, byLink), unsupported(/other settings/));
            assert.ok(own.every((link) => !link.revoked), "the user's own links are left alone");
            const good = dropbox.addLink("alice", "/minisync/folder", "public", "viewer");
            assert.equal(await store.shareFolder(path, byLink), good.url);
        });

        it("passes on other errors", async () => {
            dropbox.failures.push(new TypeError("fetch failed"));
            await assert.rejects(store.shareFolder(path, byLink), TypeError);
        });

    });

    it("unshareFolder turns off every link on the folder, also one that is revoked meanwhile", async () => {
        for (const level of ["viewer", "editor"]) dropbox.addLink("alice", "/minisync/folder", "public", level);
        const other = dropbox.addLink("alice", "/minisync/other", "public", "viewer");
        const client = dropbox.client("alice");
        const list = client.sharingListSharedLinks.bind(client);
        client.sharingListSharedLinks = async (arg) => {
            const listed = await list(arg);
            await dropbox.client("alice").sharingRevokeSharedLink({ url: listed.result.links[0].url });
            return listed;
        };
        await new DropboxStore(client).unshareFolder(path);
        assert.deepEqual(dropbox.links.map((link) => link.revoked), [true, true, false]);
        assert.equal(other.revoked, false);
    });

    describe("getLinkedFile", () => {

        it("makes one request for a file, and a second one only for a file that can't be read", async () => {
            const url = await store.shareFolder(path, byLink);
            const requestsOf = async (call: () => Promise<unknown>) => {
                const before = dropbox.requests;
                await call().catch(() => {});
                return dropbox.requests - before;
            };
            assert.equal(await requestsOf(() => store.getLinkedFile(url, file)), 1);
            assert.equal(await requestsOf(() => store.getLinkedFile(url, { ...file, fileName: "missing" })), 2);
        });

        it("refuses a link that never existed", async () => {
            const url = "https://www.dropbox.com/scl/fo/none/none?rlkey=none";
            await assert.rejects(store.getLinkedFile(url, file), LinkAccessError);
        });

        it("doesn't call the link refused when that can't be checked", async () => {
            const url = await store.shareFolder(path, byLink);
            const client = dropbox.client("bob");
            client.sharingGetSharedLinkMetadata = async () => { throw new TypeError("fetch failed"); };
            await assert.rejects(new DropboxStore(client).getLinkedFile(url, { ...file, fileName: "missing" }), TypeError);
        });

    });

    describe("listFolders", () => {

        it("gives the folder names with the case they were written with", async () => {
            await store.putFile({ path: [...path, "PyPfEJPr"], fileName: "file.json", contents: "1" });
            assert.deepEqual((await store.listFolders(path)).map((f) => f.fileName), ["PyPfEJPr"]);
        });

        it("lists an entry once, also when entries change while the list is read in several replies", async () => {
            dropbox.pageSize = 2;
            await store.putFile({ path: [...path, "A"], fileName: "file.json", contents: "1" });
            await store.putFile({ path: [...path, "B"], fileName: "file.json", contents: "1" });
            const client = dropbox.client("alice");
            const continueList = client.filesListFolderContinue.bind(client);
            client.filesListFolderContinue = async (arg) => {
                const page = await continueList(arg);
                // while the list was read: C appeared, A was written again, and B was deleted.
                // A continue gives those too, and a later entry replaces an earlier one
                page.result.entries.push(
                    { ".tag": "folder", name: "C" },
                    { ".tag": "folder", name: "A" },
                    { ".tag": "deleted", name: "B" });
                return page;
            };
            const folders = await new DropboxStore(client).listFolders(path);
            assert.deepEqual(folders.map((f) => f.fileName).sort(), ["A", "C"]);
        });

        it("listDocuments gives the ids of the documents, with their own case", async () => {
            const remote = new RemoteSync(new DropboxStore(dropbox.client("alice")));
            const doc = minisync.create({ foo: ["A"] });
            await remote.saveRemote(doc);
            assert.deepEqual(await remote.listDocuments(), [doc.getID()]);
        });

    });

    describe("rate limits", () => {

        const limited = (retry_after?: number) => dropboxError(429,
            { error_summary: "too_many_requests/..", error: { reason: { ".tag": "too_many_requests" }, retry_after } });

        it("waits as long as Dropbox asks, and tries again", async () => {
            dropbox.failures.push(limited(0.03), limited(0.03));
            const start = performance.now();
            assert.equal((await store.getFile({ path, fileName: "file.json" }))?.contents, "1");
            assert.ok(performance.now() - start >= 55);
        });

        it("gives up after 3 retries", async () => {
            dropbox.failures.push(...Array.from({ length: 5 }, () => limited(0)));
            await assert.rejects(store.getFile({ path, fileName: "file.json" }), { status: 429 });
            assert.equal(dropbox.failures.length, 1);
        });

        it("doesn't wait for minutes", async () => {
            dropbox.failures.push(limited(300));
            await assert.rejects(store.getFile({ path, fileName: "file.json" }), { status: 429 });
        });

    });

});

describe("storage - Dropbox errors, through the SDK", () => {

    const file = { path: ["path"], fileName: "file" };

    /** A store on the real SDK, where Dropbox answers every request with this status and body */
    function storeWithError(status: number, body: object, options: object = { accessToken: "token" }): DropboxStore {
        const headers = { "Content-Type": "application/json" };
        const fetch = async () => new Response(JSON.stringify(body), { status, headers });
        return new DropboxStore(new Dropbox({ ...options, fetch }));
    }
    const pathError = (summary: string) => ({ error_summary: summary, error: { ".tag": "path" } });

    it("getFile returns null for a missing file", async () => {
        assert.equal(await storeWithError(409, pathError("path/not_found/...")).getFile(file), null);
    });

    it("getFile throws for a file that exists but can't be read", async () => {
        await assert.rejects(storeWithError(409, pathError("path/restricted_content/...")).getFile(file), { status: 409 });
    });

    const loginEnded = (error: unknown) => {
        assert.ok(error instanceof AuthorizationRequiredError, String(error));
        assert.equal(error.provider, "Dropbox");
        return true;
    };

    it("asks for a new login after a 401", async () => {
        await assert.rejects(storeWithError(401, { error_summary: "invalid_access_token/" }).getFile(file), loginEnded);
    });

    it("asks for a new login when the SDK can't renew it", async () => {
        const store = storeWithError(400, { error: "invalid_grant", error_description: "refresh token is invalid or revoked" },
            { refreshToken: "revoked", clientId: "app" });
        await assert.rejects(store.getFile(file), loginEnded);
    });

    it("passes on another 400 as it is", async () => {
        await assert.rejects(storeWithError(400, { error: "invalid_request" }).getFile(file), { status: 400 });
    });

});
