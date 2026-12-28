Syncing through cloud drives
============================

This guide is for a web app without a server of its own, whose users keep their documents in their own cloud drive, on several devices, and share them with others. It assumes you know the readme's [storage part](../readme.md#in-a-cloud-drive), and has the parts that minisync leaves to the app: connecting an account, passing links between people, and what to show when something fails.

1. [Connecting to Dropbox](#connecting-to-dropbox)
2. [Syncing](#syncing)
3. [Sharing with people](#sharing-with-people)
4. [Several accounts](#several-accounts)
5. [Writing a store of your own](#writing-a-store-of-your-own)

In the recipes, `local` is a `LocalSync` and `remote` a `RemoteSync`. Functions that aren't defined here, such as `showMessage`, are the app's own.

## Connecting to Dropbox

minisync doesn't log in. The app does that with the [Dropbox SDK](https://github.com/dropbox/dropbox-sdk-js), and gives the SDK's `Dropbox` object to a `DropboxStore`.

### Registering the app

Create an app in the [Dropbox App Console](https://www.dropbox.com/developers/apps):

- **Access:** "Scoped access", with access to an **App folder**. The app then only sees a folder of its own in the user's Dropbox.
- **Permissions:** `files.metadata.read`, `files.content.read`, `files.content.write`, `sharing.read` and `sharing.write`. After changing these, users have to connect again.
- **Redirect URI:** the exact address of the page that users come back to after the login. For development, `http://localhost:<port>/` works.
- **Users:** a new app only accepts your own account, until you enable other users in the console. An app in development can have up to 500 users, but within two weeks after the 50th it needs Dropbox's approval for production, or nobody new can connect ([developer guide](https://www.dropbox.com/developers/reference/developer-guide)).

The app needs the **app key**, which isn't a secret. It doesn't need the app secret: don't put that in a web page.

### Logging in

The login uses OAuth with PKCE, which is made for apps that can't keep a secret. The user goes to Dropbox, and comes back to the redirect URI with a code, which the page exchanges for tokens.

```js
import { Dropbox, DropboxAuth } from "dropbox";

const APP_KEY = "your app key";
const REDIRECT = location.origin + "/";
const SCOPES = ["files.metadata.read", "files.content.read", "files.content.write", "sharing.read", "sharing.write"];

/** Call this when the user clicks "Connect Dropbox": it leaves the page */
export async function connect() {
    const auth = new DropboxAuth({ clientId: APP_KEY });
    const state = crypto.randomUUID();
    const url = await auth.getAuthenticationUrl(REDIRECT, state, "code", "offline", SCOPES, "none", true);
    sessionStorage.setItem("dropbox-login", JSON.stringify({ state, verifier: auth.getCodeVerifier() }));
    location.href = url;
}

/** Call this when the page loads: it finishes a login, and gives null if there is none to finish */
export async function finishLogin() {
    const query = new URLSearchParams(location.search);
    const pending = JSON.parse(sessionStorage.getItem("dropbox-login"));
    if (!pending || query.get("state") !== pending.state) return null;
    sessionStorage.removeItem("dropbox-login");
    history.replaceState(null, "", location.pathname);   // the code works only once
    if (!query.get("code")) return null;                 // the user refused

    const auth = new DropboxAuth({ clientId: APP_KEY });
    auth.setCodeVerifier(pending.verifier);
    const { result } = await auth.getAccessTokenFromCode(REDIRECT, query.get("code"));
    const login = {
        account: result.account_id,
        accessToken: result.access_token,
        expiresAt: Date.now() + result.expires_in * 1000,
        refreshToken: result.refresh_token
    };
    localStorage.setItem("dropbox", JSON.stringify(login));
    return login;
}

/** The SDK's client for a saved login. It renews the access token by itself */
export function clientFor(login) {
    return new Dropbox({
        auth: new DropboxAuth({
            clientId: APP_KEY,
            accessToken: login.accessToken,
            accessTokenExpiresAt: new Date(login.expiresAt),
            refreshToken: login.refreshToken
        })
    });
}
```

When the page starts:

```js
const login = await finishLogin() ?? JSON.parse(localStorage.getItem("dropbox"));
if (login) remote = new RemoteSync(new DropboxStore(clientFor(login)));
else showConnectButton();
```

- **Always pass `accessTokenExpiresAt`.** Without it, the SDK renews the token before every request.
- **The login can fail too.** `finishLogin` throws what the SDK throws, such as an error with `status` 429 when Dropbox limits the rate. Show the connect button again, with a message to try again in a minute.
- **The refresh token gives access to the app's folder** until the user disconnects the app. Any script on the page can read `localStorage`, so don't load scripts that you don't trust.
- **Going to Dropbox leaves the page.** Save edits on the device first. If the user came with an invite (see below), keep it in `sessionStorage` until they are back.
- **To connect a second account,** make Dropbox ask for the login again, with `location.href = url + "&force_reauthentication=true"` in `connect`. Otherwise it may use the account that the browser is already logged in to. Also save each login under a key of its own (with `login.account` in it, for example), as `finishLogin` above keeps only one.
- **To disconnect,** call `dropbox.authTokenRevoke()` and remove the saved login. The documents stay in the user's Dropbox.

### When the login ends

The user can disconnect the app at Dropbox at any time. From then on, saving and merging throw an `AuthorizationRequiredError`. Show a "Reconnect" button that calls `connect`: a login needs a click, so don't start one by yourself. The edits stay in the document, and sync after the login.

### Limits

- **Sharing needs a verified email address.** Without one, `share` throws an `UnsupportedAccessError` whose message says so. The document is saved by then, just not shared.
- **People need a Dropbox account to read a link,** and have to connect it to the app. A free account is enough.
- **Rate limits.** When Dropbox limits the rate, `DropboxStore` waits and tries again: up to 3 times, for up to 60 seconds each time. After that, or if Dropbox asks for a longer wait, the app gets the SDK's error (`status` 429), and can sync again later.
- **Syncing takes seconds.** A save or merge makes several requests in a row. Sync in the background, and don't make the user wait for it.

## Syncing

A sync gets what others saved, and then saves what is new here:

```js
/** Gives the people whose edits couldn't be read, with the reason */
async function sync(doc) {
    const problems = [];
    await remote.mergeFromRemoteClients(doc);   // this user's other devices
    await remote.mergeFromRemotePeers(doc, {    // other people
        onPeerError: (link, error) => problems.push({ link, error })
    });
    await local.saveLocal(doc);
    await remote.saveRemote(doc, { clientName: "Alice's laptop", label: "Alice" });
    return problems;
}
```

- **When to sync** is up to the app: when it starts, some seconds after an edit, and every so often to see what others did. Run one sync of a document at a time.
- **When the user's own drive can't be reached,** `sync` throws. When only another person's link can't be read, the sync goes on, and that person is in `problems`.

What to show for each error, whether it is thrown or in `problems`:

| Error | What to show |
|---|---|
| `AuthorizationRequiredError` | "Reconnect to Dropbox" (the error's `provider`) |
| `AccessRequiredError`, with nothing in `attempts` | "Connect an account to see this person's edits": the link is of a provider that the user isn't connected to |
| `AccessRequiredError`, with `attempts` | "This person changed or turned off their link. Ask them for a new one" |
| a network error (at Dropbox a `TypeError`, or the SDK's error with a `status` of 500 or higher) | "Offline". Nothing is lost, so just sync again later |
| `IncompatibleVersionError`, `RetiredError`, `ConflictError` | see the readme ([versions](../readme.md#incompatible-versions), [retiring](../readme.md#retiring-clients), [one writer per client id](../readme.md#in-a-cloud-drive)) |

## Sharing with people

Nobody writes in someone else's drive. Each person saves to their own, and reads the others' through their links. So **two people who edit together need two links:** Alice's for Bob, and Bob's for Alice. minisync makes and reads the links, and the app gets them to the other person, in a message or a QR code for example.

```
Alice                                    Bob
share  ─────────── invite ───────────►   createFromUrl      Bob sees Alice's edits
                                         share
addPeer  ◄──────── reply ─────────────                      Alice sees Bob's edits
```

What the app should tell its users:

- **Whoever has the link can read the document,** with everything that is added later, and can pass the link on. They also see the names of the user's devices, and the links of the people that the user follows, so **they can read those people's copies too**.
- **Following gives someone's edits a way in.** Until Alice follows Bob, he can read but not contribute. To let someone only read, don't follow their link.
- **Edits travel through others.** If Bob follows Carol, her edits reach Alice through Bob. So nobody has to follow everyone: whoever joins only replies to the person who invited them.

### Invite, join and reply

The app puts the links in links to itself. The part after `#` isn't sent to the web server, so the server never sees them.

```js
/** Alice invites: gives the address to send to Bob */
async function invite(doc) {
    const link = await remote.share(doc, { label: "Alice" });
    return addressFor("join", doc, link);
}

/** Bob opens the invite: gives the document, and the address to send back to Alice */
async function join(link, existing) {
    // `existing`: the document, if Bob already has it
    if (existing) await remote.addPeer(existing, link);
    const doc = existing ?? await remote.createFromUrl(link);
    await local.saveLocal(doc);
    const ownLink = await remote.share(doc, { label: "Bob" });   // this also saves it in Bob's drive
    return { doc, reply: addressFor("reply", doc, ownLink) };
}

/** Alice opens the reply, and confirmed that she wants Bob's edits */
async function acceptReply(doc, link) {
    await remote.addPeer(doc, link);
    await sync(doc);
}

function addressFor(action, doc, link) {
    const params = new URLSearchParams({ action, doc: doc.getID(), link });
    return `${location.origin}/#${params}`;
}

/** Call this when the page loads: gives { action, doc, link } if it was opened with an invite or a reply */
function openedWith() {
    const { action, doc, link } = Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
    if (!link) return null;
    history.replaceState(null, "", location.pathname);
    return { action, doc, link };
}
```

- **Find the document by its id** (`doc` in the address): Bob may already have it, and Alice has to add the reply to the right one.
- **Ask before accepting a reply.** Anyone can make such an address, and following a link lets its owner change the document.
- **Bob connects his account first,** both to read Alice's link and to save his copy.
- **If Bob's `share` throws an `UnsupportedAccessError`,** he still has the document and gets Alice's edits. She just doesn't get his until he can share.
- **`addPeer` checks the link.** It throws an `InvalidPeerError` if it is to another document (its `reason` is `"other-document"`) or the user's own (`"own-link"`), such as when Alice opens her own invite.
- **Show who is still missing.** After sending an invite, Alice's app can only show that it waits for a reply. minisync doesn't know who opened her link.

### The share dialog

- `await remote.getSharedLink(doc.getID())` gives the document's link, or `null` if it is private.
- `await remote.listPeers(doc)` gives the people that the user follows, with the names they gave themselves (`label`).
- Show the `problems` of the last sync next to their names, by comparing `link` with `url`.

### Stop sharing

`await remote.unshare(doc)` turns off the link and stops following everyone. Explain that this is **for everyone at once**, and that the others keep the copy they have, and keep syncing with each other.

**To share again,** call `share` and send everyone a new invite, as the link may have changed (at Dropbox it always does). Their apps call `addPeer`, as `join` does, which replaces the old link. The user follows nobody after `unshare`, so the others have to reply again too.

Before sharing again, warn that **everything written in the meantime becomes visible**. A document isn't a good place for private notes between two periods of sharing: offer a new document for those.

### Continue without someone

One person can't be removed, because the edits still reach them through the others. Don't show a "Remove" button, as it can't keep its promise. Offer to continue in a new document instead, with the same contents:

```js
async function continueWithout(doc) {
    const fresh = minisync.create(doc.getData());   // unrelated to the old one: with a new id, and without its history
    await local.saveLocal(fresh);
    return { doc: fresh, invite: await invite(fresh) };   // for everyone who stays
}
```

Whoever was left out keeps the old document as it was. Everyone who stays should stop editing it, as edits in the old document don't reach the new one.

## Several accounts

An app can be connected to several accounts, at one provider or at different ones. Each document lives in one of them, its **home**. The others can still be needed to read the links of people whose documents live elsewhere.

```js
const home = stores.get(connectionOf(doc.getID()));   // the app remembers where each document lives
const others = [...stores.values()].filter((store) => store !== home);
const remote = new RemoteSync(home, [home, ...others]);
```

- **Saves go to the home store.** A link is read through the stores in the second argument that recognise it, in that order, until one can.
- **Put the home store first.** Two accounts at the same provider both recognise each other's links, and usually either can read them.
- **Someone at another provider:** the user connects an account there too, only for reading. Nothing is saved in it. Without one, that person's link gives an `AccessRequiredError` with nothing in `attempts`.
- **What to remember** per connection: the provider, a name to show, and the login. Per document: which connection is its home. For example in a minisync document of its own, saved with `LocalSync` (but not in a remote store, as it has the logins).

### Moving a document to another account

A device moves a document by joining it as a new client, and saving that in the other store:

```js
async function move(doc, from, to) {   // from, to: a RemoteSync per account
    await from.mergeFromRemoteClients(doc);
    const peers = await from.listPeers(doc);
    const moved = minisync.create(doc.getChanges());   // the same document, as a new client
    await local.saveLocal(moved);
    await to.saveRemote(moved, { label: "Alice" });
    for (const { url } of peers) await to.addPeer(moved, url);
    return moved;
}
```

- **The user's other devices** have to switch too: they sync a last time with the old account before the move, and then start again with `to.createFromRemote(id)`.
- **If the document was shared,** share it from the new account, and send everyone the new link. Then `unshare` it at the old account, or nobody can tell that it isn't updated anymore.
- **Others see the user twice after that.** `addPeer` replaces an old link when someone shares again from the same store, but doesn't recognise someone who moved. The old link stays in their list, and gives an `AccessRequiredError` at every merge, until they unshare. Their app can hide it.

## Writing a store of your own

A store for `RemoteSync` implements the `RemoteStore` interface (in [src/storage/types.ts](../src/storage/types.ts)). [dropbox.ts](../src/storage/stores/dropbox.ts) and [memorystore.ts](../src/storage/stores/memorystore.ts) are examples.

**Files:**
- `putFile` saves a file, and makes the folders it needs. `getFile` gives `null` for a missing file, also when its folder is missing.
- `deleteFile` succeeds for a missing file. `listFiles` lists the files directly in a folder, and gives `[]` for a missing one.
- A file that was just written has to be read back as it was written, not from a cache.

**Conditional writes** protect devices that save at the same moment from overwriting each other:
- `getFile` and `putFile` return the file's `revision` (an ETag, for example), and `putFile` with `ifRevision` writes only if the file still has that one. With `null`, it writes only if the file doesn't exist. If the condition fails, throw a `ConflictError`, and write nothing.
- It may miss a conflict in rare cases, but must never report one that didn't happen.
- If the provider can't do this, ignore `ifRevision` and return no revisions. Saving works, without the protection. Retiring clients doesn't, and the user should only unshare when no other device is saving.

**Sharing:**
- `shareFolder` makes a folder readable for whoever has the link, with everything in it now and later, and **never writable**. It gives the same link when the folder is already shared. If the account or the provider can't do that, throw an `UnsupportedAccessError`, with a message for the user.
- `unshareFolder` turns off the link, and succeeds if there is none.
- `isValidLink` recognises the provider's links by their shape, without a request.
- `getLinkedFile` reads a file by its path in the linked folder. Give `null` if the file is missing, and throw a `LinkAccessError` only if **the link itself** is refused. Some providers give the same error for both, and then need another request to tell them apart.
- A store that can't share throws `UnsupportedAccessError` in `shareFolder`, and gives `false` in `isValidLink`. It still syncs a user's own devices.

**Errors:**
- Throw an `AuthorizationRequiredError`, with the provider's name, when the login ended and can't be renewed.
- Retry a rate limit a few times, waiting as long as the provider asks.
- Pass on anything else as it is, network errors above all: an app must be able to tell "offline" from "no access".
- Never put a link in an error message, as it gives access and messages end up in logs.

**Testing:** minisync's stores all pass one suite of specs, [store-contract.ts](../tests/support/store-contract.ts). It isn't in the npm package, so copy it from the repository, and change its import of `../../src/storage/index.ts`. Run it against a fake of the provider, and against the real one:

```ts
describeStoreContract("MyStore", {
    createStore: () => new MyStore(testAccount),
    createReader: () => new MyStore(anotherAccount),        // not the owner, who can often read more than others can
    createUnauthorized: () => new MyStore(expiredAccount),
    otherLinks: ["https://drive.example/", "https://drive.example/a-file"],   // look like links to a folder, but aren't
    timeout: 60000
});
```

For use in a web page, also try the store in a browser, on two accounts: whether the provider allows requests from a web page (CORS) can't be seen from Node.
