import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import * as minisync from "../src/minisync.ts";
import type { Document } from "../src/document.ts";
import type { AnyValue } from "../src/types.ts";
import { compareObjects, getData, setClientID, typeOf } from "./support/test-utils.ts";

import { SyncableArray } from "../src/syncable.ts";

describe("peer to peer", () => {

    describe("client interaction", () => {

        it("should have a unique client id", () => {
            const c1 = minisync.create({foo: "bar"});
            const c2 = minisync.create({foo: "bar"});
            const id1 = c1.getClientID();
            assert.notEqual(typeOf(id1), "null");
            assert.equal(typeOf(id1), "string");
            assert.equal(id1.length, 16);
            assert.equal(id1, c1.getClientID());
            assert.notEqual(c1, c2.getClientID());
        });

        it("should obtain changes", () => {
            const o = minisync.create({foo: "bar"});
            let changes = o.getChangesForClient("client1");
            assert.notEqual(typeOf(changes), "null");
            assert.equal(changes.sentBy, o.getClientID());
            assert.equal(changes.fromVersion, o.getDocVersion());
            assert.notEqual(typeOf(changes.changes), "null");
            assert.equal(changes.changes!.foo, "bar");
            o.set("/foo", "baz");
            changes = o.getChangesForClient("client1");
            assert.notEqual(typeOf(changes), "null");
            assert.equal(changes.sentBy, o.getClientID());
            assert.equal(changes.fromVersion, o.getDocVersion());
            assert.notEqual(typeOf(changes.changes), "null");
            assert.equal(changes.changes!.foo, "baz");
        });

        it("should initialize from a changes object", () => {
            const c1 = minisync.create({foo: {bar: {baz: 42}}});
            const changes = c1.getChanges();
            const c2 = minisync.create(changes);
            compareObjects(getData(c1), getData(c2));
            assert.equal(c1.getID(), c2.getID());
        });

        it("should merge changes for objects", () => {
            // initial sync
            const client1 = minisync.create({foo: 1, bar: 1});
            const client2 = minisync.create(client1.getChanges());
            compareObjects(getData(client1), getData(client2));
            // replacing non-object value with object value
            client2.set("/bar", { baz: "test" });
            client1.applyChanges(client2.getChangesForClient(client1.getClientID()));
            compareObjects(getData(client1), getData(client2));
            // updating only a nested property
            client2.get("/bar").set("/baz", "changed");
            client1.applyChanges(client2.getChangesForClient(client1.getClientID()));
            compareObjects(getData(client2), getData(client1));
            // one more sync to make client2 realize client1 got all the updates
            client2.applyChanges(client1.getChangesForClient(client2.getClientID()));
            compareObjects(getData(client1), getData(client2));
            // and one to make client1 realize client2 got what client1 merged
            client1.applyChanges(client2.getChangesForClient(client1.getClientID()));
            assert.equal(typeOf(client1.getChangesForClient(client2.getClientID()).changes), "null");
            assert.equal(typeOf(client2.getChangesForClient(client1.getClientID()).changes), "null");
        });

        it("should merge changes without knowing client id", () => {
            // initial sync
            const client1 = minisync.create({foo: 1, bar: 1});
            const client2 = minisync.create(client1.getChanges());
            compareObjects(getData(client1), getData(client2));
            // replacing non-object value with object value
            client2.set("/bar", { baz: "test" });
            client1.applyChanges(client2.getChanges());
            compareObjects(getData(client1), getData(client2));
            // updating only a nested property
            client2.get("/bar").set("/baz", "changed");
            client1.applyChanges(client2.getChanges());
            compareObjects(getData(client2), getData(client1));
            // one more sync to make client2 realize client1 got all the updates
            client2.applyChanges(client1.getChanges());
            compareObjects(getData(client1), getData(client2));
            // are they really synchronized?
            assert.equal(typeOf(client1.getChanges(client2.getClientID()).changes), "null");
            assert.equal(typeOf(client2.getChanges(client1.getClientID()).changes), "null");
        });

        it("should merge client states across 3 clients", () => {
            const client1 = minisync.create({foo: 1});
            const client2 = minisync.create(client1.getChanges());
            const client3 = minisync.create(client2.getChanges());
            compareObjects(getData(client1), getData(client3));
            assert.equal(typeOf(client3.getChangesForClient(client1.getClientID()).changes), "null");

            client3.set("/foo", 2);
            client1.applyChanges(client3.getChangesForClient(client1.getClientID()));
            compareObjects(getData(client1), getData(client3));
        });

        describe("a document created from a snapshot", () => {
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));
            const sync = (from: Document, to: Document) =>
                to.applyChanges(json(from.getChangesForClient(to.getClientID())));
            /** a and bob in sync both ways */
            const pair = () => {
                const a = minisync.create({ x: 1, y: 1 });
                const bob = minisync.create(json(a.getChanges()));
                sync(bob, a);
                sync(a, bob);
                return [a, bob];
            };

            it("should send a client that was behind the snapshot everything", () => {
                const [a, bob] = pair();
                a.set("/x", 2);
                const fresh = minisync.create(json(a.getChanges()));
                fresh.set("/y", 3);
                const changes = fresh.getChangesForClient(bob.getClientID());
                assert.equal(changes.changesSince, null);
                bob.applyChanges(json(changes));
                assert.deepEqual(bob.getData(), { x: 2, y: 3 });
                sync(bob, fresh);
                assert.deepEqual(fresh.getData(), { x: 2, y: 3 });
            });

            it("should converge with concurrent edits on a client that was behind the snapshot", () => {
                const [a, bob] = pair();
                a.set("/x", 2);
                const fresh = minisync.create(json(a.getChanges()));
                fresh.set("/y", 3);
                bob.set("/z", 4);
                sync(fresh, bob);
                sync(bob, fresh);
                assert.deepEqual(bob.getData(), { x: 2, y: 3, z: 4 });
                assert.deepEqual(fresh.getData(), bob.getData());
            });

            it("should send only a delta to a client that the sender knew had the snapshot", () => {
                const [a, bob] = pair();
                const fresh = minisync.create(json(a.getChanges()));
                fresh.set("/y", 3);
                const changes = fresh.getChangesForClient(bob.getClientID());
                assert.notEqual(changes.changesSince, null);
                bob.applyChanges(json(changes));
                assert.deepEqual(bob.getData(), { x: 1, y: 3 });
            });

            it("should send only a delta to the sender of the snapshot", () => {
                const [a] = pair();
                a.set("/x", 2);
                const fresh = minisync.create(json(a.getChanges()));
                fresh.set("/y", 3);
                const changes = fresh.getChangesForClient(a.getClientID());
                assert.notEqual(changes.changesSince, null);
                a.applyChanges(json(changes));
                assert.deepEqual(a.getData(), { x: 2, y: 3 });
            });
        });

        it("should pass on changes to objects that were added to an array by merging", () => {
            // steps found by the fuzzer: an object that a merge adds to an array kept the version it had
            // on the client that sent it, so it looked older than versions already acknowledged, and wasn't passed on
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));
            const sync = (from: Document, to: Document) =>
                to.applyChanges(json(from.getChangesForClient(to.getClientID())));
            const c0 = minisync.create({ b: { x: 0 } });
            const c1 = minisync.create(json(c0.getChanges()));
            const c2 = minisync.create(json(c0.getChanges()));
            c0.set("/b/y", [2, { o: 1 }]);
            sync(c0, c1);
            c2.set("/b", [{ o: 1 }, 3]);
            sync(c2, c0);
            sync(c2, c1);
            c0.set("/b/0", [1, 2]);
            sync(c0, c2);
            c2.get("/b/0").push(2);
            sync(c1, c0);
            sync(c2, c1);
            for (let round = 0; round < 2; round++) {
                for (const [from, to] of [[c0, c1], [c0, c2], [c1, c0], [c1, c2], [c2, c0], [c2, c1]]) sync(from, to);
            }
            for (const client of [c0, c1, c2]) assert.deepEqual(client.getData(), { b: [[1, 2, 2], 3] });
        });

        it("should merge removed objects", () => {
            const client1 = minisync.create({foo: {o: 1}, bar: {o: 2}});
            const client2 = minisync.create(client1.getChanges());
            compareObjects(getData(client1), getData(client2));
            client1.remove("bar");
            client2.applyChanges(client1.getChanges());
            assert.equal(client2.get("/bar"), undefined);
        });

        it("should implement the example from the readme", () => {
            let alice = minisync.create({ foo: "initial state goes here" });
            // this client is known as "alice"
            setClientID(alice, "alice");
            // make changes
            alice.set("/foo", {bar: ["baz"]});
            alice.set("/foo/bar/1", "quu");
            // get a changes object that contains everything (can be sent to any client)
            const changes = JSON.parse(JSON.stringify(alice.getChanges()));

            // create document initially from master changes object received from alice
            const bob = minisync.create(changes);
            // this client is known as bob
            setClientID(bob, "bob");
            // make a change
            bob.get("/foo/bar").push("foo you too");
            // make delta object for alice
            const bobsdelta = JSON.stringify(bob.getChangesForClient("alice"));

            alice = minisync.restore(changes);
            // receive changes from bob
            alice.applyChanges(JSON.parse(bobsdelta));

            // should be identical at this point
            compareObjects(getData(alice), getData(bob));

            // make a change
            alice.set("/foo/bar", []);
            // get a changes object for bob (delta containing only changes new to bob)
            const alicesdelta = JSON.stringify(alice.getChangesForClient("bob"));

            // merge delta changes from alice
            bob.applyChanges(JSON.parse(alicesdelta));

            // should be identical again
            compareObjects(getData(alice), getData(bob));
        });

        describe("peers", () => {
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));
            const peer = { url: "test://peer/master-index.json", latestUpdate: null, label: "Bob" };

            it("are kept when restoring from a full changes object", () => {
                const alice = minisync.create({foo: "bar"});
                alice.setPeers([peer]);
                const restored = minisync.restore(json(alice.getChanges()));
                assert.deepEqual(restored.getPeers(), [peer]);
            });

            it("are not shared with the restored document", () => {
                const alice = minisync.create({foo: "bar"});
                alice.setPeers([peer]);
                const changes = alice.getChanges();
                const restored = minisync.restore(changes);
                restored.setPeers([{ ...peer, label: "Carol" }]);
                assert.deepEqual(alice.getPeers(), [peer]);
            });

            it("are not taken over when merging", () => {
                const alice = minisync.create({foo: "bar"});
                alice.setPeers([peer]);
                const bob = minisync.create(json(alice.getChanges()));
                assert.deepEqual(bob.getPeers(), []);
                bob.setPeers([{ ...peer, label: "Carol" }]);
                alice.applyChanges(json(bob.getChanges()));
                assert.deepEqual(alice.getPeers(), [peer]);
            });

            it("are not in delta changes", () => {
                const alice = minisync.create({foo: "bar"});
                alice.setPeers([peer]);
                const version = alice.getDocVersion();
                alice.set("/foo", "baz");
                assert.equal(alice.getChanges(version).peers, undefined);
            });

            it("are not sent to another client", () => {
                const alice = minisync.create({foo: "bar"});
                alice.setPeers([peer]);
                // a client never synced with before gets all the changes, but not the peers
                const changes = alice.getChangesForClient("bob");
                assert.equal(changes.changesSince, null);
                assert.equal(changes.peers, undefined);
            });

            it("are restored as empty from changes without peers", () => {
                const alice = minisync.create({foo: "bar"});
                const changes = json(alice.getChanges());
                delete changes.peers;
                assert.deepEqual(minisync.restore(changes).getPeers(), []);
            });
        });

        describe("delta synchronization", () => {
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));
            // clients that have the same data, and know which data the others have
            function synced(data: object, count = 2) {
                const c1 = minisync.create(structuredClone(data));
                const others = Array.from({length: count - 1}, () => minisync.create(json(c1.getChanges())));
                for (const other of others) c1.applyChanges(json(other.getChanges()));
                for (const one of others) {
                    for (const other of others) if (one !== other) one.applyChanges(json(other.getChanges()));
                }
                return [c1, ...others];
            }
            const send = (from: ReturnType<typeof minisync.create>, to: ReturnType<typeof minisync.create>) =>
                to.applyChanges(json(from.getChangesForClient(to.getClientID())));

            describe("arrays", () => {
                const rows = () => [{o: 0, f: {x: 0}}, 1, {o: 2}, [3, {o: 3}], {o: 4}];
                const stub = (doc: ReturnType<typeof minisync.create>, path: string) => ({_s: {id: doc.get(path).getID()}});

                it("should send only the id of objects and arrays that didn't change in an array that did", () => {
                    const [c1, c2] = synced({a: rows()});
                    c1.get("/a").push(5);
                    const changes = json(c1.getChangesForClient(c2.getClientID())).changes.a;
                    assert.deepEqual(changes.v,
                        [stub(c1, "/a/0"), 1, stub(c1, "/a/2"), stub(c1, "/a/3"), stub(c1, "/a/4"), 5]);
                    send(c1, c2);
                    assert.deepEqual(c2.getData(), c1.getData());
                });

                it("should send the changed objects of an array that changed", () => {
                    const [c1, c2] = synced({a: rows()});
                    c1.get("/a").push(5);
                    c1.set("/a/2/o", 9);
                    c1.get("/a/0").get("/f").set("/x", 9);
                    const {v} = json(c1.getChangesForClient(c2.getClientID())).changes.a;
                    assert.equal(v[2].o, 9);
                    assert.equal(v[0].f.x, 9);
                    assert.deepEqual(v[4], stub(c1, "/a/4"));
                    send(c1, c2);
                    assert.deepEqual(c2.getData(), c1.getData());
                });

                it("should send only the changed objects of an array that didn't change", () => {
                    const [c1, c2] = synced({a: rows()});
                    c1.set("/a/4/o", 9);
                    const {v} = json(c1.getChangesForClient(c2.getClientID())).changes.a;
                    assert.equal(v.length, 1);
                    assert.equal(v[0].o, 9);
                    send(c1, c2);
                    assert.deepEqual(c2.getData(), c1.getData());
                });

                it("should keep concurrent changes of objects that were sent as a stub", () => {
                    const [c1, c2] = synced({a: rows()});
                    c1.get("/a").unshift({o: "new"});
                    c2.set("/a/2/o", "edit");
                    send(c1, c2);
                    send(c2, c1);
                    assert.deepEqual(c1.getData(), {a: [{o: "new"}, {o: 0, f: {x: 0}}, 1, {o: "edit"}, [3, {o: 3}], {o: 4}]});
                    assert.deepEqual(c2.getData(), c1.getData());
                });

                it("should reorder by stubs", () => {
                    const [c1, c2] = synced({a: rows()});
                    c1.get("/a").reverse();
                    assert.ok(!json(c1.getChangesForClient(c2.getClientID())).changes.a.v.some((v: AnyValue) => v?.o !== undefined));
                    send(c1, c2);
                    assert.deepEqual(c2.getData(), c1.getData());
                });

                it("should keep an object removed by a client that gets a stub of it", (t) => {
                    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                    const [c1, c2] = synced({a: rows()});
                    c2.get("/a").splice(0, 1);
                    // the change of c1 is newer, so the primitive value it adds is kept
                    t.mock.timers.tick(2000);
                    c1.get("/a").push(5);
                    send(c1, c2);
                    send(c2, c1);
                    assert.equal(c2.getData().a.length, 5);
                    assert.deepEqual(c1.getData(), c2.getData());
                });

                it("should send a moved object completely, next to stubs of the others", () => {
                    const [c1, c2] = synced({a: rows(), b: []});
                    // the client that removed the object can recreate it
                    c2.get("/a").splice(0, 1);
                    c1.get("/b").push(c1.get("/a").shift());
                    c1.get("/a").push(5);
                    const {changes} = json(c1.getChangesForClient(c2.getClientID()));
                    assert.equal(changes.b.v[0].f.x, 0);
                    assert.deepEqual(changes.a.v[1], stub(c1, "/a/1"));
                    send(c1, c2);
                    assert.deepEqual(c2.getData(), c1.getData());
                });

                it("should move an object that the remote only sent a stub of", (t) => {
                    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                    const [c1, c2] = synced({a: [{o: 1}, {o: 2}], b: [{o: 3}]});
                    // c1 moves it, and passes on the move, then c2 sends a stub of it from the old place
                    c1.get("/b").push(c1.get("/a").shift());
                    // the change of c2 is newer, so the primitive value it adds is kept
                    t.mock.timers.tick(2000);
                    c2.get("/a").push(5);
                    send(c2, c1);
                    send(c1, c2);
                    assert.deepEqual(c1.getData(), {a: [{o: 2}, 5], b: [{o: 3}, {o: 1}]});
                    assert.deepEqual(c2.getData(), c1.getData());
                });

                it("should not create an object from a stub", () => {
                    const [c1, c2] = synced({a: [{o: 1}]});
                    // a client goes back to an older saved state, after it let others know it received the changes
                    const saved = json(c2.getChanges());
                    c1.get("/a").push({o: 2});
                    send(c1, c2);
                    send(c2, c1);
                    c1.get("/a").push(3);
                    const restored = minisync.restore(saved);
                    send(c1, restored);
                    assert.deepEqual(restored.getData(), {a: [{o: 1}, 3]});
                });

                it("should not create an object from a stub inside of a changed object", () => {
                    const [c1, c2] = synced({a: [{o: 1}]});
                    const saved = json(c2.getChanges());
                    c1.get("/a").push({o: 2, l: [{x: 1}]});
                    send(c1, c2);
                    send(c2, c1);
                    c1.get("/a").push(3);
                    c1.get("/a/1").set("/o", 4);
                    c1.get("/a/1/l").push(5);
                    const restored = minisync.restore(saved);
                    send(c1, restored);
                    assert.deepEqual(restored.getData(), {a: [{o: 1}, {o: 4, l: [5]}, 3]});
                });

                it("should send a moved array completely", () => {
                    const [c1, c2] = synced({a: [[{x: 1}, 2], 3], b: {}});
                    c2.get("/a").splice(0, 1);
                    c1.get("/b").set("/k", c1.get("/a").shift());
                    send(c1, c2);
                    assert.deepEqual(c2.getData(), {a: [3], b: {k: [{x: 1}, 2]}});
                });

                it("should restore an array from a full snapshot in order", () => {
                    const [c1] = synced({a: rows()});
                    assert.deepEqual(minisync.restore(json(c1.getChanges())).getData(), c1.getData());
                });
            });

            it("should pass on the removal of an object", () => {
                const [c1, c2] = synced({o: {x: 1}, p: {y: 1}});
                c1.remove("o");
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {p: {y: 1}});
            });

            it("should pass on the removal of the last value of an object", () => {
                const [c1, c2] = synced({o: {x: 1}});
                c1.get("/o").remove("x");
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {o: {}});
            });

            it("should keep unchanged objects when another value changes", () => {
                const [c1, c2] = synced({a: 1, o: {x: 1}, l: [1]});
                c1.set("/a", 2);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {a: 2, o: {x: 1}, l: [1]});
            });

            it("should discard the old contents of a replaced object or array", () => {
                const [c1, c2] = synced({o: {x: 1, n: {y: 1}}, a: [{z: 1}, 2]});
                c1.set("/o", {x: 2});
                c1.set("/a", [3]);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {o: {x: 2}, a: [3]});
            });

            it("should synchronize an array that was emptied", () => {
                const [c1, c2] = synced({a: [1, 2, {o: 1}, 3]});
                c1.set("/a", []);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {a: []});
            });

            it("should replace an object in an array by a value", () => {
                const [c1, c2] = synced({a: [1, {o: 1}, 2]});
                c1.set("/a/1", 8);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {a: [1, 8, 2]});
            });

            it("should replace a removed object by a new object", () => {
                const [c1, c2] = synced({o: {x: 1}});
                c1.remove("o");
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                c1.set("/o", {y: 1});
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {o: {y: 1}});
            });

            it("should pass on the removal of an array", () => {
                const [c1, c2] = synced({a: [1, {o: 1}], c: 1});
                c1.remove("a");
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {c: 1});
            });

            it("should let a newer replacement win over a concurrent edit", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1, y: 1}});
                c2.set("/o/x", 2);
                t.mock.timers.tick(2000);
                c1.set("/o", {z: 1});
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), {o: {z: 1}});
                assert.deepEqual(c2.getData(), {o: {z: 1}});
            });

            it("should let a replacement win over a newer edit inside the replaced object", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1, y: 1}});
                c1.set("/o", {z: 1});
                t.mock.timers.tick(2000);
                // an edit inside an object doesn't change the key of the object
                c2.set("/o/x", 2);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), {o: {z: 1}});
                assert.deepEqual(c2.getData(), {o: {z: 1}});
            });

            it("should pass on new objects and arrays to a third client", () => {
                const [c1, c2, c3] = synced({c: 1}, 3);
                c1.set("/o", {});
                c1.set("/a", []);
                c1.set("/p", {x: 1, n: {}});
                c1.set("/b", [1, {y: 1}, []]);
                send(c1, c2);
                send(c2, c3);
                assert.deepEqual(c3.getData(), c1.getData());
            });

            it("should pass on merged changes to a third client", () => {
                const [c1, c2, c3] = synced({o: {x: 1, y: 1}, a: [1, {z: 1}], b: [1, 2]}, 3);
                c1.set("/o/x", 2);
                c1.get("/o").remove("y");
                c1.get("/a").push(3);
                c1.get("/b").splice(0, 1);
                send(c1, c2);
                send(c2, c3);
                assert.deepEqual(c3.getData(), c1.getData());
            });

            it("should pass on merged changes in a full snapshot", () => {
                const [c1, c2] = synced({c: 1});
                c1.set("/o", {});
                c1.set("/a", []);
                c1.set("/p", {x: 1});
                send(c1, c2);
                const c3 = minisync.create(json(c2.getChanges()));
                assert.deepEqual(c3.getData(), c1.getData());
            });

            for (const [method, change, expected] of [
                ["push", (a: SyncableArray) => a.push(2), [1, 3, 2]],
                ["unshift", (a: SyncableArray) => a.unshift(2), [2, 1, 3]],
                ["reverse", (a: SyncableArray) => a.reverse(), [3, 1]],
                ["sort", (a: SyncableArray) => a.sort((x: number, y: number) => y - x), [3, 1]]
            ] as const) {
                it(`should let a newer ${method} win over a concurrent change`, (t) => {
                    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                    const [c1, c2] = synced({a: [1, 3]});
                    t.mock.timers.tick(2000);
                    c2.set("/a/0", 5);
                    t.mock.timers.tick(2000);
                    change(c1.get("/a"));
                    send(c1, c2);
                    send(c2, c1);
                    assert.deepEqual(c1.getData(), {a: expected});
                    assert.deepEqual(c2.getData(), {a: expected});
                });
            }

            it("should merge an array change that also removed an object", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [{o: 1}, 1]});
                c1.get("/a").splice(0, 1);
                c1.get("/a").push(2);
                t.mock.timers.tick(2000);
                // c2 didn't change the array, so there is no conflict
                send(c1, c2);
                assert.deepEqual(c2.getData(), {a: [1, 2]});
            });

            // three clients that never synchronized after the first one created the document
            const unsynced = (data: object) => {
                const c1 = minisync.create(data);
                return [c1, minisync.create(json(c1.getChanges())), minisync.create(json(c1.getChanges()))];
            };
            const syncAll = (clients: ReturnType<typeof minisync.create>[]) => {
                for (let round = 0; round < 3; round++) {
                    for (const from of clients) for (const to of clients) if (from !== to) send(from, to);
                }
            };

            it("should pass on a newer array change that didn't change the array where it is passed on", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c0, c1, c2] = unsynced({b: {x: 0}});
                const step = (run: () => void) => { t.mock.timers.tick(1000); run(); };
                step(() => c2.set("/b", []));
                step(() => send(c2, c1));
                step(() => c1.get("/b").push(1));
                step(() => send(c1, c0));
                step(() => send(c0, c1));
                // c2 already had the empty array, but must pass on that it is newer than the array of c0
                step(() => c1.get("/b").splice(0, 1));
                step(() => send(c1, c2));
                step(() => send(c2, c0));
                syncAll([c0, c1, c2]);
                for (const client of [c0, c1, c2]) assert.deepEqual(client.getData(), {b: []});
            });

            it("should not let an older array from a full snapshot win in the same second", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c0, c1, c2] = unsynced({b: {x: 0}, c: 1});
                c2.set("/b", [1, 2]);
                send(c2, c0);
                c0.remove("c");
                c2.get("/b").push(2);
                send(c0, c2);
                send(c0, c1);
                send(c2, c0);
                // c1 never received anything from c2, so it sends the array it has, which is older
                send(c1, c2);
                syncAll([c0, c1, c2]);
                for (const client of [c0, c1, c2]) assert.deepEqual(client.getData(), {b: [1, 2, 2]});
            });

            it("should pass on a merged move to clients that only sync through the merger", (t) => {
                // Minimized fuzzer run (seed 1, run 21, --tabs 0): without the version bump of the placement
                // paths in syncable.ts (mergePlacement, createFromRemote), c1 never learns of the moved map
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                // the run's clock skews, emulated by setting the time before each client's step
                const skew = [0, -38000, 35000];
                let now = Date.UTC(2026, 0, 1);
                const at = (client: number) => {
                    now += 1000;
                    t.mock.timers.setTime(now + skew[client]);
                };
                const c0 = minisync.create({ a: [1, { o: 0 }], b: { x: 0 }, c: 1,
                    l: Array.from({ length: 30 }, (_, i) => (i % 3) ? i : { o: i }),
                    m: Object.fromEntries(Array.from({ length: 10 }, (_, i) => ["k" + i, (i % 2) ? i : { x: i }])),
                    n: { d: { e: [{ o: 1, f: { x: 1 } }], g: { x: 1 } } } });
                setClientID(c0, "c0");
                const c1 = minisync.create(json(c0.getChanges()));
                setClientID(c1, "c1");
                const c2 = minisync.create(json(c0.getChanges()));
                setClientID(c2, "c2");
                const clients = [c0, c1, c2];
                const sync = (from: number, to: number) => {
                    at(to);
                    clients[to].applyChanges(json(clients[from].getChangesForClient(clients[to].getClientID())));
                };
                at(2);
                c2.set("/x", c2.remove("m"));
                sync(2, 0);
                sync(1, 0);
                for (let round = 0; round < 4; round++) {
                    for (let from = 0; from < 3; from++) {
                        for (let to = 0; to < 3; to++) if (from !== to) sync(from, to);
                    }
                }
                for (const client of clients) assert.deepEqual(client.getData(), c0.getData());
            });

            it("should give objects the time at which they were added to an array", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1] = synced({a: []});
                c1.get("/a").push({x: 1});
                c1.get("/a").unshift({y: 1});
                // the second of the change (a time also counts changes in the same second)
                const second = (value: {getTimeStamp(): string}) => value.getTimeStamp().split(".")[0];
                const time = second(c1.get("/a"));
                t.mock.timers.tick(2000);
                assert.equal(second(c1.get("/a/0")), time);
                assert.equal(second(c1.get("/a/1")), time);
            });

            it("should keep the time of a change when passing it on", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2, c3] = synced({o: {x: 1}}, 3);
                c1.set("/o/x", 2);
                t.mock.timers.tick(2000);
                // a later change on c3 wins over the earlier change on c1, also when it is passed on by c2
                c3.set("/o/x", 3);
                t.mock.timers.tick(2000);
                send(c1, c2);
                send(c2, c3);
                send(c3, c2);
                send(c2, c1);
                for (const client of [c1, c2, c3]) assert.deepEqual(client.getData(), {o: {x: 3}});
            });

            it("should keep values of an object when only something inside of it changed", () => {
                // c2 never sent anything to c1 before, but knows what c1 has
                const c1 = minisync.create({o: {x: 1}, c: 1});
                const c2 = minisync.create(json(c1.getChanges()));
                c2.set("/o/x", 2);
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), {o: {x: 2}, c: 1});
            });

            it("should keep a value that replaced an object when another value changed remotely", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1], o: {x: 1}, c: 1});
                c1.set("/a", "s");
                c1.set("/o", 5);
                t.mock.timers.tick(2000);
                // the newer change of c2 wins, but c2 didn't change a and o, so it must not remove them
                c2.set("/c", 2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: "s", o: 5, c: 2});
                send(c1, c2);
                assert.deepEqual(c2.getData(), {a: "s", o: 5, c: 2});
            });

            it("should take a value that replaced an object when the local values win", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1], o: {x: 1}, c: 1});
                c1.set("/a", "s");
                c1.set("/o", 5);
                t.mock.timers.tick(2000);
                c2.set("/c", 2);
                const time = c2.getTimeStamp();
                send(c1, c2);
                assert.deepEqual(c2.getData(), {a: "s", o: 5, c: 2});
                // the local values won, so they keep the time of their change
                assert.equal(c2.getTimeStamp(), time);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: "s", o: 5, c: 2});
            });

            it("should let a value that replaced an object win over a newer edit inside of it", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                c1.set("/o", 5);
                t.mock.timers.tick(2000);
                c2.set("/o/x", 2);
                c2.set("/c", 2);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {o: 5, c: 2});
                assert.deepEqual(c2.getData(), {o: 5, c: 2});
            });

            it("should keep an object added remotely when the local values win", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({c: 1});
                c1.set("/n", {x: 1});
                t.mock.timers.tick(2000);
                c2.set("/c", 2);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {n: {x: 1}, c: 2});
                assert.deepEqual(c2.getData(), {n: {x: 1}, c: 2});
            });

            for (const [winner, expected] of [["value", "s"], ["object", {x: 1}]] as const) {
                it(`should let a newer ${winner} win when a key gets a new object and a value concurrently`, (t) => {
                    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                    const [c1, c2] = synced({a: 1});
                    const [first, second] = (winner === "value") ? [c1, c2] : [c2, c1];
                    if (first === c1) c1.set("/a", {x: 1}); else c2.set("/a", "s");
                    t.mock.timers.tick(2000);
                    if (second === c1) c1.set("/a", {x: 1}); else c2.set("/a", "s");
                    send(c1, c2);
                    send(c2, c1);
                    assert.deepEqual(c1.getData(), {a: expected});
                    assert.deepEqual(c2.getData(), {a: expected});
                });
            }

            for (const [newer, expected] of [["removal", {c: 2}], ["value", {o: 5, c: 2}]] as const) {
                for (const firstSender of [1, 2]) {
                    it(`should let a newer ${newer} win when an object is removed and replaced by a value ` +
                        `concurrently (c${firstSender} sends first)`, (t) => {
                        t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                        const [c1, c2] = synced({o: {x: 1}, c: 1});
                        const replace = () => c1.set("/o", 5);
                        const remove = () => { c2.remove("o"); c2.set("/c", 2); };
                        (newer === "removal" ? replace : remove)();
                        t.mock.timers.tick(2000);
                        (newer === "removal" ? remove : replace)();
                        const [first, second] = (firstSender === 1) ? [c1, c2] : [c2, c1];
                        send(first, second);
                        send(second, first);
                        send(first, second);
                        assert.deepEqual(c1.getData(), expected);
                        assert.deepEqual(c2.getData(), expected);
                    });
                }
            }

            it("should remove an object that was replaced remotely by an object that was removed", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                t.mock.timers.tick(2000);
                c1.set("/o", [1]);
                c1.remove("o");
                send(c1, c2);
                assert.deepEqual(c2.getData(), {c: 1});
            });

            it("should remove an object that was replaced remotely by a value that was removed", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                t.mock.timers.tick(2000);
                c1.set("/o", 7);
                c1.remove("o");
                send(c1, c2);
                assert.deepEqual(c2.getData(), {c: 1});
            });

            for (const newer of ["removal", "replacement"]) {
                it(`should let a newer ${newer} win when an object is removed and replaced concurrently`, (t) => {
                    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                    const [c1, c2] = synced({a: [1], c: 1});
                    const replace = () => c1.set("/a", [2]);
                    const remove = () => c2.remove("a");
                    (newer === "removal" ? replace : remove)();
                    t.mock.timers.tick(2000);
                    (newer === "removal" ? remove : replace)();
                    send(c1, c2);
                    send(c2, c1);
                    const expected = (newer === "removal") ? {c: 1} : {a: [2], c: 1};
                    assert.deepEqual(c1.getData(), expected);
                    assert.deepEqual(c2.getData(), expected);
                });
            }

            it("should remove a value when an object that replaced it was removed", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2, c3] = synced({c: 1}, 3);
                t.mock.timers.tick(2000);
                c3.set("/c", []);
                send(c3, c1);
                t.mock.timers.tick(2000);
                // removing the array doesn't change its parent, so c2 receives the removal without the other values
                c1.remove("c");
                send(c1, c2);
                assert.deepEqual(c2.getData(), {});
            });

            for (const [how, initial, removeIt] of [
                ["an object that was removed", {x: 1}, (c: Document) => c.remove("o")],
                ["an array that was removed", [1], (c: Document) => c.remove("o")],
                ["an object that was replaced by a removed object", {x: 1}, (c: Document) => { c.set("/o", [9]); c.remove("o"); }],
                ["an object that was replaced by a removed value", {x: 1}, (c: Document) => { c.set("/o", 7); c.remove("o"); }]
            ] as const) {
                it(`should pass on the removal of ${how} with the time it was removed`, (t) => {
                    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                    const [c1, c2, c3] = synced({o: initial, c: 1}, 3);
                    removeIt(c2);
                    t.mock.timers.tick(2000);
                    c3.set("/o", [2]);
                    t.mock.timers.tick(2000);
                    // c1 receives the removal later, but it is still older than the array of c3
                    send(c2, c1);
                    assert.deepEqual(c1.getData(), {c: 1});
                    send(c1, c3);
                    assert.deepEqual(c3.getData().o, [2]);
                });
            }

            it("should let a newer removal win over a value that replaced the object", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                c1.set("/o", 5);
                t.mock.timers.tick(2000);
                // removing the object doesn't change the time of its parent
                c2.remove("o");
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {c: 1});
                assert.deepEqual(c2.getData(), {c: 1});
            });

            it("should let the removal of a value that replaced an object win over a newer edit inside of it", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                c2.set("/o", 7);
                c2.remove("o");
                t.mock.timers.tick(2000);
                c1.set("/o/x", 2);
                send(c2, c1);
                send(c1, c2);
                assert.deepEqual(c1.getData(), {c: 1});
                assert.deepEqual(c2.getData(), {c: 1});
            });

            it("should remove an object that was replaced by a removed value when the local values win", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                c2.set("/o", 7);
                c2.remove("o");
                t.mock.timers.tick(2000);
                c1.set("/c", 2);
                send(c2, c1);
                send(c1, c2);
                assert.deepEqual(c1.getData(), {c: 2});
                assert.deepEqual(c2.getData(), {c: 2});
            });

            it("should keep a value set after receiving the removal of the object it replaced", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                c2.remove("o");
                send(c2, c1);
                c1.set("/o", 5);
                t.mock.timers.tick(2000);
                // c2 sends the removed object again as a stub, because c2 changed another value
                c2.set("/c", 2);
                send(c2, c1);
                send(c1, c2);
                assert.deepEqual(c1.getData(), {o: 5, c: 2});
                assert.deepEqual(c2.getData(), {o: 5, c: 2});
            });

            it("should not replace a value by an unchanged object sent without its values", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const c1 = minisync.create({a: [1], c: 1});
                const [c2, c3] = [1, 2].map(() => minisync.create(json(c1.getChanges())));
                c3.get("/a").push(1);
                send(c3, c1);
                t.mock.timers.tick(2000);
                c2.set("/a", 5);
                send(c2, c3);
                t.mock.timers.tick(2000);
                // c3 learns through c2 that c1 has its array, so c1 sends it as a stub, which must not replace a
                c1.set("/c", 2);
                for (let round = 0; round < 3; round++) {
                    for (const from of [c1, c2, c3]) for (const to of [c1, c2, c3]) if (from !== to) send(from, to);
                }
                for (const client of [c2, c3]) assert.deepEqual(client.getData(), c1.getData());
            });

            it("should not bring back a replaced object from a full snapshot", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                // c1 never received anything from c2, so it sends all of its data
                const c1 = minisync.create({a: [1, {o: 0}], o: {x: 1}});
                const c2 = minisync.create(json(c1.getChanges()));
                c2.set("/a", [{o: 1}, 3]);
                c2.set("/o", 5);
                send(c1, c2);
                assert.deepEqual(c2.getData(), {a: [{o: 1}, 3], o: 5});
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: [{o: 1}, 3], o: 5});
            });

            it("should keep objects added remotely when the local array change wins", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1]});
                c1.get("/a").push({o: 1});
                t.mock.timers.tick(2000);
                c2.set("/a/0", 2);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: [2, {o: 1}]});
                assert.deepEqual(c2.getData(), {a: [2, {o: 1}]});
            });

            it("should keep objects added remotely between objects when the local array change wins", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [{o: 1}, 1, {o: 2}]});
                c1.get("/a").splice(1, 0, {o: 3});
                t.mock.timers.tick(2000);
                c2.set("/a/1", 5);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: [{o: 1}, 5, {o: 3}, {o: 2}]});
                assert.deepEqual(c2.getData(), {a: [{o: 1}, 5, {o: 3}, {o: 2}]});
            });

            it("should keep objects added on both sides in the same order", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1]});
                c1.get("/a").push({o: 1}, {o: 3});
                c2.get("/a").push({o: 2});
                t.mock.timers.tick(2000);
                c2.set("/a/0", 5);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: [5, {o: 2}, {o: 1}, {o: 3}]});
                assert.deepEqual(c2.getData(), {a: [5, {o: 2}, {o: 1}, {o: 3}]});
            });

            it("should not bring back an object removed locally when the local array change wins", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1, {o: 1}]});
                c2.set("/a/0", 2);
                t.mock.timers.tick(2000);
                c1.get("/a").splice(1, 1);
                send(c2, c1);
                send(c1, c2);
                // the newer removal wins over the older change of a value
                assert.deepEqual(c1.getData(), {a: [1]});
                assert.deepEqual(c2.getData(), {a: [1]});
            });

            it("should not bring back an object removed locally when the remote array change wins", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1, {o: 1}]});
                c1.get("/a").splice(1, 1);
                t.mock.timers.tick(2000);
                c2.set("/a/0", 2);
                send(c2, c1);
                send(c1, c2);
                assert.deepEqual(c1.getData(), {a: [2]});
                assert.deepEqual(c2.getData(), {a: [2]});
            });

            it("should pass on the removal of an object from an array it never had", () => {
                const [c1, c2, c3] = synced({c: 1}, 3);
                c1.set("/a", [{o: 1}, 3]);
                send(c1, c3);
                c3.get("/a").splice(0, 1);
                // c2 receives the array without the object, and passes on its removal to c1
                send(c3, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {c: 1, a: [3]});
            });

            it("should record the removal of an object it never had only once", () => {
                const [c1, c2, c3] = synced({c: 1}, 3);
                c1.set("/a", [{o: 1}, 3]);
                send(c1, c3);
                c3.get("/a").splice(0, 1);
                // c2 receives the same removal twice, the second time it must not change anything
                send(c3, c2);
                send(c3, c1);
                const version = c2.getDocVersion();
                send(c1, c2);
                assert.equal(Object.keys(c2.get("/a").getRemoved()).length, 1);
                assert.equal(c2.getDocVersion(), version);
            });
        });

        describe("unusual values", () => {
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));

            it("should synchronize null values", () => {
                const c1 = minisync.create({n: null, o: {m: null}});
                const c2 = minisync.create(json(c1.getChanges()));
                assert.deepEqual(c2.getData(), {n: null, o: {m: null}});
            });

            it("should ignore changes to an object that was removed locally", () => {
                const c1 = minisync.create({o: {x: 1}});
                const c2 = minisync.create(json(c1.getChanges()));
                c1.remove("o");
                c2.set("/o/x", 2);
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), {});
            });

            it("should change an array into an object", () => {
                const c1 = minisync.create({a: [1]});
                const c2 = minisync.create(json(c1.getChanges()));
                c1.set("/a", {x: 1});
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {a: {x: 1}});
            });
        });

        describe("array synchronization", () => {
            it("should initialize from a changes object", () => {
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(c1.getChanges());
                compareObjects(getData(c1), getData(c2));
            });

            it("should merge the values between objects", () => {
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(c1.getChanges());
                c1.get("/a").splice(2, 0, 3, 4);
                c1.get("/a").splice(1, 0, 1, 2);
                c1.get("/a").push(5);
                c2.applyChanges(c1.getChanges());
                assert.deepEqual(c2.getData(), {a: [{o: 1}, 1, 2, {o: 2}, 3, 4, {o: 3}, 5]});
            });

            it("should replace the values between objects with the remote values", () => {
                const c1 = minisync.create({a: [{o: 1}, "test", {o: 2}]});
                const c2 = minisync.create(c1.getChanges());
                c1.get("/a").splice(1, 1, "test2", "test3");
                c2.applyChanges(c1.getChanges());
                assert.deepEqual(c2.getData(), {a: [{o: 1}, "test2", "test3", {o: 2}]});
            });

            it("should remove values between objects that were removed remotely", () => {
                const c1 = minisync.create({a: [{o: 1}, "test", {o: 2}]});
                const c2 = minisync.create(c1.getChanges());
                c1.get("/a").splice(1, 1);
                c2.applyChanges(c1.getChanges());
                assert.deepEqual(c2.getData(), {a: [{o: 1}, {o: 2}]});
            });

            it("should synchronize primitive values", () => {
                const c1 = minisync.create({a: ["test", 123, false]});
                const c2 = minisync.create(c1.getChanges());
                compareObjects(getData(c1), getData(c2));
                c2.set("/a/1", 321);
                c2.applyChanges(c1.getChanges());
                assert.equal(c2.get("/a/1"), 321);
                c2.get("/a").pop();
                c1.applyChanges(c2.getChanges());
                compareObjects(getData(c1), getData(c2));
            });

            it("should synchronize object values", () => {
                const c1 = minisync.create({a: [{foo: "bar"}, {foo: "baz"}]});
                const c2 = minisync.create(c1.getChanges());
                compareObjects(getData(c1), getData(c2));
                // make sure they"re fully synchronized
                c1.applyChanges(c2.getChanges());
                // this doesn"t update the array, but should still sync
                c2.set("/a/1/foo", {nested: true});
                c1.applyChanges(c2.getChanges());
                compareObjects(getData(c1), getData(c2));
            });

            it("should keep new local object values", () => {
                const c1 = minisync.create({ a: [{o: 1}, {o: 2}]});
                const c2 = minisync.create(c1.getChanges());
                c1.set("/a/1/o", 3);
                c1.get("/a").splice(1, 0, 5);
                c2.get("/a").splice(1, 0, {l: 1});
                c2.applyChanges(c1.getChanges());
                assert.equal(c2.get("/a").length, 4);
                assert.equal(c2.get("/a/0/o"), 1);
                assert.equal(c2.get("/a/1"), 5);
                assert.equal(c2.get("/a/2/l"), 1);
                assert.equal(c2.get("/a/3/o"), 3);
            });

            it("should synchronize in both directions", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const c1 = minisync.create({ a: [{o: 1}, {o: 2}]});
                const c2 = minisync.create(c1.getChanges());
                const a2 = c2.get("/a");
                a2.splice(1, 0, {l: 1});
                a2.unshift({l: 2});
                // the changes of c1 are newer, so its order of the values wins
                t.mock.timers.tick(2000);
                const a1 = c1.get("/a");
                a1.splice(1, 0, {r: 1});
                a1.push({r: 2});
                c2.applyChanges(c1.getChanges());
                // c2.a = [{l:2},{o:1},{r:1},{l:1},{o:2},{r:2}]
                assert.equal(c2.get("/a").length, 6);
                assert.equal(c2.get("/a/0/l"), 2);
                assert.equal(c2.get("/a/1/o"), 1);
                assert.equal(c2.get("/a/2/r"), 1);
                assert.equal(c2.get("/a/3/l"), 1);
                assert.equal(c2.get("/a/4/o"), 2);
                assert.equal(c2.get("/a/5/r"), 2);
                c1.applyChanges(c2.getChanges());
                compareObjects(c1.getData(), c2.getData());
            });

            it("should merge removed objects", () => {
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(c1.getChanges());
                c1.get("/a").splice(1, 1);
                c2.applyChanges(c1.getChanges());
                assert.equal(c2.get("/a").length, 2);
                assert.equal(c2.get("/a/0/o"), 1);
                assert.equal(c2.get("/a/1/o"), 3);
            });

            it("should merge arrays that start with a primitive value", () => {
                const c1 = minisync.create({a: [1, {o: 0}]});
                const c2 = minisync.create(c1.getChanges());
                c1.get("/a").push(2);
                c2.applyChanges(c1.getChanges());
                assert.deepEqual(c2.getData(), {a: [1, {o: 0}, 2]});
            });

            it("should merge a new order of objects", () => {
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(c1.getChanges());
                c1.get("/a").reverse();
                c2.applyChanges(c1.getChanges());
                assert.deepEqual(c2.getData(), {a: [{o: 3}, {o: 2}, {o: 1}]});
            });

            it("should let the newer concurrent array reorder win when the older side syncs first", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const json = (o: unknown) => JSON.parse(JSON.stringify(o));
                // A reverses first, B reorders two seconds later (newer)
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(json(c1.getChanges()));
                c1.applyChanges(json(c2.getChanges()));
                c2.applyChanges(json(c1.getChanges()));
                // c1 reverses at T+0
                c1.get("/a").reverse();
                t.mock.timers.tick(2000);
                // c2 moves first to last at T+2s (newer): [2,3,1]
                const first = c2.get("/a").splice(0, 1)[0];
                c2.get("/a").push(first);
                // Sync A to B first, then back
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), c2.getData(), "clients should converge");
                assert.deepEqual(c1.getData(), {a: [{o: 2}, {o: 3}, {o: 1}]}, "newer order should win");
            });

            it("should let the newer concurrent array reorder win when the newer side syncs first", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const json = (o: unknown) => JSON.parse(JSON.stringify(o));
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(json(c1.getChanges()));
                c1.applyChanges(json(c2.getChanges()));
                c2.applyChanges(json(c1.getChanges()));
                c1.get("/a").reverse();
                t.mock.timers.tick(2000);
                const first = c2.get("/a").splice(0, 1)[0];
                c2.get("/a").push(first);
                // Sync B to A first, then back
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c1.getData(), c2.getData(), "clients should converge");
                assert.deepEqual(c1.getData(), {a: [{o: 2}, {o: 3}, {o: 1}]}, "newer order should win");
            });

            it("should converge when crossing messages carry concurrent array reorders", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const json = (o: unknown) => JSON.parse(JSON.stringify(o));
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(json(c1.getChanges()));
                c1.applyChanges(json(c2.getChanges()));
                c2.applyChanges(json(c1.getChanges()));
                c1.get("/a").reverse();
                t.mock.timers.tick(2000);
                const first = c2.get("/a").splice(0, 1)[0];
                c2.get("/a").push(first);
                // Both generate changes before either applies
                const changes1 = json(c1.getChangesForClient(c2.getClientID()));
                const changes2 = json(c2.getChangesForClient(c1.getClientID()));
                c1.applyChanges(changes2);
                c2.applyChanges(changes1);
                assert.deepEqual(c1.getData(), c2.getData(), "should converge after one round");
                // And stay the same in the next round
                const next1 = json(c1.getChangesForClient(c2.getClientID()));
                const next2 = json(c2.getChangesForClient(c1.getClientID()));
                c1.applyChanges(next2);
                c2.applyChanges(next1);
                assert.deepEqual(c1.getData(), c2.getData(), "should stay converged");
            });

            it("should converge on concurrent array reorders with equal times", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const json = (o: unknown) => JSON.parse(JSON.stringify(o));
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(json(c1.getChanges()));
                c1.applyChanges(json(c2.getChanges()));
                c2.applyChanges(json(c1.getChanges()));
                // Both change at the same time
                c1.get("/a").reverse();
                const first = c2.get("/a").splice(0, 1)[0];
                c2.get("/a").push(first);
                // Crossing messages
                const changes1 = json(c1.getChangesForClient(c2.getClientID()));
                const changes2 = json(c2.getChangesForClient(c1.getClientID()));
                c1.applyChanges(changes2);
                c2.applyChanges(changes1);
                assert.deepEqual(c1.getData(), c2.getData(), "should converge with equal times");
                // And stay converged
                const next1 = json(c1.getChangesForClient(c2.getClientID()));
                const next2 = json(c2.getChangesForClient(c1.getClientID()));
                c1.applyChanges(next2);
                c2.applyChanges(next1);
                assert.deepEqual(c1.getData(), c2.getData(), "should stay converged with equal times");
            });

            it("should converge on concurrent changes of primitive values with equal times", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const json = (o: unknown) => JSON.parse(JSON.stringify(o));
                const c1 = minisync.create({set: [1, 2], push: [1], mixed: [{o: 1}, 1, {o: 2}]});
                const c2 = minisync.create(json(c1.getChanges()));
                c1.applyChanges(json(c2.getChanges()));
                c2.applyChanges(json(c1.getChanges()));
                c1.set("/set/0", 5);
                c2.set("/set/0", 6);
                c1.get("/push").push(5);
                c2.get("/push").push(6);
                c1.get("/mixed").reverse();
                c2.set("/mixed/1", 7);
                let previous: unknown;
                for (let round = 0; round < 3; round++) {
                    // crossing messages: both generate changes before either applies
                    const changes1 = json(c1.getChangesForClient(c2.getClientID()));
                    const changes2 = json(c2.getChangesForClient(c1.getClientID()));
                    c1.applyChanges(changes2);
                    c2.applyChanges(changes1);
                    assert.deepEqual(c1.getData(), c2.getData(), `should converge in round ${round}`);
                    if (round) assert.deepEqual(c1.getData(), previous, "should stay the same");
                    previous = c1.getData();
                }
            });

            it("should keep objects added on each side during concurrent reorders", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const json = (o: unknown) => JSON.parse(JSON.stringify(o));
                const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.create(json(c1.getChanges()));
                c1.applyChanges(json(c2.getChanges()));
                c2.applyChanges(json(c1.getChanges()));
                // c1 reverses and adds an object
                c1.get("/a").reverse();
                c1.get("/a").push({o: 4});
                t.mock.timers.tick(2000);
                // c2 reorders and adds a different object
                const first = c2.get("/a").splice(0, 1)[0];
                c2.get("/a").push(first);
                c2.get("/a").push({o: 5});
                // Crossing messages
                const changes1 = json(c1.getChangesForClient(c2.getClientID()));
                const changes2 = json(c2.getChangesForClient(c1.getClientID()));
                c1.applyChanges(changes2);
                c2.applyChanges(changes1);
                assert.deepEqual(c1.getData(), c2.getData(), "should converge");
                const ids = (c1.getData().a as {o: number}[]).map((v) => v.o).sort();
                assert.deepEqual(ids, [1, 2, 3, 4, 5], "both added objects should be kept");
            });

            it("should remove the primitive values around objects that were removed remotely", () => {
                const c1 = minisync.create({a: [1, {o: 1}, 2, {o: 2}, 3]});
                const c2 = minisync.create(c1.getChanges());
                c1.applyChanges(c2.getChanges());
                c1.get("/a").splice(0, 1);
                c1.get("/a").splice(1, 1);
                c1.get("/a").pop();
                // c1.a = [{o: 1}, {o: 2}]
                c2.applyChanges(JSON.parse(JSON.stringify(c1.getChangesForClient(c2.getClientID()))));
                assert.deepEqual(c2.getData(), c1.getData());
            });

            it("should keep unchanged objects in place when primitive values change", () => {
                const c1 = minisync.create({a: [1, 2, {foo: "bar"}, 4, 5]});
                const c2 = minisync.create(c1.getChanges());
                c2.set("/a/0", "changed");
                c1.applyChanges(JSON.parse(JSON.stringify(c2.getChangesForClient(c1.getClientID()))));
                assert.deepEqual(c1.getData(), {a: ["changed", 2, {foo: "bar"}, 4, 5]});
            });

            it("should synchronize nested arrays", () => {
                const data = {a: [[1, 2], {list: [3, [4]]}]};
                const c1 = minisync.create(structuredClone(data));
                const c2 = minisync.create(JSON.parse(JSON.stringify(c1.getChanges())));
                assert.deepEqual(c2.getData(), data);
            });
        });
    });

    describe("persistence", () => {
        it("should persist and restore", () => {
            const o1 = minisync.create({
                foo: "bar",
                baz: [
                    "quu",
                    { qux: "xyzzy"}
                ]
            });
            // create a remote client state
            o1.getChangesForClient("alice");
            const s = JSON.parse(JSON.stringify(o1.getChanges()));
            const o2 = minisync.restore(s);
            // o1 and o2 should be identical
            assert.equal(o2.getClientID(), o1.getClientID());
            assert.equal(o2.getDocVersion(), o1.getDocVersion());
            compareObjects(getData(o1), getData(o2), true);
        });

        it("should include empty objects and arrays in a changes object", () => {
            const data = {foo: {bar: []}, empty: {}, a: [{}]};
            const s = JSON.parse(JSON.stringify(minisync.create(structuredClone(data)).getChanges()));
            assert.notEqual(s.changes, null);
            assert.deepEqual(minisync.create(s).getData(), data);
            assert.deepEqual(minisync.restore(s).getData(), data);
        });

        it("should persist and restore data received from another client", () => {
            const data = {a: [1, 2], o: {x: 1}};
            const c1 = minisync.create(structuredClone(data));
            const c2 = minisync.create(JSON.parse(JSON.stringify(c1.getChanges())));
            assert.deepEqual(minisync.restore(JSON.parse(JSON.stringify(c2.getChanges()))).getData(), data);
        });
    });

    describe("moves", () => {
        const json = (o: unknown) => JSON.parse(JSON.stringify(o));
        type Doc = ReturnType<typeof minisync.create>;
        // clients that have the same data, and know which data the others have
        function synced(data: object, count = 2): Doc[] {
            const first = minisync.create(structuredClone(data));
            const others = Array.from({length: count - 1}, () => minisync.create(json(first.getChanges())));
            for (const other of others) first.applyChanges(json(other.getChanges()));
            for (const one of others) {
                for (const other of others) if (one !== other) one.applyChanges(json(other.getChanges()));
            }
            return [first, ...others];
        }
        const send = (from: Doc, to: Doc) => to.applyChanges(json(from.getChangesForClient(to.getClientID())));
        // synchronize all clients with each other until they have the same data
        const settle = (clients: Doc[]) => {
            for (let round = 0; round < 3; round++) {
                for (const from of clients) for (const to of clients) if (from !== to) send(from, to);
            }
            for (const client of clients) assert.deepEqual(client.getData(), clients[0].getData());
        };

        it("should keep the identity of an object moved in an array", () => {
            const [c1, c2] = synced({a: [{x: 1}, {x: 2}, {x: 3}]});
            const id = c1.get("/a/0").getID();
            const a = c1.get("/a");
            a.splice(2, 0, ...a.splice(0, 1));
            assert.deepEqual(c1.getData(), {a: [{x: 2}, {x: 3}, {x: 1}]});
            assert.equal(c1.get("/a/2").getID(), id);
            send(c1, c2);
            assert.deepEqual(c2.getData(), {a: [{x: 2}, {x: 3}, {x: 1}]});
            assert.equal(c2.get("/a/2").getID(), id);
        });

        it("should move objects between arrays and objects", () => {
            const [c1, c2] = synced({a: [{x: 1}, {x: 2}], o: {p: {y: 1}}});
            const [x1, p] = [c1.get("/a/0").getID(), c1.get("/o/p").getID()];
            c1.set("/b", []);
            c1.get("/b").push(c1.get("/a").shift());
            c1.get("/a").push(c1.get("/o").remove("p"));
            assert.deepEqual(c1.getData(), {a: [{x: 2}, {y: 1}], o: {}, b: [{x: 1}]});
            send(c1, c2);
            assert.deepEqual(c2.getData(), {a: [{x: 2}, {y: 1}], o: {}, b: [{x: 1}]});
            assert.equal(c2.getByID(x1), c2.get("/b/0"));
            assert.equal(c2.getByID(p), c2.get("/a/1"));
        });

        it("should move through a proxy", () => {
            const [c1, c2] = synced({a: [{x: 1}, {x: 2}], b: []});
            const p = c1.getProxy();
            const id = c1.get("/a/1").getID();
            p.b.push(...p.a.splice(1, 1));
            p.o = p.b.pop();
            assert.deepEqual(c1.getData(), {a: [{x: 1}], b: [], o: {x: 2}});
            assert.equal(c1.get("/o").getID(), id);
            send(c1, c2);
            assert.equal(c2.get("/o").getID(), id);
        });

        it("should copy an object that is in the document, or put in it before it was removed", () => {
            const doc = minisync.create({a: [{x: 1}], o: {p: {y: 1}}});
            const x = doc.get("/a/0");
            doc.get("/a").push(x);
            assert.notEqual(doc.get("/a/1").getID(), x.getID());
            // insert, then remove, is a copy (it was in the document when it was inserted)
            doc.set("/q", doc.get("/o/p"));
            const removed = doc.get("/o").remove("p");
            assert.notEqual(doc.get("/q").getID(), removed.getID());
            assert.deepEqual(doc.getData(), {a: [{x: 1}, {x: 1}], o: {}, q: {y: 1}});
        });

        it("should copy an object of another document", () => {
            const doc = minisync.create({a: []});
            const other = minisync.create({o: {x: 1}});
            const removed = other.remove("o");
            doc.get("/a").push(removed);
            assert.notEqual(doc.get("/a/0").getID(), removed.getID());
            assert.deepEqual(doc.getData(), {a: [{x: 1}]});
        });

        it("should not put an object inside of itself", () => {
            const doc = minisync.create({o: {p: {q: {}}}});
            const o = doc.remove("o");
            assert.throws(() => o.get("/p/q").set("/o", o));
            assert.throws(() => o.set("/o", o));
        });

        it("should keep an edit made while it was moved", () => {
            const [c1, c2] = synced({a: [{x: 1}], b: []});
            c1.get("/b").push(c1.get("/a").pop());
            c2.set("/a/0/x", 2);
            settle([c1, c2]);
            assert.deepEqual(c1.getData(), {a: [], b: [{x: 2}]});
        });

        it("should keep the newest of two moves of the same object", (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2] = synced({a: [{x: 1}], b: [], o: {}});
            c1.get("/b").push(c1.get("/a").pop());
            t.mock.timers.tick(2000);
            c2.get("/o").set("/k", c2.get("/a").pop());
            settle([c1, c2]);
            assert.deepEqual(c1.getData(), {a: [], b: [], o: {k: {x: 1}}});
        });

        it("should let a removal win over an edit", () => {
            const [c1, c2] = synced({a: [{x: 1}]});
            c1.get("/a").pop();
            c2.set("/a/0/x", 2);
            settle([c1, c2]);
            assert.deepEqual(c1.getData(), {a: []});
        });

        it("should let a move to another place win over a removal", (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2] = synced({a: [{x: 1}], b: []});
            c2.get("/b").push(c2.get("/a").pop());
            t.mock.timers.tick(2000);
            c1.get("/a").pop();
            settle([c1, c2]);
            assert.deepEqual(c1.getData(), {a: [], b: [{x: 1}]});
        });

        it("should let a newer value of a key win over an object moved there", (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2] = synced({a: [{x: 1}], o: {}});
            c1.get("/o").set("/k", c1.get("/a").pop());
            t.mock.timers.tick(2000);
            c2.set("/o/k", 5);
            settle([c1, c2]);
            assert.deepEqual(c1.getData(), {a: [], o: {k: 5}});
        });

        it("should move an object back to where it was", () => {
            const [c1, c2] = synced({a: [{x: 1}, 2], b: []});
            const id = c1.get("/a/0").getID();
            c1.get("/b").push(c1.get("/a").shift());
            send(c1, c2);
            c1.get("/a").unshift(c1.get("/b").pop());
            send(c1, c2);
            assert.deepEqual(c2.getData(), {a: [{x: 1}, 2], b: []});
            assert.equal(c2.get("/a/0").getID(), id);
        });

        it("should not put back an object removed after it was moved, when an old client sends it", () => {
            const [c1, c2, c3] = synced({a: [{x: 1}], b: []}, 3);
            c1.get("/b").push(c1.get("/a").pop());
            send(c1, c2);
            c1.get("/b").pop();
            send(c1, c2);
            // c3 still has the object where it was before it moved, and sends an edit of it
            c3.set("/a/0/x", 2);
            settle([c1, c2, c3]);
            assert.deepEqual(c1.getData(), {a: [], b: []});
        });

        it("should keep objects when concurrent moves put them inside of each other", (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2] = synced({p: {name: "p"}, q: {name: "q"}});
            c1.get("/q").set("/child", c1.remove("p"));
            t.mock.timers.tick(2000);
            c2.get("/p").set("/child", c2.remove("q"));
            settle([c1, c2]);
            // c2 merges the move of p first, and puts p back where it was before merging, then c1 takes that over
            assert.deepEqual(c1.getData(), {p: {name: "p", child: {name: "q"}}});
            assert.deepEqual(c2.getData(), c1.getData());
        });

        it("should keep objects when concurrent moves in arrays put them inside of each other", (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2, c3] = synced({rows: [{n: 1, c: []}, {n: 2, c: []}, {n: 3, c: []}]}, 3);
            const rows = (doc: Doc) => doc.get("/rows");
            c1.get("/rows/1/c").push(rows(c1).shift());
            t.mock.timers.tick(1000);
            c2.get("/rows/2/c").push(rows(c2).splice(1, 1)[0]);
            t.mock.timers.tick(1000);
            c3.get("/rows/0/c").push(rows(c3).pop());
            settle([c1, c2, c3]);
            assert.deepEqual(c2.getData(), c1.getData());
            assert.deepEqual(c3.getData(), c1.getData());
            const json = JSON.stringify(c1.getData());
            for (const n of [1, 2, 3]) assert.ok(json.includes(`"n":${n}`), json);
        });

        it("should not put objects back that are lost inside of each other", () => {
            const [c1, c2] = synced({p: {x: {n: 1}, y: {n: 2}}});
            const x = c1.get("/p/x");
            c1.get("/p/y").set("/in", c1.get("/p").remove("x"));
            c2.get("/p/x").set("/in", c2.get("/p").remove("y"));
            // y can't go back to where it was
            c2.get("/p").set("/y", 5);
            send(c2, c1);
            assert.equal(c1.getByID(x.getID()), null);
            assert.throws(() => c1.get("/p").set("/back", x));
            assert.deepEqual(c1.getData(), {p: {y: 5}});
        });

        it("should make the same choice between moves at the same time, whichever way they travel", (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            let seed = 1;
            const random = (n: number) => {
                seed = (seed * 1103515245 + 12345) & 0x7fffffff;
                return seed % n;
            };
            for (let run = 0; run < 100; run++) {
                const clients = synced({from: [{n: 1}], a: [], b: [], c: []}, 3);
                ["a", "b", "c"].forEach((key, i) => clients[i].get("/" + key).push(clients[i].get("/from").shift()));
                for (let i = 2 + random(8); i > 0; i--) {
                    const from = random(3);
                    send(clients[from], clients[(from + 1 + random(2)) % 3]);
                }
                settle(clients);
                // in one place, not lost
                assert.equal(JSON.stringify(clients[0].getData()).match(/"n":1/g)?.length, 1);
            }
        });

        it("should keep a concurrent move of an object that was removed", (t) => {
            t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
            const [c1, c2] = synced({rows: [{n: 1}, {n: 2}]});
            c1.get("/rows").push(c1.get("/rows").shift());
            t.mock.timers.tick(5000);
            // this removal is later, but it didn't see the move, so it only removes the place it saw
            c2.get("/rows").shift();
            settle([c1, c2]);
            assert.deepEqual(c1.getData(), {rows: [{n: 2}, {n: 1}]});
            assert.deepEqual(c2.getData(), c1.getData());
        });
    });

    describe("lookup by id", () => {
        it("should find objects and arrays anywhere in the document", () => {
            const doc = minisync.create({a: [{x: 1}, [2]], o: {p: {y: 1}}});
            assert.equal(doc.getByID(doc.getID()), doc);
            for (const path of ["/a", "/a/0", "/a/1", "/o", "/o/p"]) {
                const value = doc.get(path);
                assert.equal(doc.getByID(value.getID()), value);
            }
            assert.equal(doc.getByID("unknown"), null);
        });

        it("should find objects after they were added and not after they were removed", () => {
            const doc = minisync.create({a: [], o: {}});
            const unchanged = doc.get("/o").getID();
            assert.equal(doc.getByID(unchanged), doc.get("/o"));
            doc.get("/a").push({x: 1});
            doc.set("/o/p", {y: 1});
            const pushed = doc.get("/a/0").getID();
            const set = doc.get("/o/p").getID();
            assert.equal(doc.getByID(pushed)?.getData().x, 1);
            assert.equal(doc.getByID(set)?.getData().y, 1);
            doc.get("/a").pop();
            doc.remove("o");
            assert.equal(doc.getByID(pushed), null);
            assert.equal(doc.getByID(set), null);
            assert.equal(doc.getByID(unchanged), null);
        });

        it("should find objects after merging", () => {
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));
            const c1 = minisync.create({a: [{x: 1}]});
            const c2 = minisync.create(json(c1.getChanges()));
            const first = c1.get("/a/0").getID();
            assert.equal(c2.getByID(first)?.getData().x, 1);
            c1.get("/a").shift();
            c1.get("/a").push({x: 2});
            const second = c1.get("/a/0").getID();
            c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
            assert.equal(c2.getByID(first), null);
            assert.equal(c2.getByID(second)?.getData().x, 2);
        });
    });

    describe("proxy", () => {
        it("should synchronize after nested changes", () => {
            const o1 = minisync.create({
                foo: "bar",
                bar: [ "quu", {
                    baz: "qux"
                }]
            });
            // does it look right?
            const p = o1.getProxy();
            assert.equal(p.foo, "bar");
            assert.equal(typeOf(p.bar), "array");
            assert.equal(p.bar.length, 2);
            assert.equal(p.bar[0], "quu");
            assert.equal(typeOf(p.bar[1]), "object");
            assert.equal(p.bar[1].baz, "qux");
            // change it, sync it, and check it looks fine
            p.foo = "a";
            p.bar[0] = "b";
            p.bar[1].baz = "c";
            p.quu = "d";
            const c2 = minisync.create(o1.getChanges());
            compareObjects(c2.getData(), {
                foo: "a",
                bar: ["b", {
                    baz: "c"
                }],
                quu: "d"
            });
            delete p.quu;
            c2.applyChanges(o1.getChanges());
            assert.equal(typeOf(c2.getData().quu), "undefined");
        });

        it("should give the same proxy for the same object", () => {
            const p = minisync.create({a: [{x: 1}, {x: 2}], o: {y: 1}}).getProxy();
            assert.equal(p.o, p.o);
            assert.equal(p.a, p.a);
            assert.equal(p.a[1], p.a[1]);
            assert.equal(p.a.indexOf(p.a[1]), 1);
            assert.equal(p.a.lastIndexOf(p.a[0]), 0);
            assert.equal(p.a.indexOf({x: 1}), -1);
        });

        it("should copy an object inserted through its proxy", () => {
            const doc = minisync.create({a: [{x: 1}]});
            const p = doc.getProxy();
            p.a.push(p.a[0]);
            p.a[1].x = 2;
            assert.deepEqual(doc.getData(), {a: [{x: 1}, {x: 2}]});
        });

        describe("should behave like the plain value", () => {
            const json = (o: unknown) => (o === undefined) ? o : JSON.parse(JSON.stringify(o));
            const plain = () => [3, {o: 1}, "x", [1, 2], {o: 2}, null];
            const hasO = (value: AnyValue) => value?.o !== undefined;
            const hasOwnProperty = "hasOwnProperty";

            const reads: Record<string, (a: AnyValue) => unknown> = {
                "at": (a) => [a.at(1), a.at(-2), a.at(9)],
                "concat": (a) => a.concat([7], 8),
                "entries": (a) => [...a.entries()],
                "every": (a) => [a.every(hasO), a.every((v: AnyValue) => v !== 7)],
                "filter": (a) => a.filter(hasO),
                "find": (a) => a.find(hasO),
                "findIndex": (a) => a.findIndex(hasO),
                "findLast": (a) => a.findLast(hasO),
                "findLastIndex": (a) => a.findLastIndex(hasO),
                "flat": (a) => a.flat(),
                "flatMap": (a) => a.flatMap((v: AnyValue) => [v, 1]),
                "forEach": (a) => { const seen: unknown[] = []; a.forEach((v: AnyValue, i: number) => seen.push(i, v)); return seen; },
                "includes": (a) => [a.includes("x"), a.includes(null), a.includes(a[1]), a.includes({o: 1}), a.includes(7)],
                "indexOf": (a) => [a.indexOf("x"), a.indexOf(a[4]), a.indexOf(a[1], 2), a.indexOf(7)],
                "join": (a) => a.join("-"),
                "keys": (a) => [...a.keys()],
                "lastIndexOf": (a) => [a.lastIndexOf("x"), a.lastIndexOf(a[4]), a.lastIndexOf(a[4], 1)],
                "map": (a) => a.map((v: AnyValue) => [v]),
                "reduce": (a) => a.reduce((sum: unknown[], v: AnyValue) => [v, ...sum], []),
                "reduceRight": (a) => a.reduceRight((sum: unknown[], v: AnyValue) => [v, ...sum], []),
                "slice": (a) => [a.slice(), a.slice(1), a.slice(1, 3), a.slice(-2)],
                "some": (a) => [a.some(hasO), a.some((v: AnyValue) => v === 7)],
                "toReversed": (a) => a.toReversed(),
                "toSorted": (a) => a.toSorted(),
                "toSpliced": (a) => a.toSpliced(1, 2, 7),
                "toString()": (a) => a.toString(),
                "values": (a) => [...a.values()],
                "with": (a) => a.with(1, 7),
                "for..of": (a) => { const seen: unknown[] = []; for (const v of a) seen.push(v); return seen; },
                "spread": (a) => [...a],
                "Array.from": (a) => Array.from(a),
                "Array.isArray": (a) => Array.isArray(a),
                "destructuring": (a) => { const [first, second, ...rest] = a; return [first, second, rest]; },
                "Object.keys": (a) => Object.keys(a),
                "Object.entries": (a) => Object.entries(a),
                "in": (a) => [0 in a, 9 in a, "length" in a, "_s" in a],
                "JSON.stringify": (a) => JSON.stringify(a),
                "[].concat": (a) => ([] as unknown[]).concat(a),
                "hasOwnProperty()": (a) => [a[hasOwnProperty](0), a[hasOwnProperty](9), a[hasOwnProperty]("_s"), Object.hasOwn(a, "_s")],
                "length": (a) => a.length
            };
            for (const [name, read] of Object.entries(reads)) {
                it(`when reading: ${name}`, () => {
                    const doc = minisync.create({a: plain()});
                    const version = doc.getDocVersion();
                    assert.deepEqual(json(read(doc.getProxy().a)), json(read(plain())));
                    assert.equal(doc.getDocVersion(), version);
                });
            }

            const writes: Record<string, (a: AnyValue) => unknown> = {
                "push": (a) => a.push(7, {o: 3}),
                "pop": (a) => a.pop(),
                "shift": (a) => a.shift(),
                "unshift": (a) => a.unshift(7, {o: 3}),
                "splice(start, count, ...values)": (a) => a.splice(1, 2, 7, {o: 3}),
                "splice(start)": (a) => a.splice(2),
                "splice(negative start, count)": (a) => a.splice(-3, 2),
                "splice(start, too many)": (a) => a.splice(4, 9),
                "splice(start past the end, count, value)": (a) => a.splice(9, 1, 7),
                "splice()": (a) => a.splice(),
                "splice(start, undefined)": (a) => a.splice(1, undefined),
                "reverse": (a) => a.reverse(),
                "sort": (a) => a.sort(),
                "sort(compare)": (a) => a.sort((x: AnyValue, y: AnyValue) => String(y?.o).localeCompare(String(x?.o))),
                "fill": (a) => a.fill(0),
                "fill(value, start, end)": (a) => a.fill(7, 1, 3),
                "fill(object)": (a) => a.fill({f: 1}, 4),
                "copyWithin": (a) => a.copyWithin(0, 3),
                "copyWithin(target, start, end)": (a) => a.copyWithin(1, 0, 2),
                "length = shorter": (a) => { a.length = 2; },
                "length = 0": (a) => { a.length = 0; },
                "length = same": (a) => { const {length} = a; a.length = length; },
                "length = longer": (a) => { a.length = 8; },
                "[i] = value": (a) => { a[0] = 7; },
                "[i] = value over an object": (a) => { a[1] = 7; },
                "[i] = object": (a) => { a[0] = {o: 3}; },
                "[i] = object over an object": (a) => { a[1] = {o: 3}; },
                "[length] = value": (a) => { a[a.length] = 7; },
                "[past the end] = value": (a) => { a[8] = 7; },
                "delete [i]": (a) => delete a[0],
                "delete [i] of an object": (a) => delete a[1]
            };
            for (const [name, write] of Object.entries(writes)) {
                it(`when writing, and synchronize it: ${name}`, () => {
                    const doc = minisync.create({a: plain()});
                    const peer = minisync.create(JSON.parse(JSON.stringify(doc.getChanges())));
                    doc.applyChanges(JSON.parse(JSON.stringify(peer.getChanges())));
                    const expected = plain();
                    const expectedResult = write(expected);
                    const p = doc.getProxy().a;
                    assert.deepEqual(json(write(p)), json(expectedResult));
                    assert.deepEqual(json(p), json(expected));
                    // JSON has no holes in arrays
                    assert.equal(Object.keys(doc.getData().a).length, json(expected).length);
                    peer.applyChanges(JSON.parse(JSON.stringify(doc.getChangesForClient(peer.getClientID()))));
                    assert.deepEqual(peer.getData(), doc.getData());
                    doc.applyChanges(JSON.parse(JSON.stringify(peer.getChangesForClient(doc.getClientID()))));
                    assert.deepEqual(doc.getData(), peer.getData());
                });
            }
        });

        it("should pass on objects removed by setting the length", () => {
            const c1 = minisync.create({a: [{o: 1}, {o: 2}, {o: 3}]});
            const c2 = minisync.create(JSON.parse(JSON.stringify(c1.getChanges())));
            c1.getProxy().a.length = 1;
            c2.getProxy().a.push(4);
            c2.applyChanges(JSON.parse(JSON.stringify(c1.getChangesForClient(c2.getClientID()))));
            c1.applyChanges(JSON.parse(JSON.stringify(c2.getChangesForClient(c1.getClientID()))));
            assert.ok(!c1.getData().a.some((v: AnyValue) => (v?.o === 2) || (v?.o === 3)));
            assert.deepEqual(c1.getData(), c2.getData());
        });

        it("should reject an invalid length", () => {
            const p = minisync.create({a: [1]}).getProxy();
            assert.throws(() => { p.a.length = -1; }, RangeError);
            assert.throws(() => { p.a.length = 1.5; }, RangeError);
        });

        it("should reject properties on an array", () => {
            const doc = minisync.create({a: [1]});
            assert.throws(() => { doc.getProxy().a.foo = 1; });
            assert.throws(() => doc.set("/a/foo", 1));
        });

        it("should reject array indices with leading zeros", () => {
            const doc = minisync.create({a: [1, 2, 3]});
            // RFC 6901 forbids leading zeros in array indices
            assert.throws(() => doc.set("/a/01", 5), /array index|properties/);
            assert.equal(doc.get("/a/01"), undefined);
            const arr = doc.get("/a");
            assert.equal(arr.remove("01"), undefined);
            assert.deepEqual(doc.getData(), {a: [1, 2, 3]});
        });

        it("should give tracked objects from read-only methods", () => {
            const doc = minisync.create({a: [{x: 1}, {x: 2}, {x: 3}]});
            const p = doc.getProxy();
            assert.equal(p.a.find((v: AnyValue) => v.x === 2), p.a[1]);
            assert.equal(p.a.filter((v: AnyValue) => v.x === 2)[0], p.a[1]);
            assert.equal(p.a.slice(1)[0], p.a[1]);
            assert.equal([...p.a][1], p.a[1]);
            p.a.forEach((v: AnyValue, i: number, array: AnyValue) => assert.equal(array[i], v));
            p.a.find((v: AnyValue) => v.x === 2).x = 5;
            for (const v of p.a) if (v.x === 3) v.x = 6;
            p.a.map((v: AnyValue) => v)[0].x = 4;
            assert.deepEqual(doc.getData(), {a: [{x: 4}, {x: 5}, {x: 6}]});
            assert.deepEqual(minisync.create(JSON.parse(JSON.stringify(doc.getChanges()))).getData(), doc.getData());
        });

        it("should move an object with the native way of moving it in an array", () => {
            const doc = minisync.create({a: [{x: 1}, {x: 2}]});
            const p = doc.getProxy();
            const id = doc.get("/a/0").getID();
            p.a.push(p.a.shift());
            assert.equal(doc.get("/a/1").getID(), id);
        });

        it("should move an object that is inserted twice once, and copy it the second time", () => {
            const doc = minisync.create({a: [{x: 1}], b: []});
            const removed = doc.get("/a").shift();
            const id = removed.getID();
            doc.get("/b").push(removed, removed);
            assert.deepEqual(doc.getData(), {a: [], b: [{x: 1}, {x: 1}]});
            assert.equal(doc.get("/b/0").getID(), id);
            assert.notEqual(doc.get("/b/1").getID(), id);
        });

        it("should give the sort callback Syncables, or proxies when sorting a proxy", () => {
            const doc = minisync.create({a: [{x: 2}, {x: 1}]});
            assert.equal(doc.getProxy().a.sort((a: AnyValue, b: AnyValue) => a.x - b.x), doc.getProxy().a);
            assert.deepEqual(doc.getData(), {a: [{x: 1}, {x: 2}]});
            doc.get("/a").sort((a: AnyValue, b: AnyValue) => b.get("/x") - a.get("/x"));
            assert.deepEqual(doc.getData(), {a: [{x: 2}, {x: 1}]});
        });

        describe("__proto__ keys", () => {
            // JSON with a key __proto__ in the object o, as JSON.parse makes it (an own key, not the prototype)
            const withProto = (data: unknown) => JSON.parse(JSON.stringify(data).replace(`"o":{`, `"o":{"__proto__":{"polluted":1},`));
            const isClean = (doc: Document) => {
                assert.equal(({} as AnyValue).polluted, undefined);
                assert.equal(Object.getPrototypeOf(doc.get("/o").getInternalData()), Object.prototype);
                assert.equal(Object.hasOwn(doc.getData().o, "__proto__"), false);
            };

            it("should not set __proto__ through a path or the proxy", () => {
                const doc = minisync.create({o: {x: 1}});
                assert.throws(() => doc.set("/__proto__/polluted", 1));
                assert.throws(() => doc.set("/o/__proto__", {polluted: 1}));
                assert.throws(() => { doc.getProxy().o.__proto__ = {polluted: 1}; });
                assert.equal(doc.get("/__proto__"), undefined);
                assert.equal(doc.get("/constructor"), undefined);
                isClean(doc);
            });

            it("should drop __proto__ keys from data put in the document", () => {
                const doc = minisync.create(withProto({o: {x: 1}}));
                isClean(doc);
                doc.set("/p", withProto({o: {x: 1}}).o);
                assert.equal(Object.getPrototypeOf(doc.get("/p").getInternalData()), Object.prototype);
            });

            it("should ignore __proto__ keys in changes from a remote client", () => {
                const remote = minisync.create({o: {x: 1}});
                const changes = withProto(remote.getChanges());
                const doc = minisync.create(changes);
                isClean(doc);
                const local = minisync.create(JSON.parse(JSON.stringify(remote.getChanges())));
                local.applyChanges(changes);
                isClean(local);
            });

            it("should ignore __proto__ keys when restoring", () => {
                const doc = minisync.restore(withProto(minisync.create({o: {x: 1}}).getChanges()));
                isClean(doc);
            });

            it("should pass on the removal of an object with id __proto__ from an array", () => {
                const original = minisync.create({a: [{x: 1}, {x: 2}]});
                const id = original.get("/a/0").getID();
                // the changes of a document in which that object has the id __proto__
                const changes = () => JSON.parse(JSON.stringify(original.getChanges()).replaceAll(`"${id}"`, `"__proto__"`));
                const doc = minisync.restore(changes());
                const peer = minisync.create(changes());
                doc.get("/a").removeAt(0);
                assert.equal(Object.hasOwn(doc.get("/a").getRemoved(), "__proto__"), true);
                assert.equal(Object.getPrototypeOf(doc.get("/a").getRemoved()), null);
                peer.applyChanges(JSON.parse(JSON.stringify(doc.getChangesForClient(peer.getClientID()))));
                assert.deepEqual(peer.getData(), {a: [{x: 2}]});
            });
        });

        it("should not show or change the state", () => {
            const doc = minisync.create({o: {x: 1}, a: [{x: 1}]});
            const p = doc.getProxy();
            const id = doc.get("/o").getID();
            assert.equal(p.o._s, undefined);
            assert.equal(p.a.slice(0, 1)[0]._s, undefined);
            assert.equal(Object.hasOwn(p.o, "_s"), false);
            assert.equal(Object.prototype.hasOwnProperty.call(p.o, "_s"), false);
            assert.equal(Object.prototype.hasOwnProperty.call(p.o, "x"), true);
            assert.equal(Object.getOwnPropertyDescriptor(p.o, "_s"), undefined);
            assert.equal(Object.getOwnPropertyDescriptor(p, "o")!.value, p.o);
            assert.throws(() => { p.o._s = 1; }, TypeError);
            delete p.o._s;
            assert.equal(doc.get("/o").getID(), id);
        });

        it("should not change the prototype of objects", () => {
            const p = minisync.create({o: {x: 1}, a: [1]}).getProxy();
            assert.equal(p.o.__proto__, Object.prototype);
            assert.equal(p.a.__proto__, Array.prototype);
            assert.equal(Object.hasOwn(Object.prototype, "_s"), false);
            assert.equal(Object.hasOwn(Array.prototype, "_s"), false);
        });

        it("should use a key with special characters as a key, not as a path", () => {
            const doc = minisync.create({"a.b": 1, "c[0]": 2, a: {b: 3}});
            const p = doc.getProxy();
            assert.equal(p["a.b"], 1);
            assert.equal(p["c[0]"], 2);
            p["a.b"] = 4;
            delete p["c[0]"];
            assert.deepEqual(doc.getData(), {"a.b": 4, a: {b: 3}});
            assert.deepEqual(minisync.create(JSON.parse(JSON.stringify(doc.getChanges()))).getData(), doc.getData());
        });

        it("should support array methods", () => {
            const o = minisync.create({
                foo: ["bar", "baz"]
            });
            const originalVersion = o.getDocVersion();
            const p = o.getProxy();

            assert.deepEqual(p.foo.slice(0, 1), ["bar"]);
            assert.equal(o.getDocVersion(), originalVersion);
            const push = mock.method(SyncableArray.prototype, "push");
            try {
                // inject data through a method, should have incremented the document version
                p.foo.push("xyzzy");
                assert.deepEqual(p.foo, ["bar", "baz", "xyzzy"]);
                assert.notEqual(o.getDocVersion(), originalVersion);
                // and should have called our own push method
                assert.equal(push.mock.callCount(), 1);
            } finally {
                push.mock.restore();
            }
        });
    });

});
