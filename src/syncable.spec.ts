import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import * as minisync from "./minisync.ts";
import type { Document } from "./document.ts";
import { compareObjects, getData, setClientID, typeOf } from "./test-utils.ts";

import { SyncableArray } from "./syncable.ts";

describe("peer to peer", () => {

    describe("client interaction", () => {

        it("should have a unique client id", () => {
            const c1 = minisync.from({foo: "bar"});
            const c2 = minisync.from({foo: "bar"});
            const id1 = c1.getClientID();
            assert.notEqual(typeOf(id1), "null");
            assert.equal(typeOf(id1), "string");
            assert.equal(id1.length, 16);
            assert.equal(id1, c1.getClientID());
            assert.notEqual(c1, c2.getClientID());
        });

        it("should obtain changes", () => {
            const o = minisync.from({foo: "bar"});
            let changes = o.getChangesForClient("client1");
            assert.notEqual(typeOf(changes), "null");
            assert.equal(changes.sentBy, o.getClientID());
            assert.equal(changes.fromVersion, o.getDocVersion());
            assert.notEqual(typeOf(changes.changes), "null");
            assert.equal(changes.changes!.foo, "bar");
            o.set("foo", "baz");
            changes = o.getChangesForClient("client1");
            assert.notEqual(typeOf(changes), "null");
            assert.equal(changes.sentBy, o.getClientID());
            assert.equal(changes.fromVersion, o.getDocVersion());
            assert.notEqual(typeOf(changes.changes), "null");
            assert.equal(changes.changes!.foo, "baz");
        });

        it("should initialize from a changes object", () => {
            const c1 = minisync.from({foo: {bar: {baz: 42}}});
            const changes = c1.getChanges();
            const c2 = minisync.from(changes);
            compareObjects(getData(c1), getData(c2));
            assert.equal(c1.getID(), c2.getID());
        });

        it("should merge changes for objects", () => {
            // initial sync
            const client1 = minisync.from({foo: 1, bar: 1});
            const client2 = minisync.from(client1.getChanges());
            compareObjects(getData(client1), getData(client2));
            // replacing non-object value with object value
            client2.set("bar", { baz: "test" });
            client1.applyChanges(client2.getChangesForClient(client1.getClientID()));
            compareObjects(getData(client1), getData(client2));
            // updating only a nested property
            client2.get("bar").set("baz", "changed");
            client1.applyChanges(client2.getChangesForClient(client1.getClientID()));
            compareObjects(getData(client2), getData(client1));
            // one more sync to make client2 realize client1 got all the updates
            client2.applyChanges(client1.getChangesForClient(client2.getClientID()));
            compareObjects(getData(client1), getData(client2));
            assert.equal(typeOf(client1.getChangesForClient(client2.getClientID()).changes), "null");
            assert.equal(typeOf(client2.getChangesForClient(client1.getClientID()).changes), "null");
        });

        it("should merge changes without knowing client id", () => {
            // initial sync
            const client1 = minisync.from({foo: 1, bar: 1});
            const client2 = minisync.from(client1.getChanges());
            compareObjects(getData(client1), getData(client2));
            // replacing non-object value with object value
            client2.set("bar", { baz: "test" });
            client1.applyChanges(client2.getChanges());
            compareObjects(getData(client1), getData(client2));
            // updating only a nested property
            client2.get("bar").set("baz", "changed");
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
            const client1 = minisync.from({foo: 1});
            const client2 = minisync.from(client1.getChanges());
            const client3 = minisync.from(client2.getChanges());
            compareObjects(getData(client1), getData(client3));
            assert.equal(typeOf(client3.getChangesForClient(client1.getClientID()).changes), "null");

            client3.set("foo", 2);
            client1.applyChanges(client3.getChangesForClient(client1.getClientID()));
            compareObjects(getData(client1), getData(client3));
        });

        it("should pass on changes to objects that were added to an array by merging", () => {
            // steps found by the fuzzer: an object that a merge adds to an array kept the version it had
            // on the client that sent it, so it looked older than versions already acknowledged, and wasn't passed on
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));
            const sync = (from: Document, to: Document) =>
                to.applyChanges(json(from.getChangesForClient(to.getClientID())));
            const c0 = minisync.from({ b: { x: 0 } });
            const c1 = minisync.from(json(c0.getChanges()));
            const c2 = minisync.from(json(c0.getChanges()));
            c0.set("b.y", [2, { o: 1 }]);
            sync(c0, c1);
            c2.set("b", [{ o: 1 }, 3]);
            sync(c2, c0);
            sync(c2, c1);
            c0.set("b[0]", [1, 2]);
            sync(c0, c2);
            c2.get("b[0]").push(2);
            sync(c1, c0);
            sync(c2, c1);
            for (let round = 0; round < 2; round++) {
                for (const [from, to] of [[c0, c1], [c0, c2], [c1, c0], [c1, c2], [c2, c0], [c2, c1]]) sync(from, to);
            }
            for (const client of [c0, c1, c2]) assert.deepEqual(client.getData(), { b: [[1, 2, 2], 3] });
        });

        it("should merge removed objects", () => {
            const client1 = minisync.from({foo: {o: 1}, bar: {o: 2}});
            const client2 = minisync.from(client1.getChanges());
            compareObjects(getData(client1), getData(client2));
            client1.get("bar").remove();
            client2.applyChanges(client1.getChanges());
            assert.equal(typeOf(client2.get("bar")), "null");
        });

        it("should implement the example from the readme", () => {
            let alice = minisync.from({ foo: "initial state goes here" });
            // this client is known as "alice"
            setClientID(alice, "alice");
            // make changes
            alice.set("foo", {bar: ["baz"]});
            alice.set("foo.bar[1]", "quu");
            // get a changes object that contains everything (can be sent to any client)
            const changes = JSON.parse(JSON.stringify(alice.getChanges()));

            // create document initially from master changes object received from alice
            const bob = minisync.from(changes);
            // this client is known as bob
            setClientID(bob, "bob");
            // make a change
            bob.get("foo.bar").push("foo you too");
            // make delta object for alice
            const bobsdelta = JSON.stringify(bob.getChangesForClient("alice"));

            alice = minisync.restore(changes);
            // receive changes from bob
            alice.applyChanges(JSON.parse(bobsdelta));

            // should be identical at this point
            compareObjects(getData(alice), getData(bob));

            // make a change
            alice.set("foo.bar", []);
            // get a changes object for bob (delta containing only changes new to bob)
            const alicesdelta = JSON.stringify(alice.getChangesForClient("bob"));

            // merge delta changes from alice
            bob.applyChanges(JSON.parse(alicesdelta));

            // should be identical again
            compareObjects(getData(alice), getData(bob));
        });

        describe("delta synchronization", () => {
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));
            // clients that have the same data, and know which data the others have
            function synced(data: object, count = 2) {
                const c1 = minisync.from(structuredClone(data));
                const others = Array.from({length: count - 1}, () => minisync.from(json(c1.getChanges())));
                for (const other of others) c1.applyChanges(json(other.getChanges()));
                for (const one of others) {
                    for (const other of others) if (one !== other) one.applyChanges(json(other.getChanges()));
                }
                return [c1, ...others];
            }
            const send = (from: ReturnType<typeof minisync.from>, to: ReturnType<typeof minisync.from>) =>
                to.applyChanges(json(from.getChangesForClient(to.getClientID())));

            it("should pass on the removal of an object", () => {
                const [c1, c2] = synced({o: {x: 1}, p: {y: 1}});
                c1.get("o").remove();
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {p: {y: 1}});
            });

            it("should pass on the removal of the last value of an object", () => {
                const [c1, c2] = synced({o: {x: 1}});
                c1.get("o").remove("x");
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {o: {}});
            });

            it("should keep unchanged objects when another value changes", () => {
                const [c1, c2] = synced({a: 1, o: {x: 1}, l: [1]});
                c1.set("a", 2);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {a: 2, o: {x: 1}, l: [1]});
            });

            it("should discard the old contents of a replaced object or array", () => {
                const [c1, c2] = synced({o: {x: 1, n: {y: 1}}, a: [{z: 1}, 2]});
                c1.set("o", {x: 2});
                c1.set("a", [3]);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {o: {x: 2}, a: [3]});
            });

            it("should synchronize an array that was emptied", () => {
                const [c1, c2] = synced({a: [1, 2, {o: 1}, 3]});
                c1.set("a", []);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {a: []});
            });

            it("should replace an object in an array by a value", () => {
                const [c1, c2] = synced({a: [1, {o: 1}, 2]});
                c1.set("a[1]", 8);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {a: [1, 8, 2]});
            });

            it("should replace a removed object by a new object", () => {
                const [c1, c2] = synced({o: {x: 1}});
                c1.get("o").remove();
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                c1.set("o", {y: 1});
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {o: {y: 1}});
            });

            it("should pass on the removal of an array", () => {
                const [c1, c2] = synced({a: [1, {o: 1}], c: 1});
                c1.remove("a");
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {c: 1});
            });

            it("should pass on the removal of an object that was removed again", () => {
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                c1.get("o").remove();
                c1.remove("o");
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {c: 1});
            });

            it("should let a newer replacement win over a concurrent edit", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1, y: 1}});
                c2.set("o.x", 2);
                t.mock.timers.tick(2000);
                c1.set("o", {z: 1});
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), {o: {z: 1}});
                assert.deepEqual(c2.getData(), {o: {z: 1}});
            });

            it("should let a replacement win over a newer edit inside the replaced object", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1, y: 1}});
                c1.set("o", {z: 1});
                t.mock.timers.tick(2000);
                // an edit inside an object doesn't change the key of the object
                c2.set("o.x", 2);
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), {o: {z: 1}});
                assert.deepEqual(c2.getData(), {o: {z: 1}});
            });

            it("should pass on new objects and arrays to a third client", () => {
                const [c1, c2, c3] = synced({c: 1}, 3);
                c1.set("o", {});
                c1.set("a", []);
                c1.set("p", {x: 1, n: {}});
                c1.set("b", [1, {y: 1}, []]);
                send(c1, c2);
                send(c2, c3);
                assert.deepEqual(c3.getData(), c1.getData());
            });

            it("should pass on merged changes to a third client", () => {
                const [c1, c2, c3] = synced({o: {x: 1, y: 1}, a: [1, {z: 1}], b: [1, 2]}, 3);
                c1.set("o.x", 2);
                c1.get("o").remove("y");
                c1.get("a").push(3);
                c1.get("b").splice(0, 1);
                send(c1, c2);
                send(c2, c3);
                assert.deepEqual(c3.getData(), c1.getData());
            });

            it("should pass on merged changes in a full snapshot", () => {
                const [c1, c2] = synced({c: 1});
                c1.set("o", {});
                c1.set("a", []);
                c1.set("p", {x: 1});
                send(c1, c2);
                const c3 = minisync.from(json(c2.getChanges()));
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
                    c2.set("a[0]", 5);
                    t.mock.timers.tick(2000);
                    change(c1.get("a"));
                    send(c1, c2);
                    send(c2, c1);
                    assert.deepEqual(c1.getData(), {a: expected});
                    assert.deepEqual(c2.getData(), {a: expected});
                });
            }

            it("should merge an array change that also removed an object", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [{o: 1}, 1]});
                c1.get("a").splice(0, 1);
                c1.get("a").push(2);
                t.mock.timers.tick(2000);
                // c2 didn't change the array, so there is no conflict
                send(c1, c2);
                assert.deepEqual(c2.getData(), {a: [1, 2]});
            });

            // three clients that never synchronized after the first one created the document
            const unsynced = (data: object) => {
                const c1 = minisync.from(data);
                return [c1, minisync.from(json(c1.getChanges())), minisync.from(json(c1.getChanges()))];
            };
            const syncAll = (clients: ReturnType<typeof minisync.from>[]) => {
                for (let round = 0; round < 3; round++) {
                    for (const from of clients) for (const to of clients) if (from !== to) send(from, to);
                }
            };

            it("should pass on a newer array change that didn't change the array where it is passed on", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c0, c1, c2] = unsynced({b: {x: 0}});
                const step = (run: () => void) => { t.mock.timers.tick(1000); run(); };
                step(() => c2.set("b", []));
                step(() => send(c2, c1));
                step(() => c1.get("b").push(1));
                step(() => send(c1, c0));
                step(() => send(c0, c1));
                // c2 already had the empty array, but must pass on that it is newer than the array of c0
                step(() => c1.get("b").splice(0, 1));
                step(() => send(c1, c2));
                step(() => send(c2, c0));
                syncAll([c0, c1, c2]);
                for (const client of [c0, c1, c2]) assert.deepEqual(client.getData(), {b: []});
            });

            it("should not let an older array from a full snapshot win in the same second", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c0, c1, c2] = unsynced({b: {x: 0}, c: 1});
                c2.set("b", [1, 2]);
                send(c2, c0);
                c0.remove("c");
                c2.get("b").push(2);
                send(c0, c2);
                send(c0, c1);
                send(c2, c0);
                // c1 never received anything from c2, so it sends the array it has, which is older
                send(c1, c2);
                syncAll([c0, c1, c2]);
                for (const client of [c0, c1, c2]) assert.deepEqual(client.getData(), {b: [1, 2, 2]});
            });

            it("should give objects the time at which they were added to an array", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1] = synced({a: []});
                c1.get("a").push({x: 1});
                c1.get("a").unshift({y: 1});
                // the second of the change (a time also counts changes in the same second)
                const second = (value: {getTimeStamp(): string}) => value.getTimeStamp().split(".")[0];
                const time = second(c1.get("a"));
                t.mock.timers.tick(2000);
                assert.equal(second(c1.get("a[0]")), time);
                assert.equal(second(c1.get("a[1]")), time);
            });

            it("should keep the time of a change when passing it on", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2, c3] = synced({o: {x: 1}}, 3);
                c1.set("o.x", 2);
                t.mock.timers.tick(2000);
                // a later change on c3 wins over the earlier change on c1, also when it is passed on by c2
                c3.set("o.x", 3);
                t.mock.timers.tick(2000);
                send(c1, c2);
                send(c2, c3);
                send(c3, c2);
                send(c2, c1);
                for (const client of [c1, c2, c3]) assert.deepEqual(client.getData(), {o: {x: 3}});
            });

            it("should keep values of an object when only something inside of it changed", () => {
                // c2 never sent anything to c1 before, but knows what c1 has
                const c1 = minisync.from({o: {x: 1}, c: 1});
                const c2 = minisync.from(json(c1.getChanges()));
                c2.set("o.x", 2);
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), {o: {x: 2}, c: 1});
            });

            it("should keep a value that replaced an object when another value changed remotely", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1], o: {x: 1}, c: 1});
                c1.set("a", "s");
                c1.set("o", 5);
                t.mock.timers.tick(2000);
                // the newer change of c2 wins, but c2 didn't change a and o, so it must not remove them
                c2.set("c", 2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: "s", o: 5, c: 2});
                send(c1, c2);
                assert.deepEqual(c2.getData(), {a: "s", o: 5, c: 2});
            });

            it("should take a value that replaced an object when the local values win", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1], o: {x: 1}, c: 1});
                c1.set("a", "s");
                c1.set("o", 5);
                t.mock.timers.tick(2000);
                c2.set("c", 2);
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
                c1.set("o", 5);
                t.mock.timers.tick(2000);
                c2.set("o.x", 2);
                c2.set("c", 2);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {o: 5, c: 2});
                assert.deepEqual(c2.getData(), {o: 5, c: 2});
            });

            it("should keep an object added remotely when the local values win", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({c: 1});
                c1.set("n", {x: 1});
                t.mock.timers.tick(2000);
                c2.set("c", 2);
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
                    if (first === c1) c1.set("a", {x: 1}); else c2.set("a", "s");
                    t.mock.timers.tick(2000);
                    if (second === c1) c1.set("a", {x: 1}); else c2.set("a", "s");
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
                        const replace = () => c1.set("o", 5);
                        const remove = () => { c2.remove("o"); c2.set("c", 2); };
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
                c1.set("o", [1]);
                c1.remove("o");
                send(c1, c2);
                assert.deepEqual(c2.getData(), {c: 1});
            });

            it("should remove an object that was replaced remotely by a value that was removed", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                t.mock.timers.tick(2000);
                c1.set("o", 7);
                c1.remove("o");
                send(c1, c2);
                assert.deepEqual(c2.getData(), {c: 1});
            });

            for (const newer of ["removal", "replacement"]) {
                it(`should let a newer ${newer} win when an object is removed and replaced concurrently`, (t) => {
                    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                    const [c1, c2] = synced({a: [1], c: 1});
                    const replace = () => c1.set("a", [2]);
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
                c3.set("c", []);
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
                ["an object that was replaced by a removed object", {x: 1}, (c: Document) => { c.set("o", [9]); c.remove("o"); }],
                ["an object that was replaced by a removed value", {x: 1}, (c: Document) => { c.set("o", 7); c.remove("o"); }]
            ] as const) {
                it(`should pass on the removal of ${how} with the time it was removed`, (t) => {
                    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                    const [c1, c2, c3] = synced({o: initial, c: 1}, 3);
                    removeIt(c2);
                    t.mock.timers.tick(2000);
                    c3.set("o", [2]);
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
                c1.set("o", 5);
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
                c2.set("o", 7);
                c2.remove("o");
                t.mock.timers.tick(2000);
                c1.set("o.x", 2);
                send(c2, c1);
                send(c1, c2);
                assert.deepEqual(c1.getData(), {c: 1});
                assert.deepEqual(c2.getData(), {c: 1});
            });

            it("should remove an object that was replaced by a removed value when the local values win", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({o: {x: 1}, c: 1});
                c2.set("o", 7);
                c2.remove("o");
                t.mock.timers.tick(2000);
                c1.set("c", 2);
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
                c1.set("o", 5);
                t.mock.timers.tick(2000);
                // c2 sends the removed object again as a stub, because c2 changed another value
                c2.set("c", 2);
                send(c2, c1);
                send(c1, c2);
                assert.deepEqual(c1.getData(), {o: 5, c: 2});
                assert.deepEqual(c2.getData(), {o: 5, c: 2});
            });

            it("should not replace a value by an unchanged object sent without its values", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const c1 = minisync.from({a: [1], c: 1});
                const [c2, c3] = [1, 2].map(() => minisync.from(json(c1.getChanges())));
                c3.get("a").push(1);
                send(c3, c1);
                t.mock.timers.tick(2000);
                c2.set("a", 5);
                send(c2, c3);
                t.mock.timers.tick(2000);
                // c3 learns through c2 that c1 has its array, so c1 sends it as a stub, which must not replace a
                c1.set("c", 2);
                for (let round = 0; round < 3; round++) {
                    for (const from of [c1, c2, c3]) for (const to of [c1, c2, c3]) if (from !== to) send(from, to);
                }
                for (const client of [c2, c3]) assert.deepEqual(client.getData(), c1.getData());
            });

            it("should not bring back a replaced object from a full snapshot", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                // c1 never received anything from c2, so it sends all of its data
                const c1 = minisync.from({a: [1, {o: 0}], o: {x: 1}});
                const c2 = minisync.from(json(c1.getChanges()));
                c2.set("a", [{o: 1}, 3]);
                c2.set("o", 5);
                send(c1, c2);
                assert.deepEqual(c2.getData(), {a: [{o: 1}, 3], o: 5});
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: [{o: 1}, 3], o: 5});
            });

            it("should keep objects added remotely when the local array change wins", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1]});
                c1.get("a").push({o: 1});
                t.mock.timers.tick(2000);
                c2.set("a[0]", 2);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: [2, {o: 1}]});
                assert.deepEqual(c2.getData(), {a: [2, {o: 1}]});
            });

            it("should keep objects added remotely between objects when the local array change wins", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [{o: 1}, 1, {o: 2}]});
                c1.get("a").splice(1, 0, {o: 3});
                t.mock.timers.tick(2000);
                c2.set("a[1]", 5);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: [{o: 1}, 5, {o: 3}, {o: 2}]});
                assert.deepEqual(c2.getData(), {a: [{o: 1}, 5, {o: 3}, {o: 2}]});
            });

            it("should keep objects added on both sides in the same order", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1]});
                c1.get("a").push({o: 1}, {o: 3});
                c2.get("a").push({o: 2});
                t.mock.timers.tick(2000);
                c2.set("a[0]", 5);
                send(c1, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {a: [5, {o: 2}, {o: 1}, {o: 3}]});
                assert.deepEqual(c2.getData(), {a: [5, {o: 2}, {o: 1}, {o: 3}]});
            });

            it("should not bring back an object removed locally when the local array change wins", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1, {o: 1}]});
                c2.set("a[0]", 2);
                t.mock.timers.tick(2000);
                c1.get("a").splice(1, 1);
                send(c2, c1);
                send(c1, c2);
                // the newer removal wins over the older change of a value
                assert.deepEqual(c1.getData(), {a: [1]});
                assert.deepEqual(c2.getData(), {a: [1]});
            });

            it("should not bring back an object removed locally when the remote array change wins", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const [c1, c2] = synced({a: [1, {o: 1}]});
                c1.get("a").splice(1, 1);
                t.mock.timers.tick(2000);
                c2.set("a[0]", 2);
                send(c2, c1);
                send(c1, c2);
                assert.deepEqual(c1.getData(), {a: [2]});
                assert.deepEqual(c2.getData(), {a: [2]});
            });

            it("should pass on the removal of an object from an array it never had", () => {
                const [c1, c2, c3] = synced({c: 1}, 3);
                c1.set("a", [{o: 1}, 3]);
                send(c1, c3);
                c3.get("a").splice(0, 1);
                // c2 receives the array without the object, and passes on its removal to c1
                send(c3, c2);
                send(c2, c1);
                assert.deepEqual(c1.getData(), {c: 1, a: [3]});
            });

            it("should record the removal of an object it never had only once", () => {
                const [c1, c2, c3] = synced({c: 1}, 3);
                c1.set("a", [{o: 1}, 3]);
                send(c1, c3);
                c3.get("a").splice(0, 1);
                // c2 receives the same removal twice, the second time it must not change anything
                send(c3, c2);
                send(c3, c1);
                const version = c2.getDocVersion();
                send(c1, c2);
                assert.equal(c2.get("a").getRemoved().length, 1);
                assert.equal(c2.getDocVersion(), version);
            });
        });

        describe("unusual values", () => {
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));

            it("should synchronize null values", () => {
                const c1 = minisync.from({n: null, o: {m: null}});
                const c2 = minisync.from(json(c1.getChanges()));
                assert.deepEqual(c2.getData(), {n: null, o: {m: null}});
            });

            it("should ignore changes to an object that was removed locally", () => {
                const c1 = minisync.from({o: {x: 1}});
                const c2 = minisync.from(json(c1.getChanges()));
                c1.get("o").remove();
                c2.set("o.x", 2);
                c1.applyChanges(json(c2.getChangesForClient(c1.getClientID())));
                assert.deepEqual(c1.getData(), {});
            });

            it("should change an array into an object", () => {
                const c1 = minisync.from({a: [1]});
                const c2 = minisync.from(json(c1.getChanges()));
                c1.set("a", {x: 1});
                c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
                assert.deepEqual(c2.getData(), {a: {x: 1}});
            });
        });

        describe("array synchronization", () => {
            it("should initialize from a changes object", () => {
                const c1 = minisync.from({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.from(c1.getChanges());
                compareObjects(getData(c1), getData(c2));
            });

            it("should merge intervals", () => {
                const a = minisync.from({a: [{foo: "bar"}, "test", {foo: "baz"}]}).get("a");
                const id1 = a.get(0).getID();
                const id2 = a.get(2).getID();
                const merged = a.mergeInterval(
                    {after: id1, before: id2, values: ["test2", "test3"]}, ["test"], new Set(), {clientID: "x"});
                assert.deepEqual(merged, ["test2", "test3"]);
            });

            it("should extract intervals", () => {
                const c1 = minisync.from({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.from(c1.getChanges());
                c1.get("a").splice(2, 0, 3, 4);
                c1.get("a").splice(1, 0, 1, 2);
                c1.get("a").push(5);
                // c1 = {a: [{o:1},1,2,{o:2},3,4,{o:3},5]}
                // empty intervals are also merged (to remove values that were removed remotely)
                const expectedIntervals = [
                    {after: null, before: c2.get("a[0]").getID(), values: []},
                    {after: c2.get("a[0]").getID(), before: c2.get("a[1]").getID(), values: [1, 2]},
                    {after: c2.get("a[1]").getID(), before: c2.get("a[2]").getID(), values: [3, 4]},
                    {after: c2.get("a[2]").getID(), before: null, values: [5]}
                ];
                let expectedIntervalIndex = 0;
                const mergeInterval = mock.method(SyncableArray.prototype, "mergeInterval",
                    (interval: Record<string, unknown>) => {
                        const expectedInterval = expectedIntervals[expectedIntervalIndex++];
                        compareObjects(interval, expectedInterval);
                        return [];
                    }
                );
                try {
                    c2.applyChanges(c1.getChanges());
                    assert.equal(expectedIntervalIndex, 4);
                } finally {
                    mergeInterval.mock.restore();
                }
            });

            it("should synchronize primitive values", () => {
                const c1 = minisync.from({a: ["test", 123, false]});
                const c2 = minisync.from(c1.getChanges());
                compareObjects(getData(c1), getData(c2));
                c2.set("a[1]", 321);
                c2.applyChanges(c1.getChanges());
                assert.equal(c2.get("a[1]"), 321);
                c2.get("a").pop();
                c1.applyChanges(c2.getChanges());
                compareObjects(getData(c1), getData(c2));
            });

            it("should synchronize object values", () => {
                const c1 = minisync.from({a: [{foo: "bar"}, {foo: "baz"}]});
                const c2 = minisync.from(c1.getChanges());
                compareObjects(getData(c1), getData(c2));
                // make sure they"re fully synchronized
                c1.applyChanges(c2.getChanges());
                // this doesn"t update the array, but should still sync
                c2.set("a[1].foo", {nested: true});
                c1.applyChanges(c2.getChanges());
                compareObjects(getData(c1), getData(c2));
            });

            it("should keep new local object values", () => {
                const c1 = minisync.from({ a: [{o: 1}, {o: 2}]});
                const c2 = minisync.from(c1.getChanges());
                c1.set("a[1].o", 3);
                c1.get("a").splice(1, 0, 5);
                c2.get("a").splice(1, 0, {l: 1});
                c2.applyChanges(c1.getChanges());
                assert.equal(c2.get("a").length(), 4);
                assert.equal(c2.get("a[0].o"), 1);
                assert.equal(c2.get("a[1]"), 5);
                assert.equal(c2.get("a[2].l"), 1);
                assert.equal(c2.get("a[3].o"), 3);
            });

            it("should synchronize in both directions", (t) => {
                t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
                const c1 = minisync.from({ a: [{o: 1}, {o: 2}]});
                const c2 = minisync.from(c1.getChanges());
                const a2 = c2.get("a");
                a2.splice(1, 0, {l: 1});
                a2.unshift({l: 2});
                // the changes of c1 are newer, so its order of the values wins
                t.mock.timers.tick(2000);
                const a1 = c1.get("a");
                a1.splice(1, 0, {r: 1});
                a1.push({r: 2});
                c2.applyChanges(c1.getChanges());
                // c2.a = [{l:2},{o:1},{r:1},{l:1},{o:2},{r:2}]
                assert.equal(c2.get("a").length(), 6);
                assert.equal(c2.get("a[0].l"), 2);
                assert.equal(c2.get("a[1].o"), 1);
                assert.equal(c2.get("a[2].r"), 1);
                assert.equal(c2.get("a[3].l"), 1);
                assert.equal(c2.get("a[4].o"), 2);
                assert.equal(c2.get("a[5].r"), 2);
                c1.applyChanges(c2.getChanges());
                compareObjects(c1.getData(), c2.getData());
            });

            it("should merge removed objects", () => {
                const c1 = minisync.from({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.from(c1.getChanges());
                c1.get("a").splice(1, 1);
                c2.applyChanges(c1.getChanges());
                assert.equal(c2.get("a").length(), 2);
                assert.equal(c2.get("a[0].o"), 1);
                assert.equal(c2.get("a[1].o"), 3);
            });

            it("should merge arrays that start with a primitive value", () => {
                const c1 = minisync.from({a: [1, {o: 0}]});
                const c2 = minisync.from(c1.getChanges());
                c1.get("a").push(2);
                c2.applyChanges(c1.getChanges());
                assert.deepEqual(c2.getData(), {a: [1, {o: 0}, 2]});
            });

            it("should merge a new order of objects", () => {
                const c1 = minisync.from({a: [{o: 1}, {o: 2}, {o: 3}]});
                const c2 = minisync.from(c1.getChanges());
                c1.get("a").reverse();
                c2.applyChanges(c1.getChanges());
                assert.deepEqual(c2.getData(), {a: [{o: 3}, {o: 2}, {o: 1}]});
            });

            it("should remove the primitive values around objects that were removed remotely", () => {
                const c1 = minisync.from({a: [1, {o: 1}, 2, {o: 2}, 3]});
                const c2 = minisync.from(c1.getChanges());
                c1.applyChanges(c2.getChanges());
                c1.get("a").splice(0, 1);
                c1.get("a").splice(1, 1);
                c1.get("a").pop();
                // c1.a = [{o: 1}, {o: 2}]
                c2.applyChanges(JSON.parse(JSON.stringify(c1.getChangesForClient(c2.getClientID()))));
                assert.deepEqual(c2.getData(), c1.getData());
            });

            it("should keep unchanged objects in place when primitive values change", () => {
                const c1 = minisync.from({a: [1, 2, {foo: "bar"}, 4, 5]});
                const c2 = minisync.from(c1.getChanges());
                c2.set("a[0]", "changed");
                c1.applyChanges(JSON.parse(JSON.stringify(c2.getChangesForClient(c1.getClientID()))));
                assert.deepEqual(c1.getData(), {a: ["changed", 2, {foo: "bar"}, 4, 5]});
            });

            it("should synchronize nested arrays", () => {
                const data = {a: [[1, 2], {list: [3, [4]]}]};
                const c1 = minisync.from(structuredClone(data));
                const c2 = minisync.from(JSON.parse(JSON.stringify(c1.getChanges())));
                assert.deepEqual(c2.getData(), data);
            });
        });
    });

    describe("persistence", () => {
        it("should persist and restore", () => {
            const o1 = minisync.from({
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
            const s = JSON.parse(JSON.stringify(minisync.from(structuredClone(data)).getChanges()));
            assert.notEqual(s.changes, null);
            assert.deepEqual(minisync.from(s).getData(), data);
            assert.deepEqual(minisync.restore(s).getData(), data);
        });

        it("should persist and restore data received from another client", () => {
            const data = {a: [1, 2], o: {x: 1}};
            const c1 = minisync.from(structuredClone(data));
            const c2 = minisync.from(JSON.parse(JSON.stringify(c1.getChanges())));
            assert.deepEqual(minisync.restore(JSON.parse(JSON.stringify(c2.getChanges()))).getData(), data);
        });
    });

    describe("lookup by id", () => {
        it("should find objects and arrays anywhere in the document", () => {
            const doc = minisync.from({a: [{x: 1}, [2]], o: {p: {y: 1}}});
            assert.equal(doc.getByID(doc.getID()), doc);
            for (const path of ["a", "a[0]", "a[1]", "o", "o.p"]) {
                const value = doc.get(path);
                assert.equal(doc.getByID(value.getID()), value);
            }
            assert.equal(doc.getByID("unknown"), null);
        });

        it("should find objects after they were added and not after they were removed", () => {
            const doc = minisync.from({a: [], o: {}});
            const unchanged = doc.get("o").getID();
            assert.equal(doc.getByID(unchanged), doc.get("o"));
            doc.get("a").push({x: 1});
            doc.set("o.p", {y: 1});
            const pushed = doc.get("a[0]").getID();
            const set = doc.get("o.p").getID();
            assert.equal(doc.getByID(pushed)?.getData().x, 1);
            assert.equal(doc.getByID(set)?.getData().y, 1);
            doc.get("a").pop();
            doc.remove("o");
            assert.equal(doc.getByID(pushed), null);
            assert.equal(doc.getByID(set), null);
            assert.equal(doc.getByID(unchanged), null);
        });

        it("should find objects after merging", () => {
            const json = (o: unknown) => JSON.parse(JSON.stringify(o));
            const c1 = minisync.from({a: [{x: 1}]});
            const c2 = minisync.from(json(c1.getChanges()));
            const first = c1.get("a[0]").getID();
            assert.equal(c2.getByID(first)?.getData().x, 1);
            c1.get("a").shift();
            c1.get("a").push({x: 2});
            const second = c1.get("a[0]").getID();
            c2.applyChanges(json(c1.getChangesForClient(c2.getClientID())));
            assert.equal(c2.getByID(first), null);
            assert.equal(c2.getByID(second)?.getData().x, 2);
        });
    });

    describe("proxy", () => {
        it("should synchronize after nested changes", () => {
            const o1 = minisync.from({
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
            const c2 = minisync.from(o1.getChanges());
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
            const p = minisync.from({a: [{x: 1}, {x: 2}], o: {y: 1}}).getProxy();
            assert.equal(p.o, p.o);
            assert.equal(p.a, p.a);
            assert.equal(p.a[1], p.a[1]);
            assert.equal(p.a.indexOf(p.a[1]), 1);
            assert.equal(p.a.lastIndexOf(p.a[0]), 0);
            assert.equal(p.a.indexOf({x: 1}), -1);
        });

        it("should copy an object inserted through its proxy", () => {
            const doc = minisync.from({a: [{x: 1}]});
            const p = doc.getProxy();
            p.a.push(p.a[0]);
            p.a[1].x = 2;
            assert.deepEqual(doc.getData(), {a: [{x: 1}, {x: 2}]});
        });

        it("should support array methods", () => {
            const o = minisync.from({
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
