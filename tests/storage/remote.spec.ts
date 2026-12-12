import assert from "node:assert/strict";
import { describe, it, beforeEach, mock } from "node:test";
import { typeOf } from "../support/test-utils.ts";
import * as minisync from "../../src/minisync.ts";
import type { Document } from "../../src/document.ts";
import { RemoteSync } from "../../src/storage/remote.ts";
import { type MemoryFolder, MemoryStore } from "../../src/storage/stores/memorystore.ts";
import { ConflictError } from "../../src/storage/errors.ts";
import type { FileData, FileHandle, PutFileOptions, RemoteFileHandle } from "../../src/storage/types.ts";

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


    describe("rejoining (a client goes on as a new client, from a full snapshot of its document)", () => {

        let peerSync: RemoteSync;

        beforeEach(() => {
            store = new TestStore();
            sync = new RemoteSync(store);
            peerSync = new RemoteSync(new TestStore());
        });

        /** the recipe of the readme: a new client from a full snapshot, saved locally (not here), then remotely */
        const rejoin = async (document: Document) => {
            const next = minisync.create(document.getChanges());
            await sync.saveRemote(next);
            return next;
        };

        /** the client folders of the store that an operation reads */
        const foldersRead = async (operation: () => Promise<unknown>) => {
            const getFile = mock.method(store, "getFile");
            const downloadUrl = mock.method(store, "downloadUrl");
            try {
                await operation();
                return [
                    ...getFile.mock.calls.map((call) => call.arguments[0].path.join("/")),
                    ...downloadUrl.mock.calls.map((call) => call.arguments[0]),
                ].filter((path) => path.includes("client-"));
            } finally {
                getFile.mock.restore();
                downloadUrl.mock.restore();
            }
        };

        it("lets readers that are up to date or behind, and a peer, converge, and readers skip the old id", async () => {
            const old = minisync.create({ rows: ["A"] });
            const published = await sync.saveRemote(old);
            const upToDate = await sync.createFromRemote(old.getID());
            await sync.saveRemote(upToDate);
            const behind = await sync.createFromRemote(old.getID());
            await sync.saveRemote(behind);
            const peer = await peerSync.createFromUrl(published!.masterIndexUrl!);
            const peerIndex = await peerSync.saveRemote(peer);
            // the old id knows the peer: the full snapshot of the rejoin carries it over
            old.addPeer({ url: peerIndex!.masterIndexUrl!, latestUpdate: null, label: "Peer" });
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
            return sync.getMasterIndex(document.getID());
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
            deviceA.addPeer(peerP);
            await sync.saveRemote(deviceA);
            await sync.saveRemote(deviceB);
            assert.deepEqual((await masterIndex(deviceA)).peers.map((p) => p.url), [peerP.url]);
            assert.deepEqual(deviceB.getPeers().map((p) => p.url), [peerP.url]);
        });

        it("keeps both peers when two devices add different ones at the same time (case 6)", async () => {
            const { deviceA, deviceB } = await twoDevices();
            deviceA.addPeer(peerP);
            deviceB.addPeer(peerQ);
            const paused = pausing.pauseAfterReading("master-index.json");
            const saveA = sync.saveRemote(deviceA);
            await paused.reached;
            await new RemoteSync(pausing).saveRemote(deviceB);
            paused.resume();
            await saveA;
            assert.deepEqual((await masterIndex(deviceA)).peers.map((p) => p.url).sort(), [peerP.url, peerQ.url].sort());
        });

        it("keeps the newer latestUpdate of a peer", async () => {
            const { deviceA, deviceB } = await twoDevices();
            const older = { clientID: "X", updated: "20260101000000000", version: "1" };
            const newer = { clientID: "X", updated: "20260201000000000", version: "2" };
            deviceA.addPeer({ ...peerP, latestUpdate: newer });
            deviceB.addPeer({ ...peerP, latestUpdate: older });
            await sync.saveRemote(deviceA);
            await sync.saveRemote(deviceB);
            assert.deepEqual((await masterIndex(deviceA)).peers.map((p) => p.latestUpdate), [newer]);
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
            deviceA.addPeer(peerP);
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
        let bobStore: TestStore;

        beforeEach(() => {
            alice = new RemoteSync(new TestStore());
            bobStore = new TestStore();
            bob = new RemoteSync(bobStore);
        });

        const labelOf = async (sync: RemoteSync, document: Document) => (await sync.getMasterIndex(document.getID())).label;

        /** Alice shares a document with Bob, who saved it */
        async function shared(label = "Alice") {
            const { deviceA: aliceDoc } = await twoDevices();
            const published = await alice.saveRemote(aliceDoc, { label });
            const bobDoc = await bob.createFromUrl(published!.masterIndexUrl!);
            await bob.saveRemote(bobDoc);
            return { aliceDoc, bobDoc, aliceUrl: published!.masterIndexUrl! };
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
            // a second part (a first part is rewritten at every save)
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
            const index = await alice.getMasterIndex(deviceA.getID());
            assert.equal(index.label, "Alice");
            assert.equal(index.clients[deviceA.getClientID()].label, "Laptop 2");
            assert.equal(index.latestUpdate!.clientID, deviceB.getClientID());
            assert.equal((await alice.getClientIndex(deviceA.getID(), deviceA.getClientID())).parts.length, 2);
            // and the client still saves (keeping its name) and restores
            deviceA.get("/foo").push("C");
            await alice.saveRemote(deviceA);
            assert.equal((await alice.getMasterIndex(deviceA.getID())).clients[deviceA.getClientID()].label, "Laptop 2");
            const restored = await alice.createFromRemote(deviceA.getID());
            assert.deepEqual(restored.getData(), { foo: ["A", "B", "C"] });
        });

        it("writes nothing when a save without changes repeats the stored names", async () => {
            const { deviceA, deviceB } = await twoDevices();
            await alice.saveRemote(deviceA, { clientName: "Laptop", label: "Alice" });
            // a second part (a first part is rewritten at every save)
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
            assert.deepEqual((await bob.getMasterIndex(bobDoc.getID())).peers.map((p) => p.label), ["Alice S."]);
            // the other device lists it without merging from peers
            assert.deepEqual(await bob.listPeers(bobDoc2), [{ url: aliceUrl, label: "Alice S." }]);
            // and saving with its document's older copy doesn't write the old label back
            assert.deepEqual(bobDoc2.getPeers().map((p) => p.label), ["Alice"]);
            bobDoc2.get("/foo").push("D");
            await bob.saveRemote(bobDoc2);
            assert.deepEqual((await bob.getMasterIndex(bobDoc.getID())).peers.map((p) => p.label), ["Alice S."]);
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
            assert.deepEqual((await alice.listClients(deviceA)).sort(byID), [
                { clientID: deviceA.getClientID(), label: "Laptop", ours: true },
                { clientID: deviceB.getClientID(), label: "Tablet", ours: false },
            ].sort(byID));
            assert.deepEqual((await alice.listClients(deviceB)).filter((c) => c.ours).map((c) => c.clientID),
                [deviceB.getClientID()]);
        });

        it("lists the saved peers with their labels", async () => {
            const { deviceA } = await twoDevices();
            deviceA.addPeer({ url: "test://peer1/master-index.json", latestUpdate: null, label: "Bob" });
            deviceA.addPeer({ url: null, latestUpdate: null, label: "nowhere" });
            // not saved yet
            assert.deepEqual(await alice.listPeers(deviceA), []);
            await alice.saveRemote(deviceA);
            deviceA.addPeer({ url: "test://peer2/master-index.json", latestUpdate: null, label: "Carol" });
            assert.deepEqual(await alice.listPeers(deviceA), [{ url: "test://peer1/master-index.json", label: "Bob" }]);
        });
    });
});

/** Two devices of the same user, with documents of their own (different client ids) */
async function twoDevices() {
    const deviceA = minisync.create({foo: ["A"]});
    const deviceB = minisync.create(deviceA.getChanges());
    return { deviceA, deviceB };
}

/** A memory store which allows updating content behind static url's */
class TestStore extends MemoryStore {
    private static stores: TestStore[] = [];

    public id: number;

    constructor(files: MemoryFolder = {}) {
        super(files);
        this.id = TestStore.stores.length;
        TestStore.stores[this.id] = this;
    }

    public putFile(file: FileData, options?: PutFileOptions): Promise<RemoteFileHandle> {
        return super.putFile(file, options).then((handle) => {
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

/**
 * A memory store that can pause a save right after it read a file, so saves interleave exactly,
 * report conflicts that the test asks for, and act as a store without revisions
 */
class PausingStore extends MemoryStore {
    private pause?: { fileName: string, reached: () => void, resumed: Promise<void> };
    private conflicts = new Map<string, number>();
    private writes = new Map<string, number>();
    private lostReply?: string;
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

    public async putFile(file: FileData, options?: PutFileOptions): Promise<RemoteFileHandle> {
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
