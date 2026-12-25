import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { LogEntry } from "../src/helpers/logging.ts";
import * as minisync from "../src/minisync.ts";
import { createMirror } from "../src/mirror.ts";
import { RemoteSync } from "../src/storage/remote.ts";
import { type MemoryFolder, MemoryStore } from "../src/storage/stores/memorystore.ts";
import { LogKeeper } from "./support/log-keeper.ts";
import { memoryAuthority, MemoryNetwork, memoryTransport } from "./support/memory-transport.ts";

// in every value, key, name and link below
const SECRET = "s3cret";

describe("logging - no content", () => {

    let log: LogKeeper;

    beforeEach(() => {
        mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
        log = new LogKeeper();
    });
    afterEach(() => {
        log.stop();
        mock.timers.reset();
    });

    /** the entries as they would be sent, without their errors, which can have content */
    function check(expected: string[]): void {
        const messages = new Set(log.messages());
        for (const message of expected) assert.ok(messages.has(message), `there is a "${message}"`);
        for (const entry of log.entries) {
            const { error, ...details } = entry.details ?? {};
            const text = JSON.stringify([entry.message, details]);
            assert.ok(!text.includes(SECRET), `has content: ${text}`);
            assert.ok(!text.includes("memory:"), `has a link: ${text}`);
            // anything that could hold content is an error, and is named so
            assert.ok(!Object.values(details).some((value) => value instanceof Error));
            assert.ok((error === undefined) || (error instanceof Error));
            // a copy, which can be kept as it is
            structuredClone(details satisfies LogEntry["details"]);
        }
    }

    it("of documents and stores", async () => {
        const store = new MemoryStore();
        const sync = new RemoteSync(store);
        const names = { clientName: `${SECRET} laptop`, label: `${SECRET} name` };
        const a = minisync.create({ [SECRET]: SECRET, o: { [`${SECRET}2`]: 1 }, l: [SECRET] });
        const { masterIndexUrl } = (await sync.saveRemote(a, names))!;
        const b = await sync.createFromRemote(a.getID());
        await sync.saveRemote(b, names);
        await sync.mergeFromRemoteClients(a);
        await sync.saveRemote(a, names);
        // conflicts, in different seconds
        for (const doc of [a, b]) {
            mock.timers.tick(1000);
            doc.set("/" + SECRET, `${SECRET} ${doc.getClientID()}`);
            doc.get("/l").push(SECRET + doc.getClientID());
            doc.set(`/${SECRET}-${doc.getClientID()}`, doc.remove("o"));
        }
        await sync.saveRemote(b, names);
        await sync.mergeFromRemoteClients(a);
        assert.ok(log.details("document: merge").some((merge) => (merge.conflicts as []).length));
        for (const message of ["document: merge", "remote: merge"]) assert.ok((log.last(message).duration as number) >= 0);
        a.applyPatch([{ op: "add", path: `/${SECRET}3`, value: SECRET }]);
        assert.throws(() => a.applyPatch([{ op: "remove", path: `/${SECRET}/nope` }]));
        // peers: one that works, and one that is gone
        const bob = new RemoteSync(new MemoryStore());
        const c = await bob.createFromUrl(masterIndexUrl!);
        await bob.saveRemote(c, names);
        a.addPeer({ url: `memory://${SECRET}/x`, latestUpdate: null, label: SECRET });
        a.addPeer({ url: (await bob.getMasterIndex(c.getID())).url, latestUpdate: null, label: SECRET });
        await sync.saveRemote(a, names);
        await sync.mergeFromRemotePeers(a);
        // a client with a file that isn't JSON (its error quotes it), and a store that fails
        b.set("/" + SECRET, SECRET);
        await sync.saveRemote(b);
        const folder = (store.files.documents as MemoryFolder)["document-" + a.getID()] as MemoryFolder;
        (folder["client-" + b.getClientID()] as MemoryFolder)["part-00000000.json"] = SECRET;
        await sync.mergeFromRemoteClients(a);
        a.set("/" + SECRET, SECRET);
        store.putFile = async () => { throw new Error(SECRET); };
        await assert.rejects(sync.saveRemote(a));
        // skipping is no error: a peer can be offline, and a later merge tries again
        assert.ok(log.of("remote: skipped").every((entry) => entry.level === "warn"));
        check(["document: open", "document: edit", "document: patch", "document: merge", "remote: save", "remote: merge", "remote: skipped"]);
    });

    it("of mirrors", async () => {
        const network = new MemoryNetwork();
        const authority = memoryAuthority(minisync.create({ [SECRET]: SECRET }));
        const mirror = createMirror({ transport: memoryTransport(authority, { network, clientId: "1" }) });
        await network.settle();
        const edit = () => mirror.applyPatch([{ op: "replace", path: "/" + SECRET, value: `${SECRET}!` }]);
        edit();
        await network.settle();
        edit();
        network.lose("1", "send");
        await network.settle();
        network.delay = ({ kind }) => (kind === "message") ? 5 : 0;
        authority.doc.remove(SECRET);
        edit();
        await network.settle();
        mirror.close();
        check(["mirror: connect", "mirror: snapshot", "mirror: send", "mirror: send failed", "mirror: change", "mirror: refresh"]);
    });
});
