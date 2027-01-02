Syncing through cloud drives
============================

This guide is for a web app without a server of its own, whose users keep their documents in their own cloud drive, on several devices, and share them with others. It assumes you know the readme's [storage part](../readme.md#in-a-cloud-drive), and has the parts that minisync leaves to the app: connecting an account, passing links between people, and what to show when something fails.

1. [Connecting to Dropbox](#connecting-to-dropbox)
2. [Connecting to Nextcloud](#connecting-to-nextcloud)
3. [Syncing](#syncing)
4. [Finding the documents in a drive](#finding-the-documents-in-a-drive)
5. [Sharing with people](#sharing-with-people)
6. [Groups of documents](#groups-of-documents)
7. [Several accounts](#several-accounts)
8. [Writing a store of your own](#writing-a-store-of-your-own)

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

## Connecting to Nextcloud

People host [Nextcloud](https://nextcloud.com) themselves, or get it from a provider. **It only works on servers whose admin installed an add-on,** [WebAppPassword](https://github.com/digital-blueprint/webapppassword), and allowed your app in it. So first give the admin [the part for them](#for-server-admins). Nextcloud 32 to 35 are supported, with the add-on from version 26.10.0.

### Logging in

The user makes an **app password** in Nextcloud, a password for one app, and pastes it in yours. They do this once per device: it works until they revoke it. Ask for three things:

1. **The address of their server,** such as `https://cloud.example.com`. With that, show a link to `{server}/index.php/settings/user/security`, the page where they make the password.
2. **The login name.** Nextcloud shows it together with the new password.
3. **The app password.** Nextcloud shows it only once.

```js
const { NextcloudStore } = minisync.storage;

/** Call this when the user submits the form. It throws if the connection doesn't work */
async function connectNextcloud({ server, loginName, password, userID = loginName }) {
    const address = server.trim().replace(/\/+$/, "");
    const connection = {
        webdavUrl: `${address}/remote.php/dav/files/${encodeURIComponent(userID.trim())}/`,
        loginName: loginName.trim(),
        password: password.trim()
    };
    // writing a small file shows whether everything is right
    await new NextcloudStore(connection).putFile({ path: [], fileName: "connected.json", contents: "{}" });
    localStorage.setItem("nextcloud", JSON.stringify(connection));
    return connection;
}
```

When the page starts:

```js
const connection = JSON.parse(localStorage.getItem("nextcloud"));
if (connection) remote = new RemoteSync(new NextcloudStore(connection));
else showConnectForm();
```

What to show when `connectNextcloud` throws:

| Error | What to show |
|---|---|
| `AuthorizationRequiredError` | "The login name or the password is wrong" |
| `UnsupportedAccessError` | its message: the admin has to allow the app |
| an error with `status` 403 or 404 | ask for the user ID too, and try again with it as `userID`. It can differ from the login name, for example for people who log in with their email address. It is the last part of the WebDAV address in the settings of Nextcloud's Files page |
| a `TypeError` | "The server can't be reached. Is the address right?" |

**When the user revokes the password,** saving and merging throw an `AuthorizationRequiredError`. Show the form again, and set the new connection as the store's `connection`: the store and the `RemoteSync` stay the same. The edits stay in the document, and sync after that.

### What to tell the user

- **An app password gives access to all of the user's files,** not to one folder as at Dropbox. Any script on the page can read `localStorage`, so don't load scripts that you don't trust. A separate Nextcloud account for the app avoids that it can reach anything else.
- **Nextcloud keeps old versions** of files that were overwritten, and deleted files in the trash bin. It cleans these up by itself, but until then they count towards the user's storage.

### Turning off a link

When `unshare` can't turn off the link, it throws an `UnshareFailedError`. The link then still works, and the document is still shared. The app can't see why it failed. Usually it is because the server doesn't let web apps turn off links, which most don't, but the connection may also have failed at that moment.

The error has the address of the page in Nextcloud where the user can turn off the link (`url`). When they are back, call `unshare` again to finish it.

```js
async function stopSharing(doc) {
    try {
        await remote.unshare(doc);
        showMessage("Not shared anymore.");
    } catch (e) {
        if (!(e instanceof minisync.storage.UnshareFailedError)) throw e;
        // a button, as the browser only allows a new tab after a click
        showButton("Stop sharing in Nextcloud", () => {
            window.open(e.url, "_blank", "noopener");
            window.addEventListener("focus", () => stopSharing(doc), { once: true });
        });
    }
}
```

- **Show the document as shared until `unshare` succeeds.**
- **Explain what to do there:** choose "Stop sharing" in the menu of the link, and for each link if there are several. (Nextcloud 32 doesn't open the sharing panel by itself: click "Shared" next to the folder first.)
- If the user didn't do it, `unshare` throws the same error again.
- If the admin added the [rule for this](#optional-let-the-app-turn-off-links), `unshare` works right away.

### Reading links

Links can be read **without an account**, with `NextcloudLinks`. Give it to every `RemoteSync`, so that a user of Dropbox can follow someone on Nextcloud: `new RemoteSync(dropboxStore, [dropboxStore, new NextcloudLinks()])`.

- **The server of the other person has to allow the app too.** Their admin has to add it, as the link is read from there by the reader's browser.
- **A link that was refused isn't tried again for 30 minutes.** It gives the same error without a request, as Nextcloud blocks an internet address that tries too many links that don't work. This is remembered in `localStorage`.

### Limits

- **`UnsupportedAccessError`** means one of these, and its message says which: the server doesn't allow the app (with the origin that the admin has to add), or it doesn't allow links that anyone can open, or only with an end date.
- **Offline or in maintenance:** the app gets a network error (a `TypeError`) if the server can't be reached, and an error whose message says so if it is in maintenance.
- **Devices that save at the same moment can miss each other,** more often than at Dropbox, though still rarely. No edits are lost, and the next save of each device repairs it. But some changes don't repair themselves, so do these when no other device is saving, and again if they got lost:

| Change | When it got lost |
|---|---|
| `retireClient` | the client isn't retired |
| `unshare` | the user follows the others again, but the link stays off |
| `addPeer` | the person isn't followed, on any device |
| `share` | the link works, but `getSharedLink` gives `null`. Sharing again gives the same link |

### For server admins

To let an app sync through your Nextcloud:

1. Install the app **WebAppPassword** from Nextcloud's app store, version 26.10.0 or later.
2. In its administration settings, add the origin of the app (such as `https://app.example.com`) **to two lists**: the origins for WebDAV/CalDAV, and those for file sharing.

Or on the command line, which replaces what is in the lists:

```
occ app:install webapppassword
occ config:app:set webapppassword origins --value "https://app.example.com"
occ config:app:set webapppassword files_sharing_origins --value "https://app.example.com"
```

Pages on that origin can then use the files of users who log in to them, so only add apps that you trust. To share documents, users have to be allowed to share by link, without a mandatory password or end date.

#### Optional: let the app turn off links

The add-on doesn't answer the browser when it asks whether the app may delete a link, so users have to do that on Nextcloud's own page. The web server can answer instead. For Apache, with `mod_rewrite` and `mod_headers`:

```apache
<LocationMatch "^(/index\.php)?/apps/webapppassword/api/v1/shares/[0-9]+$">
  RewriteEngine On
  RewriteCond %{REQUEST_METHOD} =OPTIONS
  RewriteRule ^ - [R=204,L]
  Header always set Access-Control-Allow-Origin "https://app.example.com" "expr=%{REQUEST_METHOD} == 'OPTIONS'"
  Header always set Access-Control-Allow-Methods "DELETE" "expr=%{REQUEST_METHOD} == 'OPTIONS'"
  Header always set Access-Control-Allow-Headers "authorization, content-type, ocs-apirequest" "expr=%{REQUEST_METHOD} == 'OPTIONS'"
</LocationMatch>
```

Replace the origin (`https://app.example.com`) with the app's. If your Nextcloud is in a sub-folder, add that to the path. The rule only answers the question: deleting a link still needs the user's login. There is no tested version for nginx yet.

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
    await remote.saveRemote(doc, { clientName: "Alice's laptop", label: "Alice" });
    await local.saveLocal(doc);                 // last, so the device also knows what was uploaded
    return problems;
}
```

- **When to sync** is up to the app: when it starts, some seconds after an edit, and every so often to see what others did. Run one sync of a document at a time.
- **Save on the device last.** Otherwise the app uploads the last changes again every time it starts. This doesn't replace saving the user's edits on the device when they make them: `sync` throws before it gets there when the drive can't be reached.
- **When the user's own drive can't be reached,** `sync` throws. When only another person's link can't be read, the sync goes on, and that person is in `problems`.

What to show for each error, whether it is thrown or in `problems`:

| Error | What to show |
|---|---|
| `AuthorizationRequiredError` | "Reconnect to Dropbox" (the error's `provider`) |
| `UnsupportedAccessError` | its message: the server doesn't allow this app ([Nextcloud](#limits-1)) |
| `AccessRequiredError`, with nothing in `attempts` | "Connect an account to see this person's edits": the link is of a provider that the user isn't connected to |
| `AccessRequiredError`, with `attempts` | "This person changed or turned off their link. Ask them for a new one" |
| a network error (at Dropbox a `TypeError`, or the SDK's error with a `status` of 500 or higher) | "Offline". Nothing is lost, so just sync again later |
| `IncompatibleVersionError`, `RetiredError`, `ConflictError` | see the readme ([versions](../readme.md#incompatible-versions), [retiring](../readme.md#retiring-clients), [one writer per client id](../readme.md#in-a-cloud-drive)) |

## Finding the documents in a drive

A new device can show what is in the user's drive without opening any document: `remote.listDocuments()` gives the ids in one request, and each document's name is in its master index, one request each. Save the name with the document, as the app's own `metadata`:

```js
await remote.saveRemote(doc, { clientName, label, metadata: { type: "notebook", title: doc.get("/title") } });
```

```js
for (const id of await remote.listDocuments()) {
    if (documents.has(id)) continue;                      // on this device: it knows the name
    const masterIndex = await remote.getMasterIndex(id);  // some at the same time, such as 8
    if (masterIndex?.metadata?.type === "notebook") show(id, masterIndex.metadata.title);
}
```

- **`metadata` is the app's own.** minisync only keeps it, in the document's master index: a save without it keeps the previous one, and the last save with it wins, replacing the whole object (so always give all of it — an app that saves only `{ title }` after a rename loses `type`). Keep it small, as every sync reads it. Whoever has the document's link can read it, as they can the document itself.
- **The document stays the truth.** Make the metadata from the document at every save; right after a rename it can be behind, until the devices have synced.
- **Keep the names on the device,** also of documents that the user didn't open there. The list then shows at once, and the names are read again in the background.
- **A document that is no longer in the list was deleted.** Look before saving, as a save makes its folder again.
- **With a folder for each kind of document,** such as `notebooks/` (the sync's `folder` option), the list only has those, and `type` isn't needed.
- **A document inside another one** (a page in a notebook, see [Groups of documents](#groups-of-documents)) is listed by the `inside` sync: `remote.inside(id, { folder: "pages", documentPrefix: "page-" }).listDocuments()`. Someone who only has a page has a folder with the notebook's id, with the page in it but without the notebook, so there is no master index to read for the notebook.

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

`await remote.unshare(doc)` turns off the link and stops following everyone. At Nextcloud, the user may have to [turn off the link there](#turning-off-a-link). Explain that this is **for everyone at once**, and that the others keep the copy they have, and keep syncing with each other.

**To share again,** call `share` and send everyone a new invite, as the link may have changed (at Dropbox and Nextcloud it always does). Their apps call `addPeer`, as `join` does, which replaces the old link. The user follows nobody after `unshare`, so the others have to reply again too.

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

## Groups of documents

An app can have documents that belong together, such as a notebook and its pages. The group can then be shared as a whole, instead of needing to share each document separately. This is implemented by storing documents inside of the folder of another document. The app is responsible for managing groups, all minisync provides is a basic folder primitive `remote.inside()`.

```js
const remote = new RemoteSync(store, [store], {
    folder: "notebooks", documentPrefix: "notebook-", clientPrefix: "device-"   // optional; the defaults are "documents", "document-", "client-"
});
const pages = remote.inside(notebook, { folder: "pages", documentPrefix: "page-" });

await pages.saveRemote(page);                  // saved in the notebook's folder: notebooks/notebook-7/pages/page-2/…
await pages.mergeFromRemotePeers(page);        // from the peers followed in the notebook, and the page's own peers
const page = await pages.createFromPeers(id);  // a page that someone else in the group made
await pages.share(page);                       // a link to only this page
```

- **`inside` takes the document, or only its id,** for someone who doesn't have the notebook. Then there are only the page's own peers. The page is saved in the same place either way, so nothing has to move when the notebook arrives later.
- **A page has two lists of peers,** and a merge reads both. `remote.listPeers(notebook)` gives the people followed in the notebook, and so in every page. `pages.listPeers(page)` gives only those that this page is shared with separately. `addPeer` and `unshare` work the same way: on the notebook they count for all pages, on a page only for its separate sharing.
- **The names of the folders can't change once something was saved,** so keep them in one place in the app, such as a function `pagesOf(notebook)`. The readme has [the rules for names](../readme.md#in-a-cloud-drive).
- **Every method works for a document inside another one,** also `mergeFromRemoteClients`, `retireClient` and `deleteRetiredClient`.

### How to implement

The list of the group is **in the app's own document**, such as the notebook, next to its title and the order of its pages.

```js
// The notebook's data: { "title": "Recipes", "pages": { "<page id>": { "title": "Soup" } } }
```

Syncing a group then looks like this. `pagesOf(notebook)` gives the `RemoteSync` for its pages, `localPage(id)` gives the device's copy of a page of this group (or `null`), and `keepPage(page)` remembers a new page:

```js
/** Gives the pages that failed, with the reason */
async function syncGroup(notebook) {
    const pages = pagesOf(notebook);
    const problems = [];
    await remote.mergeFromRemoteClients(notebook);
    await remote.mergeFromRemotePeers(notebook);
    for (const id of Object.keys(notebook.getData("/pages") ?? {})) {
        const known = localPage(id);
        let page = known;
        if (!page) {
            try {
                page = await pages.createFromPeers(id);
            } catch {
                continue;   // nobody followed has it yet; a later sync tries again
            }
        }
        try {
            await pages.mergeFromRemoteClients(page);
            await pages.mergeFromRemotePeers(page);
            await pages.saveRemote(page);
            if (!known) keepPage(page);   // only once its copy is in the drive
            await local.saveLocal(page);
        } catch (error) {
            problems.push({ id, error });   // the next sync tries this page again
        }
    }
    // the pages go first, then the notebook
    await remote.saveRemote(notebook);
    await local.saveLocal(notebook);   // last, so the device also knows what was uploaded
    return problems;
}
```

It doesn't have to run in one go. An app can sync the open page first and the others in the background, and save the notebook once for several pages. What matters:

- **Save the pages in the drive before the notebook.** Otherwise the list can promise a page that isn't there yet. If saving a page fails, the next sync tries again.
- **Keep a new page only once its copy is in the drive.**
- **Only look for a page among the pages of this group,** not among all documents on the device. Anyone in the group can edit the list, and what is synced ends up in the group's folder.
- **Save every edit on the device right away,** not only during a sync. Otherwise a restart can lose the edit before the next sync.

**For a large group,** checking every page makes the requests grow with the number of pages. An app can keep an index of saved client versions in the notebook and skip unchanged pages as an optimization, at the cost of extra bookkeeping and ordering rules.

### Joining a group

Whoever joins gets the notebook as usual (`createFromUrl`, then `share` to save it and reply), and then syncs the group to get the pages. **In a large group that is slow at Dropbox,** so get the open page first, then the others a few at a time, and save the copies in the background.

### Sharing only a page

The app puts the notebook's id in the invite, next to the page's id and link. Whoever joins saves the page with `remote.inside(notebookID, names)`, never by itself — the id gives no access to the notebook. The page then has its own link and its own peers, next to the notebook's.

### If someone has a page and joins the notebook later

Bob has one page of Alice, and gets an invite to her notebook:

- **His page is already in the right place.** The app only adds the notebook, and uses `inside(notebook)` from then on. The page keeps its own link and peers, and he still has it when he loses the notebook.
- **The app asks him before it sends his link to the notebook**, as that link also covers his page: "People in this notebook will also see your copy of this page." If he doesn't want that, he can follow the notebook without sending a link back.

## Several accounts

An app can be connected to several accounts, at one provider or at different ones. Each document lives in one of them, its **home**. The others can still be needed to read the links of people whose documents live elsewhere.

```js
const home = stores.get(connectionOf(doc.getID()));   // the app remembers where each document lives
const others = [...stores.values()].filter((store) => store !== home);
const remote = new RemoteSync(home, [home, ...others]);
```

- **Saves go to the home store.** A link is read through the stores in the second argument that recognise it, in that order, until one can.
- **Put the home store first.** Two accounts at the same provider both recognise each other's links, and usually either can read them.
- **Someone at Nextcloud:** add a `new NextcloudLinks()` at the end of the list. It reads their links without an account, so the user has nothing to connect.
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

A store for `RemoteSync` implements the `RemoteStore` interface (in [src/storage/types.ts](../src/storage/types.ts)). [dropbox.ts](../src/storage/stores/dropbox.ts), [nextcloud.ts](../src/storage/stores/nextcloud.ts) and [memorystore.ts](../src/storage/stores/memorystore.ts) are examples.

**Files:**
- `putFile` saves a file, and makes the folders it needs. `getFile` gives `null` for a missing file, also when its folder is missing.
- `deleteFile` succeeds for a missing file. `listFiles` lists the files directly in a folder, and `listFolders` the folders directly in it; both give `[]` for a missing one.
- A file that was just written has to be read back as it was written, not from a cache.

**Conditional writes** protect devices that save at the same moment from overwriting each other:
- `getFile` and `putFile` return the file's `revision` (an ETag, for example), and `putFile` with `ifRevision` writes only if the file still has that one. With `null`, it writes only if the file doesn't exist. If the condition fails, throw a `ConflictError`, and write nothing.
- It may miss a conflict in rare cases, but must never report one that didn't happen.
- If the provider can't do this, ignore `ifRevision` and return no revisions. Saving works, without the protection. Retiring clients doesn't, and the user should only unshare when no other device is saving.

**Sharing:**
- `shareFolder` makes a folder readable for whoever has the link, with everything in it now and later, and **never writable**. It gives the same link when the folder is already shared. If the account or the provider can't do that, throw an `UnsupportedAccessError`, with a message for the user.
- A folder **inside a shared folder** can be shared too, with a link of its own that reads only its own folder, and turning off either link leaves the other working. (Documents can be saved inside another document's folder, and one of them shared separately; see [Groups of documents](#groups-of-documents).)
- `unshareFolder` turns off the link, and succeeds if there is none. If the link is still on after trying, and the user can turn it off at the provider, throw an `UnshareFailedError` with the address of the page for that.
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
    linksNeedLogin: true,   // false if links can be read without an account
    timeout: 60000
});
```

For use in a web page, also try the store in a browser, on two accounts: whether the provider allows requests from a web page (CORS) can't be seen from Node.
