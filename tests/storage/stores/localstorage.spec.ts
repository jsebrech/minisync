import assert from "node:assert/strict";
import { describe, it, before, beforeEach } from "node:test";

import * as minisync from "../../../src/minisync.ts";
import { compareObjects, getData, MemoryStorage, typeOf } from "../../support/test-utils.ts";
import * as storage from "../../../src/storage/index.ts";
import type { Store } from "../../../src/storage/types.ts";

// load localstorage shim
(globalThis as { window?: unknown }).window ??= globalThis;
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });

describe("storage - LocalStorage", () => {

    let store: Store;

    before(() => {
        store = new storage.LocalStorageStore("test");
    });

    beforeEach(() => {
        window.localStorage.clear();
    });

    it("should throw a clear error when there is no localStorage", () => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!;
        delete (globalThis as { localStorage?: unknown }).localStorage;
        try {
            assert.throws(() => new storage.LocalStorageStore("test"), /localStorage not supported/);
        } finally {
            Object.defineProperty(globalThis, "localStorage", descriptor);
        }
    });

    it("should use a Storage passed to the constructor", async () => {
        const memory = new MemoryStorage();
        const custom = new storage.LocalStorageStore("custom", memory);
        await custom.putFile({ path: ["p"], fileName: "f", contents: "v" });
        assert.equal(memory.getItem("custom//p/f"), "v");
        const file = await custom.getFile({ path: ["p"], fileName: "f" });
        assert.equal(file?.contents, "v");
        memory.setItem("custom//p/g", "w");
        memory.setItem("custom//p/sub/h", "x");
        assert.deepEqual((await custom.listFiles(["p"])).map((f) => f.fileName).sort(), ["f", "g"]);
        await custom.deleteFile({ path: ["p"], fileName: "f" });
        assert.equal(memory.getItem("custom//p/f"), null);
    });

    it("should load a file", async () => {
        window.localStorage.setItem("test//path/file", "foo");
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

    it("should save a file", async () => {
        const result = await store.putFile({
            path: ["path"],
            fileName: "file2",
            contents: "bar"
        });
        assert.equal(typeOf(result), "object");
        assert.equal(window.localStorage.getItem("test//path/file2"), "bar");
    });

    it("should list only the files directly in a folder, and nothing for a missing folder", async () => {
        window.localStorage.setItem("test//path/file1", "foo");
        window.localStorage.setItem("test//path/file2", "bar");
        window.localStorage.setItem("test//path/sub/file3", "baz");
        window.localStorage.setItem("test//pathx/file4", "qux");
        assert.deepEqual((await store.listFiles(["path"])).map((f) => f.fileName).sort(), ["file1", "file2"]);
        assert.deepEqual(await store.listFiles(["no-such-path"]), []);
    });

    it("should list only the folders directly in a folder, and nothing for a missing folder", async () => {
        window.localStorage.setItem("test//path/file1", "foo");
        window.localStorage.setItem("test//path/sub1/file2", "bar");
        window.localStorage.setItem("test//path/sub2/file3", "baz");
        window.localStorage.setItem("test//path/sub1/deeper/file4", "qux");
        window.localStorage.setItem("test//pathx/file5", "quux");
        const folders = await store.listFolders(["path"]);
        assert.deepEqual(folders.map((f) => f.fileName).sort(), ["sub1", "sub2"]);
        assert.deepEqual(folders[0].path, ["path"]);
        assert.deepEqual(await store.listFolders(["no-such-path"]), []);
        // at the root, the top-level folders, and not the root's own files
        await store.putFile({ path: [], fileName: "rootfile", contents: "x" });
        assert.deepEqual((await store.listFolders([])).map((f) => f.fileName).sort(), ["path", "pathx"]);
    });

    it("should delete a file, and succeed for a missing one", async () => {
        window.localStorage.setItem("test//path/file1", "foo");
        await store.deleteFile({ path: ["path"], fileName: "file1" });
        assert.equal(window.localStorage.getItem("test//path/file1"), null);
        await store.deleteFile({ path: ["path"], fileName: "file1" });
    });

    it("should save and restore a document", async () => {
        const original = minisync.create({v: [1, 2, {foo: "bar"}, 4, 5]});
        const sync = new storage.LocalSync(store);
        const documentID = await sync.saveLocal(original);
        const restored = await sync.restoreLocal(documentID);
        compareObjects(getData(original), getData(restored));
        assert.equal(original.getClientID(), restored.getClientID());
    });

    it("should keep the peers when saving and restoring a document", async () => {
        const original = minisync.create({foo: "bar"});
        const peer = { url: "test://peer/master-index.json", latestUpdate: null, label: "Bob" };
        original.setPeers([peer]);
        const sync = new storage.LocalSync(store);
        const restored = await sync.restoreLocal(await sync.saveLocal(original));
        assert.deepEqual(restored.getPeers(), [peer]);
    });
});
