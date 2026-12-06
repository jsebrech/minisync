import assert from "node:assert/strict";
import { describe, it, beforeEach, mock } from "node:test";
import { typeOf } from "../support/test-utils.ts";
import * as minisync from "../../src/minisync.ts";
import type { Document } from "../../src/document.ts";
import { RemoteSync } from "../../src/storage/remote.ts";
import { type MemoryFolder, MemoryStore } from "../../src/storage/stores/memorystore.ts";
import type { FileData, RemoteFileHandle } from "../../src/storage/types.ts";

describe("storage - remote sync", () => {

    let store: MemoryStore;
    let sync: RemoteSync;

    beforeEach(() => {
        store = new MemoryStore({
            documents: {
                "document-ABC": {
                    "master-index.json": JSON.stringify({
                        _minisync: {
                            dataType: "MASTER-INDEX"
                        }
                    }),
                    "client-FOO": {
                        "client-index.json": JSON.stringify({
                            _minisync: {
                                dataType: "CLIENT-INDEX"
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

    it("saves to a blank remote store", async () => {
        store = new MemoryStore();
        sync = new RemoteSync(store);
        const document = minisync.create({foo: ["A"]});
        await sync.saveRemote(document, { clientName: "Bob" });
        const masterIndex = await sync.getMasterIndex(document.getID());
        assert.equal(typeOf(masterIndex.clients), "object");
        assert.equal(typeOf(masterIndex.latestUpdate), "object");
        const clientID = masterIndex.latestUpdate!.clientID;
        assert.equal(typeOf(clientID), "string");
        assert.equal(clientID, document.getClientID());
        const clientEntry = masterIndex.clients[clientID];
        assert.equal(typeOf(clientEntry), "object");
        assert.equal(clientEntry.label, "Bob");
        assert.equal(typeOf(clientEntry.lastReceived), "string");
        assert.match(clientEntry.url, /^data:/);

        const clientIndex = await sync.getClientIndex(document.getID(), document.getClientID());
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

        const clientIndex = await sync.getClientIndex(document.getID(), document.getClientID());
        assert.equal(typeOf(clientIndex), "object");
        assert.equal(typeOf(clientIndex.parts), "array");
        assert.equal(clientIndex.parts.length, 1);
        assert.equal(clientIndex.parts[0].id, 0);
        assert.equal(clientIndex.parts[0].toVersion, document.getDocVersion());
        assert.match(clientIndex.parts[0].url ?? "", /^data:/);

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

        const clientIndex = await sync.getClientIndex(document.getID(), document.getClientID());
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
            const master = await sync.getMasterIndex(client1.getID());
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
        client1.addPeer(peer1);
        await sync.saveRemote(client1);
        // a peer added after the first part, saved in another parts file
        client1.addPeer(peer2);
        client1.set("/foo/1", "B");
        await sync.saveRemote(client1, { partSizeLimit: 1 });

        // restored as the same client, and as a new client of the same user
        const sameClient = await sync.createFromRemote(client1.getID(), client1.getClientID());
        assert.deepEqual(sameClient.getPeers(), [peer1, peer2]);
        const newClient = await sync.createFromRemote(client1.getID());
        assert.deepEqual(newClient.getPeers(), [peer1, peer2]);
        // saving the restored document doesn't drop the peers from the master index
        await sync.saveRemote(newClient);
        assert.deepEqual((await sync.getMasterIndex(client1.getID())).peers, [peer1, peer2]);
    });

    it("does not take over the peers of another user when restoring from a url", async () => {
        const client1 = minisync.create({foo: ["A"]});
        client1.addPeer({ url: "test://peer1/master-index.json", latestUpdate: null, label: "Bob" });
        const clientIndex = await sync.saveRemote(client1);
        const client2 = await sync.createFromUrl(clientIndex!.masterIndexUrl!);
        // only the peer it was created from
        assert.deepEqual(client2.getPeers().map((p) => p.url), [clientIndex!.masterIndexUrl]);
    });

    it("restores from a url", async () => {
        const client1 = minisync.create({foo: ["A"]});
        await sync.saveRemote(client1);
        client1.set("/foo/1", "B");
        // vreates another parts file, containing only B
        const clientIndex = await sync.saveRemote(client1, { partSizeLimit: 1 });
        assert.notEqual(clientIndex, null);
        // construct a new client from the published url
        const client2 = await sync.createFromUrl(clientIndex!.masterIndexUrl!);
        assert.deepEqual(client2.getData(), client1.getData());
    });

    it("merges from remote peers", async () => {
        const peer1 = new TestStore();
        const peer2 = new TestStore();
        const sync1 = new RemoteSync(peer1);
        const sync2 = new RemoteSync(peer2);

        const client1 = minisync.create({foo: ["A"]});
        const published = await sync1.saveRemote(client1);
        assert.notEqual(published, null);

        // should be identical
        const client2 = await sync2.createFromUrl(published!.masterIndexUrl!);
        assert.deepEqual(client2.get("/foo").getData(), ["A"]);
        const client2Index = await sync2.saveRemote(client2);
        const peer2Index = await sync2.getMasterIndex(client2.getID());
        assert.notEqual(client2Index, null);

        // make client1 aware of the other peer
        client1.addPeer({
            url: client2Index!.masterIndexUrl,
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

});

/** A memory store which allows updating content behind static url's */
class TestStore extends MemoryStore {
    private static stores: TestStore[] = [];

    public id: number;

    constructor(files: MemoryFolder = {}) {
        super(files);
        this.id = TestStore.stores.length;
        TestStore.stores[this.id] = this;
    }

    public putFile(file: FileData): Promise<RemoteFileHandle> {
        return super.putFile(file).then((handle) => {
            handle.url = "test://" + this.id + "/" +
                file.path.join("/") + "/" + file.fileName;
            return handle;
        });
    }

    public canDownloadUrl(url: string): Promise<boolean> {
        return Promise.resolve(/^test:/.test(url));
    }

    public downloadUrl(url: string): Promise<string> {
        const path = url.slice("test://".length).split("/");
        const fileName: string = path.pop()!;
        const storeId = parseInt(path.shift()!, 10);
        const store = TestStore.stores[storeId];
        return store.getFile({ path, fileName }).then((file) => file ? file.contents : "");
    }
 }
