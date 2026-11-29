import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { typeOf } from "../../support/test-utils.ts";
import * as storage from "../../../src/storage/index.ts";
import { MemoryStore } from "../../../src/storage/index.ts";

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

});
