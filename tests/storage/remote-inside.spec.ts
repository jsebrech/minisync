import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as minisync from "../../src/minisync.ts";
import type { ChangesObject } from "../../src/types.ts";
import { RemoteSync, type RemoteSyncOptions } from "../../src/storage/remote.ts";
import { MemoryStore } from "../../src/storage/stores/memorystore.ts";
import { ConflictError } from "../../src/storage/errors.ts";
import { follow, setClientID } from "../support/test-utils.ts";
import { LogKeeper } from "../support/log-keeper.ts";

// the names of the pages inside a notebook, as an app would keep them in one place (see the plan)
const pageNames = { folder: "pages", documentPrefix: "page-" };

interface User {
    store: MemoryStore;
    sync: RemoteSync;
}

function makeUser(options?: RemoteSyncOptions): User {
    const store = new MemoryStore();
    return { store, sync: new RemoteSync(store, [store], options) };
}

/** Alice with a notebook and a page in it, both saved (not shared yet) */
async function aliceWithGroup(options?: RemoteSyncOptions) {
    const user = makeUser(options);
    const notebook = minisync.create({ title: "Recipes", pages: {} });
    setClientID(notebook, "alice-nb");
    const pageSync = user.sync.inside(notebook, pageNames);
    const page = minisync.create({ title: "Soup" });
    setClientID(page, "alice-page");
    await user.sync.saveRemote(notebook, { label: "Alice" });
    await pageSync.saveRemote(page, { label: "Alice" });
    return { ...user, notebook, pageSync, page };
}

/** Bob joins Alice's notebook and replies with his own link; Alice follows him */
async function joinNotebook(alice: Awaited<ReturnType<typeof aliceWithGroup>>, bob: User) {
    const link = await alice.sync.share(alice.notebook, { label: "Alice" });
    const notebook = await bob.sync.createFromUrl(link);
    setClientID(notebook, "bob-nb");
    const ownLink = await bob.sync.share(notebook, { label: "Bob" });
    await alice.sync.addPeer(alice.notebook, ownLink);
    return { notebook, pageSync: bob.sync.inside(notebook, pageNames), link, ownLink };
}

/** The path of a page's folder in a user's own drive, with the default names at the top */
const pagePath = (notebookID: string, pageID: string) =>
    ["documents", "document-" + notebookID, "pages", "page-" + pageID];

describe("storage - remote sync, a document inside another document", () => {

    describe("the layout", () => {

        it("saves a document inside the folder of another document", async () => {
            const alice = await aliceWithGroup();
            const { notebook, page } = alice;
            // the notebook's own files are in its folder
            assert.ok(await alice.store.getFile({
                path: ["documents", "document-" + notebook.getID()], fileName: "master-index.json"
            }));
            // the page's files are in a folder inside it, with its own clients' folders
            assert.ok(await alice.store.getFile({
                path: pagePath(notebook.getID(), page.getID()), fileName: "master-index.json"
            }));
            assert.ok(await alice.store.getFile({
                path: [...pagePath(notebook.getID(), page.getID()), "client-alice-page"],
                fileName: "client-index.json"
            }));
            // and nothing of the page is at the top level
            assert.equal(await alice.store.getFile({
                path: ["documents", "document-" + page.getID()], fileName: "master-index.json"
            }), null);
        });

        it("is as private as any document until the notebook is shared", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            // no link exists, so there is nothing to read
            assert.equal(await alice.sync.getSharedLink(alice.notebook.getID()), null);
            assert.equal(await alice.pageSync.getSharedLink(alice.page.getID()), null);
            await assert.rejects(bob.sync.createFromUrl("memory://1/documents?share=1"));
        });

        it("keeps working when the notebook itself is never saved", async () => {
            const alice = makeUser();
            const notebook = minisync.create({ title: "Recipes" });
            const pageSync = alice.sync.inside(notebook, pageNames);
            const page = minisync.create({ title: "Soup" });
            await pageSync.saveRemote(page);
            assert.ok(await alice.store.getFile({
                path: pagePath(notebook.getID(), page.getID()), fileName: "master-index.json"
            }));
        });

    });

    describe("the names of the folders", () => {

        it("saves with the names of the constructor and of inside", async () => {
            const alice = await aliceWithGroup({
                folder: "notebooks", documentPrefix: "notebook-", clientPrefix: "device-"
            });
            const base = ["notebooks", "notebook-" + alice.notebook.getID()];
            assert.ok(await alice.store.getFile({ path: base, fileName: "master-index.json" }));
            assert.ok(await alice.store.getFile({
                path: [...base, "device-alice-nb"], fileName: "client-index.json"
            }));
            assert.ok(await alice.store.getFile({
                path: [...base, "pages", "page-" + alice.page.getID(), "device-alice-page"],
                fileName: "client-index.json"
            }));
        });

        it("works with different names at the top for each user", async () => {
            const alice = await aliceWithGroup({
                folder: "notebooks", documentPrefix: "notebook-", clientPrefix: "device-"
            });
            const bob = makeUser({ folder: "docs", documentPrefix: "doc-", clientPrefix: "device-" });
            const { notebook, pageSync } = await joinNotebook(alice, bob);
            // Bob's copies are in his own names, and he gets Alice's page through her link
            const page = await pageSync.createFromPeers(alice.page.getID());
            assert.equal(page.getData("/title"), "Soup");
            assert.ok(await bob.store.getFile({
                path: ["docs", "doc-" + alice.notebook.getID(), "pages", "page-" + alice.page.getID()],
                fileName: "master-index.json"
            }) === null, "not saved yet");
            page.set("/title", "Bob's soup");
            await pageSync.saveRemote(page);
            assert.ok(await bob.store.getFile({
                path: ["docs", "doc-" + alice.notebook.getID(), "pages", "page-" + alice.page.getID()],
                fileName: "master-index.json"
            }));
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Bob's soup");
            // and Alice's edits reach Bob through the notebook
            alice.page.set("/title", "Alice's soup");
            await alice.pageSync.saveRemote(alice.page);
            await pageSync.mergeFromRemotePeers(page);
            assert.equal(page.getData("/title"), "Alice's soup");
            assert.ok(notebook.getID());
        });

        it("allows an empty documentPrefix", async () => {
            const alice = makeUser();
            const notebook = minisync.create({ title: "Recipes" });
            const pageSync = alice.sync.inside(notebook, { folder: "pages", documentPrefix: "" });
            const page = minisync.create({ title: "Soup" });
            await pageSync.saveRemote(page);
            assert.ok(await alice.store.getFile({
                path: ["documents", "document-" + notebook.getID(), "pages", page.getID()],
                fileName: "master-index.json"
            }));
        });

        it("refuses names that aren't allowed", async () => {
            const store = new MemoryStore();
            for (const options of [
                { folder: "Documents" }, { folder: "documents!" }, { folder: "" },
                { documentPrefix: "Document-" }, { clientPrefix: "" }, { clientPrefix: "Client-" },
                { clientPrefix: "att" }, { clientPrefix: "attachments" }
            ]) {
                assert.throws(() => new RemoteSync(store, [store], options), Error, JSON.stringify(options));
            }
            const sync = new RemoteSync(store);
            const notebook = minisync.create({});
            for (const options of [
                { folder: "Pages" }, { folder: "pages!" }, { folder: "" },
                { folder: "attachments" }, { folder: "client-x" }, { documentPrefix: "Page-" }
            ]) {
                assert.throws(() => sync.inside(notebook, options), Error, JSON.stringify(options));
            }
        });

    });

    describe("the two lists of peers", () => {

        it("lists the peers of the notebook and of a page separately", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const carol = makeUser();
            const { pageSync: bobPages } = await joinNotebook(alice, bob);
            // Carol only gets the page, with a link of its own
            const pageLink = await alice.pageSync.share(alice.page, { label: "Alice" });
            const carolPages = carol.sync.inside(alice.notebook.getID(), pageNames);
            const carolPage = await carolPages.createFromUrl(pageLink);
            const carolLink = await carolPages.share(carolPage, { label: "Carol" });
            await alice.pageSync.addPeer(alice.page, carolLink);

            const notebookPeers = await alice.sync.listPeers(alice.notebook);
            const pagePeers = await alice.pageSync.listPeers(alice.page);
            assert.deepEqual(notebookPeers.map((p) => p.label), ["Bob"]);
            assert.deepEqual(pagePeers.map((p) => p.label), ["Carol"]);
            assert.ok(bobPages);
        });

        it("merges a page from both lists", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const carol = makeUser();
            const { pageSync: bobPages } = await joinNotebook(alice, bob);
            const pageLink = await alice.pageSync.share(alice.page, { label: "Alice" });
            const carolPages = carol.sync.inside(alice.notebook.getID(), pageNames);
            const carolPage = await carolPages.createFromUrl(pageLink);
            const carolLink = await carolPages.share(carolPage, { label: "Carol" });
            await alice.pageSync.addPeer(alice.page, carolLink);

            // Bob edits through the notebook, Carol through the page's own link
            const bobPage = await bobPages.createFromPeers(alice.page.getID());
            bobPage.set("/title", "Bob");
            await bobPages.saveRemote(bobPage);
            carolPage.set("/title", "Carol");
            await carolPages.saveRemote(carolPage);
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Carol", "both edits merged (Carol's save was last)");
            assert.deepEqual(alice.page.getData("/title"), "Carol");
        });

        it("counts addPeer and unshare of the notebook for all pages at once", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const { pageSync: bobPages, ownLink } = await joinNotebook(alice, bob);
            const bobPage = await bobPages.createFromPeers(alice.page.getID());
            bobPage.set("/title", "Bob");
            await bobPages.saveRemote(bobPage);
            // no addPeer on the page itself: the notebook's peers count for it
            assert.deepEqual(await alice.pageSync.listPeers(alice.page), []);
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Bob");

            await alice.sync.unshare(alice.notebook);
            bobPage.set("/title", "Bob 2");
            await bobPages.saveRemote(bobPage);
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Bob", "unshare of the notebook stops the group");
            assert.ok(ownLink);
        });

        it("reads the notebook's peers from the drive, so another device's unshare stops them", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const { pageSync: bobPages } = await joinNotebook(alice, bob);
            // Alice's second device, with its own copy of the notebook
            const deviceB = new RemoteSync(alice.store);
            const notebookB = await deviceB.createFromRemote(alice.notebook.getID());
            const bobPage = await bobPages.createFromPeers(alice.page.getID());
            bobPage.set("/title", "Bob");
            await bobPages.saveRemote(bobPage);
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Bob");

            // the other device unshares the notebook: this device's copy of the peers lags, the drive's doesn't
            await deviceB.unshare(notebookB);
            assert.equal((await alice.sync.listPeers(alice.notebook)).length, 0);
            bobPage.set("/title", "Bob 2");
            await bobPages.saveRemote(bobPage);
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Bob", "the drive's list decides, not the device's copy");
        });

        it("uses the peers on the device only for a notebook that was never saved", async () => {
            const alice = makeUser();
            const bob = makeUser();
            // Bob shares a notebook that Alice hasn't saved; she follows him on the document itself
            const notebook = minisync.create({ title: "Bob's notebook" });
            setClientID(notebook, "bob-nb");
            const bobPages = bob.sync.inside(notebook, pageNames);
            const page = minisync.create({ title: "Soup" });
            setClientID(page, "bob-page");
            await bobPages.saveRemote(page);
            const link = await bob.sync.share(notebook, { label: "Bob" });
            follow(notebook, { url: link, latestUpdate: null, label: "Bob" });

            // inside(notebook) sees the peers on the device, inside(id) doesn't
            const withDocument = alice.sync.inside(notebook, pageNames);
            const withID = alice.sync.inside(notebook.getID(), pageNames);
            const fromDocument = await withDocument.createFromPeers(page.getID());
            assert.equal(fromDocument.getData("/title"), "Soup");
            await assert.rejects(withID.createFromPeers(page.getID()));
        });

        it("gives the link of a peer that can't be read, and the lists tell which kind it is", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const carol = makeUser();
            const { notebook: bobNotebook, pageSync: bobPages, ownLink } = await joinNotebook(alice, bob);
            const pageLink = await alice.pageSync.share(alice.page, { label: "Alice" });
            const carolPages = carol.sync.inside(alice.notebook.getID(), pageNames);
            const carolPage = await carolPages.createFromUrl(pageLink);
            const carolLink = await carolPages.share(carolPage, { label: "Carol" });
            await alice.pageSync.addPeer(alice.page, carolLink);
            await bobPages.createFromPeers(alice.page.getID());

            // both turn off their links
            await bob.sync.unshare(bobNotebook);
            await carolPages.unshare(carolPage);
            const problems: string[] = [];
            await alice.pageSync.mergeFromRemotePeers(alice.page, {
                onPeerError: (link) => problems.push(link)
            });
            assert.deepEqual(problems.sort(), [ownLink, carolLink].sort());
            // the lists say which kind each link is
            assert.deepEqual((await alice.sync.listPeers(alice.notebook)).map((p) => p.url), [ownLink]);
            assert.deepEqual((await alice.pageSync.listPeers(alice.page)).map((p) => p.url), [carolLink]);
        });

    });

    describe("a page with a link of its own", () => {

        it("lets someone who only has that link join, in the notebook's folder", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const pageLink = await alice.pageSync.share(alice.page, { label: "Alice" });
            // Bob doesn't have the notebook: inside takes only its id
            const bobPages = bob.sync.inside(alice.notebook.getID(), pageNames);
            const page = await bobPages.createFromUrl(pageLink);
            setClientID(page, "bob-page");
            assert.equal(page.getData("/title"), "Soup");
            await bobPages.saveRemote(page, { label: "Bob" });
            // his drive has the notebook's folder, with only the page in it
            assert.ok(await bob.store.getFile({
                path: pagePath(alice.notebook.getID(), alice.page.getID()), fileName: "master-index.json"
            }));
            assert.equal(await bob.store.getFile({
                path: ["documents", "document-" + alice.notebook.getID()], fileName: "master-index.json"
            }), null);
            // the page's own peers are Bob's list; the notebook's peers are nobody's yet
            assert.deepEqual((await bobPages.listPeers(page)).map((p) => p.label), ["Alice"]);
        });

        it("doesn't reach the notebook or the other pages", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const other = minisync.create({ title: "Pie" });
            await alice.pageSync.saveRemote(other);
            const pageLink = await alice.pageSync.share(alice.page);
            const bobPages = bob.sync.inside(alice.notebook.getID(), pageNames);
            const page = await bobPages.createFromUrl(pageLink);
            // behind the page's link there is no notebook master index, and no other page
            assert.equal(await bob.store.getFile({
                path: ["documents", "document-" + alice.notebook.getID()], fileName: "master-index.json"
            }), null);
            await assert.rejects(bobPages.createFromPeers(other.getID()), /none of the peers followed/);
            assert.equal(page.getData("/title"), "Soup");
        });

        it("turns off either link without affecting the other", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const { pageSync: bobPages } = await joinNotebook(alice, bob);
            const pageLink = await alice.pageSync.share(alice.page, { label: "Alice" });
            const carol = makeUser();
            const carolPages = carol.sync.inside(alice.notebook.getID(), pageNames);
            const carolPage = await carolPages.createFromUrl(pageLink);
            const bobPage = await bobPages.createFromPeers(alice.page.getID());

            // turning off the page's own link: the notebook keeps working
            await alice.pageSync.unshare(alice.page);
            assert.equal(await alice.pageSync.getSharedLink(alice.page.getID()), null);
            const problems: string[] = [];
            await carolPages.mergeFromRemotePeers(carolPage, { onPeerError: (link) => problems.push(link) });
            assert.deepEqual(problems, [pageLink], "the page's own link is dead, and reported");
            bobPage.set("/title", "Bob");
            await bobPages.saveRemote(bobPage);
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Bob", "through the notebook");

            // turning off the notebook: the page's own link keeps working
            const carolLink = await carolPages.share(carolPage, { label: "Carol" });
            await alice.pageSync.addPeer(alice.page, carolLink);
            await alice.sync.unshare(alice.notebook);
            carolPage.set("/title", "Carol");
            await carolPages.saveRemote(carolPage);
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Carol", "through the page's own link");
        });

    });

    describe("a page of a notebook that the user doesn't have and gets later", () => {

        it("keeps the page in place, with its own link and peers", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            // Bob has only the page, shared separately
            const pageLink = await alice.pageSync.share(alice.page, { label: "Alice" });
            const bobPagesBefore = bob.sync.inside(alice.notebook.getID(), pageNames);
            const bobPage = await bobPagesBefore.createFromUrl(pageLink);
            setClientID(bobPage, "bob-page");
            await bobPagesBefore.saveRemote(bobPage, { label: "Bob" });
            const bobPageLink = await bobPagesBefore.share(bobPage, { label: "Bob" });
            await alice.pageSync.addPeer(alice.page, bobPageLink);
            const pathBefore = pagePath(alice.notebook.getID(), alice.page.getID());

            // later he joins the notebook
            const { notebook, pageSync: bobPages } = await joinNotebook(alice, bob);
            // the page is already in the right place: the same folder, nothing saved twice
            assert.ok(await bob.store.getFile({ path: pathBefore, fileName: "master-index.json" }));
            bobPage.set("/title", "Bob");
            await bobPages.saveRemote(bobPage);
            assert.ok(await bob.store.getFile({ path: pathBefore, fileName: "master-index.json" }));
            // the page keeps its own link and peers
            assert.equal(await bobPages.getSharedLink(bobPage.getID()), bobPageLink);
            assert.deepEqual((await bobPages.listPeers(bobPage)).map((p) => p.url), [pageLink]);
            // and Alice gets his edit, through the notebook now as well
            await alice.pageSync.mergeFromRemotePeers(alice.page);
            assert.equal(alice.page.getData("/title"), "Bob");
            assert.ok(notebook.getID());
        });

        it("still has the page when he loses the notebook", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const pageLink = await alice.pageSync.share(alice.page, { label: "Alice" });
            const bobPagesBefore = bob.sync.inside(alice.notebook.getID(), pageNames);
            const bobPage = await bobPagesBefore.createFromUrl(pageLink);
            setClientID(bobPage, "bob-page");
            const bobPageLink = await bobPagesBefore.share(bobPage, { label: "Bob" });
            await alice.pageSync.addPeer(alice.page, bobPageLink);
            const { notebook, pageSync: bobPages } = await joinNotebook(alice, bob);

            // Alice stops sharing the notebook: Bob's page goes on through its own link
            await alice.sync.unshare(alice.notebook);
            alice.page.set("/title", "Alice 2");
            await alice.pageSync.saveRemote(alice.page);
            const problems: string[] = [];
            await bobPages.mergeFromRemotePeers(bobPage, { onPeerError: (link) => problems.push(link) });
            assert.equal(bobPage.getData("/title"), "Alice 2", "through the page's own link");
            assert.ok(notebook.getID());
        });

    });

    describe("createFromPeers", () => {

        it("creates a page that someone else made, from the peers followed in the notebook", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const carol = makeUser();
            const { notebook: bobNotebook, pageSync: bobPages, ownLink } = await joinNotebook(alice, bob);
            // Bob has the page and saves his copy
            const bobPage = await bobPages.createFromPeers(alice.page.getID());
            await bobPages.saveRemote(bobPage);
            // Carol follows Bob in the notebook, and gets the page through him
            const carolNotebook = await carol.sync.createFromUrl(ownLink);
            setClientID(carolNotebook, "carol-nb");
            const carolLink = await carol.sync.share(carolNotebook, { label: "Carol" });
            await bob.sync.addPeer(bobNotebook, carolLink);
            const carolPages = carol.sync.inside(carolNotebook, pageNames);
            const page = await carolPages.createFromPeers(alice.page.getID());
            assert.equal(page.getData("/title"), "Soup");
            // the page's own list is empty: Carol follows Bob in the notebook, not on the page
            assert.deepEqual(page.getPeers(), []);
        });

        it("takes the user's own drive first", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const { pageSync: bobPages } = await joinNotebook(alice, bob);
            const bobPage = await bobPages.createFromPeers(alice.page.getID());
            await bobPages.saveRemote(bobPage);
            // Alice turns off her link, but Bob's own drive has the page
            await alice.sync.unshare(alice.notebook);
            const restored = await bobPages.createFromPeers(alice.page.getID());
            assert.equal(restored.getData("/title"), "Soup");
        });

        it("skips peers who don't have the page", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const carol = makeUser();
            // Carol joins first (she never syncs the page), then Bob
            const carolNotebook = await carol.sync.createFromUrl(
                await alice.sync.share(alice.notebook, { label: "Alice" }));
            const carolLink = await carol.sync.share(carolNotebook, { label: "Carol" });
            await alice.sync.addPeer(alice.notebook, carolLink);
            const { pageSync: bobPages } = await joinNotebook(alice, bob);
            // Bob follows Carol and Alice; only Alice has the page
            const bobNotebook = await bob.sync.createFromRemote(alice.notebook.getID());
            await bob.sync.addPeer(bobNotebook, carolLink);
            const page = await bobPages.createFromPeers(alice.page.getID());
            assert.equal(page.getData("/title"), "Soup");
        });

        it("throws when nobody followed has the page", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const { pageSync: bobPages } = await joinNotebook(alice, bob);
            await assert.rejects(bobPages.createFromPeers("no-such-page"), /none of the peers followed/);
        });

        it("skips a master index of another document behind a link", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const { notebook: bobNotebook, pageSync: bobPages } = await joinNotebook(alice, bob);
            // behind Bob's notebook link, at the page's path, is another document of Bob's, not the page
            const foreign = minisync.create({ title: "Not the page" });
            setClientID(foreign, "bob-foreign");
            await bobPages.saveRemote(foreign);
            const from = pagePath(bobNotebook.getID(), foreign.getID());
            const to = pagePath(alice.notebook.getID(), alice.page.getID());
            const clientFolder = "client-" + foreign.getClientID();
            for (const [fileName, folder] of [
                ["master-index.json", []],
                ["client-index.json", [clientFolder]],
                ["part-00000000.json", [clientFolder]]
            ] as const) {
                const file = await bob.store.getFile({ path: [...from, ...folder], fileName });
                assert.ok(file, `Bob's drive has ${fileName} of the other document`);
                await bob.store.putFile({ path: [...to, ...folder], fileName, contents: file.contents });
            }
            // Alice merges her page, reading Bob's link: the other document at the page's path is
            // skipped and logged, and is not an error of the link
            const problems: string[] = [];
            const log = new LogKeeper();
            try {
                await alice.pageSync.mergeFromRemotePeers(alice.page, { onPeerError: (link) => problems.push(link) });
            } finally {
                log.stop();
            }
            assert.deepEqual(problems, []);
            assert.equal(alice.page.getData("/title"), "Soup", "nothing of the other document was merged");
            assert.match(String(log.last("remote: skipped").error), /another document/);
        });

    });

    describe("the other methods work inside", () => {

        it("merges from the user's own other clients", async () => {
            const alice = await aliceWithGroup();
            const deviceB = new RemoteSync(alice.store);
            const pageB = await deviceB.inside(alice.notebook, pageNames)
                .createFromRemote(alice.page.getID());
            pageB.set("/title", "Device B");
            await deviceB.inside(alice.notebook, pageNames).saveRemote(pageB);
            await alice.pageSync.mergeFromRemoteClients(alice.page);
            assert.equal(alice.page.getData("/title"), "Device B");
        });

        it("gets lost edits back after a restart from an older local copy", async () => {
            const alice = await aliceWithGroup();
            const local = JSON.stringify(alice.page.getChanges());
            alice.page.set("/title", "Lost edit");
            await alice.pageSync.saveRemote(alice.page);
            const restarted = minisync.restore(JSON.parse(local) as ChangesObject);
            restarted.set("/title", "New edit");
            await alice.pageSync.saveRemote(restarted);
            assert.deepEqual(
                (await alice.pageSync.createFromRemote(alice.page.getID())).getData("/title"), "New edit");
            await alice.pageSync.mergeFromRemoteClients(restarted);
            assert.equal(restarted.getData("/title"), "New edit");
        });

        it("retires and deletes a client", async () => {
            const alice = await aliceWithGroup();
            const deviceB = new RemoteSync(alice.store);
            const pagesB = deviceB.inside(alice.notebook, pageNames);
            const pageB = await pagesB.createFromRemote(alice.page.getID());
            pageB.set("/title", "Device B");
            await pagesB.saveRemote(pageB);
            await alice.pageSync.mergeFromRemoteClients(alice.page);
            await alice.pageSync.saveRemote(alice.page);
            await alice.pageSync.retireClient(alice.page, pageB.getClientID());
            assert.ok((await alice.pageSync.listClients(alice.page, { includeRetired: true }))
                .some((client) => client.clientID === pageB.getClientID() && client.retired));
            await alice.pageSync.deleteRetiredClient(alice.page, pageB.getClientID());
            assert.deepEqual(await alice.store.listFiles(
                [...pagePath(alice.notebook.getID(), alice.page.getID()), "client-" + pageB.getClientID()]), []);
        });

        it("detects two documents saving as the same client, also across inside calls", async () => {
            const alice = await aliceWithGroup();
            const again = alice.sync.inside(alice.notebook, pageNames);
            const copy = await again.createFromRemote(alice.page.getID(), alice.page.getClientID());
            copy.set("/title", "Copy");
            await again.saveRemote(copy);
            alice.page.set("/title", "Original");
            await assert.rejects(alice.pageSync.saveRemote(alice.page), ConflictError);
        });

        it("doesn't treat two inside calls for the same notebook as two writers", async () => {
            const alice = await aliceWithGroup();
            const again = alice.sync.inside(alice.notebook, pageNames);
            for (const title of ["A", "B", "C"]) {
                alice.page.set("/title", title);
                await again.saveRemote(alice.page);
                alice.page.set("/title", title + "!");
                await alice.pageSync.saveRemote(alice.page);
            }
            assert.equal((await alice.pageSync.createFromRemote(alice.page.getID())).getData("/title"), "C!");
        });

        it("lists the clients and the shared link of a page", async () => {
            const alice = await aliceWithGroup();
            const clients = await alice.pageSync.listClients(alice.page);
            assert.deepEqual(clients.map((c) => c.clientID), [alice.page.getClientID()]);
            assert.equal(await alice.pageSync.getSharedLink(alice.page.getID()), null);
            const link = await alice.pageSync.share(alice.page);
            assert.equal(await alice.pageSync.getSharedLink(alice.page.getID()), link);
        });

    });

    describe("a document inside a document inside a document", () => {

        it("is covered by every link above it", async () => {
            const alice = await aliceWithGroup();
            const bob = makeUser();
            const { pageSync: bobPages } = await joinNotebook(alice, bob);
            // a comment inside Alice's page
            const commentNames = { folder: "comments", documentPrefix: "comment-" };
            const aliceComments = alice.pageSync.inside(alice.page, commentNames);
            const comment = minisync.create({ text: "Nice" });
            setClientID(comment, "alice-comment");
            await aliceComments.saveRemote(comment);
            assert.ok(await alice.store.getFile({
                path: [...pagePath(alice.notebook.getID(), alice.page.getID()),
                    "comments", "comment-" + comment.getID()],
                fileName: "master-index.json"
            }));
            // Bob gets it through the notebook's link, behind the page's folder
            const bobComments = bobPages.inside(
                await bobPages.createFromPeers(alice.page.getID()), commentNames);
            const bobComment = await bobComments.createFromPeers(comment.getID());
            assert.equal(bobComment.getData("/text"), "Nice");
            bobComment.set("/text", "Bob says nice");
            await bobComments.saveRemote(bobComment);
            await aliceComments.mergeFromRemotePeers(comment);
            assert.equal(comment.getData("/text"), "Bob says nice");
        });

    });

});
