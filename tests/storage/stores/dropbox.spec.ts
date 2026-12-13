import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { Dropbox, type DropboxResponse, type files } from "dropbox";

import * as minisync from "../../../src/minisync.ts";
import { compareObjects, getData, typeOf } from "../../support/test-utils.ts";
import * as storage from "../../../src/storage/index.ts";
import { ConflictError, DropboxStore } from "../../../src/storage/index.ts";

// to test, obtain an access token from dropbox
// see https://www.dropbox.com/developers/reference/oauth-guide
// then put it in a .env file in the project's root (see .env.example)
// and run `npm run test:dropbox`
const accessToken = process.env.DROPBOX_ACCESS_TOKEN;

describe("storage - Dropbox", { skip: !accessToken && "DROPBOX_ACCESS_TOKEN not set" }, () => {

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

    it("should publish and download public files", { timeout: 7000 }, async () => {
        const file = await store.putFile({ path: ["path"], fileName: "file", contents: "foo"});
        const url = file.url;
        assert.equal(typeof url, "string");
        assert.equal(await store.canDownloadUrl(url), true);
        const data = await store.downloadUrl(url);
        assert.equal(data, "foo");
    });

    it("should list only the files directly in a folder, and nothing for a missing folder", { timeout: 10000 }, async () => {
        await putFile("list", "file1", "foo");
        await putFile("list/sub", "file2", "bar");
        assert.deepEqual((await store.listFiles(["list"])).map((f) => f.fileName), ["file1"]);
        assert.deepEqual(await store.listFiles(["no-such-path"]), []);
    });

    it("should delete a file, and succeed for a missing one", { timeout: 10000 }, async () => {
        await putFile("delete", "file1", "foo");
        await store.deleteFile({ path: ["delete"], fileName: "file1" });
        assert.equal(await store.getFile({ path: ["delete"], fileName: "file1" }), null);
        await store.deleteFile({ path: ["delete"], fileName: "file1" });
        await store.deleteFile({ path: ["no-such-path"], fileName: "file1" });
    });

    describe("conditional writes", () => {

        it("returns a revision when reading and writing, and a write changes it", { timeout: 10000 }, async () => {
            const file = { path: ["cond"], fileName: "revision" };
            const written = await store.putFile({ ...file, contents: "foo" });
            assert.equal(typeof written.revision, "string");
            const read = await store.getFile(file);
            assert.equal(read?.revision, written.revision);
            const rewritten = await store.putFile({ ...file, contents: "bar" });
            assert.notEqual(rewritten.revision, written.revision);
        });

        it("writes when the file is still at the revision", { timeout: 10000 }, async () => {
            const file = { path: ["cond"], fileName: "unchanged" };
            const written = await store.putFile({ ...file, contents: "foo" });
            await store.putFile({ ...file, contents: "bar" }, { ifRevision: written.revision });
            assert.equal((await store.getFile(file))?.contents, "bar");
        });

        it("refuses a stale revision, and writes nothing", { timeout: 10000 }, async () => {
            const file = { path: ["cond"], fileName: "stale" };
            const written = await store.putFile({ ...file, contents: "foo" });
            await store.putFile({ ...file, contents: "bar" });
            await assert.rejects(
                store.putFile({ ...file, contents: "baz" }, { ifRevision: written.revision }), ConflictError);
            assert.equal((await store.getFile(file))?.contents, "bar");
        });

        it("refuses a revision when the file was deleted", { timeout: 10000 }, async () => {
            const file = { path: ["cond"], fileName: "deleted" };
            const written = await store.putFile({ ...file, contents: "foo" });
            await dbx.filesDeleteV2({ path: "/" + testRoot + "/cond/deleted" });
            await assert.rejects(
                store.putFile({ ...file, contents: "baz" }, { ifRevision: written.revision }), ConflictError);
            assert.equal(await store.getFile(file), null);
        });

        it("writes with null only if the file doesn't exist", { timeout: 10000 }, async () => {
            const file = { path: ["cond"], fileName: "new" };
            await store.putFile({ ...file, contents: "foo" }, { ifRevision: null });
            assert.equal((await store.getFile(file))?.contents, "foo");
            await assert.rejects(store.putFile({ ...file, contents: "bar" }, { ifRevision: null }), ConflictError);
            assert.equal((await store.getFile(file))?.contents, "foo");
        });

        it("doesn't report a folder in the way as a conflict", { timeout: 10000 }, async () => {
            await store.putFile({ path: ["cond", "folder"], fileName: "file", contents: "foo" });
            const error = await store.putFile({ path: ["cond"], fileName: "folder", contents: "bar" }, { ifRevision: null })
                .then(() => null, (e: unknown) => e);
            assert.ok(error, "the write should fail");
            assert.ok(!(error instanceof ConflictError), "a folder in the way is not a conflict");
        });

    });

});
