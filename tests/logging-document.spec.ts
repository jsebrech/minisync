import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Document } from "../src/document.ts";
import * as minisync from "../src/minisync.ts";
import { LogKeeper } from "./support/log-keeper.ts";
import { setClientID } from "./support/test-utils.ts";

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));

describe("logging - document", () => {

    let log: LogKeeper;

    beforeEach(() => {
        mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
        log = new LogKeeper();
    });
    afterEach(() => {
        log.stop();
        mock.timers.reset();
    });

    const later = () => mock.timers.tick(1000);
    const send = (from: Document, to: Document) => to.applyChanges(json(from.getChangesForClient(to.getClientID())));
    const sync = (a: Document, b: Document) => {
        send(a, b);
        send(b, a);
    };
    /** a and b, in sync both ways */
    function pair(data: object): [Document, Document] {
        const a = minisync.create(data);
        setClientID(a, "a");
        const b = join(a, "b");
        sync(a, b);
        sync(a, b);
        later();
        log.clear();
        return [a, b];
    }
    function join(from: Document, id: string): Document {
        const doc = minisync.create(json(from.getChanges()));
        setClientID(doc, id);
        return doc;
    }
    type Conflict = { id: string; winner: string; localTime: string; remoteTime: string };
    const conflicts = () => log.last("document: merge").conflicts as Conflict[];
    const brief = () => conflicts().map(({ id, winner }) => ({ id, winner }));
    const noConflicts = () => {
        assert.ok(log.of("document: merge").length);
        for (const details of log.details("document: merge")) {
            assert.deepEqual(details.conflicts, []);
        }
    };

    it("a direct edit, once, but not the edits of a patch or a merge", () => {
        const [a, b] = pair({ o: {}, l: [1] });
        const [o, l] = [a.get("/o"), a.get("/l")];
        const edits: [Document, () => unknown][] = [
            [o, () => a.set("/o/k", 1)],
            [o, () => { a.getProxy().o.k = 2; }],
            [o, () => a.get("/o").remove("k")],
            [l, () => a.get("/l").push(2, 3)],
            [l, () => a.get("/l").sort()],
        ];
        for (const [changed, edit] of edits) {
            log.clear();
            edit();
            assert.deepEqual(log.entries, [{ level: "debug", message: "document: edit",
                details: { documentID: a.getID(), clientID: "a", id: changed.getID(), version: a.getDocVersion() } }]);
        }
        log.clear();
        a.applyPatch([{ op: "add", path: "/o/k", value: 3 }]);
        assert.throws(() => a.applyPatch([{ op: "remove", path: "/nope" }]));
        send(a, b);
        assert.deepEqual(log.messages(), ["document: patch", "document: patch", "document: merge"]);
        // edits are logged again after those
        a.set("/x", 1);
        b.set("/y", 1);
        assert.equal(log.of("document: edit").length, 2);
    });

    it("a conflict on a key: both winners, with the times", () => {
        const [a, b] = pair({ o: { k: 1 } });
        const id = a.get("/o").getID();
        a.set("/o/k", 2);
        later();
        b.set("/o/k", 3);
        const [older, newer] = [a, b].map((doc) => (doc.get("/o").getState().k.k as [string])[0]);
        const [toA, toB] = [json(b.getChangesForClient("a")), json(a.getChangesForClient("b"))];
        a.applyChanges(toA);
        assert.deepEqual(conflicts(), [{ id, winner: "remote", localTime: older, remoteTime: newer }]);
        b.applyChanges(toB);
        assert.deepEqual(conflicts(), [{ id, winner: "local", localTime: newer, remoteTime: older }]);
        assert.deepEqual([a.get("/o/k"), b.get("/o/k")], [3, 3]);
    });

    it("a conflict in the order of an array: both winners", () => {
        const [a, b] = pair({ l: [1, 2] });
        const id = a.get("/l").getID();
        a.get("/l").push(3);
        later();
        b.get("/l").push(4);
        const [toA, toB] = [json(b.getChangesForClient("a")), json(a.getChangesForClient("b"))];
        a.applyChanges(toA);
        assert.deepEqual(brief(), [{ id, winner: "remote" }]);
        b.applyChanges(toB);
        assert.deepEqual(brief(), [{ id, winner: "local" }]);
        assert.ok(conflicts()[0].localTime > conflicts()[0].remoteTime);
    });

    const data = () => ({ k: 1, o: { x: 1 }, p: {}, l: [1, { y: 1 }] });
    const edit = (doc: Document, n: number) => {
        doc.set("/k", n);
        doc.set("/new" + n, { z: n });
        doc.get("/l").push(n);
        const [from, to] = doc.get("/o") ? ["", "/p"] : ["/p", ""];
        doc.get(to).set("/o", doc.get(from).remove("o"));
    };

    it("no conflicts for updates between clients that sync both ways", () => {
        const [a, b] = pair(data());
        for (let n = 1; n < 5; n++) {
            edit((n % 2) ? a : b, n);
            sync(a, b);
            edit(a, 10 + n);
            sync(a, b);
            later();
        }
        assert.deepEqual(a.getData(), b.getData());
        noConflicts();
    });

    it("no conflicts for the same change through a third client", () => {
        const [a, b] = pair(data());
        const c = join(a, "c");
        sync(a, c);
        sync(b, c);
        sync(a, c);
        log.clear();
        edit(a, 1);
        send(a, b);
        send(a, c);
        send(b, c);
        send(c, b);
        assert.deepEqual(b.getData(), c.getData());
        noConflicts();
    });
});
