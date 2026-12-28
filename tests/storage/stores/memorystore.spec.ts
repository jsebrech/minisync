import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { typeOf } from "../../support/test-utils.ts";
import * as storage from "../../../src/storage/index.ts";
import {
    ConflictError, type FileData, LinkAccessError, MemoryStore, UnsupportedAccessError
} from "../../../src/storage/index.ts";
import { describeStoreContract } from "../../support/store-contract.ts";

const otherLinks = ["memory://1/folder", "memory:"];

describeStoreContract("MemoryStore", {
    createStore: () => new MemoryStore(), createReader: () => new MemoryStore(), otherLinks
});

/** A store of a provider that has neither conditional writes nor sharing */
class LimitedStore extends MemoryStore {
    public async getFile(file: FileData) {
        const found = await super.getFile(file);
        delete found?.revision;
        return found;
    }
    public async putFile(file: FileData) {
        const { path, fileName } = await super.putFile(file);
        return { path, fileName };
    }
    public async shareFolder(): Promise<string> {
        throw new UnsupportedAccessError("this store can't share");
    }
}

describeStoreContract("a store without revisions and sharing", {
    createStore: () => new LimitedStore(), otherLinks: [], revisions: false, sharing: false
});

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

    describe("links", () => {

        const access = { mode: "link" } as const;

        it("are read through every MemoryStore", async () => {
            const link = await store.shareFolder(["path1"], access);
            const file = await new MemoryStore().getLinkedFile(link, { path: [], fileName: "file1" });
            assert.deepEqual(file, { path: [], fileName: "file1", contents: "foo" });
        });

        it("are others after sharing again, and the old one stays off", async () => {
            const link = await store.shareFolder(["path1"], access);
            await store.unshareFolder(["path1"]);
            const again = await store.shareFolder(["path1"], access);
            assert.notEqual(again, link);
            await assert.rejects(store.getLinkedFile(link, { path: [], fileName: "file1" }), LinkAccessError);
        });

        it("work for names with special characters", async () => {
            const path = ["a b?share=1", "c/d#%"];
            await store.putFile({ path, fileName: "file", contents: "foo" });
            const link = await store.shareFolder(path, access);
            assert.equal((await store.getLinkedFile(link, { path: [], fileName: "file" }))?.contents, "foo");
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
