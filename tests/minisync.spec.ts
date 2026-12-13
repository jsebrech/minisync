import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { typeOf } from "./support/test-utils.ts";
import * as minisync from "../src/minisync.ts";
import type { SyncableArray } from "../src/syncable.ts";
import { type AnyValue } from "../src/types.ts";
import { dateToString } from "../src/helpers/time-utils.ts";

// don't log debug output
minisync.defaultLogger().level = 'warn';

describe("core", () => {

    describe("object handling", () => {

        it("should initialize properly", () => {
            const data = { foo: "bar" };
            const o = minisync.create(data);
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
            const o = minisync.create(data);
            assert.equal(o.get("/foo"), "bar");
            assert.notEqual(typeOf(o.get("/baz").get), "null");
            assert.equal(o.get("/baz").get("/foo"), "quu");
        });

        it("should update properties", () => {
            const o = minisync.create({ foo: "bar" });
            const data: AnyValue = o.getInternalData();
            let oldVersion = o.getDocVersion();
            o.set("/foo", "baz");
            assert.equal(data.foo, "baz");
            assert.notEqual(typeOf(data._s), "null");
            assert.notEqual(typeOf(data._s.u), "null");
            assert.notEqual(o.getDocVersion(), oldVersion);
            oldVersion = o.getDocVersion();
            o.set("/quu", "qux");
            assert.equal(data.quu, "qux");
            assert.notEqual(o.getDocVersion(), oldVersion);
        });

        it("should not share data with the caller", () => {
            const data: AnyValue = { foo: "bar", child: { x: 1 } };
            const o = minisync.create(data);
            data.foo = "changed";
            data.child.x = 2;
            assert.equal(o.get("/foo"), "bar");
            assert.equal(o.get("/child/x"), 1);
            const value = { x: 1 };
            o.set("/p", value);
            value.x = 2;
            assert.equal(o.get("/p/x"), 1);
        });

        it("should give an object set twice its own identity", () => {
            const o = minisync.create({});
            const value = { x: 1 };
            o.set("/p", value);
            o.set("/q", value);
            assert.notEqual(o.get("/p").getID(), o.get("/q").getID());
            o.get("/p").set("/x", 2);
            assert.equal(o.get("/q/x"), 1);
            // a peer has the same data after editing either of them
            const peer = minisync.create(JSON.parse(JSON.stringify(o.getChanges())));
            peer.get("/q").set("/x", 3);
            o.applyChanges(JSON.parse(JSON.stringify(peer.getChangesForClient(o.getClientID()))));
            assert.deepEqual(o.getData(), peer.getData());
            assert.deepEqual(o.getData(), { p: { x: 2 }, q: { x: 3 } });
        });

        it("should only send the keys of an object that changed", () => {
            const o = minisync.create({ rows: {} });
            for (let i = 0; i < 100; i++) o.get("/rows").set("/r" + i, "row " + i);
            const version = o.getDocVersion();
            o.get("/rows").set("/r5", "changed");
            o.get("/rows").remove("r6");
            const changes: AnyValue = o.getChangesSince(version);
            assert.deepEqual(Object.keys(changes.rows).sort(), ["_s", "r5"]);
            assert.deepEqual(Object.keys(changes.rows._s.k), ["r5", "r6"]);
            assert.equal(changes.rows._s.k.r5[2], undefined);
            assert.equal(changes.rows._s.k.r6[2], true);
            // a peer applying the delta gets the same data
            const peer = minisync.create(JSON.parse(JSON.stringify(o.getChanges())));
            o.get("/rows").set("/r7", "again");
            peer.applyChanges(JSON.parse(JSON.stringify(o.getChangesForClient(peer.getClientID()))));
            assert.deepEqual(peer.getData(), o.getData());
        });

        it("should send all keys of an object inserted after a version", () => {
            const o = minisync.create({});
            const version = o.getDocVersion();
            o.set("/child", { a: 1, b: { c: 2 } });
            const changes: AnyValue = o.getChangesSince(version);
            assert.equal(changes.child.a, 1);
            assert.equal(changes.child.b.c, 2);
        });

        it("should reject changes in another format version", () => {
            const o = minisync.create({ a: 1 });
            const changes: AnyValue = JSON.parse(JSON.stringify(o.getChanges()));
            changes._minisync.version = 1;
            assert.throws(() => minisync.create(changes), /format version 1/);
            assert.throws(() => minisync.restore(changes), /format version 1/);
            assert.throws(() => o.applyChanges(changes), /format version 1/);
        });

        it("should only send objects that changed after creating a document", () => {
            const o = minisync.create({ a: { b: { c: 1 } }, list: [{ x: 1 }], d: 1 });
            const version = o.getDocVersion();
            o.set("/d", 2);
            const changes = o.getChangesSince(version);
            assert.deepEqual(Object.keys(changes!).sort(), ["_s", "d"]);
        });

        it("should return a raw data object", () => {
            const o = minisync.create({foo: "bar"});
            o.set("/bar", "baz");
            o.set("/baz", { foo: "bar" });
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
            const o = minisync.create({ foo: "bar", baz: { foo: "quu" } });
            assert.equal(o.get("/baz/foo"), "quu");
            o.set("/baz/foo", {test: "bingo"});
            assert.equal(o.getData().baz.foo.test, "bingo");
            assert.equal(o.get("/baz/foo/test"), "bingo");
        });

        it("should update properties in child objects", () => {
            const data = { child: { foo: "bar" }};
            const o = minisync.create(data);
            const oldVersion = o.getVersion(); // version for master object
            const oldDocVersion = o.getDocVersion(); // version for document
            const oldChildVersion = o.get("/child").getVersion(); // version for child object
            o.get("/child").set("/foo", "baz");
            assert.equal(o.getData().child.foo, "baz");
            assert.equal(o.getVersion(), oldVersion);
            assert.notEqual(o.getDocVersion(), oldDocVersion);
            assert.notEqual(o.get("/child").getVersion(), oldChildVersion);
        });

        it("should handle removed objects", () => {
            const o = minisync.create({foo: { bar: { baz: "quu" } }});
            o.get("/foo").remove("bar");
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
            const o = minisync.create(data);
            const initialVersion = o.getDocVersion();
            let changes: AnyValue = o.getChangesSince(initialVersion);
            assert.equal(typeOf(changes), "null");
            o.set("/key2/key4/key5", "changed");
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
            const a = minisync.create({a: []}).get("/a");
            a.set("/0", "foo");
            a.set("/2", "bar");
            const data = a.getData();
            assert.equal(typeOf(data), "array");
            assert.equal(data.length, 3);
            assert.equal(data[0], "foo");
            assert.equal(data[2], "bar");
            assert.equal(a.get("/0"), "foo");
            assert.equal(a.get("/0"), "foo");
            assert.equal(a.get("/2"), "bar");
        });

        it("should support nested get() and set()", () => {
            const o = minisync.create({foo: [null, "bar"]});
            assert.equal(o.get("/foo/1"), "bar");
            o.set("/foo/1", "baz");
            assert.equal(typeOf(o.get("/foo").getData()), "array");
            assert.equal(o.get("/foo").get("/1"), "baz");
            assert.equal(o.get("/foo/1"), "baz");
            o.set("/foo/1", ["test"]);
            o.set("/foo/1/2", "bar");
            assert.equal(o.get("/foo/1/2"), "bar");
            const data = o.get("/foo/1").getData();
            assert.equal(typeOf(data), "array");
            assert.equal(data.length, 3);
            assert.equal(data[2], "bar");
            o.get("/foo").set("/1/2", "baz");
            assert.equal(o.get("/foo/1/2"), "baz");
        });

        it("should return raw data", () => {
            const o = minisync.create({ test: ["bar", {foo: "bar"}]});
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
            const data = minisync.create({ v: [{foo: "bar"}, {bar: "baz"}]}).get("/v");
            assert.equal(data.getData().length, 2);
            const itemID = data.get("/0").getID();
            const updatedAt = data.getState().u;
            data.removeAt(0);
            assert.equal(data.getData().length, 1);
            assert.notEqual(data.getState().u, updatedAt);
            assert.deepEqual(Object.keys(data.getRemoved()), [itemID]);
        });

        it("should implement pop", () => {
            const a = minisync.create({v: ["one", {foo: "bar"}, {foo: "baz"}]}).get("/v");
            const item = a.pop();
            assert.equal(a.getData().length, 2);
            // a removed object is returned as a Syncable (it is moved if it is put back in the document)
            assert.equal(item.get("/foo"), "baz");
            assert.deepEqual(JSON.parse(JSON.stringify(item)), {foo: "baz"});
        });

        it("should implement push", () => {
            const a = minisync.create({v: []}).get("/v");
            a.push("foo", "bar");
            assert.equal(a.getData().length, 2);
            assert.equal(a.get("/0"), "foo");
            assert.equal(a.get("/1"), "bar");
        });

        it("should implement reverse", () => {
            const a = minisync.create({v: [1, 2, 3]}).get("/v");
            assert.equal(a.reverse().getData().join(""), "321");
        });

        it("should implement shift", () => {
            const a = minisync.create({v: [{ foo: "bar"}, 2, 3]}).get("/v");
            assert.equal(a.getData().length, 3);
            const v = a.shift();
            assert.equal(a.getData().length, 2);
            assert.equal(a.getData().join(""), "23");
            assert.equal(v.get("/foo"), "bar");
        });

        it("should implement splice", () => {
            const a = minisync.create({v: [1, 2, {foo: 3}, 4, 5]}).get("/v");
            const res = a.splice(2, 2, 3, {bar: 4});
            assert.equal(typeOf(res), "array");
            assert.equal(res.length, 2);
            assert.equal(res[0].get("/foo"), 3);
            assert.equal(res[1], 4);
            assert.equal(a.get("/2"), 3);
            assert.equal(typeOf(a.get("/3")), "object");
            assert.equal(a.get("/3/bar"), 4);
        });

        it("should implement unshift", () => {
            const a = minisync.create({v: [2]}).get("/v");
            assert.equal(a.unshift(1), 2);
            assert.equal(a.getData().join(","), "1,2");
        });

        it("should implement sort", () => {
            const a: SyncableArray = minisync.create({v: [1, {v: 2}, -1]}).get("/v");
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

    describe("entry points", () => {

        it("should create a new document from plain data", () => {
            const data = { a: { b: 1 } };
            const doc = minisync.create(data);
            assert.deepEqual(doc.getData(), data);
            assert.notEqual(doc.getInternalData(), data);
            assert.deepEqual(minisync.create().getData(), {});
        });

        it("should join as a new client when created from a changes object", () => {
            const doc = minisync.create({ a: 1 });
            const peer = minisync.create(JSON.parse(JSON.stringify(doc.getChanges())));
            assert.equal(peer.getID(), doc.getID());
            assert.notEqual(peer.getClientID(), doc.getClientID());
            assert.deepEqual(peer.getData(), { a: 1 });
        });

        it("should resume as the saving client when restored", () => {
            const doc = minisync.create({ a: 1 });
            const restored = minisync.restore(JSON.parse(JSON.stringify(doc.getChanges())));
            assert.equal(restored.getClientID(), doc.getClientID());
            assert.equal(restored.getDocVersion(), doc.getDocVersion());
            assert.deepEqual(restored.getData(), { a: 1 });
        });
    });

    describe("JSON Pointer get and set", () => {

        it("should get and set through pointers", () => {
            const doc = minisync.create({ a: { b: [1, { c: 2 }] } });
            assert.equal(doc.get("/a/b/1/c"), 2);
            assert.equal(doc.get("/a/b/0"), 1);
            assert.equal(doc.get("/a").get("/b/1/c"), 2);
            assert.equal(doc.get(""), doc);
            doc.set("/a/b/1/c", 3);
            doc.set("/a/b/0", "x");
            doc.set("/a/d", { e: 1 });
            assert.deepEqual(doc.getData(), { a: { b: ["x", { c: 3 }], d: { e: 1 } } });
        });

        it("should append to an array with -", () => {
            const doc = minisync.create({ a: [1] });
            doc.set("/a/-", 2);
            assert.deepEqual(doc.getData(), { a: [1, 2] });
        });

        it("should unescape ~0 and ~1", () => {
            const doc = minisync.create({ "a/b": 1, "m~n": 2, "~1": 3 });
            assert.equal(doc.get("/a~1b"), 1);
            assert.equal(doc.get("/m~0n"), 2);
            assert.equal(doc.get("/~01"), 3);
            doc.set("/a~1b", 4);
            assert.equal(doc.getData()["a/b"], 4);
        });

        it("should use dots and brackets as part of a key", () => {
            const doc = minisync.create({ "a.b": 1, "c[0]": 2, a: { b: 3 } });
            assert.equal(doc.get("/a.b"), 1);
            assert.equal(doc.get("/c[0]"), 2);
            doc.set("/a.b", 4);
            assert.deepEqual(doc.getData(), { "a.b": 4, "c[0]": 2, a: { b: 3 } });
        });

        it("should read ids through _s", () => {
            const doc = minisync.create({ a: { b: 1 }, l: [{ c: 1 }] });
            assert.equal(doc.get("/a/_s/id"), doc.get("/a").getID());
            assert.equal(doc.get("/l/0/_s/id"), doc.get("/l/0").getID());
            assert.deepEqual(doc.get("/a/_s"), { id: doc.get("/a").getID() });
            assert.equal(doc.get("/_s/id"), doc.getID());
            assert.equal(doc.get("/a/_s/u"), undefined);
        });

        it("should not write under _s", () => {
            const doc = minisync.create({ a: { b: 1 } });
            assert.throws(() => doc.set("/a/_s/id", "x"));
            assert.throws(() => doc.set("/a/_s", {}));
        });

        it("should reject a string that isn't a pointer", () => {
            const doc = minisync.create({ a: { b: 1 } });
            assert.throws(() => doc.get("a"), /pointer/);
            assert.throws(() => doc.set("a", 1), /pointer/);
            assert.throws(() => doc.set("", 1), /pointer/);
        });

        it("should throw when setting under a path that doesn't exist", () => {
            const doc = minisync.create({ a: 1 });
            assert.throws(() => doc.set("/x/y", 1));
            assert.throws(() => doc.set("/a/y", 1));
        });

        it("should return undefined for a path that doesn't exist", () => {
            const doc = minisync.create({ a: 1, l: [] });
            assert.equal(doc.get("/x/y"), undefined);
            assert.equal(doc.get("/l/3"), undefined);
            assert.equal(doc.get("/a/b"), undefined);
        });
    });

    describe("ids", () => {

        it("should add the ids of objects to getData('', {ids: true})", () => {
            const doc = minisync.create({ a: { b: 1 }, l: [{ c: 1 }, 2] });
            const id = (pointer: string) => doc.get(pointer).getID();
            assert.deepEqual(doc.getData("", { ids: true }), {
                _s: { id: doc.getID() },
                a: { _s: { id: id("/a") }, b: 1 },
                l: [{ _s: { id: id("/l/0") }, c: 1 }, 2]
            });
            assert.deepEqual(doc.getData(), { a: { b: 1 }, l: [{ c: 1 }, 2] });
            assert.deepEqual(doc.get("/l").getData("", { ids: true }), [{ _s: { id: id("/l/0") }, c: 1 }, 2]);
            assert.deepEqual(doc.getData("/l/0", { ids: true }), { _s: { id: id("/l/0") }, c: 1 });
        });

        it("should get a plain copy of the value at a pointer with getData(path)", () => {
            const doc = minisync.create({ a: { b: [1, { c: 2 }] }, s: "x" });
            assert.deepEqual(doc.getData("/a"), { b: [1, { c: 2 }] });
            assert.deepEqual(doc.getData("/a/b/1"), { c: 2 });
            // relative to the Syncable it is called on
            assert.deepEqual(doc.get("/a").getData("/b"), [1, { c: 2 }]);
            assert.deepEqual(doc.get("/a/b").getData("/1"), { c: 2 });
            // a fresh copy, not the document's data
            doc.getData("/a").b.push(3);
            assert.deepEqual(doc.getData("/a/b"), [1, { c: 2 }]);
            // primitives as they are, undefined for nothing there
            assert.equal(doc.getData("/s"), "x");
            assert.equal(doc.getData("/a/b/0"), 1);
            assert.equal(doc.getData("/x"), undefined);
            assert.equal(doc.getData("/a/b/5"), undefined);
            assert.throws(() => doc.getData("a"), /pointer/);
        });

        it("should give the id of its own proxies and Syncables with idOf", () => {
            const doc = minisync.create({ a: { b: 1 }, l: [] });
            const p = doc.getProxy();
            assert.equal(doc.idOf(p.a), doc.get("/a").getID());
            assert.equal(doc.idOf(p.l), doc.get("/l").getID());
            assert.equal(doc.idOf(p), doc.getID());
            assert.equal(doc.idOf(doc.get("/a")), doc.get("/a").getID());
            assert.equal(doc.idOf(doc.get("/l")), doc.get("/l").getID());
        });

        it("should throw in idOf for other values", () => {
            const doc = minisync.create({ a: { b: 1 } });
            const other = minisync.create({ a: { b: 1 } });
            assert.throws(() => doc.idOf({ b: 1 }));
            assert.throws(() => doc.idOf(1));
            assert.throws(() => doc.idOf(null));
            assert.throws(() => doc.idOf(other.getProxy().a));
            assert.throws(() => doc.idOf(other.get("/a")));
        });
    });

    describe("SyncableArray", () => {

        it("should have a length", () => {
            const a = minisync.create({ a: [1, 2, { x: 1 }] }).get("/a");
            assert.equal(a.length, 3);
            a.push(4);
            assert.equal(a.length, 4);
        });

        it("should iterate over its values, with objects as Syncables", () => {
            const doc = minisync.create({ a: [1, { x: 1 }] });
            const a = doc.get("/a");
            const values = [...a];
            assert.equal(values[0], 1);
            assert.equal(values[1], doc.get("/a/1"));
            for (const row of a) if (typeof row === "object") row.set("/x", 2);
            assert.deepEqual(doc.getData(), { a: [1, { x: 2 }] });
            const peer = minisync.create(JSON.parse(JSON.stringify(doc.getChanges())));
            assert.deepEqual(peer.getData(), doc.getData());
        });

        it("should not have the array readers", () => {
            const a = minisync.create({ a: [1] }).get("/a");
            for (const name of ["forEach", "map", "some", "every", "reduce", "reduceRight", "slice", "join",
                "concat", "indexOf", "lastIndexOf"]) {
                assert.equal(a[name], undefined, name);
            }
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
