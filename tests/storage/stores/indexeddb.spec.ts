import assert from "node:assert/strict";
import { describe, it, before, beforeEach } from "node:test";
// load indexeddb in node environment
import "fake-indexeddb/auto";

import * as minisync from "../../../src/minisync.ts";
import { compareObjects, getData, typeOf } from "../../support/test-utils.ts";
import * as storage from "../../../src/storage/index.ts";
import { IndexedDBStore } from "../../../src/storage/index.ts";

function requestResult<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
    });
}

describe("storage - IndexedDB", () => {

    let store: IndexedDBStore;

    before(() => {
        store = new IndexedDBStore("test");
    });

    beforeEach(async () => {
        // clear database
        const db = await store.openDB();
        await requestResult(db.transaction("files", "readwrite").objectStore("files").clear());
    });

    async function putFile(path: string, file: string, contents: string) {
        const db = await store.openDB();
        return requestResult(db.transaction("files", "readwrite").objectStore("files").put({
            name: file,
            path,
            file: { path: [path], fileName: file, contents }
        }, path + "/" + file));
    }

    it("should load a file", async () => {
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

    it("should save a file", async () => {
        const result = await store.putFile({
            path: ["path"],
            fileName: "file2",
            contents: "bar"
        });
        assert.equal(typeOf(result), "object");
        const db = await store.openDB();
        const res = await requestResult(db.transaction("files").objectStore("files").get("path/file2"));
        assert.equal(typeof res, "object");
        assert.equal(typeOf(res.file), "object");
        assert.equal(res.path, "path");
        assert.equal(res.name, "file2");
        assert.equal(res.file.path[0], "path");
        assert.equal(res.file.fileName, "file2");
        assert.equal(res.file.contents, "bar");
    });

    it("should list files in a folder", async () => {
        await putFile("path1", "file1", "foo");
        await putFile("path1", "file2", "bar");
        await putFile("path2", "file3", "baz");
        const result = await store.listFiles(["path1"]);
        assert.deepEqual(result.map((f) => f.fileName).sort(), ["file1", "file2"]);
        assert.deepEqual(result[0].path, ["path1"]);
    });

    it("should list nothing for a missing folder", async () => {
        assert.deepEqual(await store.listFiles(["no-such-path"]), []);
    });

    it("should list only the folders directly in a folder, and nothing for a missing folder", async () => {
        await putFile("path1", "file1", "foo");
        await putFile("path1/sub1", "file2", "bar");
        await putFile("path1/sub2", "file3", "baz");
        await putFile("path1/sub1/deeper", "file4", "qux");
        await putFile("path2", "file5", "quux");
        const folders = await store.listFolders(["path1"]);
        assert.deepEqual(folders.map((f) => f.fileName).sort(), ["sub1", "sub2"]);
        assert.deepEqual(folders[0].path, ["path1"]);
        assert.deepEqual(await store.listFolders(["no-such-path"]), []);
        // at the root, the top-level folders, and not the root's own files
        await store.putFile({ path: [], fileName: "rootfile", contents: "x" });
        assert.deepEqual((await store.listFolders([])).map((f) => f.fileName).sort(), ["path1", "path2"]);
    });

    it("should delete a file, and succeed for a missing one", async () => {
        await putFile("path1", "file1", "foo");
        await putFile("path1", "file2", "bar");
        await store.deleteFile({ path: ["path1"], fileName: "file1" });
        assert.equal(await store.getFile({ path: ["path1"], fileName: "file1" }), null);
        assert.deepEqual((await store.listFiles(["path1"])).map((f) => f.fileName), ["file2"]);
        await store.deleteFile({ path: ["path1"], fileName: "file1" });
    });

    it("should save and restore a document", async () => {
        const original = minisync.create({v: [1, 2, {foo: "bar"}, 4, 5]});
        const sync = new storage.LocalSync(store);
        const documentID = await sync.saveLocal(original);
        const restored = await sync.restoreLocal(documentID);
        compareObjects(getData(original), getData(restored));
        assert.equal(original.getClientID(), restored.getClientID());
    });

    it("should reject putFile when the transaction aborts after the request succeeds", async () => {
        await putFile("path", "file", "original");
        const db = await store.openDB();
        // Monkey-patch the transaction to abort after the request succeeds
        const originalTransaction = db.transaction.bind(db);
        let aborted = false;
        db.transaction = (...args: Parameters<IDBDatabase["transaction"]>) => {
            const tr = originalTransaction(...args);
            const store = tr.objectStore("files");
            const originalPut = store.put.bind(store);
            store.put = (...putArgs: Parameters<IDBObjectStore["put"]>) => {
                const req = originalPut(...putArgs);
                req.addEventListener("success", () => { aborted = true; tr.abort(); });
                return req;
            };
            return tr;
        };
        try {
            await assert.rejects(
                Promise.race([
                    store.putFile({ path: ["path"], fileName: "file", contents: "changed" }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 500)),
                ]),
                (e: Error) => e.message !== "timeout"
            );
            assert.ok(aborted, "transaction should have been aborted");
            // The file must be unchanged
            const result = await store.getFile({ path: ["path"], fileName: "file" });
            assert.equal(result?.contents, "original");
        } finally {
            db.transaction = originalTransaction;
        }
    });

    it("should reject deleteFile when the transaction aborts after the request succeeds", async () => {
        await putFile("path", "file", "original");
        const db = await store.openDB();
        const originalTransaction = db.transaction.bind(db);
        let aborted = false;
        db.transaction = (...args: Parameters<IDBDatabase["transaction"]>) => {
            const tr = originalTransaction(...args);
            const store = tr.objectStore("files");
            const originalDelete = store.delete.bind(store);
            store.delete = (...delArgs: Parameters<IDBObjectStore["delete"]>) => {
                const req = originalDelete(...delArgs);
                req.addEventListener("success", () => { aborted = true; tr.abort(); });
                return req;
            };
            return tr;
        };
        try {
            await assert.rejects(
                Promise.race([
                    store.deleteFile({ path: ["path"], fileName: "file" }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 500)),
                ]),
                (e: Error) => e.message !== "timeout"
            );
            assert.ok(aborted, "transaction should have been aborted");
            // The file must still be there
            const result = await store.getFile({ path: ["path"], fileName: "file" });
            assert.equal(result?.contents, "original");
        } finally {
            db.transaction = originalTransaction;
        }
    });

});
