import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { typeOf } from "./test-utils.ts";
import * as minisync from "./minisync.ts";
import type { SyncableArray } from "./syncable.ts";
import { type AnyValue } from "./types.ts";
import { dateToString } from "./time-utils.ts";

// don't log debug output
minisync.defaultLogger().level = 'warn';

describe("core", () => {

    describe("object handling", () => {

        it("should initialize properly", () => {
            const data = { foo: "bar" };
            const o = minisync.from(data);
            assert.equal(typeOf(o), "object");
            assert.equal(typeof o.getData, "function");
            const oData = o.getData();
            assert.equal(typeOf(oData), "object");
            assert.equal(oData.foo, "bar");
            assert.notEqual(typeOf(o.getID()), "null");
            assert.equal(typeOf(o.getTimeStamp()), "string");
            assert.equal(o.getTimeStamp().length, 14);
        });

        it("should return properties", () => {
            const data = { foo: "bar", baz: { foo: "quu" } };
            const o = minisync.from(data);
            assert.equal(o.get("foo"), "bar");
            assert.notEqual(typeOf(o.get("baz").get), "null");
            assert.equal(o.get("baz").get("foo"), "quu");
        });

        it("should update properties", () => {
            const o = minisync.from({ foo: "bar" });
            const data: AnyValue = o.getInternalData();
            let oldVersion = o.getDocVersion();
            o.set("foo", "baz");
            assert.equal(data.foo, "baz");
            assert.notEqual(typeOf(data._s), "null");
            assert.notEqual(typeOf(data._s.u), "null");
            assert.notEqual(o.getDocVersion(), oldVersion);
            oldVersion = o.getDocVersion();
            o.set("quu", "qux");
            assert.equal(data.quu, "qux");
            assert.notEqual(o.getDocVersion(), oldVersion);
        });

        it("should not share data with the caller", () => {
            const data: AnyValue = { foo: "bar", child: { x: 1 } };
            const o = minisync.from(data);
            data.foo = "changed";
            data.child.x = 2;
            assert.equal(o.get("foo"), "bar");
            assert.equal(o.get("child.x"), 1);
            const value = { x: 1 };
            o.set("p", value);
            value.x = 2;
            assert.equal(o.get("p.x"), 1);
        });

        it("should give an object set twice its own identity", () => {
            const o = minisync.from({});
            const value = { x: 1 };
            o.set("p", value);
            o.set("q", value);
            assert.notEqual(o.get("p").getID(), o.get("q").getID());
            o.get("p").set("x", 2);
            assert.equal(o.get("q.x"), 1);
            // a peer has the same data after editing either of them
            const peer = minisync.from(JSON.parse(JSON.stringify(o.getChanges())));
            peer.get("q").set("x", 3);
            o.applyChanges(JSON.parse(JSON.stringify(peer.getChangesForClient(o.getClientID()))));
            assert.deepEqual(o.getData(), peer.getData());
            assert.deepEqual(o.getData(), { p: { x: 2 }, q: { x: 3 } });
        });

        it("should only send the keys of an object that changed", () => {
            const o = minisync.from({ rows: {} });
            for (let i = 0; i < 100; i++) o.get("rows").set("r" + i, "row " + i);
            const version = o.getDocVersion();
            o.get("rows").set("r5", "changed");
            o.get("rows").remove("r6");
            const changes: AnyValue = o.getChangesSince(version);
            assert.deepEqual(Object.keys(changes.rows).sort(), ["_s", "r5"]);
            assert.deepEqual(Object.keys(changes.rows._s.k), ["r5"]);
            assert.deepEqual(Object.keys(changes.rows._s.rk), ["r6"]);
            // a peer applying the delta gets the same data
            const peer = minisync.from(JSON.parse(JSON.stringify(o.getChanges())));
            o.get("rows").set("r7", "again");
            peer.applyChanges(JSON.parse(JSON.stringify(o.getChangesForClient(peer.getClientID()))));
            assert.deepEqual(peer.getData(), o.getData());
        });

        it("should send all keys of an object inserted after a version", () => {
            const o = minisync.from({});
            const version = o.getDocVersion();
            o.set("child", { a: 1, b: { c: 2 } });
            const changes: AnyValue = o.getChangesSince(version);
            assert.equal(changes.child.a, 1);
            assert.equal(changes.child.b.c, 2);
        });

        it("should reject changes in another format version", () => {
            const o = minisync.from({ a: 1 });
            const changes: AnyValue = JSON.parse(JSON.stringify(o.getChanges()));
            changes._minisync.version = 1;
            assert.throws(() => minisync.from(changes), /format version 1/);
            assert.throws(() => minisync.restore(changes), /format version 1/);
            assert.throws(() => o.applyChanges(changes), /format version 1/);
        });

        it("should only send objects that changed after creating a document", () => {
            const o = minisync.from({ a: { b: { c: 1 } }, list: [{ x: 1 }], d: 1 });
            const version = o.getDocVersion();
            o.set("d", 2);
            const changes = o.getChangesSince(version);
            assert.deepEqual(Object.keys(changes!).sort(), ["_s", "d"]);
        });

        it("should return a raw data object", () => {
            const o = minisync.from({foo: "bar"});
            o.set("bar", "baz");
            o.set("baz", { foo: "bar" });
            const data = o.getData();
            assert.equal(typeOf(data), "object");
            assert.equal(typeOf(data._s), "undefined");
            assert.equal(data.foo, "bar");
            assert.equal(data.bar, "baz");
            assert.equal(typeOf(data.baz), "object");
            assert.equal(typeOf(data.baz._s), "undefined");
            assert.equal(data.baz.foo, "bar");
        });

        it("should have smart get and set syntax", () => {
            const o = minisync.from({ foo: "bar", baz: { foo: "quu" } });
            assert.equal(o.get("baz.foo"), "quu");
            o.set("baz.foo", {test: "bingo"});
            assert.equal(o.getData().baz.foo.test, "bingo");
            assert.equal(o.get("baz.foo.test"), "bingo");
        });

        it("should update properties in child objects", () => {
            const data = { child: { foo: "bar" }};
            const o = minisync.from(data);
            const oldVersion = o.getVersion(); // version for master object
            const oldDocVersion = o.getDocVersion(); // version for document
            const oldChildVersion = o.get("child").getVersion(); // version for child object
            o.get("child").set("foo", "baz");
            assert.equal(o.getData().child.foo, "baz");
            assert.equal(o.getVersion(), oldVersion);
            assert.notEqual(o.getDocVersion(), oldDocVersion);
            assert.notEqual(o.get("child").getVersion(), oldChildVersion);
        });

        it("should handle removed objects", () => {
            const o = minisync.from({foo: { bar: { baz: "quu" } }});
            o.get("foo").remove("bar");
            const d = o.getData();
            assert.equal(typeOf(d), "object");
            assert.equal(typeOf(d.foo), "object");
            assert.equal(typeOf(d.foo.bar), "undefined");
        });

        it("should know what changed", () => {
            const data = {
                key1: "foo",
                key2: {
                    key3: "foo",
                    key4: {
                        key5: "foo",
                        key6: {
                            key8: "foo"
                        },
                        key7: "bar"
                    }
                }
            };
            const o = minisync.from(data);
            const initialVersion = o.getDocVersion();
            let changes: AnyValue = o.getChangesSince(initialVersion);
            assert.equal(typeOf(changes), "null");
            o.set("key2.key4.key5", "changed");
            changes = o.getChangesSince(o.getDocVersion());
            assert.equal(typeOf(changes), "null");
            changes = o.getChangesSince(initialVersion);
            assert.notEqual(typeOf(changes), "null");
            assert.equal(typeOf(changes!.key1), "undefined");
            assert.notEqual(typeOf(changes!.key2), "undefined");
            assert.equal(typeOf(changes!.key2.key3), "undefined");
            assert.notEqual(typeOf(changes!.key2.key4), "undefined");
            assert.equal(changes!.key2.key4.key5, "changed");
            assert.equal(typeOf(changes!.key2.key4.key6), "undefined");
            // only the values that changed are sent
            assert.equal(typeOf(changes!.key2.key4.key7), "undefined");
        });
    });

    describe("array handling", () => {

        it("should support get() and set()", () => {
            const a = minisync.from({a: []}).get("a");
            a.set(0, "foo");
            a.set(2, "bar");
            const data = a.getData();
            assert.equal(typeOf(data), "array");
            assert.equal(data.length, 3);
            assert.equal(data[0], "foo");
            assert.equal(data[2], "bar");
            assert.equal(a.get(0), "foo");
            assert.equal(a.get("0"), "foo");
            assert.equal(a.get("2"), "bar");
        });

        it("should support nested get() and set()", () => {
            const o = minisync.from({foo: [null, "bar"]});
            assert.equal(o.get("foo[1]"), "bar");
            o.set("foo[1]", "baz");
            assert.equal(typeOf(o.get("foo").getData()), "array");
            assert.equal(o.get("foo").get(1), "baz");
            assert.equal(o.get("foo[1]"), "baz");
            o.set("foo[1]", ["test"]);
            o.set("foo[1][2]", "bar");
            assert.equal(o.get("foo[1][2]"), "bar");
            const data = o.get("foo[1]").getData();
            assert.equal(typeOf(data), "array");
            assert.equal(data.length, 3);
            assert.equal(data[2], "bar");
            o.get("foo").set("[1][2]", "baz");
            assert.equal(o.get("foo[1][2]"), "baz");
        });

        it("should return raw data", () => {
            const o = minisync.from({ test: ["bar", {foo: "bar"}]});
            const data = o.getData().test;
            assert.equal(typeOf(data), "array");
            assert.equal(data.length, 2);
            assert.equal(typeOf(data._s), "undefined");
            assert.equal(data[0], "bar");
            assert.equal(typeOf(data[1]), "object");
            assert.equal(data[1].foo, "bar");
            assert.equal(typeOf(data[1]._s), "undefined");
        });

        it("should keep track of removed items", () => {
            const data = minisync.from({ v: [{foo: "bar"}, {bar: "baz"}]}).get("v");
            assert.equal(data.getData().length, 2);
            const itemID = data.get(0).getID();
            const updatedAt = data.getState().u;
            data.removeAt(0);
            assert.equal(data.getData().length, 1);
            assert.notEqual(data.getState().u, updatedAt);
            assert.equal(typeOf(data.getRemoved()), "array");
            assert.equal(data.getRemoved().length, 1);
            assert.equal(data.getRemoved()[0].id, itemID);
        });

        it("should implement concat", () => {
            const v = minisync.from({v: ["one", "two"]}).get("v");
            assert.notEqual(typeOf(v.concat), "undefined");
            const a = v.concat(["three"]);
            assert.equal(typeOf(a), "array");
            assert.equal(a.length, 3);
            assert.equal(a[2], "three");
        });

        it("should implement forEach", () => {
            const a: SyncableArray = minisync.from({a: ["foo", "bar", {foo: "bar"}]}).get("a");
            let count = 0;
            a.forEach((value, index, arr) => {
                count++;
                switch (index) {
                    case 0: assert.equal(value, "foo"); break;
                    case 1: assert.equal(value, "bar"); break;
                    case 2:
                        assert.equal(typeOf(value), "object");
                        assert.equal(value.get("foo"), "bar");
                        break;
                    default:
                        break;
                }
                assert.notEqual(typeOf(arr), "null");
                assert.equal(arr.length, 3);
            });
            assert.equal(count, 3);
        });

        it("should implement indexOf", () => {
            const orig = ["one", "two", { key: "three"}, "four"];
            const a = minisync.from({test: orig}).get("test");
            assert.notEqual(typeOf(a.indexOf), "undefined");
            for (const i of [0, 1, 3]) {
                assert.equal(a.indexOf(orig[i]), i);
            }
            // the document holds a copy of the object, like an array, it doesn't find an equal object
            assert.equal(a.indexOf(orig[2]), -1);
            const obj = a.get(2);
            assert.equal(a.indexOf(obj), 2);
        });

        it("should implement pop", () => {
            const a = minisync.from({v: ["one", {foo: "bar"}, {foo: "baz"}]}).get("v");
            const item = a.pop();
            assert.equal(a.getData().length, 2);
            // a removed object is returned as a Syncable (it is moved if it is put back in the document)
            assert.equal(item.get("foo"), "baz");
            assert.deepEqual(JSON.parse(JSON.stringify(item)), {foo: "baz"});
        });

        it("should implement push", () => {
            const a = minisync.from({v: []}).get("v");
            a.push("foo", "bar");
            assert.equal(a.getData().length, 2);
            assert.equal(a.get(0), "foo");
            assert.equal(a.get(1), "bar");
        });

        it("should implement reverse", () => {
            const a = minisync.from({v: [1, 2, 3]}).get("v");
            assert.equal(a.reverse().join(""), "321");
        });

        it("should implement shift", () => {
            const a = minisync.from({v: [{ foo: "bar"}, 2, 3]}).get("v");
            assert.equal(a.getData().length, 3);
            const v = a.shift();
            assert.equal(a.getData().length, 2);
            assert.equal(a.join(""), "23");
            assert.equal(v.get("foo"), "bar");
        });

        it("should implement splice", () => {
            const a = minisync.from({v: [1, 2, {foo: 3}, 4, 5]}).get("v");
            const res = a.splice(2, 2, 3, {bar: 4});
            assert.equal(typeOf(res), "array");
            assert.equal(res.length, 2);
            assert.equal(res[0].get("foo"), 3);
            assert.equal(res[1], 4);
            assert.equal(a.get(2), 3);
            assert.equal(typeOf(a.get(3)), "object");
            assert.equal(a.get("[3].bar"), 4);
        });

        it("should implement unshift", () => {
            const a = minisync.from({v: [2]}).get("v");
            assert.equal(a.unshift(1), 2);
            assert.equal(a.join(","), "1,2");
        });

        it("should implement sort", () => {
            const a: SyncableArray = minisync.from({v: [1, {v: 2}, -1]}).get("v");
            let sorted = a.sort().getData();
            assert.equal(sorted[0], -1);
            assert.equal(sorted[1], 1);
            assert.equal(typeOf(sorted[2]), "object");
            sorted = a.sort((first, second) => {
                first = first.v || first;
                second = second.v || second;
                if (String(first) < String(second)) return 1;
                if (String(first) > String(second)) return -1;
                return 0;
            }).getData();
            assert.equal(typeOf(sorted[0]), "object");
            assert.equal(sorted[1], 1);
            assert.equal(sorted[2], -1);
        });
    });

    describe("dateToString", () => {
        it("should output a valid date string", () => {
            const date = new Date();
            date.setUTCFullYear(2011);
            date.setUTCMonth(11);
            date.setUTCDate(19);
            date.setUTCHours(22);
            date.setUTCMinutes(15);
            date.setUTCSeconds(0);
            const dateStr = dateToString(date);
            assert.equal(dateStr, "20111219221500");
        });
    });

});
