Working Notes
=============

P2P backend strategy
--------------------

### Single user, multiple clients

All clients sync to their own folder and subscribe to each other's folders.
A client is linked to one or more storage accounts, and uploads to its own folder in that account.
Syncing is segmented to minimize upload size.
Index files allow detecting changes with minimal bandwidth use.

The master index of a document points to the client index of each client, which points to the other files.

### Files

Types of files:
- `document-XXX/` folder: the folder in the store that a document is kept in
  - `client-YYY/` folder: the folder that a specific client's version of that document is kept in
    - `client-index.json` file: for a client of a specific Document, keeps track of the version 
      as well as where to find the parts files containing the Document's data.
    - `part-ZZZ.json` file(s): the actual document as exported by a specific client, split into chunks
  - `master-index.json` file: for a user, keeps track of all clients of a document, their own and       those by others. Points to client index files for each client.

`client-index.json` file contents:
- `latest`: string = latest version
- `updated`: string = timestamp of last update
- `clientID`: string = unique id of the client that owns this file (generated)
- `clientName`: string = label for this client (user-editable)
- `parts`: array of the part files, in order
  - `id`: number = sequence number of the part
  - `fromVersion`, `toVersion`: string = the range of versions in the part
  - `url`: string = url of the part file
  - `size`: number = size of the part file

`part-ZZZ.json` file:
- File name = part + sequence number of the part (`part-00000001.json`)
- Contains the changes for a range of versions (since the end of the previous part).
- Only the latest file is written to, it is rewritten with all the changes since its first version.
- A new file is started when the latest is over 1 MB (configurable)

`master-index.json` file:
- `label`: the user-visible string to label this peer to other peers
- `url`: the url this file is published at
- `clients[client id]`: information about this user's clients
  - `url`: points to client index file
  - `lastReceived`: string = latest version
  - `label`: the client's label
- `peers`: array of information about other peers
  - `url`: points to master-index file
  - `latestUpdate`: their latest update when last synced
  - `label`: last label downloaded from their master-index.json
- `latestUpdate`: the client of this user that was updated last
  - `clientID`: string = client id
  - `updated`: string = timestamp of the update
  - `version`: string = version of the update

### Syncing (single user)

To download remote changes (from our clients)
1. Download our master index file to get updated list of our clients
2. For every client from master index file, download changes
    - Check client index file and compare with local ClientState.lastReceived
    - If newer, download all parts with versions we need
    - Merge the parts in order
3. Sync remote users (see below)

To upload changes, for every linked cloud storage account:
  1. Write the necessary parts files
  2. Write an updated client index file
  3. Fetch the master index file
  4. Update master index with all necessary info, write it

> A conflict can occur during writing of the master-index. When using a storage API that does not prevent this, 
> the syncing will still work but may not be aware of some clients until those sync again.

> If after a while there are many old client folders, a purge operation can be run to discard ones that haven't been
> updated in a long time. Those clients can still sync again, but it would mean they have to reupload everything.

### Storing (single user)

Store locally in the same format as remotely. See file structure above.
Or use something more compact.

Sync local state to the remote linked storage account.

For multiple storage accounts, see gotcha's below.

### Multiple users

First download (from remote user):
1. Alice shares url of master index to bob
2. Bob syncs changes for that source
    - Download master index file
    - Bob checks latestUpdate, downloads that client's changes and merges them
3. Bob performs sync with other remote users

Publish to remote users:
1. Extract the list of master index url's from the known peers
2. For every unique master index url, download changes
3. Bob uploads the synchronized document to his linked storage account
4. Bob shares his master index file url back to Alice (and other remote users)

Next syncs:
1. Bob redownloads the master index file of every peer
2. Bob syncs changes from the latestUpdate client from each master index file (if it is newer than what he has)
3. Bob publishes his changes to his linked storage account

> Note: a peer only keeps track of master index url's for other peers, not of url's for specific client indexes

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

A Document restored with `minisync.restore` resumes as the client that saved it, at the version of the save. 
Whatever it did after that save is gone, and its version counts up again through numbers it already used, 
now with other content.

- **Peers:** if a peer had already received one of those lost versions, or had sent changes that the lost state merged
  and acknowledged, the peers' bookkeeping (`lastReceived`, `lastAcknowledged`) is ahead of the restored Document. The
  peer then skips the new content under the reused versions, and never sends again what the restored Document lost.
  The two don't converge. **Rule: save after every exchange with a peer** (after `applyChanges`, and before sending
  what `getChanges` gave), so a restart only loses what no peer has seen. The fuzzer's authority follows this rule.
- **Mirrors:** a mirror can't tell a reused version by its number, so on a snapshot of the version it has, it also
  compares the data. Only a snapshot with the same version and the same data means nothing changed.
