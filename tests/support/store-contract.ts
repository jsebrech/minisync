import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import {
    type Access, AuthorizationRequiredError, ConflictError, LinkAccessError, type LinkReader, type RemoteStore,
    UnsupportedAccessError
} from "../../src/storage/index.ts";

export interface StoreContractOptions {
    /** a store to test, empty (made once: every spec uses a folder of its own) */
    createStore: () => RemoteStore|Promise<RemoteStore>;
    /** what reads the links of that store, such as a store on another account (default: the store itself) */
    createReader?: (store: RemoteStore) => LinkReader;
    /** a store whose login ended (left out for a store without a login) */
    createUnauthorized?: () => RemoteStore;
    /** links and other texts that look like this provider's links, and aren't */
    otherLinks: string[];
    /** how many requests were made so far, to check that recognising a link makes none */
    requests?: () => number;
    /** false for a store that returns no revisions (default true) */
    revisions?: boolean;
    /** false for a store that can't share by link (default true) */
    sharing?: boolean;
    /** false for a store whose links can be read without a login (default true) */
    linksNeedLogin?: boolean;
    /** called once before the specs, to make the provider answer lists in small pages (only a fake can) */
    smallPages?: () => void;
    /** the time limit per spec in ms, for a real provider */
    timeout?: number;
    /** the reason to skip the suite */
    skip?: string|false;
}

const byLink: Access = { mode: "link" };

/** What every RemoteStore has to do: run for each store, on a fake of its provider and on the real one */
export function describeStoreContract(name: string, options: StoreContractOptions): void {
    const { revisions = true, sharing = true, linksNeedLogin = true, timeout, skip } = options;

    describe(`store contract - ${name}`, { skip }, () => {

        let store: RemoteStore;
        let reader: LinkReader;
        let folders = 0;

        before(async () => {
            options.smallPages?.();
            store = await options.createStore();
            reader = options.createReader?.(store) ?? store;
        }, { timeout: 30000 });

        /** a folder that no other spec uses */
        const newFolder = () => ["contract", "folder-" + ++folders];
        const put = (path: string[], fileName: string, contents: string) => store.putFile({ path, fileName, contents });
        const contentsOf = async (path: string[], fileName: string) =>
            (await store.getFile({ path, fileName }))?.contents ?? null;
        /** the contents of a file behind a link */
        const linked = async (link: string, fileName: string, path: string[] = []) =>
            (await reader.getLinkedFile(link, { path, fileName }))?.contents ?? null;

        describe("files", { timeout }, () => {

            it("reads back what it wrote, also after an overwrite", async () => {
                const path = [...newFolder(), "sub"];
                const text = "{\"text\":\"é € 😀 \\\"quoted\\\"\"}";
                const saved = await put(path, "file.json", text);
                assert.deepEqual([saved.path, saved.fileName], [path, "file.json"]);
                const file = await store.getFile({ path, fileName: "file.json" });
                assert.deepEqual([file?.path, file?.fileName, file?.contents], [path, "file.json", text]);
                await put(path, "file.json", "{}");
                assert.equal(await contentsOf(path, "file.json"), "{}");
            });

            it("gives null for a missing file, and for one in a missing folder", async () => {
                const path = newFolder();
                assert.equal(await store.getFile({ path, fileName: "missing.json" }), null);
                await put(path, "file.json", "{}");
                assert.equal(await store.getFile({ path, fileName: "missing.json" }), null);
            });

            it("lists the files directly in a folder, and nothing for a missing folder", async () => {
                const path = newFolder();
                assert.deepEqual(await store.listFiles(path), []);
                await put(path, "file1.json", "{}");
                await put(path, "file2.json", "{}");
                await put([...path, "sub"], "file3.json", "{}");
                const files = await store.listFiles(path);
                assert.deepEqual(files.map((file) => file.fileName).sort(), ["file1.json", "file2.json"]);
                for (const file of files) assert.deepEqual(file.path, path);
            });

            it("deletes a file, and succeeds for a missing one", async () => {
                const path = newFolder();
                await store.deleteFile({ path, fileName: "file.json" });
                await put(path, "file.json", "{}");
                await store.deleteFile({ path, fileName: "file.json" });
                assert.equal(await contentsOf(path, "file.json"), null);
                await store.deleteFile({ path, fileName: "file.json" });
            });

        });

        describe("folders", { timeout }, () => {

            it("lists the folders directly in a folder, and nothing for a missing folder", async () => {
                const path = newFolder();
                assert.deepEqual(await store.listFolders(path), []);
                await put(path, "file.json", "{}");
                await put([...path, "Sub1"], "file.json", "{}");
                await put([...path, "Sub2"], "file.json", "{}");
                await put([...path, "Sub1", "Deeper"], "file.json", "{}");
                const folders = await store.listFolders(path);
                // (with capitals: a provider that ignores case in paths still gives the names with their own case)
                assert.deepEqual(folders.map((folder) => folder.fileName).sort(), ["Sub1", "Sub2"]);
                for (const folder of folders) assert.deepEqual(folder.path, path);
                // and the folders stay out of the files
                assert.deepEqual((await store.listFiles(path)).map((file) => file.fileName), ["file.json"]);
            });

            it("lists every folder, also when they don't fit in one reply", async () => {
                const path = newFolder();
                for (let i = 0; i < 5; i++) await put([...path, `Sub${i}`], "file.json", "{}");
                const folders = await store.listFolders(path);
                assert.deepEqual(folders.map((folder) => folder.fileName).sort(),
                    ["Sub0", "Sub1", "Sub2", "Sub3", "Sub4"]);
            });

        });

        if (revisions) describe("conditional writes", { timeout }, () => {

            it("writes at the revision that was read or written, also after sharing the folder", async () => {
                const file = { path: newFolder(), fileName: "file.json" };
                const written = await store.putFile({ ...file, contents: "1" });
                assert.equal(typeof written.revision, "string");
                assert.equal((await store.getFile(file))?.revision, written.revision);
                if (sharing) await store.shareFolder(file.path, byLink);
                const again = await store.putFile({ ...file, contents: "2" }, { ifRevision: written.revision });
                assert.notEqual(again.revision, written.revision);
                await store.putFile({ ...file, contents: "3" }, { ifRevision: (await store.getFile(file))!.revision });
                assert.equal(await contentsOf(file.path, file.fileName), "3");
            });

            it("refuses an outdated revision right after an overwrite of the same length, and writes nothing", async () => {
                const file = { path: newFolder(), fileName: "file.json" };
                const written = await store.putFile({ ...file, contents: "1" });
                await store.putFile({ ...file, contents: "2" });
                await assert.rejects(
                    store.putFile({ ...file, contents: "3" }, { ifRevision: written.revision }), ConflictError);
                assert.equal(await contentsOf(file.path, file.fileName), "2");
            });

            it("refuses a revision of a deleted file", async () => {
                const file = { path: newFolder(), fileName: "file.json" };
                const written = await store.putFile({ ...file, contents: "1" });
                await store.deleteFile(file);
                await assert.rejects(
                    store.putFile({ ...file, contents: "2" }, { ifRevision: written.revision }), ConflictError);
                assert.equal(await contentsOf(file.path, file.fileName), null);
            });

            it("writes with null only if the file doesn't exist", async () => {
                const file = { path: newFolder(), fileName: "file.json" };
                await store.putFile({ ...file, contents: "1" }, { ifRevision: null });
                await assert.rejects(store.putFile({ ...file, contents: "2" }, { ifRevision: null }), ConflictError);
                assert.equal(await contentsOf(file.path, file.fileName), "1");
            });

        });
        else it("returns no revisions, and never reports a conflict", { timeout }, async () => {
            const file = { path: newFolder(), fileName: "file.json" };
            assert.equal((await store.putFile({ ...file, contents: "1" })).revision, undefined);
            assert.equal((await store.getFile(file))?.revision, undefined);
            await store.putFile({ ...file, contents: "2" }, { ifRevision: null });
            assert.equal(await contentsOf(file.path, file.fileName), "2");
        });

        if (sharing) describe("sharing", { timeout }, () => {

            it("makes the files in a folder readable through its link, also those written later", async () => {
                const path = newFolder();
                await put(path, "file.json", "1");
                await put([...path, "sub"], "file.json", "2");
                const link = await store.shareFolder(path, byLink);
                assert.equal(await linked(link, "file.json"), "1");
                assert.equal(await linked(link, "file.json", ["sub"]), "2");
                await put(path, "later.json", "3");
                await put([...path, "later"], "file.json", "4");
                assert.equal(await linked(link, "later.json"), "3");
                assert.equal(await linked(link, "file.json", ["later"]), "4");
                await put(path, "file.json", "5");
                assert.equal(await linked(link, "file.json"), "5");
            });

            it("gives null for a missing file behind a working link", async () => {
                const path = newFolder();
                await put(path, "file.json", "1");
                const link = await store.shareFolder(path, byLink);
                assert.equal(await reader.getLinkedFile(link, { path: [], fileName: "missing.json" }), null);
                assert.equal(await reader.getLinkedFile(link, { path: ["missing"], fileName: "file.json" }), null);
            });

            it("gives the same link when sharing twice", async () => {
                const path = newFolder();
                await put(path, "file.json", "1");
                assert.equal(await store.shareFolder(path, byLink), await store.shareFolder(path, byLink));
            });

            it("gives each folder a link of its own", async () => {
                const [path, other] = [newFolder(), newFolder()];
                await put(path, "file.json", "1");
                await put(other, "file.json", "2");
                const link = await store.shareFolder(path, byLink);
                const otherLink = await store.shareFolder(other, byLink);
                await store.unshareFolder(other);
                assert.equal(await linked(link, "file.json"), "1");
                await assert.rejects(linked(otherLink, "file.json"), LinkAccessError);
            });

            it("shares a folder inside a shared folder, with a link of its own", async () => {
                const path = newFolder();
                await put(path, "only-outer.json", "1");
                await put([...path, "sub"], "file.json", "2");
                const outer = await store.shareFolder(path, byLink);
                const inner = await store.shareFolder([...path, "sub"], byLink);
                // each link reads its own folder, and not the folder around it
                assert.equal(await linked(outer, "file.json", ["sub"]), "2");
                assert.equal(await linked(inner, "file.json"), "2");
                assert.equal(await linked(inner, "only-outer.json"), null);
                // turning off either link leaves the other working
                await store.unshareFolder([...path, "sub"]);
                await assert.rejects(linked(inner, "file.json"),
                    (e) => e instanceof LinkAccessError && e.link === inner);
                assert.equal(await linked(outer, "file.json", ["sub"]), "2");
                const innerAgain = await store.shareFolder([...path, "sub"], byLink);
                await store.unshareFolder(path);
                await assert.rejects(linked(outer, "file.json", ["sub"]),
                    (e) => e instanceof LinkAccessError && e.link === outer);
                assert.equal(await linked(innerAgain, "file.json"), "2");
            });

            it("turns off the link, also twice and for a folder that isn't shared", async () => {
                const path = newFolder();
                await store.unshareFolder(path);
                await put(path, "file.json", "1");
                await store.unshareFolder(path);
                const link = await store.shareFolder(path, byLink);
                await store.unshareFolder(path);
                for (const fileName of ["file.json", "missing.json"]) {
                    await assert.rejects(linked(link, fileName),
                        (e) => e instanceof LinkAccessError && e.link === link);
                }
                await store.unshareFolder(path);
                assert.equal(await contentsOf(path, "file.json"), "1");
            });

            it("gives a working link when sharing again", async () => {
                const path = newFolder();
                await put(path, "file.json", "1");
                await store.shareFolder(path, byLink);
                await store.unshareFolder(path);
                await put(path, "file.json", "2");
                assert.equal(await linked(await store.shareFolder(path, byLink), "file.json"), "2");
            });

            it("recognises only its provider's links, without a request", async () => {
                const path = newFolder();
                await put(path, "file.json", "1");
                const link = await store.shareFolder(path, byLink);
                const requests = options.requests?.();
                assert.equal(reader.isValidLink(link), true);
                for (const other of ["", "file.json", "https://example.com/folder", ...options.otherLinks]) {
                    assert.equal(reader.isValidLink(other), false, other);
                }
                assert.equal(options.requests?.(), requests);
            });

        });
        else it("refuses to share, and recognises no links", { timeout }, async () => {
            const path = newFolder();
            await put(path, "file.json", "1");
            await assert.rejects(store.shareFolder(path, byLink), UnsupportedAccessError);
            await store.unshareFolder(path);
            assert.equal(reader.isValidLink("https://example.com/folder"), false);
        });

        it("refuses an unknown way of sharing", { timeout }, async () => {
            const path = newFolder();
            await put(path, "file.json", "1");
            const access = { mode: "no-such-mode" } as unknown as Access;
            await assert.rejects(store.shareFolder(path, access), UnsupportedAccessError);
        });

        const { createUnauthorized } = options;
        if (createUnauthorized) it("asks for a new login when the old one ended", { timeout }, async () => {
            const path = newFolder();
            await put(path, "file.json", "1");
            const link = sharing ? await store.shareFolder(path, byLink) : "";
            const file = { path, fileName: "file.json" };
            const ended = createUnauthorized();
            const readLink = () => ended.getLinkedFile(link, { path: [], fileName: "file.json" });
            for (const call of [
                () => ended.getFile(file), () => ended.putFile({ ...file, contents: "2" }), () => ended.deleteFile(file),
                () => ended.listFiles(path), () => ended.listFolders(path),
                ...(sharing ? [
                    () => ended.shareFolder(path, byLink), () => ended.unshareFolder(path),
                    ...(linksNeedLogin ? [readLink] : [])
                ] : [])
            ]) {
                await assert.rejects(call, (e) => e instanceof AuthorizationRequiredError && !!e.provider, String(call));
            }
            if (sharing && !linksNeedLogin) assert.equal((await readLink())?.contents, "1");
        });

    });
}
