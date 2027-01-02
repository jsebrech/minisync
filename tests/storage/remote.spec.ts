import assert from "node:assert/strict";
import { describe, it, beforeEach, mock } from "node:test";
import { LogKeeper } from "../support/log-keeper.ts";
import { follow, typeOf } from "../support/test-utils.ts";
import * as minisync from "../../src/minisync.ts";
import type { Document } from "../../src/document.ts";
import type { ChangesObject } from "../../src/types.ts";
import { RemoteSync } from "../../src/storage/remote.ts";
import { type MemoryFolder, MemoryStore } from "../../src/storage/stores/memorystore.ts";
import { readFileSync } from "node:fs";
import {
    AccessRequiredError, AuthorizationRequiredError, ConflictError, InvalidPeerError, LinkAccessError, RetiredError,
    UnsupportedAccessError
} from "../../src/storage/errors.ts";
import type { Access, FileData, FileHandle, LinkReader, MasterIndex, PutFileOptions } from "../../src/storage/types.ts";

const byLink: Access = { mode: "link" };

describe("storage - remote sync", () => {

    let store: MemoryStore;
    let sync: RemoteSync;

    beforeEach(() => {
        store = new MemoryStore({
            documents: {
                "document-ABC": {
                    "master-index.json": JSON.stringify({
                        _minisync: {
                            dataType: "MASTER-INDEX",
                            version: 2
                        }
                    }),
                    "client-FOO": {
                        "client-index.json": JSON.stringify({
                            _minisync: {
                                dataType: "CLIENT-INDEX",
                                version: 2
                            }
                        })
                    }
                }
            }
        });
        sync = new RemoteSync(store);
    });

    it("getClientIndex returns the right file", async () => {
        const index = await sync.getClientIndex("ABC", "FOO");
        assert.equal(typeOf(index), "object");
    });

    it("getMasterIndex returns the right file", async () => {
        const index = await sync.getMasterIndex("ABC");
        assert.equal(typeOf(index), "object");
    });

    describe("listing the documents", () => {

        it("lists the ids of the saved documents, and leaves out other folders and files", async () => {
            store = new MemoryStore();
            sync = new RemoteSync(store);
            const one = minisync.create({ foo: ["A"] });
            const two = minisync.create({ foo: ["B"] });
            await sync.saveRemote(one);
            await sync.saveRemote(two);
            // a folder that isn't a document's, one with only the prefix, a copy of a document's folder
            // (as the drive makes when a sync conflicts), and a file next to the folders
            await store.putFile({ path: ["documents", "client-XYZ"], fileName: "file.json", contents: "{}" });
            await store.putFile({ path: ["documents", "document-"], fileName: "file.json", contents: "{}" });
            await store.putFile({
                path: ["documents", "document-" + one.getID() + " (conflicted copy)"], fileName: "master-index.json", contents: "{}"
            });
            await store.putFile({ path: ["documents"], fileName: "notes.json", contents: "{}" });
            assert.deepEqual((await sync.listDocuments()).sort(), [one.getID(), two.getID()].sort());
        });

        it("gives an empty list when nothing was saved", async () => {
            store = new MemoryStore();
            sync = new RemoteSync(store);
            assert.deepEqual(await sync.listDocuments(), []);
        });

        it("uses the folder and prefix the sync was made with", async () => {
            store = new MemoryStore();
            sync = new RemoteSync(store, [], { folder: "notebooks", documentPrefix: "nb-" });
            const doc = minisync.create({ foo: ["A"] });
            await sync.saveRemote(doc);
            assert.deepEqual(await sync.listDocuments(), [doc.getID()]);
            // the default names find nothing there
            assert.deepEqual(await new RemoteSync(store).listDocuments(), []);
        });

        it("lists the documents inside another document's folder, also by its id only", async () => {
            store = new MemoryStore();
            sync = new RemoteSync(store);
            const notebook = minisync.create({ title: "Recipes" });
            await sync.saveRemote(notebook);
            const pages = sync.inside(notebook.getID(), { folder: "pages", documentPrefix: "page-" });
            const page = minisync.create({ text: "A" });
            await pages.saveRemote(page);
            assert.deepEqual(await pages.listDocuments(), [page.getID()]);
            // the drive's own folder has the notebook, not the page
            assert.deepEqual(await sync.listDocuments(), [notebook.getID()]);
        });

    });

    it("saves to a blank remote store", async () => {
        store = new MemoryStore();
        sync = new RemoteSync(store);
        const document = minisync.create({foo: ["A"]});
        await sync.saveRemote(document, { clientName: "Bob" });
        const masterIndex = (await sync.getMasterIndex(document.getID()))!;
        assert.equal(typeOf(masterIndex.clients), "object");
        assert.equal(typeOf(masterIndex.latestUpdate), "object");
        const clientID = masterIndex.latestUpdate!.clientID;
        assert.equal(typeOf(clientID), "string");
        assert.equal(clientID, document.getClientID());
        const clientEntry = masterIndex.clients[clientID];
        assert.equal(typeOf(clientEntry), "object");
        assert.equal(clientEntry.label, "Bob");
        assert.equal(typeOf(clientEntry.lastReceived), "string");
        assert.equal(masterIndex.documentID, document.getID());
        assert.equal(masterIndex.url, null, "a document starts private");

        const clientIndex = (await sync.getClientIndex(document.getID(), document.getClientID()))!;
        assert.equal(typeOf(clientIndex), "object");
        assert.equal(clientIndex.clientID, clientID);
        assert.equal(clientIndex.clientName, "Bob");
        assert.equal(clientIndex.latest, document.getDocVersion());
        assert.equal(typeOf(clientIndex.parts), "array");
        assert.equal(clientIndex.parts.length, 1);
        const part = clientIndex.parts[0];
        assert.equal(part.id, 0);
        assert.equal(typeOf(part.fromVersion), "null");
        assert.equal(part.toVersion, clientIndex.latest);
        assert.ok(part.size > 0);

        const partFile = await store.getFile({
            path: ["documents", "document-" + document.getID(), "client-" + document.getClientID()],
            fileName: "part-00000000.json"
        });
        assert.equal(typeOf(partFile?.contents), "string");
        const partData = partFile && JSON.parse(partFile.contents);
        assert.equal(typeOf(partData), "object");
        assert.equal(typeOf(partData.changes), "object");
        assert.equal(typeOf(partData.changes.foo), "object");
        assert.equal(typeOf(partData.changes.foo.v), "array");
        assert.equal(partData.changes.foo.v[0], "A");
    });

    it("appends to an existing part if part is small", async () => {
        store = new MemoryStore();
        sync = new RemoteSync(store);
        const document = minisync.create({foo: ["A"]});
        await sync.saveRemote(document);
        document.set("/foo/1", "B");
        await sync.saveRemote(document);

        const clientIndex = (await sync.getClientIndex(document.getID(), document.getClientID()))!;
        assert.equal(typeOf(clientIndex), "object");
        assert.equal(typeOf(clientIndex.parts), "array");
        assert.equal(clientIndex.parts.length, 1);
        assert.equal(clientIndex.parts[0].id, 0);
        assert.equal(clientIndex.parts[0].toVersion, document.getDocVersion());

        const partFile = await store.getFile({
            path: ["documents", "document-" + document.getID(), "client-" + document.getClientID()],
            fileName: "part-00000000.json"
        });
        assert.equal(typeOf(partFile?.contents), "string");
        const partData = partFile && JSON.parse(partFile.contents);
        assert.equal(typeOf(partData), "object");
        assert.equal(typeOf(partData.changes), "object");
        assert.equal(typeOf(partData.changes.foo), "object");
        assert.equal(typeOf(partData.changes.foo.v), "array");
        assert.deepEqual(partData.changes.foo.v, ["A", "B"]);
    });

    it("starts a new part if the previous part was above the size limit", async () => {
        store = new MemoryStore();
        sync = new RemoteSync(store);
        const document = minisync.create({foo: ["A"]});
        const firstVersion = document.getDocVersion();
        await sync.saveRemote(document);
        document.set("/foo/1", "B");
        const secondVersion = document.getDocVersion();
        await sync.saveRemote(document, { partSizeLimit: 1 });

        const clientIndex = (await sync.getClientIndex(document.getID(), document.getClientID()))!;
        assert.equal(typeOf(clientIndex), "object");
        assert.equal(typeOf(clientIndex.parts), "array");
        assert.equal(clientIndex.parts.length, 2);
        assert.equal(clientIndex.parts[0].id, 0);
        assert.equal(typeOf(clientIndex.parts[0].fromVersion), "null");
        assert.equal(clientIndex.parts[0].toVersion, firstVersion);
        assert.equal(clientIndex.parts[0].id, 0);
        assert.equal(clientIndex.parts[1].fromVersion, firstVersion);
        assert.equal(clientIndex.parts[1].toVersion, secondVersion);

        const partFile = await store.getFile({
            path: ["documents", "document-" + document.getID(), "client-" + document.getClientID()],
            fileName: "part-00000001.json"
        });
        assert.equal(typeOf(partFile?.contents), "string");
        const partData = partFile && JSON.parse(partFile.contents);
        assert.equal(typeOf(partData), "object");
        assert.equal(typeOf(partData.changes), "object");
        assert.equal(typeOf(partData.changes.foo), "object");
        assert.equal(typeOf(partData.changes.foo.v), "array");
        assert.deepEqual(partData.changes.foo.v, ["A", "B"]);
    });

    describe("a save without changes", () => {

        const FILES = ["part-00000000.json", "part-00000001.json", "client-index.json", "master-index.json"];
        const peer = { url: "memory://documents/peer", label: "Bob", latestUpdate: null };

        let pausing: PausingStore;
        let document: Document;

        beforeEach(() => {
            pausing = new PausingStore();
            sync = new RemoteSync(pausing);
            document = minisync.create({ foo: ["A"] });
        });

        /** the files written during an operation */
        const written = async (operation: () => Promise<unknown>) => {
            const before = FILES.map((name) => pausing.writesOf(name));
            await operation();
            return FILES.filter((name, i) => pausing.writesOf(name) > before[i]);
        };

        for (const [parts, partSizeLimit] of [["one part", undefined], ["several parts", 1]] as const) {
            it(`writes nothing, with ${parts}`, async () => {
                await sync.saveRemote(document, { partSizeLimit });
                if (partSizeLimit) {
                    document.get("/foo").push("B");
                    await sync.saveRemote(document, { partSizeLimit });
                }
                assert.deepEqual(await written(async () => {
                    assert.equal(await sync.saveRemote(document, { partSizeLimit }), null);
                }), []);
            });

            it(`lists the client after a save that failed to write the master index, with ${parts}`, async () => {
                if (partSizeLimit) {
                    await sync.saveRemote(document, { partSizeLimit });
                    document.get("/foo").push("B");
                }
                pausing.conflictsFor("master-index.json", 3);
                await assert.rejects(sync.saveRemote(document, { partSizeLimit }), ConflictError);
                assert.deepEqual(await written(async () => {
                    assert.ok(await sync.saveRemote(document, { partSizeLimit }));
                }), ["client-index.json", "master-index.json"]);
                const { clients, latestUpdate } = (await sync.getMasterIndex(document.getID()))!;
                assert.equal(clients[document.getClientID()].lastReceived, document.getDocVersion());
                assert.equal(latestUpdate!.version, document.getDocVersion());
                const restored = await sync.createFromRemote(document.getID());
                assert.deepEqual(restored.getData(), document.getData());
            });
        }

        it("still saves a peer that was added, without making the client the latest", async () => {
            const { deviceA, deviceB } = await twoDevices();
            await sync.saveRemote(deviceA);
            await sync.saveRemote(deviceB);
            follow(deviceA, peer);
            assert.deepEqual(await written(() => sync.saveRemote(deviceA)), ["master-index.json"]);
            assert.deepEqual((await sync.listPeers(deviceA)).map((p) => p.url), [peer.url]);
            assert.equal((await sync.getMasterIndex(deviceA.getID()))!.latestUpdate!.clientID, deviceB.getClientID());
            assert.deepEqual(await written(() => sync.saveRemote(deviceA)), []);
        });

        it("throws a RetiredError for a retired client", async () => {
            const { deviceA, deviceB } = await twoDevices();
            await sync.saveRemote(deviceB);
            await sync.mergeFromRemoteClients(deviceA);
            await sync.saveRemote(deviceA);
            await sync.retireClient(deviceA, deviceB.getClientID());
            await assert.rejects(sync.saveRemote(deviceB), RetiredError);
        });

    });

    it("merges from remote clients", async () => {
        const client1 = minisync.create({foo: ["A"]});
        await sync.saveRemote(client1);

        // should be identical
        const client2 = minisync.create(client1.getChanges());
        assert.deepEqual(client2.get("/foo").getData(), ["A"]);

        client1.set("/foo/1", "B");
        // vreates another parts file, containing only B
        await sync.saveRemote(client1, { partSizeLimit: 1 });
        // will merge the second part from client1
        await sync.mergeFromRemoteClients(client2);
        assert.deepEqual(client2.get("/foo").getData(), ["A", "B"]);

        // now reverse direction and add C from client2 into client1
        client2.set("/foo/2", "C");
        await sync.saveRemote(client2);
        await sync.mergeFromRemoteClients(client1);
        assert.deepEqual(client1.get("/foo").getData(), ["A", "B", "C"]);
    });

    it("merges nothing from remote clients for a document that was never saved", async () => {
        store = new MemoryStore();
        sync = new RemoteSync(store);
        const link = await new RemoteSync(new MemoryStore()).share(minisync.create({ foo: ["A"] }));
        const joined = await sync.createFromUrl(link);
        const progress: number[] = [];
        assert.equal(await sync.mergeFromRemoteClients(joined, (p) => progress.push(p)), joined);
        assert.deepEqual(joined.getData(), { foo: ["A"] });
        assert.equal(progress.at(-1), 1);
        assert.deepEqual(store.files, {});
    });

    it("minimizes remote calls when merging from remote clients", async () => {
        store = new MemoryStore();
        sync = new RemoteSync(store);

        const client1 = minisync.create({foo: ["A"]});
        await sync.saveRemote(client1);
        const client2 = minisync.create(client1.getChanges());
        await sync.saveRemote(client2);
        client1.set("/foo/1", "B");
        await sync.saveRemote(client1);

        // merge all changes
        await sync.mergeFromRemoteClients(client2);
        const getFile = mock.method(store, "getFile");
        try {
            // nothing to merge, so we should see only 3 fetches of master-index.json
            await sync.mergeFromRemoteClients(client2);
            await sync.mergeFromRemoteClients(client2);
            await sync.mergeFromRemoteClients(client2);
            assert.equal(getFile.mock.callCount(), 3);
            const args = getFile.mock.calls[2].arguments;
            assert.equal(args.length, 1);
            assert.equal(args[0].fileName, "master-index.json");
        } finally {
            getFile.mock.restore();
        }
    });

    for (const [from, saved] of [["one of the user's clients", 1], ["a peer", 1], ["a client with several parts", 3]] as const) {
        it(`keeps newer changes that arrive directly while the files of ${from} are read`, async () => {
            const theirStore = from === "a peer" ? new MemoryStore() : store;
            const theirSync = new RemoteSync(theirStore);
            const ours = minisync.create({ foo: ["A"] });
            const link = await sync.share(ours);
            const theirs = await (from === "a peer" ? theirSync.createFromUrl(link) : sync.createFromRemote(ours.getID()));
            await theirSync.saveRemote(theirs);
            if (from === "a peer") await sync.addPeer(ours, await theirSync.share(theirs));
            for (let i = 0; i < saved; i++) {
                theirs.set("/saved" + i, i);
                await theirSync.saveRemote(theirs, { partSizeLimit: 1 });
            }

            // a newer version arrives after the last part was read, and before it is merged
            const merge = from === "a peer" ? sync.mergeFromRemotePeers(ours, { onProgress }) : sync.mergeFromRemoteClients(ours, onProgress);
            let sent = false;
            function onProgress(completion: number) {
                if (sent || completion < 0.89) return;
                sent = true;
                theirs.set("/direct", true);
                ours.applyChanges(theirs.getChangesForClient(ours.getClientID()));
            }
            await merge;
            assert.ok(sent);
            assert.equal(ours.getClientState(theirs.getClientID()).lastReceived, theirs.getDocVersion());
            assert.deepEqual(ours.getData(), theirs.getData());
        });
    }

    describe("a client's own files", () => {

        /** The names of the files that a merge from the user's clients reads */
        const readsOfMerge = async (document: Document) => {
            const getFile = mock.method(store, "getFile");
            try {
                await sync.mergeFromRemoteClients(document);
                return getFile.mock.calls.map((call) => call.arguments[0].fileName);
            } finally {
                getFile.mock.restore();
            }
        };

        it("aren't read again after a save, also with several parts", async () => {
            const document = minisync.create({ foo: ["A"] });
            await sync.saveRemote(document);
            assert.deepEqual(await readsOfMerge(document), ["master-index.json"]);
            for (const value of ["B", "C"]) {
                (document.get("/foo") as string[]).push(value);
                await sync.saveRemote(document, { partSizeLimit: 1 });
                assert.deepEqual(await readsOfMerge(document), ["master-index.json"]);
            }
        });

        it("are still read for an edit made during the save", async () => {
            const document = minisync.create({ foo: ["A"] });
            const putFile = mock.method(store, "putFile", async (file: FileData, options?: PutFileOptions) => {
                if (file.fileName.startsWith("part-")) document.set("/bar", "during");
                return MemoryStore.prototype.putFile.call(store, file, options);
            });
            try {
                await sync.saveRemote(document);
            } finally {
                putFile.mock.restore();
            }
            // the save didn't have it, and the next one does
            const { latest } = (await sync.getClientIndex(document.getID(), document.getClientID()))!;
            assert.ok(latest < document.getDocVersion());
            assert.equal(document.getClientState(document.getClientID()).lastReceived, latest);
            await sync.saveRemote(document);
            assert.equal((await sync.createFromRemote(document.getID())).get("/bar"), "during");
        });

    });

    // an edit can reach the store and not the device (made during a save, for example). A restart then goes on from
    // an older copy, as the same client
    describe("a restart from an older local copy", () => {

        const restart = (local: string) => minisync.restore(JSON.parse(local) as ChangesObject);
        const localCopy = (document: Document) => JSON.stringify(document.getChanges());
        const syncDevice = async (document: Document, options = {}) => {
            await sync.mergeFromRemoteClients(document);
            await sync.saveRemote(document, options);
        };

        beforeEach(() => {
            store = new MemoryStore();
            sync = new RemoteSync(store);
        });

        /** A device that lost edits of /a that another device has, and then made new ones of /b */
        async function restarted(lost: number, edits: number, options: { partSizeLimit?: number }) {
            const document = minisync.create({ a: {}, b: {} });
            await sync.saveRemote(document, options);
            const other = await sync.createFromRemote(document.getID());
            await syncDevice(other, options);
            const local = localCopy(document);
            for (let i = 1; i <= lost; i++) document.set("/a/lost", i);
            await sync.saveRemote(document, options);
            await syncDevice(other, options);
            const device = restart(local);
            for (let i = 1; i <= edits; i++) device.set("/b/new", i);
            return { device, other };
        }

        for (const partSizeLimit of [undefined, 1]) {
            const parts = partSizeLimit ? "a part per save" : "one part";
            for (const first of ["merge", "save"]) {
                it(`gets the lost edits back, and others get the new ones, with a ${first} first and ${parts}`, async () => {
                    for (const lost of [1, 2, 3]) {
                        for (const edits of [0, 1, 2, 3, 5]) {
                            const { device, other } = await restarted(lost, edits, { partSizeLimit });
                            if (first === "merge") await sync.mergeFromRemoteClients(device);
                            await sync.saveRemote(device, { partSizeLimit });
                            await sync.mergeFromRemoteClients(other);
                            const expected = { a: { lost }, b: edits ? { new: edits } : {} };
                            assert.deepEqual(device.getData(), expected, `${lost} lost, ${edits} new`);
                            assert.deepEqual(other.getData(), expected, `${lost} lost, ${edits} new`);
                            assert.deepEqual((await sync.createFromRemote(device.getID())).getData(), expected);
                        }
                    }
                });
            }
        }

        it("gets them back after a second restart too, with edits saved only on the device in between", async () => {
            const { device, other } = await restarted(2, 3, {});
            // it was at an older version than the store, and now it is at a newer one
            const { latest } = (await sync.getClientIndex(device.getID(), device.getClientID()))!;
            assert.ok(device.getDocVersion() > latest);
            const again = restart(localCopy(device));
            again.set("/b/again", true);
            await sync.saveRemote(again);
            await sync.mergeFromRemoteClients(other);
            assert.deepEqual(again.getData(), { a: { lost: 2 }, b: { new: 3, again: true } });
            assert.deepEqual(other.getData(), again.getData());
        });

        it("goes on from the store when nothing changed, with versions after the saved ones", async () => {
            const { device, other } = await restarted(3, 0, {});
            await sync.mergeFromRemoteClients(device);
            device.set("/b/new", 1);
            const saved = await sync.saveRemote(device);
            assert.ok(saved && saved.latest > other.getClientState(device.getClientID()).lastReceived!);
            await sync.mergeFromRemoteClients(other);
            assert.deepEqual(other.getData(), { a: { lost: 3 }, b: { new: 1 } });
        });

        for (const merges of [true, false]) {
            it(`keeps all edits when it restarts after every save, ${merges ? "with" : "without"} merges`, async () => {
                let document = minisync.create({ a: 0 });
                for (let i = 1; i <= 50; i++) {
                    // some restarts change nothing, and some changes are saved only on the device
                    if (i % 3) document.set("/a", i);
                    if (merges) await sync.mergeFromRemoteClients(document);
                    const local = localCopy(document);
                    if (i % 4) await sync.saveRemote(document);
                    document = restart(local);
                }
                await sync.saveRemote(document);
                assert.equal((await sync.createFromRemote(document.getID())).get("/a"), 50);
            });
        }

        it("a client restored from the store can save", async () => {
            const { device } = await restarted(2, 0, { partSizeLimit: 1 });
            const restored = await sync.createFromRemote(device.getID(), device.getClientID());
            restored.set("/b/new", 1);
            assert.ok(await sync.saveRemote(restored));
            assert.deepEqual((await sync.createFromRemote(device.getID())).getData(), { a: { lost: 2 }, b: { new: 1 } });
        });

        it("a save that can't read the client's own files writes nothing", async () => {
            const { device } = await restarted(1, 1, { partSizeLimit: 1 });
            await store.deleteFile({
                path: ["documents", "document-" + device.getID(), "client-" + device.getClientID()],
                fileName: "part-00000001.json"
            });
            const before = structuredClone(store.files);
            await assert.rejects(sync.saveRemote(device), /part 1 of client .* is missing/);
            assert.deepEqual(store.files, before);
        });

        it("a save throws a RetiredError when the client was retired and its files are being deleted", async () => {
            const { device, other } = await restarted(1, 1, { partSizeLimit: 1 });
            await sync.retireClient(other, device.getClientID());
            // the client index is deleted last
            await store.deleteFile({
                path: ["documents", "document-" + device.getID(), "client-" + device.getClientID()],
                fileName: "part-00000001.json"
            });
            await assert.rejects(sync.saveRemote(device), RetiredError);
        });

        for (const failing of ["part-", "client-index", "master-index"]) {
            it(`loses nothing when the write of the ${failing} file fails before the restart`, async () => {
                for (const localFirst of [true, false]) {
                    const { device, other } = await restarted(1, 1, {});
                    const putFile = mock.method(store, "putFile", async (file: FileData, options?: PutFileOptions) => {
                        if (file.fileName.startsWith(failing)) throw new TypeError("offline");
                        return MemoryStore.prototype.putFile.call(store, file, options);
                    });
                    let local = localCopy(device);
                    try {
                        await assert.rejects(sync.saveRemote(device), TypeError);
                    } finally {
                        putFile.mock.restore();
                    }
                    if (!localFirst) local = localCopy(device);
                    // the next save works, and isn't saved on the device
                    device.set("/a/later", 1);
                    await sync.saveRemote(device);
                    await syncDevice(other);
                    const again = restart(local);
                    again.set("/b/again", 1);
                    await sync.saveRemote(again);
                    await sync.mergeFromRemoteClients(other);
                    assert.deepEqual(again.getData(), { a: { lost: 1, later: 1 }, b: { new: 1, again: 1 } });
                    assert.deepEqual(other.getData(), again.getData());
                }
            });
        }

        for (const failing of ["part-", "client-index", "master-index"]) {
            it(`knows that it isn't saved when the write of the ${failing} file fails, until the next save`, async () => {
                const document = minisync.create({ a: 1 });
                const saved = () => document.getClientState(document.getClientID()).lastReceived;
                await sync.saveRemote(document);
                const before = document.getDocVersion();
                assert.equal(saved(), before);
                document.set("/a", 2);
                let during: ReturnType<typeof localCopy>|undefined;
                const putFile = mock.method(store, "putFile", async (file: FileData, options?: PutFileOptions) => {
                    if (!file.fileName.startsWith(failing)) return MemoryStore.prototype.putFile.call(store, file, options);
                    during = localCopy(document);
                    throw new TypeError("offline");
                });
                try {
                    await assert.rejects(sync.saveRemote(document), TypeError);
                } finally {
                    putFile.mock.restore();
                }
                assert.equal(saved(), before);
                // also in a copy that was saved on the device in the meantime
                const device = restart(during!);
                assert.equal(device.getClientState(device.getClientID()).lastReceived, before);

                await sync.saveRemote(document);
                assert.equal(saved(), document.getDocVersion());
                assert.equal((await sync.createFromRemote(document.getID())).get("/a"), 2);
            });
        }

        for (const how of ["merges", "joins"]) {
            for (const partSizeLimit of [undefined, 1]) {
                it(`gives its new edits to a device that ${how} between the two writes of a save that stopped, with ` +
                    (partSizeLimit ? "a part per save" : "one part"), async () => {
                    const document = minisync.create({ a: 1 });
                    await sync.saveRemote(document, { partSizeLimit });
                    let other = await sync.createFromRemote(document.getID());
                    document.set("/b", 1);
                    await sync.saveRemote(document, { partSizeLimit });
                    const local = localCopy(document);
                    // the part is written, and its index isn't
                    document.set("/stopped", 1);
                    document.set("/stopped", 2);
                    const putFile = mock.method(store, "putFile", async (file: FileData, options?: PutFileOptions) => {
                        if (file.fileName === "client-index.json") throw new TypeError("offline");
                        return MemoryStore.prototype.putFile.call(store, file, options);
                    });
                    try {
                        await assert.rejects(sync.saveRemote(document, { partSizeLimit: undefined }), TypeError);
                    } finally {
                        putFile.mock.restore();
                    }
                    if (how === "merges") await sync.mergeFromRemoteClients(other);
                    else other = await sync.createFromRemote(document.getID());
                    // only what the index says counts as received
                    const { latest } = (await sync.getClientIndex(document.getID(), document.getClientID()))!;
                    assert.equal(other.getClientState(document.getClientID()).lastReceived, latest);

                    const device = restart(local);
                    device.set("/new", 1);
                    await sync.saveRemote(device, { partSizeLimit });
                    await syncDevice(other, { partSizeLimit });
                    await syncDevice(device, { partSizeLimit });
                    assert.equal(other.get("/new"), 1);
                    assert.deepEqual(device.getData(), other.getData());
                });
            }
        }

        it("is back to saving nothing after one sync, also when it lost nothing", async () => {
            for (const lost of [0, 2]) {
                const { device } = await restarted(lost, 0, {});
                await syncDevice(device);
                const before = structuredClone(store.files);
                await sync.mergeFromRemoteClients(device);
                assert.equal(await sync.saveRemote(device), null);
                assert.deepEqual(store.files, before);
            }
        });

        it("keeps the new edits of an array that another device changed after the lost edit", async () => {
            const document = minisync.create({ list: ["a"] });
            await sync.saveRemote(document);
            const other = await sync.createFromRemote(document.getID());
            await syncDevice(other);
            const local = localCopy(document);
            (document.get("/list") as string[]).push("lost");
            await sync.saveRemote(document);
            await sync.mergeFromRemoteClients(other);
            other.set("/other", 1);
            await sync.saveRemote(other);
            const device = restart(local);
            device.set("/list/0", "new");
            await syncDevice(device);
            await syncDevice(other);
            // both changed the array: the last change wins, on every device
            assert.deepEqual(device.getData(), { list: ["new"], other: 1 });
            assert.deepEqual(other.getData(), device.getData());
        });

        it("sends an object that was moved after the restart to its new place", async () => {
            const document = minisync.create({ from: { item: { name: "x" } }, to: {} });
            await sync.saveRemote(document);
            const other = await sync.createFromRemote(document.getID());
            await syncDevice(other);
            const local = localCopy(document);
            document.set("/lost", 1);
            document.set("/lost", 2);
            document.set("/lost", 3);
            await sync.saveRemote(document);
            await syncDevice(other);
            const device = restart(local);
            const id = (device.get("/from/item") as { getID(): string }).getID();
            device.set("/to/item", (device.get("/from") as { remove(key: string): unknown }).remove("item"));
            const sent = device.getChanges();
            const copy = structuredClone(sent.changes);
            await syncDevice(device);
            // a changes object that was made before keeps its versions
            assert.deepEqual(sent.changes, copy);
            await syncDevice(other);
            assert.deepEqual(other.getData(), { from: {}, to: { item: { name: "x" } }, lost: 3 });
            assert.equal((other.get("/to/item") as { getID(): string }).getID(), id);
        });

        it("converges in random runs, and no saved edit is lost", async () => {
            for (let run = 0; run < 150; run++) {
                let seed = run * 7919 + 3;
                const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
                const options = { partSizeLimit: random() < 0.5 ? 1 : undefined };
                let device = minisync.create({ a: {}, b: {}, c: {} });
                await sync.saveRemote(device, options);
                const other = await sync.createFromRemote(device.getID());
                await syncDevice(other, options);
                let local = localCopy(device);
                let edits = new Set<string>(), localEdits = new Set<string>();
                const saved = new Set<string>();
                const saveLocal = () => { local = localCopy(device); localEdits = new Set(edits); };
                for (let step = 0; step < 25; step++) {
                    const action = random();
                    if (action < 0.4) {
                        device.set(`/${"abc"[Math.floor(random() * 3)]}/k${step}`, step);
                        edits.add("k" + step);
                    } else if (action < 0.5) {
                        saveLocal();
                    } else if (action < 0.65) {
                        device = restart(local);
                        edits = new Set(localEdits);
                    } else if (action < 0.85) {
                        if (random() < 0.5) await sync.mergeFromRemoteClients(device);
                        if (random() < 0.5) saveLocal();
                        await sync.saveRemote(device, options);
                        for (const key of edits) saved.add(key);
                    } else {
                        await syncDevice(other, options);
                    }
                }
                for (let i = 0; i < 2; i++) {
                    await syncDevice(device, options);
                    await syncDevice(other, options);
                }
                assert.deepEqual(other.getData(), device.getData(), `run ${run}`);
                const { a, b, c } = device.getData() as Record<string, object>;
                const keys = Object.keys({ ...a, ...b, ...c });
                for (const key of [...saved, ...edits]) assert.ok(keys.includes(key), `run ${run} lost ${key}`);
            }
        });
    });

    it("restores from a documentID and a store", async () => {
        const client1 = minisync.create({foo: ["A"]});
        await sync.saveRemote(client1);
        client1.set("/foo/1", "B");
        // vreates another parts file, containing only B
        await sync.saveRemote(client1, { partSizeLimit: 1 });

        const client2 = await sync.createFromRemote(client1.getID());
        assert.deepEqual(client2.getData(), client1.getData());
    });

    describe("restoring from a chain with a missing part", () => {
        let files: MemoryFolder;
        /** a client with a chain of 3 parts (each save starts a new part) */
        const chainOf3 = async () => {
            const client = minisync.create({foo: ["A"]});
            await sync.saveRemote(client);
            for (const value of ["B", "C"]) {
                client.get("/foo").push(value);
                await sync.saveRemote(client, { partSizeLimit: 1 });
            }
            return client;
        };
        const folderOf = (client: Document) =>
            (files.documents as MemoryFolder)["document-" + client.getID()] as MemoryFolder;
        const partsOf = (client: Document) => folderOf(client)["client-" + client.getClientID()] as MemoryFolder;

        beforeEach(() => {
            files = {};
            store = new MemoryStore(files);
            sync = new RemoteSync(store);
        });

        it("refuses to restore with a gap", async () => {
            const client1 = await chainOf3();
            delete partsOf(client1)["part-00000001.json"];
            await assert.rejects(sync.createFromRemote(client1.getID()));
            await assert.rejects(sync.createFromRemote(client1.getID(), client1.getClientID()));
        });

        it("retries with the latest client when the part goes missing while restoring", async () => {
            const client1 = await chainOf3();
            // client2 has everything, and saved a chain of its own
            const client2 = await sync.createFromRemote(client1.getID());
            await sync.saveRemote(client2);
            // the master index points to client1 again
            client1.get("/foo").push("D");
            await sync.saveRemote(client1);
            client2.applyChanges(client1.getChangesForClient(client2.getClientID()));
            await sync.saveRemote(client2);
            const master = (await sync.getMasterIndex(client1.getID()))!;
            master.latestUpdate = { ...master.latestUpdate!, clientID: client1.getClientID() };
            folderOf(client1)["master-index.json"] = JSON.stringify(master);
            // client1 is deleted while it is being read: the master index points to client2, and its parts are gone
            const getFile = store.getFile.bind(store);
            let deleted = false;
            mock.method(store, "getFile", async (handle: FileData) => {
                if (!deleted && handle.fileName === "part-00000001.json") {
                    deleted = true;
                    const after = { ...master, latestUpdate: { ...master.latestUpdate!, clientID: client2.getClientID() } };
                    delete after.clients[client1.getClientID()];
                    folderOf(client1)["master-index.json"] = JSON.stringify(after);
                    delete folderOf(client1)["client-" + client1.getClientID()];
                }
                return getFile(handle);
            });
            const restored = await sync.createFromRemote(client1.getID());
            assert.deepEqual(restored.getData(), { foo: ["A", "B", "C", "D"] });
        });
    });

    it("keeps the peers when restoring from a documentID and a store", async () => {
        const peer1 ={ url: "test://peer1/master-index.json", latestUpdate: null, label: "Bob" };
        const peer2 = { url: "test://peer2/master-index.json", latestUpdate: null, label: "Carol" };

        const client1 = minisync.create({foo: ["A"]});
        follow(client1, peer1);
        await sync.saveRemote(client1);
        // a peer added after the first part, saved in another parts file
        follow(client1, peer2);
        client1.set("/foo/1", "B");
        await sync.saveRemote(client1, { partSizeLimit: 1 });

        // restored as the same client, and as a new client of the same user
        const sameClient = await sync.createFromRemote(client1.getID(), client1.getClientID());
        assert.deepEqual(sameClient.getPeers(), [peer1, peer2]);
        const newClient = await sync.createFromRemote(client1.getID());
        assert.deepEqual(newClient.getPeers(), [peer1, peer2]);
        // saving the restored document doesn't drop the peers from the master index
        await sync.saveRemote(newClient);
        assert.deepEqual((await sync.getMasterIndex(client1.getID()))!.peers, [peer1, peer2]);
    });

    it("does not take over the peers of another user when restoring from a url", async () => {
        const client1 = minisync.create({foo: ["A"]});
        follow(client1, { url: "test://peer1/master-index.json", latestUpdate: null, label: "Bob" });
        const link = await sync.share(client1);
        const client2 = await sync.createFromUrl(link);
        // only the peer it was created from
        assert.deepEqual(client2.getPeers().map((p) => p.url), [link]);
    });

    it("restores from a url", async () => {
        const client1 = minisync.create({foo: ["A"]});
        await sync.saveRemote(client1);
        client1.set("/foo/1", "B");
        // vreates another parts file, containing only B
        const link = await sync.share(client1, { partSizeLimit: 1 });
        // construct a new client from the link
        const client2 = await sync.createFromUrl(link);
        assert.deepEqual(client2.getData(), client1.getData());
    });

    it("merges from remote peers", async () => {
        const peer1 = new MemoryStore();
        const peer2 = new MemoryStore();
        const sync1 = new RemoteSync(peer1);
        const sync2 = new RemoteSync(peer2);

        const client1 = minisync.create({foo: ["A"]});
        const link1 = await sync1.share(client1);

        // should be identical
        const client2 = await sync2.createFromUrl(link1);
        assert.deepEqual(client2.get("/foo").getData(), ["A"]);
        const link2 = await sync2.share(client2);
        const peer2Index = (await sync2.getMasterIndex(client2.getID()))!;

        // make client1 aware of the other peer
        follow(client1, {
            url: link2,
            latestUpdate: peer2Index.latestUpdate,
            label: peer2Index.label
        });

        client1.set("/foo/1", "B");
        await sync1.saveRemote(client1);
        // will merge the updated part data from peer1
        await sync2.mergeFromRemotePeers(client2);
        assert.deepEqual(client2.get("/foo").getData(), ["A", "B"]);

        // now reverse direction and add C from client2 into client1
        client2.set("/foo/2", "C");
        await sync2.saveRemote(client2);
        await sync1.mergeFromRemotePeers(client1);
        assert.deepEqual(client1.get("/foo").getData(), ["A", "B", "C"]);
    });


    describe("rejoining (a client goes on as a new client, from a full snapshot of its document)", () => {

        let peerSync: RemoteSync;

        beforeEach(() => {
            store = new MemoryStore();
            sync = new RemoteSync(store);
            peerSync = new RemoteSync(new MemoryStore());
        });

        /** the recipe of the readme: a new client from a full snapshot, saved locally (not here), then remotely */
        const rejoin = async (document: Document) => {
            const next = minisync.create(document.getChanges());
            await sync.saveRemote(next);
            return next;
        };

        const foldersRead = (operation: () => Promise<unknown>) => clientFoldersRead(store, operation);

        it("lets readers that are up to date or behind, and a peer, converge, and readers skip the old id", async () => {
            const old = minisync.create({ rows: ["A"] });
            const link = await sync.share(old);
            const upToDate = await sync.createFromRemote(old.getID());
            await sync.saveRemote(upToDate);
            const behind = await sync.createFromRemote(old.getID());
            await sync.saveRemote(behind);
            const peer = await peerSync.createFromUrl(link);
            const peerLink = await peerSync.share(peer);
            // the old id knows the peer: the full snapshot of the rejoin carries it over
            follow(old, { url: peerLink, latestUpdate: null, label: "Peer" });
            // the old id saves more parts, which the up-to-date reader and the peer read, and the one behind doesn't
            for (const row of ["B", "C"]) {
                old.get("/rows").push(row);
                await sync.saveRemote(old, { partSizeLimit: 1 });
            }
            await sync.mergeFromRemoteClients(upToDate);
            await peerSync.mergeFromRemotePeers(peer);
            // edits that the old id never sees
            behind.set("/behind", 1);
            await sync.saveRemote(behind);
            peer.set("/peer", 1);
            await peerSync.saveRemote(peer);

            const next = await rejoin(old);
            assert.notEqual(next.getClientID(), old.getClientID());
            next.get("/rows").push("D");
            await sync.saveRemote(next);

            // the up-to-date reader has all of the old id, and doesn't read it
            const oldFolder = "client-" + old.getClientID();
            assert.ok(!(await foldersRead(() => sync.mergeFromRemoteClients(upToDate))).some((f) => f.includes(oldFolder)));
            // the new id merges the others, then they merge the new id
            await sync.mergeFromRemoteClients(next);
            await sync.mergeFromRemotePeers(next);
            await sync.saveRemote(next);
            await sync.mergeFromRemoteClients(behind);
            await peerSync.mergeFromRemotePeers(peer);
            const expected = { rows: ["A", "B", "C", "D"], behind: 1, peer: 1 };
            assert.deepEqual(next.getData(), expected);
            assert.deepEqual(behind.getData(), expected);
            assert.deepEqual(peer.getData(), expected);

            // the new id goes on, and once they merged its snapshot no reader reads the old id
            next.get("/rows").push("E");
            await sync.saveRemote(next);
            for (const reader of [upToDate, behind]) {
                const read = await foldersRead(() => sync.mergeFromRemoteClients(reader));
                assert.ok(read.some((f) => f.includes("client-" + next.getClientID())));
                assert.ok(!read.some((f) => f.includes(oldFolder)));
                assert.deepEqual(reader.get("/rows").getData(), ["A", "B", "C", "D", "E"]);
            }
            // and the peer follows the new id
            await peerSync.mergeFromRemotePeers(peer);
            assert.deepEqual(peer.get("/rows").getData(), ["A", "B", "C", "D", "E"]);
        });

        it("restores from the new chain only", async () => {
            const old = minisync.create({ rows: ["A"] });
            await sync.saveRemote(old);
            for (const row of ["B", "C"]) {
                old.get("/rows").push(row);
                await sync.saveRemote(old, { partSizeLimit: 1 });
            }
            const next = await rejoin(old);
            const restored = { document: null as Document|null };
            const read = await foldersRead(async () => { restored.document = await sync.createFromRemote(old.getID()); });
            assert.deepEqual(restored.document!.getData(), { rows: ["A", "B", "C"] });
            assert.ok(read.length > 0);
            assert.ok(read.every((f) => f.includes("client-" + next.getClientID())));
        });
    });

    describe("conditional writes of the master index", () => {

        let pausing: PausingStore;
        const peerP = { url: "test://peerP/master-index.json", latestUpdate: null, label: "P" };
        const peerQ = { url: "test://peerQ/master-index.json", latestUpdate: null, label: "Q" };

        beforeEach(() => {
            pausing = new PausingStore();
            sync = new RemoteSync(pausing);
        });

        async function masterIndex(document: Document) {
            return (await sync.getMasterIndex(document.getID()))!;
        }

        it("lists both clients when two new clients save at once (cases 1 and 4)", async () => {
            const { deviceA, deviceB } = await twoDevices();
            const paused = pausing.pauseAfterReading("master-index.json");
            const saveA = sync.saveRemote(deviceA);
            await paused.reached;
            await new RemoteSync(pausing).saveRemote(deviceB);
            paused.resume();
            await saveA;
            const index = await masterIndex(deviceA);
            assert.deepEqual(Object.keys(index.clients).sort(),
                [deviceA.getClientID(), deviceB.getClientID()].sort());
            // A committed last
            assert.equal(index.latestUpdate!.clientID, deviceA.getClientID());
        });

        it("lists a new client when a listed one saves at the same time (case 2)", async () => {
            const { deviceA, deviceB } = await twoDevices();
            await sync.saveRemote(deviceA);
            deviceA.get("/foo").push("B");
            const paused = pausing.pauseAfterReading("master-index.json");
            const saveA = sync.saveRemote(deviceA);
            await paused.reached;
            await new RemoteSync(pausing).saveRemote(deviceB);
            paused.resume();
            await saveA;
            assert.ok((await masterIndex(deviceA)).clients[deviceB.getClientID()], "B is listed");
        });

        it("keeps the newer entry of a client that saved at the same time (case 3)", async () => {
            const { deviceA, deviceB } = await twoDevices();
            const syncB = new RemoteSync(pausing);
            await sync.saveRemote(deviceA);
            await syncB.saveRemote(deviceB);
            deviceA.get("/foo").push("B");
            deviceB.get("/foo").push("C");
            const paused = pausing.pauseAfterReading("master-index.json");
            const saveA = sync.saveRemote(deviceA);
            await paused.reached;
            await syncB.saveRemote(deviceB);
            paused.resume();
            await saveA;
            assert.equal((await masterIndex(deviceA)).clients[deviceB.getClientID()].lastReceived, deviceB.getDocVersion());
        });

        it("keeps a peer that a later save doesn't know, and that save's document gets it (case 5)", async () => {
            const { deviceA, deviceB } = await twoDevices();
            follow(deviceA, peerP);
            await sync.saveRemote(deviceA);
            await sync.saveRemote(deviceB);
            assert.deepEqual((await masterIndex(deviceA)).peers.map((p) => p.url), [peerP.url]);
            assert.deepEqual(deviceB.getPeers().map((p) => p.url), [peerP.url]);
        });

        it("keeps both peers when two devices add different ones at the same time (case 6)", async () => {
            const { deviceA, deviceB } = await twoDevices();
            follow(deviceA, peerP);
            follow(deviceB, peerQ);
            const paused = pausing.pauseAfterReading("master-index.json");
            const saveA = sync.saveRemote(deviceA);
            await paused.reached;
            await new RemoteSync(pausing).saveRemote(deviceB);
            paused.resume();
            await saveA;
            assert.deepEqual((await masterIndex(deviceA)).peers.map((p) => p.url).sort(), [peerP.url, peerQ.url].sort());
        });

        describe("two writers under the same client id (case 8)", () => {

            /** the original document, and the same client restored on a second device */
            async function sameClientTwice() {
                const original = minisync.create({foo: ["A"]});
                await sync.saveRemote(original);
                const syncY = new RemoteSync(pausing);
                const copy = await syncY.createFromRemote(original.getID(), original.getClientID());
                return { original, copy, syncY };
            }

            it("fails when the other writer saved in between, before writing anything", async () => {
                const { original, copy, syncY } = await sameClientTwice();
                copy.get("/foo").push("Y");
                await syncY.saveRemote(copy);
                const before = structuredClone(pausing.files);
                original.get("/foo").push("X");
                await assert.rejects(sync.saveRemote(original), ConflictError);
                assert.deepEqual(pausing.files, before, "nothing written");
            });

            it("fails when the other writer saves at the same time, before writing the master index", async () => {
                const { original, copy, syncY } = await sameClientTwice();
                original.get("/foo").push("X");
                copy.get("/foo").push("Y");
                const paused = pausing.pauseAfterReading("client-index.json");
                const saveX = sync.saveRemote(original);
                await paused.reached;
                await syncY.saveRemote(copy);
                const masterBefore = await masterIndex(original);
                const masterWrites = pausing.writesOf("master-index.json");
                paused.resume();
                await assert.rejects(saveX, ConflictError);
                assert.equal(pausing.writesOf("master-index.json"), masterWrites, "no master index write");
                assert.deepEqual(await masterIndex(original), masterBefore);
            });

            it("doesn't fail after the reply of a client index write was lost", async () => {
                const { original } = await sameClientTwice();
                original.get("/foo").push("B");
                pausing.loseReplyOf("client-index.json");
                await assert.rejects(sync.saveRemote(original), (e) => !(e instanceof ConflictError));
                original.get("/foo").push("C");
                await sync.saveRemote(original);
                const restored = await sync.createFromRemote(original.getID());
                assert.deepEqual(restored.getData(), {foo: ["A", "B", "C"]});
            });

            it("doesn't fail when its client's files were deleted, and saves them again", async () => {
                const { original } = await sameClientTwice();
                const folder = pausing.files.documents as MemoryFolder;
                delete (folder["document-" + original.getID()] as MemoryFolder)["client-" + original.getClientID()];
                original.get("/foo").push("B");
                await sync.saveRemote(original);
                const restored = await sync.createFromRemote(original.getID());
                assert.deepEqual(restored.getData(), {foo: ["A", "B"]});
            });

            it("doesn't fail when two RemoteSyncs save the same document in turns", async () => {
                const { original } = await sameClientTwice();
                const other = new RemoteSync(pausing);
                for (const value of ["B", "C", "D"]) {
                    original.get("/foo").push(value);
                    await (value === "C" ? other : sync).saveRemote(original);
                }
                const restored = await sync.createFromRemote(original.getID());
                assert.deepEqual(restored.getData(), {foo: ["A", "B", "C", "D"]});
            });

            it("doesn't fail for a single writer that saves many times", async () => {
                const { original } = await sameClientTwice();
                for (const value of ["B", "C", "D"]) {
                    original.get("/foo").push(value);
                    await sync.saveRemote(original);
                }
                const restored = await sync.createFromRemote(original.getID());
                assert.deepEqual(restored.getData(), {foo: ["A", "B", "C", "D"]});
            });

        });

        it("rejects after 3 conflicts, and the next save lists the client", async () => {
            const { deviceA } = await twoDevices();
            pausing.conflictsFor("master-index.json", 3);
            await assert.rejects(sync.saveRemote(deviceA), ConflictError);
            assert.equal(pausing.writesOf("master-index.json"), 0);
            deviceA.get("/foo").push("B");
            await sync.saveRemote(deviceA);
            assert.ok((await masterIndex(deviceA)).clients[deviceA.getClientID()], "listed");
        });

        it("retries after fewer than 3 conflicts", async () => {
            const { deviceA } = await twoDevices();
            pausing.conflictsFor("master-index.json", 2);
            await sync.saveRemote(deviceA);
            assert.ok((await masterIndex(deviceA)).clients[deviceA.getClientID()], "listed");
        });

        it("reports progress that never goes down and ends at 1, also with retries and without changes", async () => {
            const { deviceA } = await twoDevices();
            const progressOf = async () => {
                const progress: number[] = [];
                await sync.saveRemote(deviceA, { onProgress: (p) => progress.push(p) });
                assert.deepEqual(progress, [...progress].sort((a, b) => a - b), "never goes down");
                assert.equal(progress.at(-1), 1, "ends at 1");
                return progress;
            };
            await progressOf();
            deviceA.get("/foo").push("B");
            pausing.conflictsFor("master-index.json", 2);
            assert.ok((await progressOf()).includes(0.8), "reports reading the master index");
            // nothing new to write
            await progressOf();
        });

        it("writes unconditionally to a store without revisions, with the merged peers", async () => {
            const plain = new PausingStore({}, { revisions: false, enforce: false });
            sync = new RemoteSync(plain);
            const { deviceA, deviceB } = await twoDevices();
            follow(deviceA, peerP);
            await sync.saveRemote(deviceA);
            await sync.saveRemote(deviceB);
            deviceB.get("/foo").push("B");
            await sync.saveRemote(deviceB);
            const index = await masterIndex(deviceA);
            assert.deepEqual(Object.keys(index.clients).sort(), [deviceA.getClientID(), deviceB.getClientID()].sort());
            assert.deepEqual(index.peers.map((p) => p.url), [peerP.url]);
        });

        it("doesn't write a file that exists without a revision as if it were missing", async () => {
            // returns no revisions, but enforces ifRevision: null
            const strict = new PausingStore({}, { revisions: false, enforce: true });
            sync = new RemoteSync(strict);
            const { deviceA } = await twoDevices();
            await sync.saveRemote(deviceA);
            deviceA.get("/foo").push("B");
            await sync.saveRemote(deviceA);
            // and after a restart
            deviceA.get("/foo").push("C");
            await new RemoteSync(strict).saveRemote(deviceA);
            const restored = await sync.createFromRemote(deviceA.getID());
            assert.deepEqual(restored.getData(), {foo: ["A", "B", "C"]});
        });

    });

    describe("names of clients and peers", () => {

        let alice: RemoteSync;
        let bob: RemoteSync;
        let bobStore: MemoryStore;

        beforeEach(() => {
            alice = new RemoteSync(new MemoryStore());
            bobStore = new MemoryStore();
            bob = new RemoteSync(bobStore);
        });

        const labelOf = async (sync: RemoteSync, document: Document) => (await sync.getMasterIndex(document.getID()))!.label;

        /** Alice shares a document with Bob, who saved it */
        async function shared(label = "Alice") {
            const { deviceA: aliceDoc } = await twoDevices();
            const aliceUrl = await alice.share(aliceDoc, { label });
            const bobDoc = await bob.createFromUrl(aliceUrl);
            await bob.saveRemote(bobDoc);
            return { aliceDoc, bobDoc, aliceUrl };
        }

        it("keeps the user's label, '' at first, until a save with another one", async () => {
            const { deviceA, deviceB } = await twoDevices();
            await alice.saveRemote(deviceA);
            assert.equal(await labelOf(alice, deviceA), "");
            deviceA.get("/foo").push("B");
            await alice.saveRemote(deviceA, { label: "Alice" });
            assert.equal(await labelOf(alice, deviceA), "Alice");
            // a save without it, from another device
            await alice.saveRemote(deviceB);
            assert.equal(await labelOf(alice, deviceA), "Alice");
            deviceA.get("/foo").push("C");
            await alice.saveRemote(deviceA, { label: "Alice S." });
            assert.equal(await labelOf(alice, deviceA), "Alice S.");
        });

        it("saves new names without new changes, without making the client the latest", async () => {
            const { deviceA, deviceB } = await twoDevices();
            await alice.saveRemote(deviceA, { clientName: "Laptop" });
            // a second part
            deviceA.get("/foo").push("B");
            await alice.saveRemote(deviceA, { partSizeLimit: 1 });
            await alice.saveRemote(deviceB);
            // a full part: a save without changes starts no part for it
            const putFile = mock.method(alice.store, "putFile");
            try {
                await alice.saveRemote(deviceA, { clientName: "Laptop 2", label: "Alice", partSizeLimit: 1 });
                // only the master index
                assert.deepEqual(putFile.mock.calls.map((call) => call.arguments[0].fileName), ["master-index.json"]);
            } finally {
                putFile.mock.restore();
            }
            const index = (await alice.getMasterIndex(deviceA.getID()))!;
            assert.equal(index.label, "Alice");
            assert.equal(index.clients[deviceA.getClientID()].label, "Laptop 2");
            assert.equal(index.latestUpdate!.clientID, deviceB.getClientID());
            assert.equal((await alice.getClientIndex(deviceA.getID(), deviceA.getClientID()))!.parts.length, 2);
            // and the client still saves (keeping its name) and restores
            deviceA.get("/foo").push("C");
            await alice.saveRemote(deviceA);
            assert.equal((await alice.getMasterIndex(deviceA.getID()))!.clients[deviceA.getClientID()].label, "Laptop 2");
            const restored = await alice.createFromRemote(deviceA.getID());
            assert.deepEqual(restored.getData(), { foo: ["A", "B", "C"] });
        });

        it("writes nothing when a save without changes repeats the stored names", async () => {
            const { deviceA, deviceB } = await twoDevices();
            await alice.saveRemote(deviceA, { clientName: "Laptop", label: "Alice" });
            // a second part
            deviceA.get("/foo").push("B");
            await alice.saveRemote(deviceA, { partSizeLimit: 1 });
            // the label as another device stored it
            await alice.saveRemote(deviceB, { label: "Alice S." });
            const putFile = mock.method(alice.store, "putFile");
            try {
                await alice.saveRemote(deviceA, { clientName: "Laptop", label: "Alice S." });
                assert.equal(putFile.mock.callCount(), 0);
            } finally {
                putFile.mock.restore();
            }
        });

        it("gives a peer created from a url the user's label", async () => {
            const { bobDoc } = await shared("Alice");
            assert.deepEqual(bobDoc.getPeers().map((p) => p.label), ["Alice"]);
        });

        it("refreshes a peer's label when merging from peers, also without new content", async () => {
            const { aliceDoc, bobDoc, aliceUrl } = await shared("Alice");
            // Bob's other device, which has the old label
            const bobDoc2 = await bob.createFromRemote(bobDoc.getID());
            aliceDoc.get("/foo").push("B");
            await alice.saveRemote(aliceDoc, { label: "Alice S." });
            // Bob already has Alice's content
            bobDoc.applyChanges(aliceDoc.getChangesForClient(bobDoc.getClientID()));
            await bob.mergeFromRemotePeers(bobDoc);
            assert.deepEqual((await bob.getMasterIndex(bobDoc.getID()))!.peers.map((p) => p.label), ["Alice S."]);
            // the other device lists it without merging from peers
            assert.deepEqual(await bob.listPeers(bobDoc2), [{ url: aliceUrl, label: "Alice S." }]);
            // and saving with its document's older copy doesn't write the old label back
            assert.deepEqual(bobDoc2.getPeers().map((p) => p.label), ["Alice"]);
            bobDoc2.get("/foo").push("D");
            await bob.saveRemote(bobDoc2);
            assert.deepEqual((await bob.getMasterIndex(bobDoc.getID()))!.peers.map((p) => p.label), ["Alice S."]);
            assert.deepEqual(bobDoc2.getPeers().map((p) => p.label), ["Alice S."]);
        });

        it("writes nothing when merging from peers whose labels didn't change", async () => {
            const { bobDoc } = await shared("Alice");
            const putFile = mock.method(bobStore, "putFile");
            try {
                await bob.mergeFromRemotePeers(bobDoc);
                assert.equal(putFile.mock.callCount(), 0);
            } finally {
                putFile.mock.restore();
            }
        });

        it("lists the clients with their names, and which one is ours", async () => {
            const { deviceA, deviceB } = await twoDevices();
            assert.deepEqual(await alice.listClients(deviceA), []);
            await alice.saveRemote(deviceA, { clientName: "Laptop" });
            await alice.saveRemote(deviceB, { clientName: "Phone" });
            deviceB.get("/foo").push("B");
            await alice.saveRemote(deviceB, { clientName: "Tablet" });
            const byID = (a: { clientID: string }, b: { clientID: string }) => a.clientID < b.clientID ? -1 : 1;
            assert.deepEqual((await alice.listClients(deviceA)).map(({ clientID, label, ours }) => ({ clientID, label, ours })).sort(byID), [
                { clientID: deviceA.getClientID(), label: "Laptop", ours: true },
                { clientID: deviceB.getClientID(), label: "Tablet", ours: false },
            ].sort(byID));
            assert.deepEqual((await alice.listClients(deviceB)).filter((c) => c.ours).map((c) => c.clientID),
                [deviceB.getClientID()]);
        });

        it("lists the saved peers with their labels", async () => {
            const { deviceA } = await twoDevices();
            follow(deviceA, { url: "test://peer1/master-index.json", latestUpdate: null, label: "Bob" });
            // not saved yet
            assert.deepEqual(await alice.listPeers(deviceA), []);
            await alice.saveRemote(deviceA);
            follow(deviceA, { url: "test://peer2/master-index.json", latestUpdate: null, label: "Carol" });
            assert.deepEqual(await alice.listPeers(deviceA), [{ url: "test://peer1/master-index.json", label: "Bob" }]);
        });
    });

    describe("the app's metadata", () => {

        let alice: RemoteSync;

        beforeEach(() => {
            alice = new RemoteSync(new MemoryStore());
        });

        const metadataOf = async (id: string) => (await alice.getMasterIndex(id))?.metadata;

        it("keeps what a save gave, until a save with another one", async () => {
            const { deviceA, deviceB } = await twoDevices();
            await alice.saveRemote(deviceA);
            assert.equal(await metadataOf(deviceA.getID()), undefined);
            deviceA.get("/foo").push("B");
            await alice.saveRemote(deviceA, { metadata: { type: "notebook", title: "Recipes" } });
            assert.deepEqual(await metadataOf(deviceA.getID()), { type: "notebook", title: "Recipes" });
            // a save without changes and without it keeps it too
            await alice.saveRemote(deviceA);
            assert.deepEqual(await metadataOf(deviceA.getID()), { type: "notebook", title: "Recipes" });
            // a save without it, from another device, keeps it
            await alice.saveRemote(deviceB);
            assert.deepEqual(await metadataOf(deviceA.getID()), { type: "notebook", title: "Recipes" });
            // the last save with it wins, and replaces the whole object: a key left out is gone
            deviceA.get("/foo").push("C");
            await alice.saveRemote(deviceA, { metadata: { title: "Desserts" } });
            assert.deepEqual(await metadataOf(deviceA.getID()), { title: "Desserts" });
        });

        it("follows a rename on two devices", async () => {
            const deviceA = minisync.create({ title: "Recipes" });
            const deviceB = minisync.create(deviceA.getChanges());
            const metadataOfDoc = (doc: Document) => ({ type: "notebook", title: doc.get("/title") });
            await alice.saveRemote(deviceA, { metadata: metadataOfDoc(deviceA) });
            await alice.saveRemote(deviceB, { metadata: metadataOfDoc(deviceB) });
            // device A renames the notebook, and saves with the new title
            deviceA.set("/title", "Desserts");
            await alice.saveRemote(deviceA, { metadata: metadataOfDoc(deviceA) });
            // device B syncs the rename, and saves with the title it then has
            await alice.mergeFromRemoteClients(deviceB);
            assert.equal(deviceB.get("/title"), "Desserts");
            await alice.saveRemote(deviceB, { metadata: metadataOfDoc(deviceB) });
            assert.deepEqual(await metadataOf(deviceA.getID()), { type: "notebook", title: "Desserts" });
        });

        it("reads it for a private document, and gives nothing for a missing one", async () => {
            const doc = minisync.create({ title: "Recipes" });
            // a missing document has no master index, so no metadata
            assert.equal(await alice.getMasterIndex(doc.getID()), null);
            assert.equal(await metadataOf(doc.getID()), undefined);
            // a private document (never shared): the metadata is in its master index, without opening it
            await alice.saveRemote(doc, { metadata: { type: "notebook", title: "Recipes" } });
            assert.equal(await alice.getSharedLink(doc.getID()), null);
            assert.deepEqual(await metadataOf(doc.getID()), { type: "notebook", title: "Recipes" });
            // sharing saves it too
            await alice.share(doc, { metadata: { type: "notebook", title: "Desserts" } });
            assert.deepEqual(await metadataOf(doc.getID()), { type: "notebook", title: "Desserts" });
        });

    });

    describe("updated in the master index", () => {

        it("writes the time of each save into the client's entry", async () => {
            store = new MemoryStore();
            sync = new RemoteSync(store);
            const { deviceA } = await twoDevices();
            await sync.saveRemote(deviceA);
            const clientIndex = (await sync.getClientIndex(deviceA.getID(), deviceA.getClientID()))!;
            const entry = (await sync.getMasterIndex(deviceA.getID()))!.clients[deviceA.getClientID()];
            assert.match(entry.updated, ISO);
            assert.equal(clientIndex.updated, new Date(clientIndex.updated).toISOString());
            assert.equal(entry.updated, clientIndex.updated);
        });

    });

    it("syncs a user's devices without sharing the document", async () => {
        store = new MemoryStore();
        const calls = ["shareFolder", "isValidLink", "getLinkedFile"] as const;
        const mocks = calls.map((name) => mock.method(store, name));
        sync = new RemoteSync(store);
        const { deviceA, deviceB } = await twoDevices();
        await sync.saveRemote(deviceA);
        deviceA.get("/foo").push("B");
        await sync.saveRemote(deviceA, { partSizeLimit: 1 });
        await sync.mergeFromRemoteClients(deviceB);
        assert.deepEqual(deviceB.get("/foo").getData(), ["A", "B"]);
        deviceB.get("/foo").push("C");
        await sync.saveRemote(deviceB);
        await sync.mergeFromRemoteClients(deviceA);
        assert.deepEqual(deviceA.get("/foo").getData(), ["A", "B", "C"]);
        assert.equal(await sync.getSharedLink(deviceA.getID()), null);
        for (const { mock } of mocks) assert.equal(mock.callCount(), 0);
    });

    describe("merging a client with several parts", () => {

        let writer: Document;
        let reader: Document;

        const folder = () => ["documents", "document-" + writer.getID(), "client-" + writer.getClientID()];
        const rows = () => reader.get("/rows").getData();
        /** the reader has the writer's first part ("A"), and not the second ("B") and third ("C") */
        beforeEach(async () => {
            store = new MemoryStore();
            sync = new RemoteSync(store);
            writer = minisync.create({ rows: ["A"] });
            await sync.saveRemote(writer);
            reader = await sync.createFromRemote(writer.getID());
            for (const row of ["B", "C"]) {
                writer.get("/rows").push(row);
                await sync.saveRemote(writer, { partSizeLimit: 1 });
            }
        });

        it("skips a client with a missing part file, instead of applying the parts after the gap", async () => {
            const part = (await store.getFile({ path: folder(), fileName: "part-00000001.json" }))!;
            await store.deleteFile(part);
            await sync.mergeFromRemoteClients(reader);
            assert.deepEqual(rows(), ["A"]);
            // once the part is there again, nothing is missing
            await store.putFile(part);
            await sync.mergeFromRemoteClients(reader);
            assert.deepEqual(rows(), ["A", "B", "C"]);
        });

        it("skips a peer with a missing part file too, and doesn't join them", async () => {
            const link = await sync.share(writer);
            const readerSync = new RemoteSync(new MemoryStore());
            follow(reader, { url: link, label: "Writer", latestUpdate: null });
            await readerSync.saveRemote(reader);
            const part = (await store.getFile({ path: folder(), fileName: "part-00000001.json" }))!;
            await store.deleteFile(part);
            await readerSync.mergeFromRemotePeers(reader);
            assert.deepEqual(rows(), ["A"]);
            await assert.rejects(readerSync.createFromUrl(link), /missing/);
            await store.putFile(part);
            await readerSync.mergeFromRemotePeers(reader);
            assert.deepEqual(rows(), ["A", "B", "C"]);
            assert.deepEqual((await readerSync.createFromUrl(link)).getData(), { rows: ["A", "B", "C"] });
        });

    });

    it("skips a client with an unreadable client index when merging, and merges the others", async () => {
        store = new MemoryStore();
        sync = new RemoteSync(store);
        const reader = minisync.create({ a: 1 });
        await sync.saveRemote(reader);
        const [broken, other] = [await sync.createFromRemote(reader.getID()), await sync.createFromRemote(reader.getID())];
        broken.set("/a", 2);
        await sync.saveRemote(broken);
        other.set("/b", 1);
        await sync.saveRemote(other);
        const handle = { path: ["documents", "document-" + broken.getID(), "client-" + broken.getClientID()], fileName: "client-index.json" };
        const { contents } = (await store.getFile(handle))!;
        await store.putFile({ ...handle, contents: "not json" });
        await sync.mergeFromRemoteClients(reader);
        assert.deepEqual(reader.getData(), { a: 1, b: 1 });
        // it isn't marked as received: a later merge gets it
        await store.putFile({ ...handle, contents });
        await sync.mergeFromRemoteClients(reader);
        assert.deepEqual(reader.getData(), { a: 2, b: 1 });
    });

    describe("files in another format version", () => {

        const folder = (document: Document, client?: Document) =>
            ["documents", "document-" + document.getID(), ...(client ? ["client-" + client.getClientID()] : [])];
        const read = async (path: string[], fileName: string) =>
            (await store.getFile({ path, fileName }))!.contents;
        /** give a stored file another format version (undefined for none) */
        const setVersion = async (path: string[], fileName: string, version: number|undefined) => {
            const json = JSON.parse(await read(path, fileName));
            json._minisync.version = version;
            await store.putFile({ path, fileName, contents: JSON.stringify(json) });
        };
        const incompatible = (found: number|undefined) => (error: unknown) => {
            assert.ok(error instanceof minisync.IncompatibleVersionError, String(error));
            assert.equal(error.name, "IncompatibleVersionError");
            assert.equal(error.found, found);
            assert.equal(error.supported, 2);
            return true;
        };

        let document: Document;

        beforeEach(async () => {
            store = new MemoryStore();
            sync = new RemoteSync(store);
            document = minisync.create({ base: true });
            await sync.saveRemote(document);
        });

        it("writes the same version in every file", async () => {
            for (const [path, fileName] of [
                [folder(document), "master-index.json"],
                [folder(document, document), "client-index.json"],
                [folder(document, document), "part-00000000.json"],
            ] as const) {
                assert.equal(JSON.parse(await read(path, fileName))._minisync.version, 2, fileName);
            }
        });

        for (const version of [1, 3, undefined]) {
            it(`refuses to restore from a file in version ${version}`, async () => {
                const url = await sync.share(document);
                for (const [path, fileName] of [
                    [folder(document), "master-index.json"],
                    [folder(document, document), "client-index.json"],
                    [folder(document, document), "part-00000000.json"],
                ] as const) {
                    await setVersion(path, fileName, version);
                    await assert.rejects(sync.createFromRemote(document.getID()), incompatible(version), fileName);
                    await assert.rejects(sync.createFromUrl(url), incompatible(version), fileName);
                    await setVersion(path, fileName, 2);
                }
                await sync.createFromRemote(document.getID());
            });
        }

        it("still says so when a file is of another type", async () => {
            const path = folder(document);
            await store.putFile({
                path, fileName: "master-index.json", contents: await read(folder(document, document), "client-index.json")
            });
            await assert.rejects(sync.getMasterIndex(document.getID()), /not a master index file/);
        });

        it("a save writes nothing over a newer client index", async () => {
            await setVersion(folder(document, document), "client-index.json", 3);
            const before = structuredClone(store.files);
            document.set("/edit", 1);
            // a new document object, as after a restart (this one would see another writer)
            const restarted = minisync.restore(document.getChanges());
            await assert.rejects(sync.saveRemote(restarted), incompatible(3));
            assert.deepEqual(store.files, before);
        });

        it("a save leaves a newer master index as it is, and is completed once that can be read", async () => {
            await setVersion(folder(document), "master-index.json", 3);
            const before = await read(folder(document), "master-index.json");
            document.set("/edit", 1);
            await assert.rejects(sync.saveRemote(document), incompatible(3));
            await assert.rejects(sync.saveRemote(document), incompatible(3));
            assert.equal(await read(folder(document), "master-index.json"), before);
            assert.equal(document.get("/edit"), 1);

            await setVersion(folder(document), "master-index.json", 2);
            await sync.saveRemote(document);
            const masterIndex = (await sync.getMasterIndex(document.getID()))!;
            assert.equal(masterIndex.latestUpdate!.version, document.getDocVersion());
            assert.deepEqual((await sync.createFromRemote(document.getID())).getData(), { base: true, edit: 1 });
        });

        for (const position of [0, 1, 2]) {
            it(`a merge skips only the client with an unreadable part (client ${position + 1} of 3)`, async () => {
                const others: Document[] = [];
                for (let i = 0; i < 3; i++) others.push(await sync.createFromRemote(document.getID()));
                for (const [i, other] of others.entries()) {
                    // two parts, of which only the second one will be in another version
                    other.set("/first" + i, true);
                    await sync.saveRemote(other);
                    other.set("/second" + i, true);
                    await sync.saveRemote(other, { partSizeLimit: 1 });
                }
                await setVersion(folder(document, others[position]), "part-00000001.json", 3);
                await sync.mergeFromRemoteClients(document);
                const expected: Record<string, boolean> = { base: true };
                for (const i of [0, 1, 2]) if (i !== position) expected["first" + i] = expected["second" + i] = true;
                assert.deepEqual(document.getData(), expected);

                // nothing was marked as received, so it is merged once it can be read
                await setVersion(folder(document, others[position]), "part-00000001.json", 2);
                await sync.mergeFromRemoteClients(document);
                assert.deepEqual(document.getData(),
                    { ...expected, ["first" + position]: true, ["second" + position]: true });
            });
        }

        it("a merge skips only the peer with unreadable files", async () => {
            const url = await sync.share(document);
            for (const fileName of ["master-index.json", "client-index.json", "part-00000000.json"]) {
                const mine = await sync.createFromUrl(url);
                const peers: { store: MemoryStore, document: Document }[] = [];
                for (const name of ["bob", "carol"]) {
                    const theirStore = new MemoryStore();
                    const theirs = await new RemoteSync(theirStore).createFromUrl(url);
                    theirs.set("/" + name, true);
                    const link = await new RemoteSync(theirStore).share(theirs);
                    follow(mine, { url: link, label: name, latestUpdate: null });
                    peers.push({ store: theirStore, document: theirs });
                }
                const myStore = new MemoryStore();
                const mySync = new RemoteSync(myStore);
                await mySync.saveRemote(mine);
                const [bob] = peers;
                const path = folder(bob.document, fileName === "master-index.json" ? undefined : bob.document);
                const json = JSON.parse((await bob.store.getFile({ path, fileName }))!.contents);
                json._minisync.version = 3;
                await bob.store.putFile({ path, fileName, contents: JSON.stringify(json) });

                await mySync.mergeFromRemotePeers(mine);
                assert.deepEqual(mine.getData(), { base: true, carol: true }, fileName);
            }
        });
    });

    it("skips a peer whose index is another type of file, without its contents in the error", async () => {
        const theirStore = new MemoryStore();
        const theirs = minisync.create({ foo: "s3cret" });
        const url = await new RemoteSync(theirStore).share(theirs);
        store = new MemoryStore();
        sync = new RemoteSync(store);
        const mine = await sync.createFromUrl(url);
        await sync.saveRemote(mine);
        theirs.set("/bar", 1);
        await new RemoteSync(theirStore).saveRemote(theirs);

        const path = ["documents", "document-" + theirs.getID()];
        const clientPath = [...path, "client-" + theirs.getClientID()];
        const part = (await theirStore.getFile({ path: clientPath, fileName: "part-00000000.json" }))!.contents;
        const log = new LogKeeper();
        try {
            for (const [handle, message] of [
                [{ path: clientPath, fileName: "client-index.json" }, /not a client index file$/],
                [{ path, fileName: "master-index.json" }, /not a master index file$/],
            ] as const) {
                await theirStore.putFile({ ...handle, contents: part });
                await sync.mergeFromRemotePeers(mine);
                const error = String(log.last("remote: skipped").error);
                assert.match(error, message);
                assert.ok(!error.includes("s3cret"));
            }
        } finally {
            log.stop();
        }
        assert.deepEqual(mine.getData(), { foo: "s3cret" });
    });

    describe("sharing", () => {

        let pausing: PausingStore;
        let alice: RemoteSync;
        let bob: RemoteSync;
        /** Alice's two devices */
        let a: Document;
        let a2: Document;

        const pathOf = (document: Document, client?: Document) =>
            ["documents", "document-" + document.getID(), ...(client ? ["client-" + client.getClientID()] : [])];
        const refused = (link: string, attempts = 1) => (error: unknown) => {
            assert.ok(error instanceof AccessRequiredError, String(error));
            assert.equal(error.link, link);
            assert.equal(error.attempts.length, attempts);
            assert.ok(!String(error).includes(link), "the link gives access, and isn't in the message");
            return true;
        };
        const peerErrors = async (document: Document) => {
            const errors: [string, unknown][] = [];
            await bob.mergeFromRemotePeers(document, { onPeerError: (link, error) => errors.push([link, error]) });
            return errors;
        };

        beforeEach(async () => {
            pausing = new PausingStore();
            alice = new RemoteSync(pausing);
            bob = new RemoteSync(new MemoryStore());
            ({ deviceA: a, deviceB: a2 } = await twoDevices());
        });

        it("a document is private until it is shared, and its link stays the same", async () => {
            assert.equal(await alice.getSharedLink(a.getID()), null, "never saved");
            await alice.saveRemote(a);
            assert.equal(await alice.getSharedLink(a.getID()), null);
            const link = await alice.share(a);
            assert.equal(await alice.getSharedLink(a.getID()), link);
            const writes = pausing.writesOf("master-index.json");
            assert.equal(await alice.share(a), link);
            assert.equal(pausing.writesOf("master-index.json"), writes, "nothing to write");
            assert.deepEqual((await bob.createFromUrl(link)).getData(), { foo: ["A"] });
        });

        it("the index files have no other links", async () => {
            const link = await alice.share(a);
            const files = JSON.stringify(pausing.files);
            assert.equal(files.split("memory:").length, 2);
            assert.ok(files.includes(link));
        });

        it("shares every device's saves, and stays shared after a save, a rename and a retirement", async () => {
            const link = await alice.share(a);
            const b = await bob.createFromUrl(link);
            await bob.saveRemote(b);
            // a device that never shared makes the latest save
            a2.get("/foo").push("B");
            await alice.saveRemote(a2);
            await bob.mergeFromRemotePeers(b);
            assert.deepEqual(b.get("/foo").getData(), ["A", "B"]);
            await alice.saveRemote(a2, { clientName: "Phone", label: "Alice" });
            await alice.mergeFromRemoteClients(a);
            a.get("/foo").push("C");
            await alice.saveRemote(a);
            await alice.retireClient(a, a2.getClientID());
            await alice.deleteRetiredClient(a, a2.getClientID());
            assert.equal(await alice.getSharedLink(a.getID()), link);
            assert.deepEqual(await peerErrors(b), []);
            assert.deepEqual(b.get("/foo").getData(), ["A", "B", "C"]);
            assert.deepEqual((await bob.listPeers(b)).map((peer) => peer.label), ["Alice"]);
        });

        it("saves unsaved edits first, with the options of a save", async () => {
            await alice.saveRemote(a);
            a.get("/foo").push("B");
            const link = await alice.share(a, { label: "Alice", clientName: "Laptop" });
            const b = await bob.createFromUrl(link);
            assert.deepEqual(b.getData(), { foo: ["A", "B"] });
            assert.deepEqual(b.getPeers().map((peer) => [peer.url, peer.label]), [[link, "Alice"]]);
            assert.equal((await alice.listClients(a))[0].label, "Laptop");
        });

        it("writes no part without unsaved edits", async () => {
            await alice.saveRemote(a);
            await alice.share(a);
            assert.equal(pausing.writesOf("part-00000000.json"), 1);
            assert.equal(pausing.writesOf("client-index.json"), 1);
        });

        it("shares nothing if the save fails", async () => {
            const shareFolder = mock.method(pausing, "shareFolder");
            pausing.conflictsFor("master-index.json", 3);
            await assert.rejects(alice.share(a), ConflictError);
            assert.equal(shareFolder.mock.callCount(), 0);
        });

        it("gives the store's error if it can't share, and the document stays private", async () => {
            mock.method(pausing, "shareFolder", async () => { throw new UnsupportedAccessError("not here"); });
            await assert.rejects(alice.share(a), UnsupportedAccessError);
            assert.equal(await alice.getSharedLink(a.getID()), null);
        });

        it("asks the store for access by link, unless given another access", async () => {
            const shareFolder = mock.method(pausing, "shareFolder");
            await alice.share(a);
            const other = { mode: "other" } as unknown as Access;
            await assert.rejects(alice.share(a, { access: other }), UnsupportedAccessError);
            assert.deepEqual(shareFolder.mock.calls.map((call) => call.arguments[1]), [byLink, other]);
        });

        it("gives a working link again after it was turned off outside of minisync", async () => {
            const link = await alice.share(a);
            await pausing.unshareFolder(pathOf(a));
            const again = await alice.share(a);
            assert.notEqual(again, link);
            assert.equal(await alice.getSharedLink(a.getID()), again);
            assert.deepEqual((await bob.createFromUrl(again)).getData(), { foo: ["A"] });
        });

        it("stays shared when another device saves at the same time", async () => {
            await alice.saveRemote(a);
            const paused = pausing.pauseAfterReading("master-index.json");
            const saving = alice.saveRemote(a2);
            await paused.reached;
            const link = await new RemoteSync(pausing).share(a);
            paused.resume();
            await saving;
            assert.equal(await alice.getSharedLink(a.getID()), link);
            assert.equal((await alice.listClients(a)).length, 2);
        });

        describe("unshare", () => {

            it("turns off the link and stops following, and the user's devices still sync", async () => {
                const link = await alice.share(a);
                const b = await bob.createFromUrl(link);
                follow(a, { url: await bob.share(b), label: "Bob", latestUpdate: null });
                await alice.saveRemote(a);

                await alice.unshare(a);

                assert.equal(await alice.getSharedLink(a.getID()), null);
                assert.deepEqual(await alice.listPeers(a), []);
                assert.deepEqual(a.getPeers(), []);
                await assert.rejects(bob.createFromUrl(link), refused(link));
                assert.deepEqual((await peerErrors(b)).map(([url]) => url), [link]);
                b.get("/foo").push("B");
                await bob.saveRemote(b);
                await alice.mergeFromRemotePeers(a);
                assert.deepEqual(a.get("/foo").getData(), ["A"]);

                a.get("/foo").push("C");
                await alice.saveRemote(a);
                await alice.mergeFromRemoteClients(a2);
                assert.deepEqual(a2.get("/foo").getData(), ["A", "C"]);
            });

            it("works for a document that follows others and was never shared, and writes nothing when done", async () => {
                follow(a, { url: "memory://9/folder?share=1", label: "Bob", latestUpdate: null });
                await alice.saveRemote(a);
                await alice.unshare(a);
                assert.deepEqual(await alice.listPeers(a), []);
                const writes = pausing.writesOf("master-index.json");
                await alice.unshare(a);
                assert.equal(pausing.writesOf("master-index.json"), writes);
            });

            it("writes no files for a document that was never saved", async () => {
                follow(a, { url: "memory://9/folder?share=1", label: "Bob", latestUpdate: null });
                await alice.unshare(a);
                assert.deepEqual(a.getPeers(), []);
                assert.deepEqual(pausing.files, {});
            });

            it("is finished by calling it again after it failed halfway", async () => {
                const link = await alice.share(a);
                pausing.conflictsFor("master-index.json", 3);
                await assert.rejects(alice.unshare(a), ConflictError);
                // it looks shared, but is private
                assert.equal(await alice.getSharedLink(a.getID()), link);
                await assert.rejects(bob.createFromUrl(link), refused(link));
                await alice.unshare(a);
                assert.equal(await alice.getSharedLink(a.getID()), null);
            });

            it("stays private when another device saves at the same time", async () => {
                await alice.share(a);
                const paused = pausing.pauseAfterReading("master-index.json");
                const saving = alice.saveRemote(a2);
                await paused.reached;
                await new RemoteSync(pausing).unshare(a);
                paused.resume();
                await saving;
                assert.equal(await alice.getSharedLink(a.getID()), null);
            });

            it("stops following on both devices when they unshare at the same time", async () => {
                for (const document of [a, a2]) {
                    follow(document, { url: "memory://9/folder?share=1", label: "Bob", latestUpdate: null });
                }
                await alice.share(a);
                const paused = pausing.pauseAfterReading("master-index.json");
                const unsharing = alice.unshare(a);
                await paused.reached;
                await new RemoteSync(pausing).unshare(a2);
                paused.resume();
                await unsharing;
                assert.deepEqual([a.getPeers(), a2.getPeers()], [[], []]);
                assert.deepEqual(await alice.listPeers(a), []);
            });

            it("can turn off a link that another device makes meanwhile, and sharing again works", async () => {
                const other = new RemoteSync(pausing);
                await alice.share(a);
                await other.saveRemote(a2);
                const paused = pausing.pauseAfterReading("master-index.json");
                const unsharing = alice.unshare(a);
                await paused.reached;
                await other.unshare(a2);
                follow(a2, { url: "memory://9/folder?share=1", label: "Bob", latestUpdate: null });
                const link = await other.share(a2);
                paused.resume();
                await unsharing;
                // private, while the master index still has the other device's link and peers
                assert.equal(await other.getSharedLink(a.getID()), link);
                assert.equal((await other.listPeers(a)).length, 1);
                assert.deepEqual(a.getPeers(), (await other.getMasterIndex(a.getID()))!.peers);
                await assert.rejects(bob.createFromUrl(link), refused(link));
                const again = await other.share(a2);
                assert.deepEqual((await bob.createFromUrl(again)).getData(), { foo: ["A"] });
            });

            it("sharing again gives a peer every edit made in between, and keeps its own", async () => {
                const b = await bob.createFromUrl(await alice.share(a));
                await bob.saveRemote(b);
                await alice.unshare(a);
                b.set("/bob", true);
                for (const value of ["B", "C", "D"]) {
                    a.get("/foo").push(value);
                    await alice.saveRemote(a, { partSizeLimit: 1 });
                }
                // and from a device that Bob never saw, which saves last
                await alice.mergeFromRemoteClients(a2);
                a2.set("/phone", true);
                await alice.saveRemote(a2);
                const link = await alice.share(a2);
                follow(b, { url: link, label: "Alice", latestUpdate: null });
                await bob.saveRemote(b);
                await bob.mergeFromRemotePeers(b);
                assert.deepEqual(b.getData(), { foo: ["A", "B", "C", "D"], phone: true, bob: true });
            });

        });

        describe("following", () => {

            const urls = (document: Document) => document.getPeers().map((peer) => peer.url);
            const saved = async (sync: RemoteSync, document: Document) =>
                (await sync.listPeers(document)).map((peer) => peer.url);
            /** another user who joined Alice's document, and shares it too */
            const joined = async (aliceLink: string, label: string) => {
                const sync = new RemoteSync(new MemoryStore());
                const document = await sync.createFromUrl(aliceLink);
                return { sync, document, link: await sync.share(document, { label }) };
            };
            const invalid = (link: string, reason: string) => (error: unknown) => {
                assert.ok(error instanceof InvalidPeerError, String(error));
                assert.deepEqual([error.link, error.reason], [link, reason]);
                assert.ok(!String(error).includes(link), "the link gives access, and isn't in the message");
                return true;
            };

            it("addPeer follows someone right away, also on the user's other devices", async () => {
                const { sync, document: b, link } = await joined(await alice.share(a), "Bob");
                await alice.saveRemote(a2);
                b.set("/bob", 1);
                await sync.saveRemote(b);
                const parts = pausing.writesOf("part-00000000.json");
                await alice.addPeer(a, link);
                assert.equal(pausing.writesOf("part-00000000.json"), parts, "it saves only the peer");
                assert.deepEqual(await alice.listPeers(a2), [{ url: link, label: "Bob" }]);
                for (const device of [a, a2]) {
                    await alice.mergeFromRemotePeers(device);
                    assert.equal(device.get("/bob"), 1);
                }
                // the other device's document gets the peer at its next save
                await alice.saveRemote(a2);
                assert.deepEqual([urls(a), urls(a2)], [[link], [link]]);
            });

            it("addPeer again gives one peer, and works again after unshare", async () => {
                const { link } = await joined(await alice.share(a), "Bob");
                await alice.addPeer(a, link);
                await alice.addPeer(a, link);
                assert.deepEqual(await saved(alice, a), [link]);
                await alice.unshare(a);
                assert.deepEqual(await saved(alice, a), []);
                await alice.addPeer(a, link);
                assert.deepEqual([await saved(alice, a), urls(a)], [[link], [link]]);
            });

            it("addPeer on two devices at the same time keeps both peers", async () => {
                const aliceLink = await alice.share(a);
                await alice.saveRemote(a2);
                const b = await joined(aliceLink, "Bob");
                const c = await joined(aliceLink, "Carol");
                const paused = pausing.pauseAfterReading("master-index.json");
                const adding = alice.addPeer(a, b.link);
                await paused.reached;
                await new RemoteSync(pausing).addPeer(a2, c.link);
                paused.resume();
                await adding;
                assert.deepEqual((await saved(alice, a)).sort(), [b.link, c.link].sort());
                assert.deepEqual(urls(a).sort(), [b.link, c.link].sort());
            });

            it("addPeer for a document that was never saved writes nothing, and the first save does", async () => {
                const { sync, document: b, link } = await joined(await new RemoteSync(new MemoryStore()).share(a), "Bob");
                b.set("/bob", 1);
                await sync.saveRemote(b);
                await alice.addPeer(a, link);
                assert.deepEqual(pausing.files, {});
                await alice.mergeFromRemotePeers(a);
                assert.equal(a.get("/bob"), 1);
                await alice.saveRemote(a);
                assert.deepEqual(await saved(alice, a), [link]);
            });

            it("a peer added during a first save is kept", async () => {
                const { link } = await joined(await new RemoteSync(new MemoryStore()).share(a), "Bob");
                // while the save writes the master index, which doesn't exist yet
                const putFile = pausing.putFile.bind(pausing);
                let added = false;
                pausing.putFile = async (file, options) => {
                    if (file.fileName === "master-index.json" && !added) {
                        added = true;
                        await alice.addPeer(a, link);
                    }
                    return putFile(file, options);
                };
                await alice.saveRemote(a);
                assert.deepEqual([await saved(alice, a), urls(a)], [[], [link]]);
                await alice.saveRemote(a);
                assert.deepEqual([await saved(alice, a), urls(a)], [[link], [link]]);
            });

            it("addPeer replaces the old link of the same person, and not that of someone else", async () => {
                const aliceLink = await alice.share(a);
                const b = await joined(aliceLink, "Bob");
                const c = await joined(aliceLink, "Carol");
                await alice.addPeer(a, b.link);
                await alice.addPeer(a, c.link);
                await b.sync.unshare(b.document);
                // the client that Alice knows of is retired in the meantime
                const phone = await b.sync.createFromRemote(a.getID());
                phone.set("/phone", 1);
                await b.sync.saveRemote(phone);
                await b.sync.retireClient(phone, b.document.getClientID());
                const again = await b.sync.share(phone, { label: "Bob B." });
                assert.notEqual(again, b.link);
                await alice.addPeer(a, again);
                assert.deepEqual(await alice.listPeers(a),
                    [{ url: again, label: "Bob B." }, { url: c.link, label: "Carol" }]);
                assert.deepEqual(urls(a), [again, c.link]);
                await alice.mergeFromRemotePeers(a);
                assert.equal(a.get("/phone"), 1);
            });

            it("addPeer replaces the link that a document was just created from", async () => {
                const link = await alice.share(a);
                const phone = await bob.createFromUrl(link);
                const laptop = await bob.createFromUrl(link);
                await alice.unshare(a);
                const again = await alice.share(a);
                // before and after there is a master index
                await bob.addPeer(phone, again);
                assert.deepEqual(urls(phone), [again]);
                await bob.saveRemote(phone);
                await bob.addPeer(laptop, again);
                await bob.saveRemote(laptop);
                assert.deepEqual([await saved(bob, laptop), urls(laptop)], [[again], [again]]);
            });

            it("addPeer throws for a link that can't be read or followed, and changes nothing", async () => {
                const aliceLink = await alice.share(a);
                const { link } = await joined(aliceLink, "Bob");
                await alice.addPeer(a, link);
                await alice.saveRemote(a2);
                const other = await bob.share(minisync.create({ foo: ["A"] }));
                const dead = "memory://0/folder?share=1";
                const files = JSON.stringify(pausing.files);
                for (const document of [a, a2]) {
                    await assert.rejects(alice.addPeer(document, dead), refused(dead));
                    await assert.rejects(alice.addPeer(document, other), invalid(other, "other-document"));
                    await assert.rejects(alice.addPeer(document, aliceLink), invalid(aliceLink, "own-link"));
                    assert.deepEqual(urls(document), [link]);
                }
                // a device that isn't listed yet
                const a3 = await alice.createFromRemote(a.getID());
                await assert.rejects(alice.addPeer(a3, aliceLink), invalid(aliceLink, "own-link"));
                assert.equal(JSON.stringify(pausing.files), files);
                // the document's own client, in a store that doesn't have the document
                await assert.rejects(bob.addPeer(a, aliceLink), invalid(aliceLink, "own-link"));
            });

            it("addPeer throws a RetiredError for a retired client", async () => {
                const { link } = await joined(await alice.share(a), "Bob");
                await alice.saveRemote(a2);
                await alice.mergeFromRemoteClients(a);
                await alice.saveRemote(a);
                await alice.retireClient(a, a2.getClientID());
                await assert.rejects(alice.addPeer(a2, link), RetiredError);
                assert.deepEqual([urls(a2), await saved(alice, a)], [[], []]);
            });

            it("a device that still has the peers doesn't put them back after unshare on another", async () => {
                const link = await alice.share(a);
                const phone = await bob.createFromUrl(link);
                await bob.saveRemote(phone);
                const laptop = await bob.createFromRemote(phone.getID());
                await bob.saveRemote(laptop);
                assert.deepEqual(urls(laptop), [link]);
                await bob.unshare(phone);

                a.set("/alice", 1);
                await alice.saveRemote(a);
                await bob.mergeFromRemotePeers(laptop);
                assert.equal(laptop.get("/alice"), undefined);
                // without changes, and with
                await bob.saveRemote(laptop);
                assert.deepEqual([await saved(bob, laptop), urls(laptop)], [[], []]);
                laptop.set("/laptop", 1);
                await bob.saveRemote(laptop);
                // the phone added the peer from the link: that was saved, so it isn't added again
                phone.set("/phone", 1);
                await bob.saveRemote(phone);
                assert.deepEqual(await saved(bob, laptop), []);
                await bob.mergeFromRemoteClients(laptop);
                assert.deepEqual(laptop.getData(), { foo: ["A"], laptop: 1, phone: 1 });
            });

            it("a peer that was saved isn't added again after unshare on another device", async () => {
                const phone = await bob.createFromUrl(await alice.share(a));
                await bob.saveRemote(phone);
                const laptop = await bob.createFromRemote(phone.getID());
                await bob.unshare(laptop);
                phone.set("/phone", 1);
                await bob.saveRemote(phone);
                assert.deepEqual([await saved(bob, phone), urls(phone)], [[], []]);
            });

            it("the peers stay cleared when another device saves during unshare", async () => {
                const store = new PausingStore();
                bob = new RemoteSync(store);
                const phone = await bob.createFromUrl(await alice.share(a));
                await bob.saveRemote(phone);
                const laptop = await bob.createFromRemote(phone.getID());
                const paused = store.pauseAfterReading("master-index.json");
                laptop.set("/laptop", 1);
                const saving = bob.saveRemote(laptop);
                await paused.reached;
                await new RemoteSync(store).unshare(phone);
                paused.resume();
                await saving;
                assert.deepEqual([await saved(bob, phone), urls(laptop)], [[], []]);
            });

            it("a peer that a document was created from is kept when another device already saved", async () => {
                const aliceLink = await alice.share(a);
                const phone = await bob.createFromUrl(aliceLink);
                await bob.saveRemote(phone);
                const c = await joined(aliceLink, "Carol");
                const laptop = await bob.createFromUrl(c.link);
                // merges from both, before it is saved
                a.set("/alice", 1);
                await alice.saveRemote(a);
                c.document.set("/carol", 1);
                await c.sync.saveRemote(c.document);
                await bob.mergeFromRemotePeers(laptop);
                assert.deepEqual(laptop.getData(), { foo: ["A"], alice: 1, carol: 1 });
                // also through a save on the device
                const restored = minisync.restore(JSON.parse(JSON.stringify(laptop.getChanges())));
                await bob.saveRemote(restored);
                assert.deepEqual(await saved(bob, phone), [aliceLink, c.link]);
                assert.deepEqual(urls(restored), [aliceLink, c.link]);
            });

            it("merges from peers for a document that was never saved, and writes nothing", async () => {
                const store = new MemoryStore();
                bob = new RemoteSync(store);
                const b = await bob.createFromUrl(await alice.share(a));
                a.set("/alice", 1);
                await alice.saveRemote(a, { label: "Alice" });
                await bob.mergeFromRemotePeers(b);
                assert.deepEqual(b.getData(), { foo: ["A"], alice: 1 });
                assert.deepEqual(b.getPeers().map((peer) => peer.label), ["Alice"]);
                assert.deepEqual(store.files, {});
            });

            it("restoring takes the peers from the master index only, which has no marks", async () => {
                const link = await alice.share(a);
                const phone = await bob.createFromUrl(link);
                await bob.saveRemote(phone);
                assert.deepEqual(Object.keys((await bob.getMasterIndex(a.getID()))!.peers[0]).sort(),
                    ["label", "latestUpdate", "url"]);
                const laptop = await bob.createFromRemote(a.getID());
                await bob.saveRemote(laptop);
                await bob.unshare(laptop);
                // the phone's part still has the peer, marked as not saved yet
                const same = await bob.createFromRemote(a.getID(), phone.getClientID());
                assert.deepEqual(urls(same), []);
                same.set("/same", 1);
                await bob.saveRemote(same);
                assert.deepEqual(await saved(bob, same), []);
            });

            it("a document keeps its peers when its files in the store are gone", async () => {
                const link = await alice.share(a);
                const store = new MemoryStore();
                bob = new RemoteSync(store);
                const b = await bob.createFromUrl(link);
                await bob.saveRemote(b);
                const c = await joined(link, "Carol");
                delete store.files.documents;
                await bob.addPeer(b, c.link);
                await bob.saveRemote(b);
                assert.deepEqual([await saved(bob, b), urls(b)], [[link, c.link], [link, c.link]]);
            });

        });

        describe("reading links", () => {

            /** a reader that recognises every link, and gives this error */
            const failing = (error: Error): LinkReader =>
                ({ isValidLink: () => true, getLinkedFile: async () => { throw error; } });
            const link = "test://link";
            const offline = new TypeError("fetch failed");
            const ended = new AuthorizationRequiredError("Test");
            const notAllowed = new UnsupportedAccessError("the server doesn't allow this app");
            const noAccess = new LinkAccessError(link);
            const joining = (...errors: Error[]) =>
                new RemoteSync(new MemoryStore(), errors.map(failing)).createFromUrl(link);

            it("tries the readers in order, until one can read the link", async () => {
                const shared = await alice.share(a);
                const last = failing(new Error("not asked"));
                const asked = mock.method(last, "getLinkedFile");
                const sync = new RemoteSync(new MemoryStore(), [failing(noAccess), failing(offline), pausing, last]);
                assert.deepEqual((await sync.createFromUrl(shared)).getData(), { foo: ["A"] });
                assert.equal(asked.mock.callCount(), 0);
            });

            it("says that no connected provider recognises the link", async () => {
                await assert.rejects(bob.createFromUrl(link), refused(link, 0));
            });

            it("lists the attempts of every reader that recognised the link", async () => {
                const other = new LinkAccessError(link);
                const readers = [failing(noAccess), new MemoryStore(), failing(other)];
                await assert.rejects(new RemoteSync(new MemoryStore(), readers).createFromUrl(link), (error) => {
                    refused(link, 2)(error);
                    const { attempts } = error as AccessRequiredError;
                    assert.deepEqual(attempts.map((attempt) => attempt.error), [noAccess, other]);
                    assert.deepEqual(attempts.map((attempt) => attempt.reader), [readers[0], readers[2]]);
                    return true;
                });
            });

            it("gives the error that says what the user can do", async () => {
                await assert.rejects(joining(noAccess, offline, ended), (e) => e === ended);
                await assert.rejects(joining(noAccess, offline), (e) => e === offline);
                await assert.rejects(joining(noAccess, notAllowed), (e) => e === notAllowed);
            });

            it("says so when there is no document behind the link", async () => {
                const empty = new MemoryStore();
                await assert.rejects(bob.createFromUrl(await empty.shareFolder(["folder"], byLink)), /missing/);
            });

            it("tells why a peer can't be read, and merges the others", async () => {
                const carolStore = new MemoryStore();
                const carol = new RemoteSync(carolStore);
                const aliceLink = await alice.share(a);
                const c = await carol.createFromUrl(aliceLink);
                const carolLink = await carol.share(c);
                const b = await bob.createFromUrl(aliceLink);
                follow(b, { url: carolLink, label: "Carol", latestUpdate: null });
                await bob.saveRemote(b);
                assert.deepEqual(await peerErrors(b), []);

                for (const [i, name] of ["master-index.json", "client-index.json", "part-00000000.json"].entries()) {
                    c.set("/carol", i);
                    await carol.saveRemote(c);
                    a.set("/alice", i);
                    await alice.saveRemote(a);
                    let folder = carolStore.files;
                    for (const part of pathOf(c, i ? c : undefined)) folder = folder[part] as MemoryFolder;
                    const contents = folder[name];
                    delete folder[name];
                    const errors = await peerErrors(b);
                    assert.deepEqual(errors.map(([url]) => url), [carolLink], name);
                    assert.match(String(errors[0][1]), /missing/);
                    assert.equal(b.get("/alice"), i, "the other peer is merged");
                    folder[name] = contents;
                }
                await carol.unshare(c);
                const errors = await peerErrors(b);
                assert.equal(errors.length, 1);
                refused(carolLink)(errors[0][1]);
            });

        });

    });

    describe("retiring clients", () => {

        let pausing: PausingStore;
        let syncA: RemoteSync;
        let syncB: RemoteSync;

        beforeEach(() => {
            pausing = new PausingStore();
            syncA = new RemoteSync(pausing);
            syncB = new RemoteSync(pausing);
        });

        const masterIndex = async (document: Document) => (await syncA.getMasterIndex(document.getID()))!;
        const folderOf = (document: Document, clientID: string) =>
            ((pausing.files.documents as MemoryFolder)["document-" + document.getID()] as MemoryFolder)["client-" + clientID] as MemoryFolder;
        const filesIn = async (document: Document, clientID: string) =>
            (await pausing.listFiles(["documents", "document-" + document.getID(), "client-" + clientID])).map((f) => f.fileName).sort();
        /** rewrites the master index in the store, as specs do to set times back */
        const editMasterIndex = async (document: Document, edit: (index: MasterIndex) => void) => {
            const index = await masterIndex(document);
            edit(index);
            const folder = (pausing.files.documents as MemoryFolder)["document-" + document.getID()] as MemoryFolder;
            folder["master-index.json"] = JSON.stringify(index);
        };

        /**
         * Device A and device B (each with a RemoteSync of its own) saved, and B saved an edit after that ("B"),
         * which A merged and saved (in a part of its own, so that its next save can have nothing to write)
         */
        async function aMergedB() {
            const { deviceA: a, deviceB: b } = await twoDevices();
            await syncA.saveRemote(a);
            await syncB.saveRemote(b);
            b.get("/foo").push("B");
            await syncB.saveRemote(b, { partSizeLimit: 1 });
            await syncA.mergeFromRemoteClients(a);
            await syncA.saveRemote(a, { partSizeLimit: 1 });
            return { a, b };
        }

        describe("retireClient", () => {

            it("marks the client as retired, deletes nothing, and readers converge without reading it", async () => {
                const { deviceA: a, deviceB: b } = await twoDevices();
                await syncA.saveRemote(a);
                await syncB.saveRemote(b, { clientName: "Phone" });
                // a reader that is behind
                const behind = await syncA.createFromRemote(a.getID());
                await new RemoteSync(pausing).saveRemote(behind);
                b.get("/foo").push("B");
                await syncB.saveRemote(b, { partSizeLimit: 1 });
                await syncA.mergeFromRemoteClients(a);
                await syncA.saveRemote(a);
                const filesBefore = await filesIn(a, b.getClientID());

                await syncA.retireClient(a, b.getClientID());

                const index = await masterIndex(a);
                // still listed, with its entry as it was, and marked as retired
                const retired = index.clients[b.getClientID()];
                assert.equal(retired.label, "Phone");
                assert.equal(retired.retired!.by, a.getClientID());
                assert.match(retired.retired!.at, ISO);
                assert.equal(typeof retired.updated, "string");
                assert.deepEqual(await filesIn(a, b.getClientID()), filesBefore, "nothing deleted");
                // the reader that is behind gets B's edit without reading B
                const read = await clientFoldersRead(pausing, () => syncA.mergeFromRemoteClients(behind));
                assert.ok(!read.some((f) => f.includes("client-" + b.getClientID())));
                assert.deepEqual(behind.get("/foo").getData(), ["A", "B"]);
                // and so does a new client
                assert.deepEqual((await syncA.createFromRemote(a.getID())).get("/foo").getData(), ["A", "B"]);
            });

            describe("refuses, and changes nothing", () => {

                const refuses = async (retiring: Promise<void>, message: RegExp) => {
                    const before = structuredClone(pausing.files);
                    await assert.rejects(retiring, message);
                    assert.deepEqual(pausing.files, before, "nothing changed");
                };

                it("for a document that was never saved to the store", async () => {
                    const { b } = await aMergedB();
                    const neverSaved = await syncA.createFromRemote(b.getID());
                    await refuses(syncA.retireClient(neverSaved, b.getClientID()), /saveRemote/);
                });

                it("for a client with unmerged data", async () => {
                    const { a, b } = await aMergedB();
                    b.get("/foo").push("C");
                    await syncB.saveRemote(b);
                    await refuses(syncA.retireClient(a, b.getClientID()), /merge/);
                });

                it("for a client whose client index is ahead of its master index entry", async () => {
                    const { a, b } = await aMergedB();
                    b.get("/foo").push("C");
                    pausing.conflictsFor("master-index.json", 3);
                    await assert.rejects(syncB.saveRemote(b));
                    await refuses(syncA.retireClient(a, b.getClientID()), /merge/);
                });

                it("for a document with unsaved edits", async () => {
                    const { a, b } = await aMergedB();
                    a.get("/foo").push("D");
                    await refuses(syncA.retireClient(a, b.getClientID()), /saveRemote/);
                });

                it("for a peer's client id, and an unknown id", async () => {
                    const { a } = await aMergedB();
                    const peer = minisync.create(a.getChanges());
                    peer.get("/foo").push("P");
                    a.applyChanges(peer.getChangesForClient(a.getClientID()));
                    await syncA.saveRemote(a);
                    await refuses(syncA.retireClient(a, peer.getClientID()), /not a client of this store/);
                    await refuses(syncA.retireClient(a, "unknown"), /not a client of this store/);
                });

                it("for the document's own client", async () => {
                    const { a } = await aMergedB();
                    await refuses(syncA.retireClient(a, a.getClientID()), /own client/);
                });

                it("for a store without revisions", async () => {
                    pausing = new PausingStore({}, { revisions: false, enforce: false });
                    syncA = new RemoteSync(pausing);
                    syncB = new RemoteSync(pausing);
                    const { a, b } = await aMergedB();
                    await refuses(syncA.retireClient(a, b.getClientID()), /revision/);
                });

            });

            it("works after a merge of the client that brought nothing new, without saving again", async () => {
                const { a, b } = await aMergedB();
                // C's edit reaches A and B directly: B's version moves, and B's chain then has nothing new for A
                const c = minisync.create(a.getChanges());
                c.set("/c", 1);
                a.applyChanges(c.getChangesForClient(a.getClientID()));
                b.applyChanges(c.getChangesForClient(b.getClientID()));
                await syncA.saveRemote(a);
                await syncB.saveRemote(b);
                const version = a.getDocVersion();
                await syncA.mergeFromRemoteClients(a);
                assert.equal(a.getDocVersion(), version, "nothing new");
                await syncA.retireClient(a, b.getClientID());
                assert.ok((await masterIndex(a)).clients[b.getClientID()].retired);
            });

            it("moves latestUpdate to the document's save when it pointed to the retired client, and peers converge", async () => {
                const { deviceA: a, deviceB: b } = await twoDevices();
                await syncA.saveRemote(a);
                await syncB.saveRemote(b);
                const peerSync = new RemoteSync(new MemoryStore());
                const peer = await peerSync.createFromUrl(await syncA.share(a));
                await peerSync.saveRemote(peer);
                // B syncs directly with A, then saves last: A's merge of B's chain brings nothing new
                b.get("/foo").push("B");
                a.applyChanges(b.getChangesForClient(a.getClientID()));
                await syncA.saveRemote(a, { partSizeLimit: 1 });
                await syncB.saveRemote(b);
                assert.equal((await masterIndex(a)).latestUpdate!.clientID, b.getClientID());
                await syncA.mergeFromRemoteClients(a);
                assert.equal(await syncA.saveRemote(a), null, "nothing to write");

                await syncA.retireClient(a, b.getClientID());

                const latest = (await masterIndex(a)).latestUpdate!;
                assert.equal(latest.clientID, a.getClientID());
                assert.equal(latest.version, a.getDocVersion());
                await peerSync.mergeFromRemotePeers(peer);
                assert.deepEqual(peer.get("/foo").getData(), ["A", "B"]);
                const newPeer = await peerSync.createFromUrl((await masterIndex(a)).url!);
                assert.deepEqual(newPeer.get("/foo").getData(), ["A", "B"]);
            });

            it("leaves latestUpdate alone when it points to another client", async () => {
                const { a, b } = await aMergedB();
                const c = await new RemoteSync(pausing).createFromRemote(a.getID());
                c.get("/foo").push("C");
                await new RemoteSync(pausing).saveRemote(c);
                await syncA.retireClient(a, b.getClientID());
                assert.equal((await masterIndex(a)).latestUpdate!.clientID, c.getClientID());
            });

            it("sets the document's entry and latestUpdate to its saved chain after a failed master index write", async () => {
                const { deviceA: a, deviceB: b } = await twoDevices();
                await syncA.saveRemote(a);
                await syncB.saveRemote(b);
                const behind = await syncA.createFromRemote(a.getID());
                await new RemoteSync(pausing).saveRemote(behind);
                const peerSync = new RemoteSync(new MemoryStore());
                const peer = await peerSync.createFromUrl(await syncA.share(a));
                await peerSync.saveRemote(peer);
                b.get("/foo").push("B");
                await syncB.saveRemote(b);
                await syncA.mergeFromRemoteClients(a);
                pausing.conflictsFor("master-index.json", 3);
                await assert.rejects(syncA.saveRemote(a, { partSizeLimit: 1 }));

                await syncA.retireClient(a, b.getClientID());

                const index = await masterIndex(a);
                assert.equal(index.clients[a.getClientID()].lastReceived, a.getDocVersion());
                assert.deepEqual([index.latestUpdate!.clientID, index.latestUpdate!.version], [a.getClientID(), a.getDocVersion()]);
                await syncA.mergeFromRemoteClients(behind);
                assert.deepEqual(behind.get("/foo").getData(), ["A", "B"]);
                await peerSync.mergeFromRemotePeers(peer);
                assert.deepEqual(peer.get("/foo").getData(), ["A", "B"]);
            });

            it("throws, with nothing retired, when a save of the client commits just before the retirement", async () => {
                const { a, b } = await aMergedB();
                // the retirement read the master index and B's client index, and is about to write
                const paused = pausing.pauseAfterReading("client-index.json");
                const retiring = syncA.retireClient(a, b.getClientID());
                await paused.reached;
                b.get("/foo").push("C");
                await syncB.saveRemote(b);
                paused.resume();
                await assert.rejects(retiring, /merge/);
                assert.ok(!(await masterIndex(a)).clients[b.getClientID()].retired);
                assert.ok((await masterIndex(a)).clients[b.getClientID()]);
            });

            it("writes nothing for a client that is already retired, also when two devices retire it at once", async () => {
                const { a, b } = await aMergedB();
                const c = await new RemoteSync(pausing).createFromRemote(a.getID());
                const syncC = new RemoteSync(pausing);
                await syncC.saveRemote(c);
                const paused = pausing.pauseAfterReading("master-index.json");
                const retiringA = syncA.retireClient(a, b.getClientID());
                await paused.reached;
                const writes = pausing.writesOf("master-index.json");
                await syncC.retireClient(c, b.getClientID());
                paused.resume();
                await retiringA;
                assert.equal(pausing.writesOf("master-index.json"), writes + 1, "only C's retirement wrote");
                assert.equal((await masterIndex(a)).clients[b.getClientID()].retired!.by, c.getClientID());
                await syncA.retireClient(a, b.getClientID());
                assert.equal(pausing.writesOf("master-index.json"), writes + 1);
            });

        });

        describe("listClients", () => {

            it("gives each client's updated, and leaves out the retired ones", async () => {
                const { a, b } = await aMergedB();
                const before = await syncA.listClients(a);
                const index = await masterIndex(a);
                for (const client of before) assert.equal(client.updated, index.clients[client.clientID].updated);
                assert.equal(before.length, 2);
                await syncA.retireClient(a, b.getClientID());
                assert.deepEqual((await syncA.listClients(a)).map((c) => c.clientID), [a.getClientID()]);
            });

            it("lists the retired clients too with includeRetired, after the others", async () => {
                const { a, b } = await aMergedB();
                await syncB.saveRemote(b, { clientName: "Phone" });
                const updated = (await masterIndex(a)).clients[b.getClientID()].updated;
                await syncA.retireClient(a, b.getClientID());
                const listed = await syncA.listClients(a, { includeRetired: true });
                assert.equal(listed.length, 2);
                assert.equal(listed[0].clientID, a.getClientID());
                assert.equal(listed[0].retired, undefined);
                const { retired, ...rest } = listed[1];
                assert.deepEqual(rest, { clientID: b.getClientID(), label: "Phone", ours: false, updated });
                assert.equal(retired!.by, a.getClientID());
                assert.match(retired!.at, ISO);
            });

        });

        describe("RetiredError", () => {

            async function retiredB() {
                const { a, b } = await aMergedB();
                await syncA.retireClient(a, b.getClientID());
                return { a, b };
            }

            it("is thrown by a save of a retired client, which writes nothing to the master index", async () => {
                const { a, b } = await retiredB();
                const index = await masterIndex(a);
                const writes = pausing.writesOf("master-index.json");
                b.get("/foo").push("C");
                await assert.rejects(syncB.saveRemote(b), (e) => e instanceof RetiredError && e.clientID === b.getClientID());
                assert.equal(pausing.writesOf("master-index.json"), writes);
                assert.deepEqual(await masterIndex(a), index);
            });

            it("is thrown by a save with nothing to write that renames, and the label is unchanged", async () => {
                const { a, b } = await retiredB();
                await editMasterIndex(a, (index) => { index.label = "Alice"; });
                await assert.rejects(syncB.saveRemote(b, { clientName: "Phone 2" }), RetiredError);
                await assert.rejects(syncB.saveRemote(b, { label: "Mallory" }), RetiredError);
                assert.equal((await masterIndex(a)).label, "Alice");
            });

            it("is thrown before writing anything by a retired client whose files were deleted", async () => {
                const { a, b } = await retiredB();
                await syncA.deleteRetiredClient(a, b.getClientID());
                const before = structuredClone(pausing.files);
                b.get("/foo").push("C");
                await assert.rejects(syncB.saveRemote(b), RetiredError);
                assert.deepEqual(pausing.files, before, "nothing written");
            });

            it("is thrown, and not the two-writers error, when the client index is deleted during the save", async () => {
                const { a, b } = await retiredB();
                b.get("/foo").push("C");
                const paused = pausing.pauseAfterReading("client-index.json");
                const saving = syncB.saveRemote(b);
                await paused.reached;
                delete folderOf(a, b.getClientID())["client-index.json"];
                paused.resume();
                await assert.rejects(saving, RetiredError);
            });

            it("is thrown by createFromRemote as a retired client", async () => {
                const { a, b } = await retiredB();
                await assert.rejects(syncA.createFromRemote(a.getID(), b.getClientID()), RetiredError);
            });

        });

        describe("deleteRetiredClient", () => {

            async function retiredB() {
                const { a, b } = await aMergedB();
                await syncA.retireClient(a, b.getClientID());
                // a part that no client index lists
                folderOf(a, b.getClientID())["part-00000009.json"] = "{}";
                return { a, b };
            }

            it("deletes every file in the client's folder, and leaves it retired, and readers converge", async () => {
                const { a, b } = await retiredB();
                assert.ok((await filesIn(a, b.getClientID())).length >= 3);
                await syncA.deleteRetiredClient(a, b.getClientID());
                assert.deepEqual(await filesIn(a, b.getClientID()), []);
                assert.ok((await masterIndex(a)).clients[b.getClientID()].retired);
                assert.deepEqual((await syncA.createFromRemote(a.getID())).get("/foo").getData(), ["A", "B"]);
            });

            it("refuses, and deletes nothing, for a client in clients, a peer's client id, and an unknown id", async () => {
                const { a } = await aMergedB();
                const peer = minisync.create(a.getChanges());
                a.applyChanges(peer.getChangesForClient(a.getClientID()));
                const before = structuredClone(pausing.files);
                for (const clientID of [a.getClientID(), peer.getClientID(), "unknown"]) {
                    await assert.rejects(syncA.deleteRetiredClient(a, clientID), /not retired/);
                }
                assert.deepEqual(pausing.files, before);
            });

            it("throws when a delete fails, and a second call finishes the job, deleting the client index last", async () => {
                for (let n = 1; ; n++) {
                    pausing = new PausingStore();
                    syncA = new RemoteSync(pausing);
                    syncB = new RemoteSync(pausing);
                    const { a, b } = await retiredB();
                    const count = (await filesIn(a, b.getClientID())).length;
                    if (n > count) break;
                    pausing.failDelete(n);
                    await assert.rejects(syncA.deleteRetiredClient(a, b.getClientID()), /delete failed/);
                    const left = await filesIn(a, b.getClientID());
                    assert.ok(left.includes("client-index.json"), `the client index is deleted last (n = ${n})`);
                    await syncA.deleteRetiredClient(a, b.getClientID());
                    assert.deepEqual(await filesIn(a, b.getClientID()), [], `n = ${n}`);
                }
            });

            it("lets a second call delete the part that a retired client writes after the listing", async () => {
                const { a, b } = await retiredB();
                b.get("/foo").push("C");
                // B read its client index, and is about to write its part
                const paused = pausing.pauseAfterReading("client-index.json");
                const saving = syncB.saveRemote(b, { partSizeLimit: 1 });
                await paused.reached;
                await syncA.deleteRetiredClient(a, b.getClientID());
                paused.resume();
                await assert.rejects(saving, RetiredError);
                assert.equal((await filesIn(a, b.getClientID())).length, 1, "the part");
                await syncA.deleteRetiredClient(a, b.getClientID());
                assert.deepEqual(await filesIn(a, b.getClientID()), []);
            });

        });

        describe("the recipe of the readme", () => {

            /** the readme's code: `cleanUpClients(doc)`, and the rejoin handler */
            const readmeCode = (remote: RemoteSync, options: object) => {
                const readme = readFileSync(new URL("../../readme.md", import.meta.url), "utf8");
                const code = (name: string) => {
                    const start = readme.indexOf("async function " + name);
                    assert.ok(start >= 0, `the readme has ${name}`);
                    return readme.slice(start, readme.indexOf("```", start));
                };
                // the readme's code is JavaScript that runs as it is
                // (local saves are left out here)
                const local = { saveLocal: async () => {} };
                // eslint-disable-next-line @typescript-eslint/no-implied-eval
                return new Function("remote", "local", "options", "minisync",
                    code("cleanUpClients") + "\n" + code("rejoin") + "\nreturn { cleanUpClients, rejoin };"
                )(remote, local, options, minisync) as {
                    cleanUpClients: (doc: Document) => Promise<void>,
                    rejoin: (doc: Document) => Promise<Document>
                };
            };
            const setUpdated = (document: Document, clientID: string, days: number) =>
                editMasterIndex(document, (index) => { index.clients[clientID].updated = daysAgo(days); });
            const setRetired = (document: Document, clientID: string, days: number) =>
                editMasterIndex(document, (index) => { index.clients[clientID].retired!.at = daysAgo(days); });

            /** a device of the user, that joined from this document, and saved an edit (that the others haven't merged) */
            async function device(of: Document, key: string) {
                const sync = new RemoteSync(pausing);
                const document = minisync.create(of.getChanges());
                document.set("/" + key, true);
                await sync.saveRemote(document);
                return { document, sync };
            }

            it("retires the clients that haven't saved for 180 days, and leaves the others alone", async () => {
                const { a } = await aMergedB();
                // its data is only in its own chain, until the recipe merges it
                const stale = await device(a, "stale");
                const recent = await device(a, "recent");
                await setUpdated(a, stale.document.getClientID(), 181);
                await setUpdated(a, recent.document.getClientID(), 179);
                await setUpdated(a, a.getClientID(), 1000);
                await readmeCode(syncA, {}).cleanUpClients(a);
                const index = await masterIndex(a);
                assert.deepEqual(retiredIn(index), [stale.document.getClientID()]);
                assert.ok(index.clients[a.getClientID()]);
                assert.ok(index.clients[recent.document.getClientID()]);
                assert.equal(a.get("/stale"), true, "its data is merged");
            });

            it("deletes the files of a client retired 30 to 180 days ago", async () => {
                const { a } = await aMergedB();
                const devices = [await device(a, "29"), await device(a, "31"), await device(a, "181")];
                await syncA.mergeFromRemoteClients(a);
                await syncA.saveRemote(a);
                for (const [i, days] of [29, 31, 181].entries()) {
                    await syncA.retireClient(a, devices[i].document.getClientID());
                    await setRetired(a, devices[i].document.getClientID(), days);
                }
                await readmeCode(syncA, {}).cleanUpClients(a);
                const counts = await Promise.all(devices.map(({ document }) => filesIn(a, document.getClientID())));
                assert.deepEqual(counts.map((files) => files.length > 0), [true, false, true]);
            });

            it("logs a refusal, and goes on with the other clients", async () => {
                const { a } = await aMergedB();
                const broken = await device(a, "broken");
                const stale = await device(a, "stale");
                // its data can't be merged here
                delete folderOf(a, broken.document.getClientID())["part-00000000.json"];
                await setUpdated(a, broken.document.getClientID(), 181);
                await setUpdated(a, stale.document.getClientID(), 181);
                const clientIDs = Object.keys((await masterIndex(a)).clients);
                assert.ok(clientIDs.indexOf(broken.document.getClientID()) < clientIDs.indexOf(stale.document.getClientID()));
                const warn = mock.method(console, "warn", () => {});
                try {
                    await readmeCode(syncA, {}).cleanUpClients(a);
                    // minisync also warns about the client it can't read
                    const refusals = warn.mock.calls.filter((call) => String(call.arguments[0]).startsWith("cleaning up client"));
                    assert.equal(refusals.length, 1);
                } finally {
                    warn.mock.restore();
                }
                const index = await masterIndex(a);
                assert.deepEqual(retiredIn(index), [stale.document.getClientID()]);
            });

            it("makes a device it retired rejoin at its next save, and every reader converges", async () => {
                const { a, b } = await aMergedB();
                const reader = await new RemoteSync(pausing).createFromRemote(a.getID());
                await new RemoteSync(pausing).saveRemote(reader);
                await setUpdated(a, b.getClientID(), 181);
                await readmeCode(syncA, {}).cleanUpClients(a);
                // B comes back, with an edit
                b.get("/foo").push("C");
                const { rejoin } = readmeCode(syncB, {});
                let doc = b;
                try {
                    await syncB.saveRemote(doc, {});
                } catch (e) {
                    if (!(e instanceof RetiredError)) throw e;
                    doc = await rejoin(doc);
                }
                assert.notEqual(doc.getClientID(), b.getClientID());
                for (const document of [a, reader]) {
                    await syncA.mergeFromRemoteClients(document);
                    assert.deepEqual(document.get("/foo").getData(), ["A", "B", "C"]);
                }
                assert.deepEqual((await syncA.createFromRemote(a.getID())).get("/foo").getData(), ["A", "B", "C"]);
            });

        });

    });

});

/** The client folders of a store that an operation reads */
async function clientFoldersRead(store: MemoryStore, operation: () => Promise<unknown>): Promise<string[]> {
    const getFile = mock.method(store, "getFile");
    const getLinkedFile = mock.method(store, "getLinkedFile");
    try {
        await operation();
        return [
            ...getFile.mock.calls.map((call) => call.arguments[0].path.join("/")),
            ...getLinkedFile.mock.calls.map((call) => call.arguments[1].path.join("/")),
        ].filter((path) => path.includes("client-"));
    } finally {
        getFile.mock.restore();
        getLinkedFile.mock.restore();
    }
}

/** The ids of the retired clients in a master index */
function retiredIn(index: MasterIndex): string[] {
    return Object.keys(index.clients).filter((clientID) => index.clients[clientID].retired);
}

/** An ISO timestamp, in UTC to the millisecond, as the stores' times are */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The ISO timestamp of this many days ago */
function daysAgo(days: number): string {
    return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

/** Two devices of the same user, with documents of their own (different client ids) */
async function twoDevices() {
    const deviceA = minisync.create({foo: ["A"]});
    const deviceB = minisync.create(deviceA.getChanges());
    return { deviceA, deviceB };
}

/**
 * A memory store that can pause a save right after it read a file, so saves interleave exactly,
 * report conflicts that the test asks for, and act as a store without revisions
 */
class PausingStore extends MemoryStore {
    private pause?: { fileName: string, reached: () => void, resumed: Promise<void> };
    private conflicts = new Map<string, number>();
    private writes = new Map<string, number>();
    private lostReply?: string;
    private deletes?: { count: number, failAt: number };
    private readonly options: { revisions: boolean, enforce: boolean };

    constructor(files: MemoryFolder = {}, options = { revisions: true, enforce: true }) {
        super(files);
        this.options = options;
    }

    /** The next read of a file with this name pauses until `resume()` is called */
    public pauseAfterReading(fileName: string) {
        let reached!: () => void, resume!: () => void;
        const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
        const resumed = new Promise<void>((resolve) => { resume = resolve; });
        this.pause = { fileName, reached, resumed };
        return { reached: reachedPromise, resume };
    }

    /** The next `count` conditional writes of a file with this name fail with a conflict */
    public conflictsFor(fileName: string, count: number) {
        this.conflicts.set(fileName, count);
    }

    /** The next write of a file with this name is done, but then fails as if the reply was lost */
    public loseReplyOf(fileName: string) {
        this.lostReply = fileName;
    }

    /** The n-th delete from now fails, without deleting */
    public failDelete(n: number) {
        this.deletes = { count: 0, failAt: n };
    }

    public async deleteFile(file: FileHandle): Promise<void> {
        if (this.deletes && ++this.deletes.count === this.deletes.failAt) throw new Error("delete failed");
        return super.deleteFile(file);
    }

    /** How many times a file with this name was written */
    public writesOf(fileName: string): number {
        return this.writes.get(fileName) ?? 0;
    }

    public async getFile(file: FileHandle): Promise<FileData|null> {
        const result = await super.getFile(file);
        if (result && !this.options.revisions) delete result.revision;
        const pause = this.pause;
        if (pause && pause.fileName === file.fileName) {
            this.pause = undefined;
            pause.reached();
            await pause.resumed;
        }
        return result;
    }

    public async putFile(file: FileData, options?: PutFileOptions): Promise<FileHandle> {
        const conflicts = this.conflicts.get(file.fileName) ?? 0;
        if (conflicts > 0 && options?.ifRevision !== undefined) {
            this.conflicts.set(file.fileName, conflicts - 1);
            throw new ConflictError("a conflict for the test");
        }
        const handle = await super.putFile(file, this.options.enforce ? options : {});
        this.writes.set(file.fileName, this.writesOf(file.fileName) + 1);
        if (!this.options.revisions) delete handle.revision;
        if (this.lostReply === file.fileName) {
            this.lostReply = undefined;
            throw new Error("the connection was lost");
        }
        return handle;
    }
}
