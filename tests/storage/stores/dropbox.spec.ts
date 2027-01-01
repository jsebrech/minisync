import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { Dropbox, type DropboxResponse, type files } from "dropbox";

import * as minisync from "../../../src/minisync.ts";
import { compareObjects, getData, typeOf } from "../../support/test-utils.ts";
import * as storage from "../../../src/storage/index.ts";
import {
    AccessRequiredError, ConflictError, DropboxStore, isDropboxLink, MemoryStore, RemoteSync
} from "../../../src/storage/index.ts";
import { describeStoreContract } from "../../support/store-contract.ts";

// to test, obtain an access token from dropbox
// see https://www.dropbox.com/developers/reference/oauth-guide
// then put it in a .env file in the project's root (see .env.example)
// and run `npm run test:dropbox`
const accessToken = process.env.DROPBOX_ACCESS_TOKEN;

const skip = !accessToken && "DROPBOX_ACCESS_TOKEN not set";

// one account reads its own links here: reading them with another one is for the browser check
describeStoreContract("DropboxStore on Dropbox", {
    createStore: async () => {
        const dropbox = new Dropbox({ accessToken });
        // what an earlier run left
        await dropbox.filesDeleteV2({ path: "/minisync_test_contract" }).catch(() => {});
        return new DropboxStore(dropbox, "minisync_test_contract");
    },
    createUnauthorized: () => new DropboxStore(new Dropbox({ accessToken: "sl.invalid" }), "minisync_test_contract"),
    otherLinks: ["https://www.dropbox.com/", "https://www.dropbox.com/scl/fi/abc/file.json?rlkey=x"],
    timeout: 120000,
    skip
});

describe("storage - Dropbox", { skip }, () => {

    let store: DropboxStore;
    let dbx: Dropbox;

    const testRoot = "minisync_test_dbx";

    before(async () => {
        dbx = new Dropbox({ accessToken });
        store = new DropboxStore(dbx, testRoot);
        try {
            await dbx.filesGetMetadata({ path: "/" + testRoot });
            await dbx.filesDeleteV2({ path: "/" + testRoot });
        } catch {
            // test folder does not exist yet
        }
    }, { timeout: 10000 });

    function putFile(path: string, file: string, contents: string) {
        return dbx.filesUpload({
            path: "/" + testRoot + "/" + path + "/" + file,
            contents,
            mode: { ".tag": "overwrite" }
        });
    }

    it("should load a file", { timeout: 5000 }, async () => {
        await putFile("path", "file", "foo");
        const result = await store.getFile({ path: ["path"], fileName: "file"});
        assert.equal(typeof result, "object");
        assert.equal(typeof result?.path, "object");
        assert.equal(result?.path[0], "path");
        assert.equal(result?.fileName, "file");
        assert.equal(result?.contents, "foo");
    });

    it("should provide an error when loading an non-existent file", async () => {
        const result = await store.getFile({ path: ["no-such-path"], fileName: "no-such-file"});
        assert.equal(typeOf(result), "null");
    });

    it("should save a file", { timeout: 5000 }, async () => {
        const result = await store.putFile({
            path: ["path"],
            fileName: "file2",
            contents: "bar"
        });
        assert.equal(typeOf(result), "object");
        // download file and check contents
        const response: DropboxResponse<files.FileMetadata> = await dbx.filesDownload({
            path: "/" + testRoot + "/path/file2"
        });
        assert.equal(typeOf(response.result), "object");
        const f = response.result as files.FileMetadata & { fileBinary?: Buffer, fileBlob?: Blob };
        let t: string;
        // in node it returns a fileBinary
        if (f.fileBinary) {
            t = f.fileBinary.toString();
        // in browser it returns a fileBlob
        } else if (f.fileBlob) {
            t = await (new Response(f.fileBlob)).text();
        } else {
            throw new Error("no fileBinary or fileBlob in response");
        }
        assert.equal(t, "bar");
    });

    it("should save and restore a document", { timeout: 5000 }, async () => {
        const original = minisync.create({v: [1, 2, {foo: "bar"}, 4, 5]});
        const sync = new storage.LocalSync(store);
        const documentID = await sync.saveLocal(original);
        const restored = await sync.restoreLocal(documentID);
        compareObjects(getData(original), getData(restored));
        assert.equal(original.getClientID(), restored.getClientID());
    });

    it("should share a document, until it is unshared", { timeout: 60000 }, async () => {
        const alice = new RemoteSync(store);
        const bob = new RemoteSync(new MemoryStore(), [store]);
        const original = minisync.create({ foo: ["A"] });
        const link = await alice.share(original);
        assert.equal(isDropboxLink(link), true);
        const joined = await bob.createFromUrl(link);
        await bob.saveRemote(joined);
        original.get("/foo").push("B");
        await alice.saveRemote(original, { partSizeLimit: 1 });
        await bob.mergeFromRemotePeers(joined, { onPeerError: (_, error) => { throw error; } });
        assert.deepEqual(joined.getData(), { foo: ["A", "B"] });
        assert.equal(await alice.share(original), link);
        await alice.unshare(original);
        await assert.rejects(bob.createFromUrl(link), AccessRequiredError);
        assert.deepEqual((await alice.createFromRemote(original.getID())).getData(), { foo: ["A", "B"] });
    });

    it("doesn't report a folder in the way as a conflict", { timeout: 10000 }, async () => {
        await store.putFile({ path: ["cond", "folder"], fileName: "file", contents: "foo" });
        const error = await store.putFile({ path: ["cond"], fileName: "folder", contents: "bar" }, { ifRevision: null })
            .then(() => null, (e: unknown) => e);
        assert.ok(error, "the write should fail");
        assert.ok(!(error instanceof ConflictError), "a folder in the way is not a conflict");
    });

});
