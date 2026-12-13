import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { typeOf } from "../../support/test-utils.ts";
import * as storage from "../../../src/storage/index.ts";
import { ConflictError, MemoryStore } from "../../../src/storage/index.ts";

describe("storage - MemoryStore", () => {

    let store: MemoryStore;

    beforeEach(() => {
        store = new storage.MemoryStore({
            path1: {
                file1: "foo",
                file2: "bar"
            }
        });
    });

    it("should store and load a file", async () => {
        const saved = await store.putFile({
            path: ["path2"],
            fileName: "file",
            contents: "foo"
        });
        assert.equal(typeOf(saved), "object");
        const result = await store.getFile({ path: ["path2"], fileName: "file"});
        assert.equal(typeof result, "object");
        assert.equal(typeof result?.path, "object");
        assert.equal(result?.path[0], "path2");
        assert.equal(result?.fileName, "file");
        assert.equal(result?.contents, "foo");
    });

    it("should provide an error when loading an non-existent file", async () => {
        const result = await store.getFile({ path: ["no-such-path"], fileName: "no-such-file"});
        assert.equal(typeOf(result), "null");
    });

    it("should list files in a folder", async () => {
        const result = await store.listFiles(["path1"]);
        assert.equal(result.length, 2);
        assert.equal(result[0].fileName, "file1");
        assert.equal(result[1].fileName, "file2");
    });

    it("should list only the files directly in a folder, and nothing for a missing folder", async () => {
        await store.putFile({ path: ["path1", "sub"], fileName: "file3", contents: "baz" });
        assert.deepEqual((await store.listFiles(["path1"])).map((f) => f.fileName), ["file1", "file2"]);
        assert.deepEqual(await store.listFiles(["no-such-path"]), []);
    });

    it("should delete a file, and succeed for a missing one", async () => {
        await store.deleteFile({ path: ["path1"], fileName: "file1" });
        assert.equal(await store.getFile({ path: ["path1"], fileName: "file1" }), null);
        assert.deepEqual((await store.listFiles(["path1"])).map((f) => f.fileName), ["file2"]);
        await store.deleteFile({ path: ["path1"], fileName: "file1" });
        await store.deleteFile({ path: ["no-such-path"], fileName: "file1" });
    });

    describe("urls", () => {

        it("downloads the file's current contents through its url", async () => {
            const { url } = await store.putFile({ path: ["path2"], fileName: "file", contents: "foo" });
            assert.equal(await store.canDownloadUrl(url), true);
            assert.equal(await store.downloadUrl(url), "foo");
            await store.putFile({ path: ["path2"], fileName: "file", contents: "bar" });
            assert.equal(await store.downloadUrl(url), "bar");
        });

        it("doesn't download a deleted file", async () => {
            const { url } = await store.putFile({ path: ["path2"], fileName: "file", contents: "foo" });
            await store.deleteFile({ path: ["path2"], fileName: "file" });
            await assert.rejects(store.downloadUrl(url));
        });

        it("downloads another store's url", async () => {
            const other = new MemoryStore();
            const { url } = await other.putFile({ path: ["path2"], fileName: "file", contents: "foo" });
            assert.equal(await store.canDownloadUrl(url), true);
            assert.equal(await store.downloadUrl(url), "foo");
            assert.equal(await store.canDownloadUrl("https://example.com/file"), false);
        });

        it("keeps a url short when the file holds its own url", async () => {
            let url = "";
            for (let i = 0; i < 50; i++) {
                ({ url } = await store.putFile({ path: ["path2"], fileName: "index", contents: JSON.stringify({ url }) }));
            }
            assert.ok(url.length < 100);
        });

    });

    describe("conditional writes", () => {

        const file1 = { path: ["path1"], fileName: "file1" };

        it("returns a revision when reading and writing, and a write changes it", async () => {
            const read = await store.getFile(file1);
            assert.equal(typeof read?.revision, "string");
            const written = await store.putFile({ ...file1, contents: "baz" });
            assert.equal(typeof written.revision, "string");
            assert.notEqual(written.revision, read?.revision);
            assert.equal((await store.getFile(file1))?.revision, written.revision);
        });

        it("writes when the file is still at the revision", async () => {
            const read = await store.getFile(file1);
            await store.putFile({ ...file1, contents: "baz" }, { ifRevision: read!.revision });
            assert.equal((await store.getFile(file1))?.contents, "baz");
        });

        it("refuses a stale revision, and writes nothing", async () => {
            const read = await store.getFile(file1);
            await store.putFile({ ...file1, contents: "baz" });
            await assert.rejects(
                store.putFile({ ...file1, contents: "qux" }, { ifRevision: read!.revision }), ConflictError);
            assert.equal((await store.getFile(file1))?.contents, "baz");
        });

        it("refuses a revision when the file was changed outside the store", async () => {
            const read = await store.getFile(file1);
            (store.files.path1 as Record<string, string>).file1 = "changed";
            await assert.rejects(
                store.putFile({ ...file1, contents: "qux" }, { ifRevision: read!.revision }), ConflictError);
            assert.equal((await store.getFile(file1))?.contents, "changed");
        });

        it("refuses a revision when the file was deleted", async () => {
            const read = await store.getFile(file1);
            delete (store.files.path1 as Record<string, string>).file1;
            await assert.rejects(
                store.putFile({ ...file1, contents: "qux" }, { ifRevision: read!.revision }), ConflictError);
            assert.equal(await store.getFile(file1), null);
        });

        it("writes with null only if the file doesn't exist", async () => {
            await assert.rejects(store.putFile({ ...file1, contents: "qux" }, { ifRevision: null }), ConflictError);
            assert.equal((await store.getFile(file1))?.contents, "foo");
            const file3 = { path: ["path1"], fileName: "file3" };
            await store.putFile({ ...file3, contents: "qux" }, { ifRevision: null });
            assert.equal((await store.getFile(file3))?.contents, "qux");
        });

        it("writes unconditionally without a revision", async () => {
            await store.getFile(file1);
            await store.putFile({ ...file1, contents: "baz" });
            await store.putFile({ ...file1, contents: "qux" }, {});
            assert.equal((await store.getFile(file1))?.contents, "qux");
        });

    });

});
