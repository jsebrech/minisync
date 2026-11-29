import assert from "node:assert/strict";
import { describe, it, before } from "node:test";
import { Dropbox, type DropboxResponse, type files } from "dropbox";

import * as minisync from "../../../src/minisync.ts";
import { compareObjects, getData, typeOf } from "../../support/test-utils.ts";
import * as storage from "../../../src/storage/index.ts";
import { DropboxStore } from "../../../src/storage/index.ts";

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

});
