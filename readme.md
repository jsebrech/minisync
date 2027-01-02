MiniSync
========

A library for P2P synchronization of JSON objects, enabling a set of peers to synchronize changes to shared documents without relying on a central server.

- **Eventually consistent.** Any number of clients edit the same document at the same time, without locks, and all end up with the same state.
- **Any channel.** Changes can be shared with other peers as JSON using any channel: over HTTP, a shared folder, e-mail, ...
- **Server optional.** A minisync document can be hosted directly in a UI, inside of a service worker, or inside a remote server.
- **Mini.** Small footprint, no dependencies. Around 30 KB minified and gzipped.

A **minisync document** (a `Document`) wraps a JSON object: it holds the data along with the state needed to synchronize it between peers, and has an API for reading and changing the JSON.

For easy integration into frontends it supports selections, self-updating views on a part of the JSON structure. It also supports a mirror function that allows a web page to stay in sync with a minisync document held elsewhere, in a service worker or on a server.

Version
-------

- 0.5.0 - ESM-only single-file build, async/await storage API
- 0.6.0 (in progress) - storage and changes format v2 (not compatible with earlier versions, migration is not supported), complete API and functionality redesign

Usage
-----

minisync is an ES module without dependencies, built as two files:
- `dist/minisync.js`: the Document, merging and storage.
- `dist/minisync-mirror.js`: the Mirror, for web pages that show a minisync document held elsewhere. It has none of the merge code.

Using in node, or with a bundler:

`npm install @jsebrech/minisync`

```js
  import * as minisync from '@jsebrech/minisync';
  import { createMirror } from '@jsebrech/minisync/mirror';
```

Using in the browser, without a build step:

```html
  <script type="module">
    import * as minisync from 'https://cdn.jsdelivr.net/npm/@jsebrech/minisync@1/dist/minisync.min.js';
  </script>
```

> Or drop `dist/minisync.min.js` (or the unminified `dist/minisync.js`) in your scripts folder and import it from there.
> The mirror is `dist/minisync-mirror.min.js` (or `dist/minisync-mirror.js`).

An example of three peers, Alice, Bob and Charlie, without a server. `sync` stands for whatever carries changes objects between two peers (HTTP, a shared folder, e-mail): each side sends what the other hasn't confirmed yet.

```js
function sync(a, b) {
    b.applyChanges(a.getChangesForClient(b.getClientID()));
    a.applyChanges(b.getChangesForClient(a.getClientID()));
}

const alice = minisync.create({ rows: [] });
const bob = minisync.create(alice.getChanges());   // joins as a new client
const charlie = minisync.create(bob.getChanges());

alice.get("/rows").push({ text: "from alice" });
sync(alice, bob);
sync(bob, charlie);       // Charlie gets Alice's row through Bob

charlie.get("/rows").push({ text: "from charlie" });
sync(charlie, alice);     // they never synced before
sync(alice, bob);         // forwards Charlie's changes to Bob

// all three: { rows: [{ text: "from alice" }, { text: "from charlie" }] }
```

- Any peer can sync with any other, in any order, as long as each started from a changes object of another (`create(otherDoc.getChanges())`).
- A delta has only what the other side hasn't confirmed. Peers pass on what they know of each other, so once the confirmations have travelled, Charlie sends Alice only what is new to her, also when they never synced before.
- Conflicts cannot occur by design. Concurrent changes of the same key resolve by "latest change wins".
- **Use objects in lists that several people edit.** When two clients change the same array at the same time, the objects that each added are all kept, but of plain values (strings, numbers) only those of the latest change are. So write `[{ text: "milk" }]` rather than `["milk"]`.
- Save a document with `getChanges()` and resume with `minisync.restore(changes)`. Client ids are generated: `getClientID()` gives this client's.

The Document
------------

### Creating, restoring and syncing

- `let doc = minisync.create(data)` makes a new `Document` from plain data, or, given a changes object from `getChanges()`, joins that document as a new client.
- `doc.getChanges()` gives a changes object with everything, `doc.getChangesForClient(id)` only what that client hasn't confirmed yet
- `doc.applyChanges(changes)` merges a changed object into the document.
- `let doc = minisync.restore(changes)` resumes as the client that saved the changes object, at the version it was saved at.
- `doc.isNewerThan({ clientID, version })` tells whether the document has that version of that client (or a newer one) — for example, to see whether a version that someone saved is new to this copy.

### Document paths

Paths are JSON Pointers ([RFC 6901](https://www.rfc-editor.org/rfc/rfc6901)), relative to the object or array they are used on: `"/rows/2/text"`, with `~1` for a `/` and `~0` for a `~` in a key. `""` is the object itself.

### Reading from a document

- `getData(pointer?)` returns a plain copy of the data, or of the value at a pointer (`undefined` if there is none).
- `get(pointer)` returns the primitive value, or for an object or array a `Syncable`, which has `get()`, `set()`, `remove()` and `getData()` as well. `get("/rows/2/_s/id")` (or `getData("/rows/2/_s/id")`) returns the id of an object.
- An array's Syncable has a `length`, and iterates over its values (`for (const row of doc.get("/rows"))`, spread), with objects and arrays as Syncables.
- `getProxy()` returns a proxy that can be used like the plain object, for reading and for changing. The same object always returns the same object or proxy, so they can be compared, e.g. `list.indexOf(list[2])`.

### Changing a document

There are three ways to change a document. Each is synchronized, and each shows up on the document's streams.

**`set` and Syncables.**
- `set(pointer, value)` sets any object's property, or an entry in an array (`"/rows/-"` appends).
- An array's Syncable has the methods that change an array: `push()`, `pop()`, `shift()`, `unshift()`, `splice()`, `reverse()`, `sort()`. For everything else, use `getProxy()`.
- `remove(key)` removes a key of an object. On an array, `remove(index)` replaces the entry by `null` and keeps the length (JSON has no holes in arrays, and `delete` on a plain array also keeps the length); use `splice(index, 1)` to remove an entry and shorten the array.

**The proxy.** All array methods and iteration work, and what they give back is also tracked:
```js
const rows = doc.getProxy().rows;
rows.find((row) => row.id === id).text = "changed";
for (const row of rows) row.done = true;
rows.length = 2; // passed on to other clients, like fill(), copyWithin(), and all other changes
```

**`applyPatch(ops)`**: a [JSON Patch](https://www.rfc-editor.org/rfc/rfc6902) (all of `add`, `remove`, `replace`, `move`, `copy`, `test`), for imports, migrations, scripted edits and code that thinks in JSON Patch. It applies all ops or none: when one fails, it throws a `PatchError` (with a `reason` and the `opIndex` of the op) and nothing changed. It returns `{ version }`, the document's version after the patch. A `test` op can check an object's id at `…/_s/id`; `move` keeps an object's id, the other ops give new objects new ids.

```js
doc.applyPatch([
    { op: "add", path: "/rows/-", value: { text: "new row" } },
    { op: "move", from: "/rows/0", path: "/done/-" },
]);
```

Only properties set through these ways are synchronized: the data that `getData()` returns is a copy.

**Copies and moves.**
- Objects and arrays are copied when they are put in a document (by `create()`, `set()`, `push()`, an `add` op, ...), so changing the original afterwards doesn't change the document, and setting the same object in two places makes two independent copies.
- `remove(key)`, and `splice()`, `pop()`, `shift()` of an array, return removed objects and arrays as a Syncable (or a proxy, when called through a proxy). Putting such a removed object back in the same document **moves** it: it keeps its identity, so changes other clients make to it at the same time are kept. Remove first, then insert:
  ```js
  // move the first row behind the third
  rows.splice(2, 0, ...rows.splice(0, 1));
  // move a row from one list into another, or into a key of an object
  done.push(todo.splice(i, 1)[0]);
  page.set("/pinned", rows.shift());
  ```
  A `move` JSON patch op does the same. Inserting an object that is still in the document (insert first, then remove, or a `copy` op) copies it, with new ids.
- An object can't be put inside of itself.

Mirrors and servers
-------------------

A web page (a tab, a window, an iframe: any page of the site) can show a minisync document held elsewhere, in a service worker or on a server, by using a **Mirror**: a plain JSON copy of the document's data that shows the page's edits at once, sends them to the document's holder in the background, and follows everyone else's changes. It has the Document's reading, selecting and streaming API (`getData`, `select`, `stream`), and `applyPatch(ops)` to edit.

```js
import { createMirror } from "@jsebrech/minisync/mirror";

const mirror = createMirror({ transport });   // transport: how this page talks to the holder (you write it)
await mirror.ready;                           // the first snapshot arrived
mirror.applyPatch([{ op: "replace", path: "/rows/0/text", value: "hello" }]);
mirror.addEventListener("refresh", (e) => {   // the mirror had to drop edits it couldn't keep
    if (e.detail.dropped) showNotice("Some of your edits couldn't be kept");
});
```

- **The document wins.** When the holder rejects an edit, or another change makes it impossible (its row was deleted), the mirror drops the page's unconfirmed edits and shows what the holder has.
- **Online clients:** Page mirror ↔ WebSocket ↔ the server's Document.
- **Offline-first clients:** Page mirror ↔ postMessage ↔ service worker's Document ↔ changes objects ↔ the server's Document or a cloud drive. A mirror needs its holder to be reachable but a Document can work offline and merges later.

Instructions for building the holder's side (`doc.stream()` per page, `doc.applyPatch(ops, {source, batchId})`), the `Transport` interface, and recipes for a WebSocket server and for a service worker are in [docs/mirror-server.md](docs/mirror-server.md).

Listening for changes
---------------------

A Document or a Mirror tell of their changes in two ways: selections, for UIs, and streams of JSON Patch changes, for transports and servers.

### Selections

`select(selector, { equals })` returns a `Selection`: a value derived from the document, which tells its subscribers when it changed.

```js
const rows = doc.select((d) => d.rows);      // d: the document, frozen, with `_s: {id}` on every object
rows.get();                                  // works without subscribers too
const stop = rows.subscribe(() => show(rows.get()));   // not called at once
```

- **Shared objects.** A change makes new objects only for what it changed and everything above it, so `d.rows[3]` stays the same object until something in that row changes.
- **Caching.** The selector runs once per state of the document, so `get()` gives the same value until the document changes, also for a derived value such as `d.rows.filter((r) => r.done)`.
- **Notifying.** Subscribers are told when the value isn't `equals` to the one before (default `Object.is`; pass `shallowEqual` for a selector that derives a new array or object). They are told per microtask for edits and merges, and before `applyPatch` returns, as streams are. On a Document, a `get()` before that microtask publishes the pending edits at once, as `getChanges()` does, and tells the subscribers from within that `get()`, so don't edit during a render.
- **Errors.** A selector that throws (on a row that was just removed) counts as a change, and `get()` then throws its error. An error a subscriber throws is reported (`reportError`).
- `get` and `subscribe` are bound: `useSyncExternalStore(rows.subscribe, rows.get)` works as it is.
- `doc.keyOf(row, index)` gives a list key: the row's id, or `new-${index}` for a [Mirror](#mirrors-and-servers)'s row that isn't confirmed yet. `keyOf` and `shallowEqual` are also exports of both bundles.

### Streams

`stream({ signal })` returns a `ReadableStream` of the document's changes: first a snapshot of the whole document, then a change message for every change, from any source, as JSON Patch.

```js
for await (const msg of doc.stream({ signal })) {
    if (msg.type === "snapshot") show(msg.data);       // getData("", {ids: true})
    else apply(msg.ops);                                // RFC 6902 ops, valid on the state before the change
}
```

- The message format and its rules (versions, `changed`, batching, lagging) are in [docs/mirror-server.md](docs/mirror-server.md#2-the-authority-api).
- Changes are tracked only while a stream is open or a selection has subscribers: a document nobody watches pays nothing.

Using it in a UI
----------------

The minisync document can be held directly in the UI, or it can be hosted inside of a service worker or a remote server and shared with the UI using a mirror.

[docs/ui-recipes.md](docs/ui-recipes.md) has recipes for popular web frameworks and for vanilla web components.

Persistence
-----------

A minisync document can be persisted client-side (as local offline client cache) or server-side for sharing with other clients and peers.

### On the device

`LocalSync` saves a document (its `getChanges()`) under its id, in `IndexedDBStore` or `LocalStorageStore`, and restores it as the same client. `LocalStorageStore` takes an optional `Storage` as second constructor argument (default `globalThis.localStorage`); without one available it throws "localStorage not supported here".

```js
const { LocalSync, IndexedDBStore } = minisync.storage;
const local = new LocalSync(new IndexedDBStore());
const id = await local.saveLocal(doc);
const restored = await local.restoreLocal(id);
```

### In a cloud drive

`RemoteSync` keeps a document in a folder of a `RemoteStore`, a store that can share a folder by link. Every client saves its own changes there, and reads what the others saved, so a user's devices and other users sync without a server of their own (the folder layout is in [docs/design.md](docs/design.md)).

[docs/cloud-stores.md](docs/cloud-stores.md) is the guide for apps: logging in to Dropbox and Nextcloud, inviting people and accepting their replies, what to show for each error, using several accounts, and writing a store of your own.

| Store | Needs | Conditional writes | Sharing | To read a link |
|---|---|---|---|---|
| `DropboxStore` | an instance of the [Dropbox SDK](https://github.com/dropbox/dropbox-sdk-js)'s `Dropbox` class | yes | by link, with a verified email address | a Dropbox account, connected to the app |
| `NextcloudStore` | the user's WebDAV address and an app password, on a server whose admin installed the [WebAppPassword](https://github.com/digital-blueprint/webapppassword) add-on and allowed the app | yes, but can miss a conflict | by link, which the user may have to turn off at Nextcloud | nothing: `NextcloudLinks` reads links without an account |
| `MemoryStore` (for tests) | nothing | yes | by link | any `MemoryStore` in the same program |

```js
const { RemoteSync, DropboxStore } = minisync.storage;
const remote = new RemoteSync(new DropboxStore(dropbox));

// save this client's changes (privately)
await remote.saveRemote(doc, { clientName: "Alice's laptop" });

// another device of the same user: join, and later merge what the user's other devices saved
const doc2 = await remote.createFromRemote(doc.getID());
await remote.mergeFromRemoteClients(doc2);

// share it with other users, by a read-only link
const link = await remote.share(doc);

// another user, with a RemoteSync on their own drive: join from the link (its owner becomes a peer),
// and later merge what the peers saved
const theirs = await bobsRemote.createFromUrl(link);
await bobsRemote.mergeFromRemotePeers(theirs);

// for the edits to go both ways, the first user follows the other's link
await remote.addPeer(doc, await bobsRemote.share(theirs));
await remote.mergeFromRemotePeers(doc);
```

- **Sharing.** A document is private until `share`, which also saves it (with the options of `saveRemote`) and returns the link. Whoever has the link (and, depending on the provider, an account there) can read the document, everything that is saved later, the names of your devices, and the links of the peers you follow, and so those peers' copies too. `getSharedLink(doc.getID())` gives the link of a shared document, and `null` for a private one.
- **Peers.** Links are read-only, so two users who edit together follow each other's links. Edits are passed on: if you follow Bob and he follows Carol, you get her edits too. `addPeer(doc, link)` follows someone who shared their link with you, on all your devices. It reads the link, so it needs to be online, and throws without changing anything if the link can't be read or isn't of a peer (see the errors below). When someone shares again with a new link, add that one: it replaces their old link. Peers are only for `RemoteSync`: an app that sends changes objects over a channel of its own doesn't add any.
- **Unsharing.** `unshare(doc)` turns off the link and stops following everyone. The others keep what they have, and keep syncing with each other. One person can't be removed, as the edits still reach them through the others: continue in a new document without them. Sharing again shows the edits made in between, and may give a new link. To edit together again after that, follow the others again with `addPeer`. If the link can't be turned off, it throws an `UnshareFailedError`, and the document is still shared. On a store without conditional writes, or one that can miss a conflict, only unshare, and only retire clients, when no other device is saving.
- **Peers that can't be read.** A merge skips them. `mergeFromRemotePeers(doc, { onPeerError: (link, error) => ... })` tells you which and why.
- **Names.** Name the device with `clientName` and the user with `label`: `saveRemote(doc, { clientName, label })`. A save without them keeps the saved ones. Show them with `await remote.listClients(doc)` (this user's devices: `{ clientID, label, ours, updated }`) and `await remote.listPeers(doc)` (the other users: `{ url, label }`, up to date after `mergeFromRemotePeers`, rather than `doc.getPeers()`, whose labels can lag). Peers can read these names.
- **Listing the documents.** `await remote.listDocuments()` gives the ids of the documents in the drive, in one request: the folders in the sync's folder whose name is the document prefix and an id (the names the sync was made with; folders with another name are left out). For a sync made by `inside`, it lists the documents inside that document's folder. Showing the list downloads no documents; opening one is `createFromRemote(id)`.
- **The app's own metadata.** `saveRemote(doc, { metadata: { type: "notebook", title: "Recipes" } })` keeps a small object of the app's in the document's master index: a save without it keeps the previous one, and the last save with it wins, replacing the whole object (so always give all of it). It is up to the app what is in it (minisync only keeps it), and it should be small, as every sync reads it. Read it with one request, without opening the document: `(await remote.getMasterIndex(id))?.metadata` (nothing for a document that was never saved to this store). Whoever has the document's link can read it, as they can the document itself. The document stays the truth: make the metadata from the document at every save, and right after a rename it can be behind until the devices have synced. [The guide](docs/cloud-stores.md#finding-the-documents-in-a-drive) has a recipe for showing the list with its names.
- **Saving after merging.** Call `saveRemote` after a merge too, so the others see what was merged.
- **Saving without changes.** `saveRemote` then uploads no data and gives `null`.
- **One writer per client id.** A document restored as an existing client (`createFromRemote(id, clientID)`) must not save on two devices at once: they overwrite each other's files. When `saveRemote` notices, it rejects with a `minisync.storage.ConflictError`; restart one of them with `createFromRemote(id)`, as a new client.
- **Several accounts.** `new RemoteSync(store, readers)` saves to `store`, and reads other users' links through the first of the `readers` that can (by default only `store`): `[store, ...otherStores]` also reads the links of the user's other connections ([recipe](docs/cloud-stores.md#several-accounts)).
- **The names of the folders.** `new RemoteSync(store, readers, { folder, documentPrefix, clientPrefix })` changes them (the defaults are `documents`, `document-` and `client-`). Only lower-case letters, digits, `-` and `_` are allowed; `documentPrefix` can be empty, the others can't. They can't change once something was saved: with another `folder` or `documentPrefix` the app finds nothing, without an error, and starts a second copy there; with another `clientPrefix`, joining and opening on a new device fail. The file names and the ids stay fixed.
- **Documents inside another document.** `remote.inside(doc, { folder, documentPrefix })` gives a `RemoteSync` for documents saved inside `doc`'s folder, so that `doc`'s link covers them all, now and later — a notebook and its pages, for example. `pages.saveRemote(page)` saves the page in the notebook's folder, `pages.createFromPeers(id)` creates a page that someone else in the group made, and `pages.share(page)` shares only that page, with a link of its own. A merge of a page reads two lists of peers: those followed in the notebook (`remote.listPeers(notebook)`) and the page's own (`pages.listPeers(page)`); `unshare` of the notebook ends the group in one call, and `pages.unshare(page)` only the separate sharing. `inside` takes the document, or only its id (for someone who doesn't have it). The names inside a document have to be the same for everyone, and `clientPrefix` is the same one as the outer sync's. The guide describes how an app keeps track of which documents belong together, and how to sync them: [Groups of documents](docs/cloud-stores.md#groups-of-documents).
- **Conditional writes.** With these, devices that save at the same time don't overwrite each other's entries in the store. A store without them works, but without that protection.
- **Other stores.** A store of your own implements `Store` (for `LocalSync`), or `RemoteStore`, which adds sharing by link (for `RemoteSync`): see [the guide](docs/cloud-stores.md#writing-a-store-of-your-own).

### Errors in a cloud drive

These are in `minisync.storage`:

| Error | When | What the app can do |
|---|---|---|
| `AuthorizationRequiredError` | the login at the `provider` ended | ask the user to connect again |
| `AccessRequiredError` | a `link` can't be read | without `attempts`, no connected provider recognises the link: ask the user to connect an account there. Otherwise ask the owner for a new link |
| `InvalidPeerError` | the link given to `addPeer` works, but its `reason` is `"other-document"` (it is to another document) or `"own-link"` (it is the user's own) | explain it, and ask for the right link |
| `UnsupportedAccessError` | the account can't share by link (at Dropbox for example until the email address is verified), or a server doesn't allow the app | show the message |
| `UnshareFailedError` | `unshare` couldn't turn off the link, which still works (at Nextcloud, where servers often don't let an app do it) | send the user to its `url` to turn it off there, and call `unshare` again after that ([recipe](docs/cloud-stores.md#turning-off-a-link)) |

Other errors, such as a network error when offline, are passed on as they are.

### Incompatible versions

What minisync saves has a format version. Reading a document or file in another version, older or newer, throws a `minisync.IncompatibleVersionError`, with the version it `found` and the one that is `supported`. When a device still has an older version of your app than the others, tell the user to update it:

```js
try {
    await remote.mergeFromRemoteClients(doc);
    await remote.saveRemote(doc);
} catch (e) {
    if (!(e instanceof minisync.IncompatibleVersionError)) throw e;
    showMessage(e.found > e.supported ? "Update this app to sync." : "This was saved by an older version that is no longer supported.");
}
```

The edits stay in the document: keep saving it on the device, and it syncs again after the update. When `restoreLocal` throws this error, don't save something else under that document's id, as that would overwrite it. A merge only skips another device or user whose own files can't be read, and logs a warning.

### Storage compaction

#### Rejoining

A client's files in a remote store only grow: every save adds to its chain of parts by adding more changes. Existing devices only download new or updated parts, but a new device needs to download and replay all parts which can be time- and resource-consuming. To compact the history of changes, a client can **rejoin**: join the document as a new client, from a full snapshot of the document. This then becomes the chain that new clients will download for their initial load.

```js
const index = await remote.saveRemote(doc, options);
if (index && isLong(index)) doc = await rejoin(doc);

async function rejoin(old) {
    const doc = minisync.create(old.getChanges()); // synchronous: no edit can land on the old document in between
    await local.saveLocal(doc);                    // locally first
    await remote.saveRemote(doc, options);         // the new chain starts with a full snapshot
    await remote.retireClient(doc, old.getClientID());
    return doc;
}

// a reasonable trigger: the changes after the first part add up to 4 times the first part, and to a part's size
const isLong = ({ parts: [first, ...rest] }, partSizeLimit = 1024 * 1024) => {
    const changes = rest.reduce((sum, part) => sum + part.size, 0);
    return (changes >= partSizeLimit) && (changes > 4 * first.size);
};
```

- **Nothing is lost.** The snapshot holds everything the old client ever wrote, removals included, and says so: every reader then skips the old client's files, peers follow the new client, and `createFromRemote` reads only the new chain. A reader that was behind gets what it missed from the snapshot, and its own edits merge in as usual.
- **`getClientID()` changes.** Don't keep it across a rejoin.
- **Swap the Document everywhere.** Open streams and selections again on the new one. A Mirror follows it as after a restart of its authority (`docs/mirror-server.md`): its tabs send their unconfirmed edits again.
- **Save locally before remotely.** After a crash in between, the app comes back as the old client, which goes on as before; the new chain is left as a valid copy that nobody needs.
- **The old client's files** are read by nobody after that. `retireClient` marks the old client as retired, and its files can then be deleted (see below). Without that, they stay, which costs only storage.
- **The trigger is up to the app.** With the one above, a new device downloads at most about 5 snapshots' worth, and every other client one snapshot per rejoin. A document smaller than `partSizeLimit` keeps a single part, rewritten at each save, and never needs to rejoin. Each rejoin leaves the old client's state (about 60 bytes) in the document.

#### Retiring clients

Every client that ever saved keeps its files in the store: the old ids of rejoins, and devices that were lost or whose browser storage was cleared. For a document under `partSizeLimit` that is a snapshot per dead client, and not worth cleaning up. A larger document that is edited regularly grows in the store by tens of MB a year without it. To avoid this indefinite growth stale clients can be retired and later deleted by still active clients.

- **Retiring.** `await remote.listClients(doc, { includeRetired: true })` lists this user's clients with `updated` (when each last saved), and the retired ones after the others, with `retired: { at, by }`. Both times are ISO strings (`new Date(client.updated)`). `await remote.retireClient(doc, clientID)` retires a client: nobody reads it from then on, and its files stay until they are deleted. It deletes nothing, and doesn't save, so make sure to merge remote changes and save first from a different client than the to-be-retired one. Clients cannot retire themselves.
- **`RetiredError`.** A retired client that is still alive finds out at its next save: `saveRemote` throws a `minisync.storage.RetiredError`. Clients are recommended to handle this error by rejoining:

  ```js
  try {
      await remote.saveRemote(doc, options);
  } catch (e) {
      if (!(e instanceof minisync.storage.RetiredError)) throw e;
      doc = await rejoin(doc);  // as above: the new client's snapshot has the edits the old one couldn't save
  }
  ```
- **Deleting the files.** `await remote.deleteRetiredClient(doc, clientID)` deletes every file of a retired client.
- **Example recipe.** minisync never retires or deletes by itself. This function does the housekeeping; run it where it suits the app (after a save, once a day, or from a "free up storage" button):

  ```js
  async function cleanUpClients(doc) {
      await remote.mergeFromRemoteClients(doc);  // so that the stale clients' data is in this document
      await remote.saveRemote(doc, options);     // and in its saved chain
      for (const client of await remote.listClients(doc, { includeRetired: true })) {
          try {
              if (client.retired) {
                  // wait 30 days, so that no reader is still reading its files, and they can be restored by hand
                  // if needed; stop after 180, by when its folder has long been empty, to not list it forever
                  const age = ageInDays(client.retired.at);
                  if (age > 30 && age < 180) await remote.deleteRetiredClient(doc, client.clientID);
              } else if (!client.ours && ageInDays(client.updated) > 180) {
                  // a device that hasn't saved for 180 days is most likely gone
                  await remote.retireClient(doc, client.clientID);
              }
          } catch (e) {
              // a refusal or a failed delete: the next run tries again, and the other clients go on
              console.warn(`cleaning up client ${client.clientID} failed`, e);
          }
      }
  }

  function ageInDays(time) {
      return (Date.now() - Date.parse(time)) / (24 * 60 * 60 * 1000);
  }
  ```

  Pick the 180 days without a save well beyond the longest a device of the app is normally left unused: a device that is only offline for a while gets retired, and has to rejoin when it comes back. A client whose data this device can't merge is refused on every run, and stays, with its files.

> **Saving is up to the app.** Save after every exchange with a peer (after `applyChanges`, and before sending what `getChanges` gave): a document restored from an older save reuses version numbers its peers have already seen, and they won't converge (see `docs/design.md`).

Debug logging
-------------

minisync can log what it does, for an app to collect and send along with a problem report: edits, patches, merges and their conflicts, syncing with a remote store, and what a mirror sends and receives. Turn it on at startup:

```js
import { getLogger } from '@jsebrech/minisync';

const logger = getLogger();
logger.level = "debug";                             // "none", "error", "warn" (default), "info" or "debug"
logger.addEventListener("log", (event) => {
    const { level, message, details } = event.detail;
    keep(level, message, details);                  // up to the app
    if (level === "debug") event.preventDefault();  // keep it out of the console
});
```

- **The Mirror has its own logger**: do the same with `getLogger` from `@jsebrech/minisync/mirror`.
- **`setLogger(myLogger)`** replaces the builtin logger by an object with a `level` and the methods `error`, `warn`, `info` and `debug`, called with `(message, details)`. `setLogger(null)` goes back to it.
- **A logger or listener must not change a minisync document**: that logs more.

Contributing
------------

See [contributing.md](contributing.md) for building, testing and the checks a change must pass.
