import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import * as minisync from "../../../src/minisync.ts";
import {
    AccessRequiredError, AuthorizationRequiredError, ConflictError, LinkAccessError, MemoryStore, type NextcloudConnection,
    NextcloudLinks, NextcloudStore, RemoteSync, UnsupportedAccessError
} from "../../../src/storage/index.ts";
import { configure, connect, forgetTries, revokePasswords, servers, TEST_ORIGIN } from "../../nextcloud/server.ts";
import { describeStoreContract } from "../../support/store-contract.ts";
import { MemoryStorage } from "../../support/test-utils.ts";

// run with `npm run test:nextcloud`, which starts two servers in containers

const skip = !process.env.NEXTCLOUD_LIVE && "run it with npm run test:nextcloud";
const [first, second] = servers;

/** Node sends no origin, and the add-on requires one */
const fetchFromPage = ((url: string, init?: RequestInit) =>
    fetch(url, { ...init, headers: { ...init?.headers as Record<string, string>, "Origin": TEST_ORIGIN } })) as typeof fetch;
const options = () => ({ fetch: fetchFromPage, storage: new MemoryStorage() });
/** a folder that no other run uses, as the servers can be left running */
const root = `minisync-test-${Date.now()}`;
const storeOn = (connection: NextcloudConnection, folder = root) => new NextcloudStore(connection, folder, options());

let connection: NextcloudConnection;

describeStoreContract("NextcloudStore on Nextcloud", {
    createStore: async () => storeOn(connection = await connect(first, "alice"), root + "-contract"),
    createReader: () => new NextcloudLinks(options()),
    createUnauthorized: () => storeOn({ ...connection, password: "wrong" }, root + "-contract"),
    otherLinks: [first.url, first.url + "/index.php/f/123"],
    linksNeedLogin: false,
    timeout: 60000,
    skip
});

describe("storage - Nextcloud, live", { skip, timeout: 180000 }, () => {

    let alice: NextcloudConnection;
    let bob: NextcloudConnection;
    const strict = { onPeerError: (_: string, error: unknown) => { throw error; } };
    const texts = (doc: minisync.Document) => (doc.getData() as { rows: Array<{ text: string }> }).rows.map((row) => row.text);
    const edit = (doc: minisync.Document, text: string) => doc.get("/rows").push({ text });

    before(async () => {
        alice = await connect(first, "alice");
        bob = await connect(second, "bob");
    });

    it("syncs Alice's devices, and nobody else reads the document", async () => {
        const [laptop, phone] = [new RemoteSync(storeOn(alice)), new RemoteSync(storeOn(alice))];
        const doc = minisync.create({ rows: [{ text: "A" }] });
        await laptop.saveRemote(doc);
        const onPhone = await phone.createFromRemote(doc.getID());
        edit(onPhone, "B");
        await phone.saveRemote(onPhone);
        await laptop.mergeFromRemoteClients(doc);
        assert.deepEqual(texts(doc), ["A", "B"]);
        const other = await connect(first, "bob");
        await assert.rejects(new RemoteSync(storeOn(other)).createFromRemote(doc.getID()));
        const inHers = storeOn({ ...other, webdavUrl: alice.webdavUrl });
        await assert.rejects(async () => {
            const file = await inHers.getFile({ path: ["documents", "document-" + doc.getID()], fileName: "master-index.json" });
            assert.notEqual(file, null, "missing for him");
        });
    });

    it("shares across servers in both directions, until it is unshared", async () => {
        const hers = new RemoteSync(storeOn(alice));
        const his = new RemoteSync(storeOn(bob));
        const doc = minisync.create({ rows: [{ text: "A" }] });
        const link = await hers.share(doc);
        assert.ok(link.startsWith(first.url));
        const joined = await his.createFromUrl(link);
        edit(joined, "B");
        const reply = await his.share(joined);
        assert.ok(reply.startsWith(second.url));
        await hers.addPeer(doc, reply);
        await hers.mergeFromRemotePeers(doc, strict);
        assert.deepEqual(texts(doc), ["A", "B"]);
        await hers.saveRemote(doc);

        // someone who keeps their files elsewhere
        const memory = new MemoryStore();
        const carols = new RemoteSync(memory, [memory, new NextcloudLinks(options())]);
        const followed = await carols.createFromUrl(link);
        edit(doc, "C");
        await hers.saveRemote(doc);
        await carols.mergeFromRemotePeers(followed, strict);
        assert.deepEqual(texts(followed), ["A", "B", "C"]);

        await hers.unshare(doc);
        await assert.rejects(his.createFromUrl(link), AccessRequiredError);
        const again = await hers.share(doc);
        assert.notEqual(again, link);
        assert.deepEqual(texts(await his.createFromUrl(again)), ["A", "B", "C"]);
    });

    it("reads a link with /index.php in it, as servers without pretty addresses give", async () => {
        const store = storeOn(alice);
        await store.putFile({ path: ["index"], fileName: "file.json", contents: "1" });
        const link = (await store.shareFolder(["index"], { mode: "link" })).replace("/s/", "/index.php/s/");
        assert.equal((await store.getLinkedFile(link, { path: [], fileName: "file.json" }))?.contents, "1");
    });

    it("lists every device after ten saved at the same moment, and then once more", async () => {
        const original = minisync.create({ rows: [{ text: "A" }] });
        const owner = new RemoteSync(storeOn(alice));
        await owner.saveRemote(original);
        const devices = await Promise.all(Array.from({ length: 10 }, async () => {
            const remote = new RemoteSync(storeOn(alice));
            return { remote, doc: await remote.createFromRemote(original.getID()) };
        }));
        devices.forEach(({ doc }, i) => edit(doc, "device " + i));
        const saves = await Promise.allSettled(devices.map(({ remote, doc }) => remote.saveRemote(doc)));
        for (const save of saves) if (save.status === "rejected") assert.ok(save.reason instanceof ConflictError, String(save.reason));
        for (const { remote, doc } of devices) await remote.saveRemote(doc);
        const { clients } = (await owner.getMasterIndex(original.getID()))!;
        for (const { doc } of devices) assert.equal(clients[doc.getClientID()]?.lastReceived, doc.getDocVersion());
        await owner.mergeFromRemoteClients(original);
        assert.equal(texts(original).length, 11);
    });

    it("asks for a new login after the app password was revoked", async () => {
        const store = storeOn(await connect(second, "alice"));
        const file = { path: ["revoked"], fileName: "file.json" };
        await store.putFile({ ...file, contents: "1" });
        await revokePasswords(second, "alice");
        await assert.rejects(store.getFile(file), AuthorizationRequiredError);
        await assert.rejects(store.shareFolder(file.path, { mode: "link" }), AuthorizationRequiredError);
        store.connection = await connect(second, "alice");
        assert.equal((await store.getFile(file))?.contents, "1");
    });

    describe("with other settings", () => {

        const setting = (name: string, value: string) => ["config:app:set", "core", name, "--value", value];
        const path = ["settings"];
        let store: NextcloudStore;

        before(async () => {
            store = storeOn(bob);
            await store.putFile({ path, fileName: "file.json", contents: "1" });
        });

        after(async () => {
            await configure(second,
                setting("shareapi_allow_links", "yes"), setting("shareapi_enforce_links_password", "no"),
                setting("shareapi_default_expire_date", "no"), setting("shareapi_enforce_expire_date", "no"),
                ["config:system:set", "auth.bruteforce.protection.enabled", "--type", "boolean", "--value", "false"]);
        });

        const refuses = (message: RegExp) => assert.rejects(store.shareFolder(path, { mode: "link" }), (error) => {
            assert.ok(error instanceof UnsupportedAccessError, String(error));
            assert.match(error.message, message);
            return true;
        });

        it("says so when the admin turned off links, or requires a password or an end date", async () => {
            await configure(second, setting("shareapi_allow_links", "no"));
            await refuses(/doesn't allow links/);
            await configure(second, setting("shareapi_allow_links", "yes"), setting("shareapi_enforce_links_password", "yes"));
            await refuses(/doesn't allow links/);
            await configure(second, setting("shareapi_enforce_links_password", "no"),
                setting("shareapi_default_expire_date", "yes"), setting("shareapi_enforce_expire_date", "yes"));
            await refuses(/end date/);
            // an end date that is only the default is avoided. (A link that was left behind would have one)
            await configure(second, setting("shareapi_enforce_expire_date", "no"));
            const link = await store.shareFolder(path, { mode: "link" });
            assert.equal((await store.getLinkedFile(link, { path: [], fileName: "file.json" }))?.contents, "1");
        });

        it("isn't blocked for a link that was turned off, also when the app is reloaded often", async () => {
            const good = await store.shareFolder(path, { mode: "link" });
            await forgetTries(second);
            await configure(second, ["config:system:set", "auth.bruteforce.protection.enabled", "--type", "boolean", "--value", "true"]);
            const file = { path: [], fileName: "file.json" };
            const storage = new MemoryStorage();
            for (let i = 0; i < 20; i++) {
                const links = new NextcloudLinks({ fetch: fetchFromPage, storage });
                await assert.rejects(links.getLinkedFile(second.url + "/s/deadlink1234567", file), LinkAccessError);
                assert.equal((await links.getLinkedFile(good, file))?.contents, "1");
            }
        });

    });

});
