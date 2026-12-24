import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Dropbox } from "dropbox";

import { DropboxStore } from "../../../src/storage/index.ts";

/** A store on the real SDK, where Dropbox answers every request with this error (as an endpoint error: a 409) */
function storeWithError(errorSummary: string): DropboxStore {
    const body = JSON.stringify({ error_summary: errorSummary, error: { ".tag": "path" } });
    const fetch = async () => new Response(body, { status: 409, headers: { "Content-Type": "application/json" } });
    return new DropboxStore(new Dropbox({ accessToken: "token", fetch }));
}

// without an account; the tests against a real one are in dropbox.spec.ts
describe("storage - Dropbox errors", () => {

    it("getFile returns null for a missing file", async () => {
        const store = storeWithError("path/not_found/...");
        assert.equal(await store.getFile({ path: ["path"], fileName: "file" }), null);
    });

    it("getFile throws for a file that exists but can't be read", async () => {
        const store = storeWithError("path/restricted_content/...");
        await assert.rejects(store.getFile({ path: ["path"], fileName: "file" }), { status: 409 });
    });

});
