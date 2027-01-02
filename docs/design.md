Design Notes
============

How merging works
-----------------

### Theory of operation: two participants

Assume two clients: Alice and Bob

They each have a copy of the object. The object is locally versioned. Each property of that object which is itself also an object (or array) is locally versioned as well. This means that for a nested JSON structure, each object or array in the nesting has its own version. The top-level object is called a document, and it has a document version.

Alice and Bob each keep this data about each other at the document level:

- last received: the **remote** document version that was last received from the other party
- last acknowledged: the **local** document version that was last acknowledged by the other as being received

It is important to note that since the version is local on each side, a direct comparison of versions is not possible. Since each side may independently add many versions to the document, a global version cannot be maintained.

Alice however knows what changes to send to Bob, these are all the local values newer than the 'last acknowledged', which is everything that Bob hasn't confirmed to Alice as being received by him.

**Step 1: Alice sends all objects from the document newer than 'last acknowledged' to Bob**

She also sends him the 'last received', aka the version in Bob's versioning scheme that he last sent her.

**Step 2: Bob receives the update from Alice, and...**

- He updates the 'last acknowledged' for Alice to the 'last received' Alice acknowledged to him
- He updates each local value with the one from Alice's changes, if...
    - The value's version according to Alice is newer than the previously received version from Alice ('last received'). In other words, it is a newer value than Alice previously sent Bob.
    - The local value doesn't have a UTC timestamp newer than Alice's value. In other words, Bob and Alice didn't make a conflicting edit.
- He updates the 'last received' for Alice to indicate which version of hers that he is up to date with

The timestamp is only needed for resolving conflicting changes on both sides. Accurate timekeeping is not an absolute necessity for the algorithm, it just improves the behavior by ensuring the newest change wins.

While doing this, the local object version increases. So Bob's next changes object contains what he merged, once, also if it only repeats what Alice sent. A merge can change more than what was sent (when objects move), and sending it back covers that. There is no infinite loop of updates: merging what she already has doesn't increase Alice's version.

Of course, now Alice needs to be told what Bob received.

**Step 3: Bob sends a changes object to Alice in the same way that Alice sent one to Bob**

**Step 4: Alice synchronizes the changes object in the same way that Bob did before**

The result is that Alice and Bob now agree on the content of the object, and they both know the other has the latest version of the object.

### Theory of operation: 3 participants

Alice and Bob have exchanged a document.

Bob exchanges the document with Charlie, and sends along the information he has on Alice.

Now Charlie knows these things:

- The document, as agreed between Alice and Bob, possibly with additional changes by Bob
- The version of Bob that was last acknowledged by Alice as received by her
- The version of Bob that was last sent to Charlie
- The version of Alice that she last sent to Bob
- The version of Alice last received by Charlie, as this matches the version last received by Bob.

When Alice sends changes to Charlie, Charlie now is smart enough to ignore all values older than the version of Alice that he last received (through Bob).

Charlie does not need to communicate directly with Alice, he knows that his own local version was last acknowledged by Alice if:

- Alice has acknowledged Bob's current version to Bob
- Bob has acknowleged Charlie's current version to Charlie

The first time Charlie sends changes to Alice, he will either send everything, if he couldn't confirm that his own local version matched the last acknowledged version by Alice, or he will send only his own local changes otherwise.

In the worst case scenario, when Charlie syncs to Alice for the first time and Alice does not know Charlie exists before this sync because Bob didn't tell her, Charlie will send Alice everything he has and Alice will have to perform conflict handling based on timestamps because she cannot ignore any subset of Charlie's versions. In this case (and only in this case) older data may overwrite newer data if Alice or Charlie have an inaccurate clock.

### Joining from a snapshot

A document created from a full changes object (`minisync.create(changes)`) has merged everything in it, at its own first versions. It assumes that only the sender has its current version, along with the clients the sender knew had all of the snapshot (their `lastAcknowledged` in it is its `fromVersion`). Every other client may be behind, so its first direct sync gets a full snapshot, not a delta: assuming more would skip what it never received.

Nothing is pruned, so a full snapshot is safe to merge into any copy, tombstones included. Its `clientStates` tell readers they have every client's state up to what the sender had: after a rejoin, they skip the old id's files.

### Interchange Format

Minisync encodes the changes to send between parties as a JSON structure.

See `ChangesObject` in `types.ts` to see the format of this structure. It has a format version (see "Format version" below).

For objects, the state records per key the time and version it was last set or removed (`k`, with `true` as third value for a removal), so a changes object only contains the keys that changed since the version it reports changes from, and conflicting changes of a key are resolved by the time of the change.

For arrays, the whole order is sent if the array changed since the version a changes object reports changes from: all of its values, with the objects and arrays that didn't change as only their id. If the array itself didn't change, only the objects and arrays that changed inside of it are sent. A large list whose order changes often is therefore cheaper as a map of objects with an order key, which only sends the rows that changed.

When two clients concurrently change the order of an array, the merge keeps the order of the side whose change wins (the newer timestamp, or a fixed tie-break on equal times that both sides compute the same way from the ids of the objects and the JSON of the primitives). The winning side's order of the shared objects is kept; objects that only the other side has are inserted behind the same shared object they follow on that side (or at the start). The values between shared objects are merged with the winning side's values first, then the other side's objects and arrays (primitives from the losing side are dropped, having no identity to merge by).

Arrays record the objects removed from them, by id, with the time they were put in the array (`ri`): an object is only put back in an array by a later move. Objects and arrays record where they were placed (`p`): the version they were created in (if after the document) or moved in, and for a move its time, which decides between concurrent moves of the object. A created or moved object is sent completely to clients that didn't see it there yet, and merging matches objects by id in the whole document, so it ends up in one place on every client.

Persistence strategy
--------------------

### Single user, multiple clients

All clients sync to their own folder and subscribe to each other's folders. A client is linked to one or more storage accounts, and uploads to its own folder in that account. Syncing is segmented to minimize upload size. Index files allow detecting changes with minimal bandwidth use.

The master index of a document lists the user's clients, and the client index of each lists its part files. Each part has the changes since the end of the previous one, so together, in order, they give everything that client saved: its **chain**. No file has the url of another one: they are found by their path in the document's folder.

### Links and paths

Everything is read by a **path relative to the document's folder**. What differs is where that folder is:

- **The user's own store**, for the user's own devices. They never need a link, so a private document syncs too.
- **A link** to the folder, for peers. Only the store of its provider understands the link: "link + path" is one request there (`LinkReader.getLinkedFile`), and `RemoteSync` never builds a url from it.
- **A link to a folder that the document is inside** (see below): the path is then prefixed with the document's folder in the linked one.

A document can be saved **inside another document's folder** (`RemoteSync.inside`, for groups such as a notebook and its pages). Its folder is then `<folder of the other document>/<folder>/<documentPrefix><id>`, with its own `master-index.json` and client folders in it, and behind a link to the other document it is at `<folder>/<documentPrefix><id>`. The names come from the constructor's options (`folder`, `documentPrefix`, `clientPrefix`) and from `inside`'s options; the file names and the ids stay fixed. The building is one place that puts the folder in front of every path (`ownFolder` in `remote.ts`), so no method has exceptions for documents inside another one.

The files are the same in both places, so the same code reads the chain of an own client and of a peer's client (`readChain` in `remote-folder.ts`). If one of its files is missing or can't be read, none of the chain is used, as applying the parts after a gap would lose changes: in a merge that client or peer is skipped until the next sync, and creating a document from it throws.

A link can only be read through a store that is connected to the provider it came from. A user who saves to Dropbox and follows someone on another provider needs a store for that provider too, or only a `LinkReader` if its links can be read without an account (`NextcloudLinks`). So `RemoteSync` takes a list of stores to read links with, the **readers** (by default only the user's own store).

To read a link, it asks the readers in order, skipping those that don't recognise it as their provider's link, until one succeeds. If none does, it throws one error, the first of these that applies:

1. **`AuthorizationRequiredError`**: a reader's login ended. Logging in again may be enough.
2. **Any other error that isn't about the link**, such as a network error, as it is. Someone who is offline shouldn't be told that they have no access.
3. **`AccessRequiredError`**: every reader that recognised the link was refused, or none recognised it. Its `attempts` lists the readers that tried, with their errors.

### Sharing

A document starts **private**. `share` saves it, has the store make a read-only link to the document's folder (which covers the files written later too), and keeps the link in the master index. A save knows nothing about sharing, and leaves the link as it is.

`unshare` turns off the link first, and then clears the link and the peers in the master index, in one conditional write. So a failure halfway leaves a document that looks shared but is private, and not the other way around; calling it again finishes it. If another device shared the document again in between, its link and peers are left alone. The other devices stop following at their next sync, as the master index decides who is followed (see "Peers" below). That new link may then be turned off as well, and sharing again repairs it.

On a store without conditional writes, or one that can miss a conflict, a save of another device at the same moment can bring back the old link in the master index and the cleared peers. The link itself stays off.

A browser can't always turn off a link at Nextcloud. The store can't see why it failed, only that the link is still on. It then throws an `UnshareFailedError`, before anything in the master index changed, so the document stays marked as shared, which it is.

A folder **inside a shared folder** can be shared too, with a link of its own that reads only its own folder, and turning off either link leaves the other working (the store contract checks this). So a document inside another one can be shared separately, and `unshare` of the outer document turns off the one link that covers the whole group — at Nextcloud, where the user may have to turn off each link by hand, a document that is also shared separately keeps its own link, which is turned off separately.

### Format version

Changes objects and index files say what they are in `_minisync`: a `dataType` and a `version`. There is one format version for all of them (`FORMAT_VERSION`, currently 2). It is checked whenever one is read, and any other version, older or newer, throws an `IncompatibleVersionError`:

- Nothing is written over an index file in another version, as every index is read before it is written. A save reads the master index last, so when only that one can't be read, the client's own part and index are already written. That does no harm, and the first save that can read the master index completes it.
- A merge skips (and logs) a client or peer with a file in another version, without applying any of its parts, and merges the others. Only the user's own master index stops it, as nothing can be found without that.

### Files

Types of files (here with the default names; `folder`, `documentPrefix` and `clientPrefix` are options of `RemoteSync`, and a document made by `inside` adds a folder inside another document's folder, with the same files in it):
- `documents/` folder: what the documents are in (`RemoteSync.listDocuments` lists the document folders in it, in one request)
  - `document-XXX/` folder: the folder in the store that a document is kept in
    - `client-YYY/` folder: the folder that a specific client's version of that document is kept in
      - `client-index.json` file: for a client of a specific Document, keeps track of the version as well as where to find the parts files containing the Document's data.
      - `part-ZZZ.json` file(s): the actual document as exported by a specific client, split into chunks
    - `master-index.json` file: for a user, keeps track of all clients of a document, their own and       those by others. Points to client index files for each client.
    - `pages/document-ZZZ/` folder: a document inside this one (the folder and prefix are `inside`'s options), with its own `master-index.json` and `client-…/` folders

`client-index.json` file contents:
- `latest`: string = latest version
- `updated`: string = ISO time of the last save with changes (UTC, to the millisecond, as `Date.toISOString()` gives it)
- `clientID`: string = unique id of the client that owns this file (generated)
- `clientName`: string = label for this client (user-editable), as of its last save with changes (the master index has the current one)
- `parts`: array of the part files, in order
  - `id`: number = sequence number of the part
  - `fromVersion`, `toVersion`: string = the range of versions in the part
  - `size`: number = size of the part file

`part-ZZZ.json` file:
- File name = part + sequence number of the part (`part-00000001.json`)
- Contains the changes for a range of versions (since the end of the previous part).
- Only the latest file is written to, it is rewritten with all the changes since its first version.
- A new file is started when the latest is over 1 MB (configurable)

`master-index.json` file:
- `label`: the user-visible string to label this peer to other peers (set by `saveRemote`'s `label`, kept by saves without it)
- `metadata`: the app's own metadata about the document, such as its type and title (set by `saveRemote`'s `metadata`, kept by saves without it, and replaced as a whole by the last save with it; minisync only keeps it, and it should be small, as every sync reads it)
- `documentID`: the id of the document
- `url`: the link to the document's folder while it is shared, otherwise null
- `clients[client id]`: information about this user's clients
  - `lastReceived`: string = latest version
  - `label`: the client's label (its `clientName`; a rename in a save without changes is only written here)
  - `updated`: string = ISO time of its last save with changes
  - `retired`: only for a retired client (see "Retiring clients" below), never cleared
    - `at`: string = ISO time of the retirement
    - `by`: string = id of the client that retired it
- `peers`: array of the peers that this user follows (see "Peers" below)
  - `url`: the link to their document
  - `latestUpdate`: their latest update when they were added (its client tells who a new link is from)
  - `label`: last label downloaded from their master-index.json (see "Peers" below)
- `latestUpdate`: the client of this user that was updated last
  - `clientID`: string = client id
  - `updated`: string = ISO time of the update
  - `version`: string = version of the update

### Syncing (single user)

To download remote changes (from our clients)
1. Download our master index file to get updated list of our clients
2. For every client from master index file, download changes: its client index and its part files, read by path from our own store. A client with a missing file is skipped until the next sync, as applying the parts after a gap would lose changes.
    - Check client index file and compare with local ClientState.lastReceived
    - If newer, download all parts with versions we need
    - Merge the parts in order, except those that the document got another way while they were read (sent directly, for example)
    - Our own client goes first. A save sets its `lastReceived` to the saved version once it is complete, so its files are only read after a restart from an older local copy (see "Restarting from a save")
3. Sync remote users (see below)

To upload changes, for every linked cloud storage account:
  1. Read our client index file. If it has a later save than we know of, merge that first (see "Restarting from a save")
  2. Write the necessary parts files
  3. Write an updated client index file
  4. Fetch the master index file
  5. Update master index with all necessary info (adding the document's new peers), write it

> A save without changes (the document is at the version in its client index) skips steps 2 and 3, and only writes the
> master index if the names it is given differ from the stored ones, or if the document has new peers. If the master index
> doesn't have the client's last save, because writing it failed, the save writes both indexes again.

> Several devices can save at the same time. Where the store supports conditional writes, the master index is only
> written if nobody wrote it since step 4, and otherwise the save starts again at step 4. On other stores the syncing
> still works, but may not be aware of some clients until those save again. The client index is written the same way,
> to detect two documents saving under the same client id, which would overwrite each other's parts.

### Retiring clients

A gone client (a lost device, the old id after a rejoin) keeps its files and its master index entry. `retireClient`
marks its entry as `retired`, after which nobody reads it; `deleteRetiredClient` later deletes its files. minisync
never does either by itself: the readme has the app's recipe.

**Retire, then delete.** Each client folder has one writer, its client, so another client never deletes its files
behind its back. Retiring is a decision in the master index, which every save reads and which is written
conditionally: a retired client that is still alive finds out at its next save (`RetiredError`), and rejoins with its
edits. Deleting is then a cleanup of files nobody reads, safe to repeat at any later time.

**Only what the saved chain has.** Readers read chains in the store, not the retiring document, so a client is only
retired when the document's *saved* chain has everything it saved: the document has nothing unsaved (its version is
the `latest` of its own client index; a merge after the save that brought nothing new leaves the version as it is),
and its `lastReceived` of the client is at least the client's own client index and entry. It reads those after the
master index, in its conditional write, so a save of the client that races with it either conflicts with it or
finds itself retired.

**Invariant: nobody reads a retired client.** The user's readers skip retired entries, and the retirement moves
`latestUpdate`, the only client peers read, to the retiring document's chain. A retired entry never becomes a live one
again.

### Storing (single user)

`LocalSync` keeps a document on the device in a simpler format than the remote one: the whole `getChanges()` of the document as one file, `documents/{document id}.json`, with no indexes or parts. `restoreLocal` restores it as the same client (`minisync.restore`).

The local copy is synced to the remote linked storage account separately, with `RemoteSync`.

For multiple storage accounts, see gotcha's below.

### Multiple users

First download (from remote user):
1. Alice shares the document, and gives the link to Bob
2. Bob syncs changes for that source
    - Read the master index file behind the link
    - Bob checks latestUpdate, downloads that client's changes and merges them
3. Bob performs sync with other remote users

Publish to remote users:
1. Take the links of the known peers from his own master index
2. For every link, download changes
3. Bob uploads the synchronized document to his linked storage account
4. Bob shares his document too, and gives the link to Alice, who follows it with `addPeer`. Only then does she get his edits

Next syncs:
1. Bob redownloads the master index file of every peer
2. Bob syncs changes from the latestUpdate client from each master index file (if it is newer than what he has)
3. Bob publishes his changes to his linked storage account

> Note: a link is for a whole document, so it keeps working when another of the peer's clients saves last

**Peers.** Which peers a user follows is decided by the user's own master index, for all their devices. The document
has a copy of that list, for the time that there is no master index yet, and for the peers that aren't in it yet:

- `addPeer` writes a peer to the master index right away. If there is none yet, the peer is only in the document, marked
  `unsaved`. `createFromUrl` marks the peer it adds in the same way, as it writes nothing.
- A save adds the marked peers to the master index, and then replaces the document's list with the one in there, without
  marks. So a peer that another device stopped following disappears from the document, and doesn't come back.
- `mergeFromRemotePeers` reads the peers in the master index and the marked ones.
- If the master index is gone (its folder was deleted), a save writes all of the document's peers to the new one.

`addPeer` reads the master index behind the link first. Its `documentID` has to be this document's, and its `clients`
can't be the user's own. A known peer is the same person if the client in their `latestUpdate` is one of the `clients`
there, where retired clients stay listed. The new link then replaces the old one. Someone who moved to another store has
only new clients there, so they aren't recognised, and are added next to their old link.

A peer's label is the `label` of their master index. `mergeFromRemotePeers` reads every peer's master index and writes
changed labels into ours. In the documents of the user's other devices the label lags until they save; `listPeers` reads
the master index.

**A document inside another one has two lists of peers.** Its own (in its master index, for sharing it separately),
and the peers followed in the documents it is inside, read from their master indexes in the drive — the copy on the
device can lag, and only a document that was never saved uses the peers on the device. Behind the link of a peer
followed in the outer document, this document is at the path of its folder in theirs; a merge reads both lists,
skipping a peer who doesn't have the document yet (no master index at that path behind their link) without an error,
and checking that what is there is this document's master index. Only the document's own peers get their labels
refreshed, and `listPeers` lists only them, so the app can tell the two kinds apart (also for `onPeerError`).
`createFromPeers(id)` creates a document that someone else made: from the user's own drive first, then from the peers
whose links cover its folder, as a new client, with the document's own peers (usually none yet) — not the source's.
A peer followed through both lists is read through both links; the second read brings nothing new and is skipped. (A
later optimization can skip a chain that another peer offers at the same client and version, with the second link as a
fallback.)

### Gotcha's

**How to revoke access to a shared document to a specific peer**

Intuitive, but wrong: piggy-back on store permission (e.g. dropbox permissions)

  Will not work because the revoked peer may get updates via indirect channels if other peers do not also revoke them.

Answer: not possible, fork the document into a new one that is not shared with the *revoked* user, then remove the original document.

**How to migrate a document from one store to another**

Strategy 1: fork the document and publish to the new store

  Take the current state of the document and construct a new one from that, with new version history.
  
  > Caveat: cannot publish a document to multiple stores at the same time.

Strategy 2: publish the document to two stores as the same client

  Run the saveRemote routine on two stores.

  > Caveat: risk of out of sync stores, makes it impossible to disambiguate conflicts (since the same client id is used with both stores)

Strategy 3: publish the document to two stores as different clients

  - Have two client id's, and two Document instances in memory.
  - Merge changes between the Document instances.
  - Publish each document to its own remote store.

  Store lastReceived in later synced stores so remote clients on update resolution can detect the earlier synced stores as a duplicate of the later synced accounts. Don't store lastReceived in earlier synced accounts for later ones, because there is no guarantee the syncing will complete.

  > Caveat: increases syncing effort because this creates more peers to sync with.

**Restarting from a save**

A Document restored with `minisync.restore` resumes as the client that saved it, at the version of the save. Whatever it did after that save is gone, and its version counts up again through numbers it already used, now with other content.

- **Peers:** if a peer had already received one of those lost versions, or had sent changes that the lost state merged and acknowledged, the peers' bookkeeping (`lastReceived`, `lastAcknowledged`) is ahead of the restored Document. The peer then skips the new content under the reused versions, and never sends again what the restored Document lost. The two don't converge. **Rule: save after every exchange with a peer** (after `applyChanges`, and before sending what `getChanges` gave, including a full snapshot handed to a new client), so a restart only loses what no peer has seen. The fuzzer's authority follows this rule.
- **The user's store:** needs no such rule. The next merge or save gets back what the local copy misses, and keeps the edits made since the restart (`Document.rebaseEdits`). With several stores, this only works fully for the first one that is synced after the restart.
- **Mirrors:** a mirror can't tell a reused version by its number, so on a snapshot of the version it has, it also compares the data. Only a snapshot with the same version and the same data means nothing changed.

Streams and mirrors
-------------------

The API for UIs and web pages (`select`, `stream`, `applyPatch`, the Mirror) is described in the readme, and the authority's side in `docs/mirror-server.md`. This is how it works inside.

### The published tree

The Document and the Mirror both produce stream messages the same way, so there is one way to compute a change.

- A **published tree** is a frozen, structurally shared plain JSON tree whose objects carry `_s: {id}` (arrays carry no id). It is the state as of the last message on its owner's streams. The Mirror's visible state is one; the Document keeps one only while it has a stream open or a subscribed selection (see below).
- **`diffTrees(prev, next)`** (`src/json/diff.ts`) is a pure function that returns `{ ops, changed }`: RFC 6902 ops that turn `prev` into `next` when applied in order, and the ids of the objects whose content changed.
  - It skips subtrees that are `===`, and the elements two arrays share at both ends, so its cost follows the size of the change.
  - It matches containers by id, then by reference (an unchanged container that moved), then by key for containers without an id. An object present in both trees gives at most one `move`; it is never removed and added again.
  - It builds its ops by applying them to a working copy of the changed parts, so every pointer is valid in sequence. Two cases cost an object a second move: objects that trade places between keys of one object (one is parked under a temporary `minisync-park-N` key until the end of the batch), and a move into the array element right after the moved one (RFC 6902 forbids a `from` that is a prefix of `path`).
  - `changed` is the ids of the objects present in both trees whose nodes differ. Path copying makes every ancestor of an edit a new node, and an object that only moved keeps its node, which gives the documented rules (in `docs/mirror-server.md`): a moved, removed or added object isn't listed itself, its parents are, and arrays never are.
- **`Publisher`** (`src/publisher.ts`) owns a published tree, its `TreeIndex` (id → node, and each container's link to its parent), the version and the open streams. `publish(next, meta)` diffs against the current tree and enqueues one `change` on every stream. `stream()` enqueues the current tree as the snapshot, without copying (it is frozen). A stream with more than `lagLimit` (1000) messages queued is errored with `"lagging"`. After the streams, `publish` updates the subscribed selections, when the tree is a new one. Its `onIdle` fires when the last stream and the last subscribed selection are gone.
- **`Selection`** (`src/publisher.ts`) reads its tree from a source (`tree()`, `listen`, `unlisten`): the Publisher on a Mirror, and on a Document the Document itself, whose publisher can be dropped and made again. It keeps the tree it last computed on and the selector's value on it, so the selector runs once per tree, and a value that is `equals` to the one before is replaced by the one before (so it stays the same object). After a publish it computes again and tells its subscribers when the value is a different one than they were last told of, or when the selector threw (then or before). It compares with what they were told, not with its cache: a subscriber of another selection can call its `get()` before the publisher updates it, which computes the new value early. It listens to its source from its first subscriber to its last.
- **The engine** `applyOps(tree, index, ops)` (`src/json/patch.ts`) applies a batch to a published tree, copy-on-write, with all of RFC 6902 and the `ids` anchors. It never writes to its input, so a failing batch leaves nothing changed. Both `Document.applyPatch` and the Mirror use it.

- Only while a stream is open or a selection has subscribers does the Document keep a `Publisher` and track changes. Opening the first stream or subscribing the first selection builds the tree from the data; closing the last one drops it. With nothing open, edits pay nothing.

