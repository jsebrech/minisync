MiniSync
========

A library for P2P synchronization of JSON data objects, 
enabling a set of peers to synchronize changes to a JSON object without relying on a central server.

Version
-------

- 0.1.0 - initial release, only tested by unit tests
- 0.2.0 - migrated to typescript, changed minisync() to minisync.from()
- 0.3.0 - local and remote (dropbox) storage / sync API
- 0.4.0 - add UMD builds, publish to npm
- 0.5.0 - ESM-only single-file build, async/await storage API
- 0.6.0 (in progress) - changes format v2 (not compatible with earlier versions), only changed keys are sent,
  values are copied into the document, fast merging of large arrays, moving objects and arrays (removing then putting back) while preserving identity,
  `minisync.create()` replaces `minisync.from()`, paths are JSON Pointers now

Usage
-----

minisync is an ES module, built as a single file without dependencies.

Including in node, or with a bundler:

`npm install @jsebrech/minisync`

```js
  import * as minisync from '@jsebrech/minisync';
```

Including in the browser, without a build step:

```html
  <script type="module">
    import * as minisync from 'https://cdn.jsdelivr.net/npm/@jsebrech/minisync@1/dist/minisync.min.js';
  </script>
```

> Or drop `dist/minisync.min.js` (or the unminified `dist/minisync.js`) in your scripts folder and import it from there.

An example of peers Alice and Bob exchanging a document:

Client 1: Alice, making a document and sending to Bob

```js
    // create from scratch
    const doc = minisync.create({ foo: 'initial state goes here' });
    // this client is known as 'alice'
    doc.setClientID('alice');
    // make changes
    doc.set('/foo', {bar: ['baz']});
    doc.set('/foo/bar/1', 'quu');
    // get a changes object that contains everything (can be sent to any client)
    const changes = doc.getChanges();
    // persist locally for later restore
    localStorage.setItem('mydocument', JSON.stringify(changes);
    // send this changes object to bob
    ...
```

Client 2: Bob, opening the document, changing it, and sending to Alice
    
```js
    // create document initially from master changes object received from alice (joins it as a new client)
    const doc = minisync.create(changes);
    // this client is known as bob
    doc.setClientID('bob');
    // make a change
    doc.get('/foo/bar').push('foo you too');
    // make delta object for alice
    const bobsdelta = doc.getChangesForClient('alice');
    // send changes to alice
    ...
```

Alice, receiving Bob's changes, making more changes

```js 
    // restore from earlier saved state (as the same client)
    const doc = minisync.restore(JSON.parse(localStorage.getItem('mydocument'));
    // receive changes from bob
    doc.applyChanges(bobsdelta);
    // make a change
    doc.set('/foo/bar', []);
    // get a changes object for bob (delta containing only changes new to bob)
    const alicesdelta = doc.getChangesForClient('bob');
    // send changes object to bob
    ...
```

Bob, receiving Alice's changes

```js
    // merge delta changes from alice
    doc.applyChanges(alicesdelta);
```

Clients can merge in any and all directions, they just need to have a shared ancestry
by initially creating an object from the result of getChanges of any other client.

Client ID's can be auto-generated. Just call `getClientID()` to obtain the current client's id.

Supported API's:
- `minisync.create(data)` makes a new document from plain data, or, given a changes object from `getChanges()`,
  joins that document as a new client. `minisync.restore(changes)` resumes as the client that saved the changes object.
- Paths are JSON Pointers ([RFC 6901](https://www.rfc-editor.org/rfc/rfc6901)), relative to the object or array
  they are used on: `"/rows/2/text"`, with `~1` for a `/` and `~0` for a `~` in a key. `""` is the object itself.
- `set(pointer, value)` sets any object's property, or an entry in an array (`"/rows/-"` appends).
- `get(pointer)` returns the value, or for an object or array a Syncable, which has `get()`, `set()` and `remove()`
  as well. `get("/rows/2/_s/id")` returns the id of an object.
- An array's Syncable has the methods that change an array (`push()`, `pop()`, `shift()`, `unshift()`, `splice()`,
  `reverse()`, `sort()`), a `length`, and iterates over its values (`for (const row of doc.get("/rows"))`, spread),
  with objects and arrays as Syncables. For everything else, use `getProxy()`.
Only properties set through these methods are synchronized.
- Objects and arrays are copied when they are put in a document (by `create()`, `set()`, `push()`, ...),
  so changing the original afterwards doesn't change the document,
  and setting the same object in two places makes two independent copies.
- `remove(key)`, and `splice()`, `pop()`, `shift()` of an array, return removed objects and arrays as a Syncable
  (or a proxy, when called through a proxy). Putting such a removed object back in the same document **moves** it:
  it keeps its identity, so changes other clients make to it at the same time are kept. Remove first, then insert:
  ```js
  // move the first row behind the third
  rows.splice(2, 0, ...rows.splice(0, 1));
  // move a row from one list into another, or into a key of an object
  done.push(todo.splice(i, 1)[0]);
  page.set("/pinned", rows.shift());
  ```
  Inserting an object that is still in the document (insert first, then remove) copies it.
  An object can't be put inside of itself. To refer to an object in another place, store its id (`getID()`),
  and look it up with `getByID()`.
- `getData(pointer?)` returns a plain copy of the data, or of the value at a pointer (`undefined` if there is
  none). `getData("", {ids: true})` gives every object its id as `_s: {id}` (arrays get none).
- `idOf(value)` on the document returns the id of one of its objects or arrays, given its proxy or Syncable
  (the proxy hides `_s`). It throws for anything else.
- `getByID(id)` on the document returns the object or array with that id (from `getID()`), or null if it isn't in
  the document (anymore).
- `getProxy()` returns a proxy that can be used like the plain object. The same object always returns the same
  object or proxy, so they can be compared, e.g. `list.indexOf(list[2])`. All array methods and iteration work,
  and what they give back is also tracked:
  ```js
  const rows = doc.getProxy().rows;
  rows.find((row) => row.id === id).text = "changed";
  for (const row of rows) row.done = true;
  rows.length = 2; // passed on to other clients, like fill(), copyWithin(), and all other changes
  ```
- minisync only supports JSON data: setting a property on an array throws an error, and an array has no holes
  (`delete rows[0]`, or making an array longer, puts `null` in those positions).

Storage
-------

`minisync.storage.LocalSync` can be used for storing a document locally,
in `minisync.storage.LocalStorageStore` or `minisync.storage.IndexedDBStore`.

`minisync.storage.RemoteSync` can be used to store a document remotely, to sync between clients from the same user, and to sync between different users (peers).
`minisync.storage.DropboxStore` stores documents in Dropbox, using an instance of the
[Dropbox SDK](https://github.com/dropbox/dropbox-sdk-js)'s `Dropbox` class that you provide.

See the respective code files for how to use.

Changing
--------

Development requires Node 22.6 or later.

To build a new version:

```
    npm install
    npm run build
```

- `npm test` runs the tests, `npm run test:coverage` adds a coverage report.
- `npm run test:dropbox` runs the Dropbox store tests against a real Dropbox account,
  using the `DROPBOX_ACCESS_TOKEN` from a `.env` file (see `.env.example`).
- `npm run typecheck` checks types (including the tests).

Capabilities
------------

- Any javascript object that is JSON-compatible can be synchronized
- Any number of clients can 'share' an object
- Lock-free algorithm, many clients can edit the same object in parallel
- Eventually consistent state between all clients
- No server other than for communication between clients
- Communication protocol is JSON itself, can be sent over any JSON-capable channel
- No "line of sight" needed between clients, synchronization could even occur through e-mail
- Differential updates, only changes are sent

Limitations
-----------

This is experimental code and therefore likely to break between versions,
causing data loss across all clients when a new minisync version is deployed!

Also:

- Data can only be changed through the minisync api. 
  (getProxy() can be used to get a proxy object for the internal data object)
- Only an object can be synchronized, but the object can have arbitrary nested properties, including arrays.
- Conflicting changes are resolved by "latest change wins" rule.
- Synchronizes values of objects per key, and the order of arrays as a whole (see below for details).
- When the same object is moved concurrently, the latest move wins. A removal wins over concurrent changes
  of the removed object, but not over a concurrent move of it, whatever their times.
- When concurrent moves put objects inside of each other, one or both of those moves are undone
  (the objects go back to where they were). If that place was overwritten or removed as well, the objects are gone.
- Moving an object to another document is a copy (and removing the original).

Theory of operation: two participants
-------------------------------------

Assume two clients: Alice and Bob

They each have a copy of the object. The object is locally versioned.
Each property of that object which is itself also an object (or array) is locally versioned as well.
This means that for a nested JSON structure, each object or array in the nesting
has its own version. The top-level object is called a document, and it has a
document version.

Alice and Bob each keep this data about each other at the document level:

- last received: the **remote** document version that was last received from the other party
- last acknowledged: the **local** document version that was last acknowledged by the other as being received

It is important to note that since the version is local on each side,
a direct comparison of versions is not possible. Since each side may independently
add many versions to the document, a global version cannot be maintained.

Alice however knows what changes to send to Bob,
these are all the local values newer than the 'last acknowledged',
which is everything that Bob hasn't confirmed to Alice as being received by him.

**Step 1: Alice sends all objects from the document newer than 'last acknowledged' to Bob**

She also sends him the 'last received', aka the version in Bob's versioning scheme that he last sent her.

**Step 2: Bob receives the update from Alice, and...**

- He updates the 'last acknowledged' for Alice to the 'last received' Alice acknowledged to him
- He updates each local value with the one from Alice's changes, if...
    - The value's version according to Alice is newer than the previously received version from Alice ('last received').
      In other words, it is a newer value than Alice previously sent Bob.
    - The local value doesn't have a UTC timestamp newer than Alice's value.
      In other words, Bob and Alice didn't make a conflicting edit.
- He updates the 'last received' for Alice to indicate which version of hers that he is up to date with

The timestamp is only needed for resolving conflicting changes on both sides.
Accurate timekeeping is not an absolute necessity for the algorithm,
it just improves the behavior by ensuring the newest change wins.

While doing this, the local object version increases.
So Bob's next changes object contains what he merged, once, also if it only repeats what Alice sent.
A merge can change more than what was sent (when objects move), and sending it back covers that.
There is no infinite loop of updates: merging what she already has doesn't increase Alice's version.

Of course, now Alice needs to be told what Bob received.

**Step 3: Bob sends a changes object to Alice in the same way that Alice sent one to Bob**

**Step 4: Alice synchronizes the changes object in the same way that Bob did before**

The result is that Alice and Bob now agree on the content of the object,
and they both know the other has the latest version of the object.

Theory of operation: 3 participants
-----------------------------------

Alice and Bob have exchanged a document.

Bob exchanges the document with Charlie, and sends along the information he has on Alice.

Now Charlie knows these things:

- The document, as agreed between Alice and Bob, possibly with additional changes by Bob
- The version of Bob that was last acknowledged by Alice as received by her
- The version of Bob that was last sent to Charlie
- The version of Alice that she last sent to Bob
- The version of Alice last received by Charlie, as this matches the version last received by Bob.

When Alice sends changes to Charlie, Charlie now is smart enough to ignore
all values older than the version of Alice that he last received (through Bob).

Charlie does not need to communicate directly with Alice,
he knows that his own local version was last acknowledged by Alice if:

- Alice has acknowledged Bob's current version to Bob
- Bob has acknowleged Charlie's current version to Charlie

The first time Charlie sends changes to Alice, he will either send everything,
if he couldn't confirm that his own local version matched the last acknowledged version by Alice,
or he will send only his own local changes otherwise.

In the worst case scenario, when Charlie syncs to Alice for the first time
and Alice does not know Charlie exists before this sync because Bob didn't tell her,
Charlie will send Alice everything he has and Alice will have to
perform conflict handling based on timestamps because she cannot ignore
any subset of Charlie's versions. In this case (and only in this case) older data
may overwrite newer data if Alice or Charlie have an inaccurate clock.

Interchange Format
------------------

Minisync encodes the changes to send between parties as a JSON structure.

See `ChangesObject` in `types.ts` to see the format of this structure.
Changes objects carry a format version (`_minisync.version`, currently 2),
changes objects in another format version are rejected.

For objects, the state records per key the time and version it was last set or removed (`k`, with `true` as third
value for a removal), so a changes object only contains the keys that changed since the version it reports changes from,
and conflicting changes of a key are resolved by the time of the change.

For arrays, the whole order is sent if the array changed since the version a changes object reports changes from:
all of its values, with the objects and arrays that didn't change as only their id. If the array itself didn't change,
only the objects and arrays that changed inside of it are sent. A large list whose order changes often is
therefore cheaper as a map of objects with an order key, which only sends the rows that changed.

Arrays record the objects removed from them, by id, with the time they were put in the array (`ri`):
an object is only put back in an array by a later move.
Objects and arrays record where they were placed (`p`): the version they were created in (if after the document)
or moved in, and for a move its time, which decides between concurrent moves of the object.
A created or moved object is sent completely to clients that didn't see it there yet,
and merging matches objects by id in the whole document, so it ends up in one place on every client.
