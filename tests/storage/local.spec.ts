import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as minisync from "../../src/minisync.ts";

describe("storage - local sync", () => {

    for (const version of [1, 3]) {
        it(`refuses to restore a document in format version ${version}, and leaves its file as it was`, async () => {
            const store = new minisync.storage.MemoryStore();
            const local = new minisync.storage.LocalSync(store);
            const id = await local.saveLocal(minisync.create({ foo: "bar" }));
            const handle = { path: ["documents"], fileName: id + ".json" };
            const changes = JSON.parse((await store.getFile(handle))!.contents);
            changes._minisync.version = version;
            const contents = JSON.stringify(changes);
            await store.putFile({ ...handle, contents });

            await assert.rejects(local.restoreLocal(id), (error: unknown) => {
                assert.ok(error instanceof minisync.IncompatibleVersionError, String(error));
                assert.equal(error.found, version);
                assert.equal(error.supported, 2);
                return true;
            });
            assert.equal((await store.getFile(handle))!.contents, contents);
        });
    }
});
