Mirrors and servers
===================

This guide is for whoever builds the authority side of a minisync app: a server, or a service worker, that holds a minisync Document and serves it to the web pages that show it (tabs, windows, iframes). It explains what minisync provides for that, what it expects in return, and gives two recipes, for a WebSocket server and for a service worker, that were checked in a real browser. It assumes you know the readme's API (`create`, `getChanges`/`applyChanges`, `stream`, `applyPatch`).

Minisync ships no server or transport code. The recipes below are sketches to copy and adapt.

To find out what happened between a page and its authority, turn on [debug logging](../readme.md#debug-logging) on both sides: a batch can be followed by its `source` and `batchId`.

1. [Architecture](#1-architecture)
2. [The authority API](#2-the-authority-api)
3. [The Transport contract](#3-the-transport-contract)
4. [Recipe: a remote server over WebSocket](#4-recipe-a-remote-server-over-websocket)
5. [Recipe: a service worker over postMessage](#5-recipe-a-service-worker-over-postmessage)
6. [Saving and restarts](#6-saving-and-restarts)
7. [Remote merges in the authority](#7-remote-merges-in-the-authority)
8. [Checklist](#8-checklist)

1 Architecture
--------------

A web page that shows a minisync document doesn't need the whole Document with its merge code. It keeps a **Mirror** (`@jsebrech/minisync/mirror`, a small bundle without the merge code): a plain, frozen JSON copy that it renders from and edits with JSON Patch. The **authority** holds the real Document and is the only one that changes it.

```
Page: UI ─► reducer ─► mirror.applyPatch(ops)       shown at once, sent in the background
                          │            ▲
              transport.send(batch)    │ transport.messages: a snapshot, then every change
                          ▼            │
 Authority:   doc.applyPatch(ops, {source, batchId})       doc.stream(), one per connected page
                          │
              Document ── save/restore (LocalSync) ── getChanges/applyChanges with peers (RemoteSync)
```

The layers:
- **Reducer**: the app's code that turns a UI event into JSON Patch ops.
- **Mirror**, one per page: shows the page's own edits at once, sends them in order, and follows the authority's changes. When it can't keep an edit, the authority's document wins.
- **Transport**: the wire between one mirror and the authority. You write it (WebSocket, postMessage). It is the only part that differs between a server and a service worker.
- **Authority**: holds the Document, applies each page's batches, and sends every change to every page.
- **Local store**: where the authority saves the Document (`LocalSync` with IndexedDB, a file, a database).
- **Remote store or peers**: other Documents the authority merges with (`RemoteSync`, or changes objects sent any way you like).

**A mirror or a full Document?** A mirror needs a reachable authority. Edits made while it can't reach one stay pending, are likely to conflict, and are lost when the page closes. So:
- **Online clients**: page mirror ↔ WebSocket ↔ server Document. Simple; edits need the server.
- **Offline-first clients**: page mirror ↔ postMessage ↔ a Document in the client's own service worker ⇄ changes objects ⇄ the server's Document, or a cloud drive (`RemoteSync`). The client's Document is a full peer: it keeps working offline and merges with the others when it can, which merges concurrent offline edits. The server is just another peer.

The pages' code is the same in both, apart from the transport.

2 The authority API
-------------------

Everything an authority needs is on the Document (`import * as minisync from "@jsebrech/minisync"`).

**`doc.stream({ signal })`** returns a `ReadableStream` of messages. Open one per connected page (per socket, per port).

```ts
type StreamMessage =
    | { type: "snapshot"; docId; version; data }    // getData("", {ids: true}) at `version`
    | { type: "change"; docId; prevVersion; version;
        source: string; batchId?: string;           // who made it: "local", "remote", or a page's source
        changed: string[];                          // ids of the objects whose content changed
        ops: PatchOp[] };                           // RFC 6902, valid in the state at prevVersion
```

- The first message is always a snapshot. Every change continues the chain: its `prevVersion` is the `version` of the message before it (`version` is `getDocVersion()` after the change). Forward each message as JSON, unchanged and in order.
- The ops are plain RFC 6902: any JSON Patch library can apply a stream's ops to its snapshot's `data`.
- `source` is `"local"` for `set`, the proxy and `applyPatch`, `"remote"` for `applyChanges`, and the `source` given to `applyPatch` otherwise.
- Edits are batched per microtask: many edits in one tick give one change message. `applyPatch` gives one message per call, before it returns.
- `changed` lists the ids of the objects whose content changed, directly or anywhere inside them, up to the root. A moved or removed object isn't listed itself (its old and new parents are), nor is an added one (its parent is). Arrays are never listed: a change to an array is reported through the object that holds it.
- A stream has one reader. It ends when its signal aborts, when it is cancelled, or when a `for await` loop over it is left.
- A reader that falls more than 1000 messages behind gets its stream errored (`"lagging"`). Treat that as a dropped connection: the page reconnects and starts again from a snapshot.
- Opening a stream costs one snapshot. While no stream is open (and no selection has subscribers), the Document tracks no changes and pays nothing.

**`doc.applyPatch(ops, { source, batchId })`** applies a page's batch and returns `{ version }`.
- It is synchronous, so batches apply one at a time, in the order of the calls.
- All or nothing: if any op fails, it throws a `PatchError` and the Document is unchanged.
- The batch's change message, carrying `source` and `batchId`, is on every open stream before it returns. Edits made just before it (and not sent yet) go out first, as a change of their own.
- A batch that changes nothing (empty, or only `test` ops) sends no message.
- Ops from a mirror carry an extra `ids` member, which anchors them to objects by id, so they still apply after other changes moved those objects. Pass the ops on as they are. RFC 6902 lets other libraries ignore the member.
- It doesn't dedupe: a batch sent twice is applied twice. The mirror never resends a batch that may have been applied, so you only need to dedupe (by `source` + `batchId`) if your transport retries on its own.

**`PatchError`** has a `reason`, an `opIndex` (the op that failed) and a message. It crosses a wire as JSON: `error.toJSON()` gives `{ reason, opIndex, message }`, and `PatchError.fromJSON(json)` makes it again on the other side.

| `reason` | When |
|---|---|
| `"test"` | A `test` op failed |
| `"missing"` | An object (by id) or path isn't there, or an index is out of range |
| `"invalid"` | A malformed op |
| `"forbidden"` | A write under `_s`, a `__proto__` key, or a named property on an array |

**Versions** are the Document's own version (`doc.getDocVersion()`), which is saved with it. A mirror only compares them for equality. Restoring a save gives the version of the save, so a restart that lost nothing continues the chain as if nothing happened.

**One owner per Document.** Only one process (one server, one service worker generation) may hold and write a Document at a time. Two authorities writing the same saved Document lose each other's edits, and their pages can't tell. Preventing that is up to you.

3 The Transport contract
------------------------

The mirror talks to the authority through a `Transport` you write:

```ts
interface Transport {
    readonly messages: ReadableStream<StreamMessage>; // every message the authority sends, over all reconnects
    connect(): void;                                  // ask the authority for a new stream (starting with a snapshot)
    send(batch: { ops, batchId, source }): Promise<void>; // the authority calls doc.applyPatch(ops, {source, batchId})
    close(): void;                                    // ends `messages`
}
```

`messages` lasts as long as the transport: a reconnect adds a new snapshot to it, it doesn't start a new stream. The mirror calls `connect()` when it is created, and again whenever it needs a fresh start. `src/types.ts` has the interface; `tests/support/memory-transport.ts` has the reference implementation the test suite and the fuzzer use (`memoryAuthority` and `memoryTransport`, over an in-memory network that can delay and lose things).

**The rules:**
1. **Messages arrive in the order sent, unchanged, and none are lost silently.** If any may have been lost (a dropped socket, a dead port), the transport reconnects and the authority sends a new snapshot. A WebSocket and a `MessagePort` keep order, so this mostly means: when a connection ends, start a new one.
2. **A snapshot may come at any time**, also without `connect()`: a socket that reconnects by itself, a stream errored as `"lagging"`. The mirror handles every snapshot the same way.
3. **`send`**:
   - resolves when the authority applied the batch (before or after its change message arrives, either is fine);
   - rejects with a `PatchError` (via `fromJSON`) when the authority refused it;
   - rejects with any other error when the outcome is unknown (the connection dropped, a timeout). The mirror then calls `connect()` and decides from the snapshot whether to send it again;
   - doesn't retry on its own. If yours does, the server must dedupe by `source` + `batchId`.
4. **After `connect()`, don't deliver an older snapshot that was still on its way.** If the next snapshot doesn't have an edit that was already acknowledged, the mirror takes it as lost, and sends it again: with an old snapshot, it would be applied twice. On one WebSocket this can't go wrong, as the answers and snapshots arrive in order.
5. **`close()`** ends `messages` for good.

**Why no message may be lost silently.** After a restart that lost unsaved edits, the authority counts its versions up again through numbers that mirrors have already seen, now with other content. The first message after the restart doesn't match what a mirror has, so the mirror notices and takes a snapshot. A mirror that missed that message could later see a version it recognises and carry on from the wrong state.

**What each field is for:**

| Field | Made by | Purpose |
|---|---|---|
| `source` | The mirror, once per page session (random). The Document uses `"local"` for its own edits and `"remote"` for merges | Who made a change. A server can dedupe on it, and logs can use it |
| `batchId` | The mirror, once per batch. A resend reuses it | A page recognises its own batch in a change message |
| `version` | The Document: its version after the change | Names a document state |
| `prevVersion` | The Document: its version before the change | The mirror checks the chain |
| `baseVersion` | The mirror: its confirmed version when it sent a batch | After a reconnect, tells whether the batch can't have been applied |

**The normal path.** A page sends its batches in series: b2 goes out only when b1 was both acknowledged and confirmed by its change message. Edits made meanwhile gather in b2, however fast the user types.

```
 Reducer (tab 7)      Mirror (tab 7)                 Authority Document          Other tab's mirror
       │                    │                                │                            │
       │ applyPatch(ops1)   │                                │                            │
       ├───────────────────►│ shown at once, pending = [b1]  │                            │
       │                    │ send {ops1, tab-7, b1}         │                            │
       │                    ├───────────────────────────────►│                            │
       │                    │ b1.baseVersion = v41           │                            │
       │ applyPatch(ops2)   │                                │                            │
       ├───────────────────►│ b1 in flight: ops2 → queued b2 │                            │
       │                    │ pending = [b1, b2]             │                            │
       │                    │                                │ applyPatch(ops1,{tab-7,b1})│
       │                    │                                │ v41 → v42                  │
       │                    │ change {v41→v42, tab-7, b1}    │ change {v41→v42, tab-7, b1}│
       │                    │◄───────────────────────────────┼───────────────────────────►│
       │                    │ v41 is mine: apply to confirmed│      v41 is mine: apply and│
       │                    │ b1 is mine: leaves pending,    │             diff into place│
       │                    │ nothing re-renders             │                            │
       │                    │ ack b1                         │                            │
       │                    │◄───────────────────────────────┤                            │
       │                    │ send {ops2, tab-7, b2}         │                            │
       │                    ├───────────────────────────────►│                            │
```

**What the mirror does with each message:**

| Message | Condition | What the mirror does |
|---|---|---|
| `change` | `prevVersion` ≠ its version | The chain broke: ignore changes, `connect()`, `refresh` (`"transport"`) |
| `change` | Carries its own pending `batchId` | Apply it, the batch leaves pending, nothing visible changes |
| `change` | Anything else (another page, `"local"`, `"remote"`) | Apply it, re-apply pending edits on top. A pending batch that no longer applies drops all pending (`"conflict"`) |
| `snapshot` | Its version and data are what the mirror has | Nothing changed. A batch whose send failed is sent again. If one was acknowledged but its change didn't come, the mirror calls `connect()` once more: if that snapshot doesn't have it either, a restart lost it, and it is sent again |
| `snapshot` | Its version is the in-flight batch's `baseVersion` | Take it, keep the pending batches, send again |
| `snapshot` | Anything else | Take it, drop the in-flight batch (it may or may not be in it), keep later edits that still apply |

**When a send fails without a `PatchError`**, the snapshot's version settles what happened to b2 (sent at v42):

| What actually happened | Snapshot | The mirror |
|---|---|---|
| Lost before it arrived, nothing else changed | `v42` | Keeps b2 and sends it again. Applied once |
| Applied, only the answer was lost | `v43` | Drops b2: it is in the snapshot |
| Lost, and another page's edit was applied meanwhile | `v43` | Drops b2. Its edit is lost (`refresh`, 1 dropped) |

The mirror never resends a batch that may have been applied, which is why the authority needs no dedupe. The third row is the price.

**The page's side.** The mirror dispatches a `refresh` event (`detail: { reason, dropped }`) when it throws away unconfirmed edits (`dropped` batches) or replaces its state with a snapshot. `dropped: 0` means nothing was lost; show the user something only when `dropped` is more than 0.

4 Recipe: a remote server over WebSocket
----------------------------------------

One socket per page. The messages on the socket:

| Direction | Message |
|---|---|
| Server → page | each `doc.stream()` message as it is (`snapshot`, `change`) |
| Server → page | `{ type: "ack", batchId }` and `{ type: "nack", batchId, error }`, the answer to a patch. `error` is a `PatchError`'s `toJSON()`, or `{ message }` for anything else |
| Page → server | `{ type: "patch", batchId, source, ops }` |
| Page → server | `{ type: "connect" }`: start a new stream on this socket |

The server opens a stream when a socket opens, and a new one (ending the old one) on `connect`. It answers a patch after `applyPatch` returns, then saves a little later. A socket that closes ends its stream.

```js
// server.js: one Document, served to every WebSocket (Node, with the `ws` package)
import { readFile, rename, writeFile } from "node:fs/promises";
import { WebSocketServer } from "ws";
import * as minisync from "@jsebrech/minisync";

const FILE = "document.json";
const SAVE_DELAY = 1000;

// this process owns the Document: load it once, before accepting connections
const doc = await readFile(FILE, "utf8").then(
    (json) => minisync.restore(JSON.parse(json)),
    () => minisync.create({ rows: [] }),
);

let saving = null;
/** save at most once per SAVE_DELAY, including the edits that come in meanwhile */
function scheduleSave() {
    saving ??= new Promise((resolve) => setTimeout(resolve, SAVE_DELAY)).then(async () => {
        saving = null;
        await writeFile(`${FILE}.tmp`, JSON.stringify(doc.getChanges()));
        await rename(`${FILE}.tmp`, FILE);
    });
}

const send = (socket, msg) => socket.send(JSON.stringify(msg));

new WebSocketServer({ port: 8080 }).on("connection", (socket) => {
    let stream = null; // the AbortController of this socket's doc.stream()

    /** open a stream, which starts with a snapshot, and end the one before it */
    function open() {
        stream?.abort();
        const controller = stream = new AbortController();
        (async () => {
            try {
                for await (const msg of doc.stream({ signal: controller.signal })) {
                    if (controller.signal.aborted) break;
                    send(socket, msg);
                }
            } catch {
                // "lagging": the socket can't keep up. Closing it makes the client reconnect, from a snapshot
                socket.close();
            }
        })();
    }

    open();
    socket.on("message", (data) => {
        const msg = JSON.parse(data);
        if (msg.type === "connect") open();
        if (msg.type !== "patch") return;
        try {
            doc.applyPatch(msg.ops, { source: msg.source, batchId: msg.batchId });
            send(socket, { type: "ack", batchId: msg.batchId });
            scheduleSave();
        } catch (e) {
            const error = (e instanceof minisync.PatchError) ? e.toJSON() : { message: String(e) };
            send(socket, { type: "nack", batchId: msg.batchId, error });
        }
    });
    socket.on("close", () => stream?.abort());
});
```

The page's transport. A socket that closes rejects the sends still waiting for an answer (the mirror then lets the next snapshot decide) and reopens with exponential backoff; the new socket's stream starts with a snapshot.

```js
// webSocketTransport.js: a mirror's Transport over a WebSocket, which reconnects with backoff
import { PatchError } from "@jsebrech/minisync/mirror";

export function webSocketTransport(url) {
    let socket = null;          // the current WebSocket, null between connections
    let timer = null;           // the pending reconnect
    let retries = 0;
    let closed = false;
    let messages;               // the controller of transport.messages
    const waiting = new Map();  // batchId → the send's { resolve, reject }

    function open() {
        timer = null;
        const ws = socket = new WebSocket(url);
        ws.onopen = () => { retries = 0; };
        ws.onmessage = (event) => {
            const msg = JSON.parse(event.data);
            if ((msg.type !== "ack") && (msg.type !== "nack")) {
                messages.enqueue(msg); // a snapshot or a change
                return;
            }
            const send = waiting.get(msg.batchId);
            waiting.delete(msg.batchId);
            if (msg.type === "ack") send?.resolve();
            else send?.reject(msg.error.reason ? PatchError.fromJSON(msg.error) : new Error(msg.error.message));
        };
        ws.onclose = () => {
            if (ws !== socket) return;
            socket = null;
            // a send without an answer may or may not have been applied: the mirror lets the next snapshot decide
            for (const send of waiting.values()) send.reject(new Error("connection lost"));
            waiting.clear();
            if (!closed) timer = setTimeout(open, Math.min(30_000, 500 * 2 ** retries++));
        };
    }

    const transport = {
        messages: new ReadableStream({
            start: (controller) => { messages = controller; },
            cancel: () => transport.close(),
        }),
        connect() {
            if (closed) return;
            if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "connect" }));
            // a socket that is opening, or about to reopen, starts with a snapshot anyway
            else if (!socket && !timer) open();
        },
        send(batch) {
            if (socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("not connected"));
            return new Promise((resolve, reject) => {
                waiting.set(batch.batchId, { resolve, reject });
                socket.send(JSON.stringify({ type: "patch", ...batch }));
            });
        },
        close() {
            if (closed) return;
            closed = true;
            clearTimeout(timer);
            socket?.close();
            for (const send of waiting.values()) send.reject(new Error("transport closed"));
            waiting.clear();
            try { messages.close(); } catch { /* the reader left already */ }
        },
    };
    return transport;
}
```

And in the page:

```js
import { createMirror } from "@jsebrech/minisync/mirror";
import { webSocketTransport } from "./webSocketTransport.js";

const mirror = createMirror({ transport: webSocketTransport("wss://example.com/doc") });
mirror.addEventListener("refresh", (event) => {
    if (event.detail.dropped) showNotice("Some of your edits couldn't be kept");
});
await mirror.ready; // the first snapshot arrived
```

5 Recipe: a service worker over postMessage
-------------------------------------------

The service worker holds the Document; every page of the app has a mirror. What is different from a server:

- **The browser stops an idle service worker** (after about 30 seconds without events in Chrome), and also one that spends too long on one event (about 5 minutes). Its memory, and every port to it, is gone. The next message to it starts it again, which runs the script again.
- **A port dies silently.** Posting to a port of a stopped service worker doesn't throw; the message is just lost. That breaks the rule that nothing is lost silently, so patches don't go through ports.
- **A page that closes says nothing** (a closed tab, a removed iframe). The service worker has to find out itself which pages are gone.

So the wire has two paths:
- **Down, through a `MessageChannel` per page.** The page's `connect()` makes a channel and posts `{ type: "connect" }` with one of its ports to the service worker. The service worker opens a `doc.stream()` for that port, keyed by the page's client id (`event.source.id`), and ends the page's previous stream and port.
- **Up, through `navigator.serviceWorker.controller.postMessage`.** That is an event of the service worker (`ExtendableMessageEvent`): it starts a stopped service worker, so a patch always arrives, and its `event.waitUntil` keeps the service worker alive while it applies the patch and saves.
- **Acks and nacks** go back through `event.source.postMessage`, the only way to answer a page that has no live port.

And four rules:
- **Load the Document once, at start**, with `LocalSync`, before any stream opens. Then post `{ type: "reconnect" }` to every page, since their ports to the previous run are gone; their transports call `connect()`.
- **A patch from a page without a live stream** (sent before it reconnected) gets a `nack` with a plain error, and is not applied. The mirror then reconnects, and the snapshot decides whether to send it again.
- **Prune before sending a change**: call `clients.matchAll()` and end the streams (and close the ports) of pages that are gone. Each port's loop waits for that before it posts, so its messages stay in order. Loops share a pending `matchAll()`, so a burst of changes costs one call. A closed page's stream costs nothing until the next change.
- **One service worker generation owns the Document.** Don't call `skipWaiting()`: a new version then waits until the old version's pages are gone, and the old one can't save over the new one's edits.

The service worker:

```js
// sw.js: the authority in a service worker, registered as a module service worker:
//   navigator.serviceWorker.register("/sw.js", { type: "module" })
// Import maps don't apply in a service worker: import minisync by its URL (or bundle this file).
import * as minisync from "/minisync.js";

const { LocalSync, IndexedDBStore } = minisync.storage;
const SAVE_DELAY = 1000;
const store = new IndexedDBStore("my-app");
const local = new LocalSync(store);

/** the stream of each connected page, by client id: { port, controller } */
const pages = new Map();

// Load the Document once per start of the service worker, before any stream opens. Then every page reconnects:
// the ports to the service worker that ran before are gone.
const ready = load().then(async (doc) => {
    for (const client of await self.clients.matchAll({ type: "window" })) client.postMessage({ type: "reconnect" });
    return doc;
});

async function load() {
    const pointer = await store.getFile({ path: ["app"], fileName: "document-id" });
    if (pointer) return local.restoreLocal(pointer.contents);
    const doc = minisync.create({ rows: [] });
    await local.saveLocal(doc);
    await store.putFile({ path: ["app"], fileName: "document-id", contents: doc.getID() });
    return doc;
}

// no skipWaiting(): a new version waits until the old one's pages are gone, so one generation owns the Document
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// a message keeps the service worker alive until its edit is saved
self.addEventListener("message", (event) => event.waitUntil(handle(event)));

async function handle(event) {
    const doc = await ready;
    const clientId = event.source.id;
    const msg = event.data;
    if (msg.type === "connect") {
        disconnect(clientId);
        const page = { port: event.ports[0], controller: new AbortController() };
        pages.set(clientId, page);
        void forward(doc.stream({ signal: page.controller.signal }), clientId, page);
    } else if (msg.type === "patch") {
        let reply = { type: "ack", batchId: msg.batchId };
        if (!pages.has(clientId)) {
            // sent before the page reconnected: not applied, the mirror's next snapshot decides
            reply = { type: "nack", batchId: msg.batchId, error: { message: "no stream" } };
        } else {
            try {
                doc.applyPatch(msg.ops, { source: msg.source, batchId: msg.batchId });
            } catch (e) {
                const error = (e instanceof minisync.PatchError) ? e.toJSON() : { message: String(e) };
                reply = { type: "nack", batchId: msg.batchId, error };
            }
        }
        event.source.postMessage(reply);
        if (reply.type === "ack") await save(doc);
    }
}

/** send a page's stream down its port */
async function forward(stream, clientId, page) {
    try {
        for await (const msg of stream) {
            // a closed page says nothing: before a change goes out, end the streams of the pages that are gone
            if (msg.type === "change") await prune();
            if (page.controller.signal.aborted) break;
            page.port.postMessage(msg);
        }
    } catch {
        // "lagging": the page can't keep up. It reconnects, and starts from a snapshot
        if (pages.get(clientId) !== page) return;
        disconnect(clientId);
        (await self.clients.get(clientId))?.postMessage({ type: "reconnect" });
    }
}

let pruning = null;
/** end the streams of the pages that closed. Every message waiting meanwhile shares one matchAll() */
function prune() {
    const before = new Map(pages);
    return pruning ??= self.clients.matchAll({ type: "window" }).then((clients) => {
        pruning = null;
        const live = new Set(clients.map((client) => client.id));
        for (const [clientId, page] of before) {
            if (!live.has(clientId) && (pages.get(clientId) === page)) disconnect(clientId);
        }
    });
}

function disconnect(clientId) {
    const page = pages.get(clientId);
    if (!page) return;
    pages.delete(clientId);
    page.controller.abort();
    page.port.close();
    console.debug(`stream of ${clientId} ended`);
}

let saving = null;
/** save at most once per SAVE_DELAY, including the edits that come in meanwhile. Resolves once saved */
function save(doc) {
    return saving ??= new Promise((resolve) => setTimeout(resolve, SAVE_DELAY)).then(() => {
        saving = null;
        return local.saveLocal(doc);
    });
}
```

The page's transport. It sends patches through the controller and times out when no answer comes (a service worker stopped in the middle of a batch never answers); the timeout counts as an unknown outcome.

```js
// swTransport.js: a mirror's Transport to the service worker that controls this page
import { PatchError } from "@jsebrech/minisync/mirror";

export function swTransport({ timeout = 5000 } = {}) {
    const sw = navigator.serviceWorker;
    let port = null;            // this page's end of the current MessageChannel
    let closed = false;
    let messages;               // the controller of transport.messages
    const waiting = new Map();  // batchId → the send's { resolve, reject, timer }

    // acks, nacks and "reconnect" come from the service worker itself; snapshots and changes through the port
    const onMessage = (event) => {
        const msg = event.data;
        if (msg.type === "reconnect") transport.connect();
        if ((msg.type !== "ack") && (msg.type !== "nack")) return;
        const send = waiting.get(msg.batchId);
        if (!send) return;
        waiting.delete(msg.batchId);
        clearTimeout(send.timer);
        if (msg.type === "ack") send.resolve();
        else send.reject(msg.error.reason ? PatchError.fromJSON(msg.error) : new Error(msg.error.message));
    };
    const onControllerChange = () => transport.connect();
    sw.addEventListener("message", onMessage);
    sw.addEventListener("controllerchange", onControllerChange);
    sw.startMessages();

    const transport = {
        messages: new ReadableStream({
            start: (controller) => { messages = controller; },
            cancel: () => transport.close(),
        }),
        connect() {
            if (closed || !sw.controller) return;
            // what the old port still had on its way is lost: the new stream starts with a snapshot
            port?.close();
            const channel = new MessageChannel();
            port = channel.port1;
            port.onmessage = (event) => messages.enqueue(event.data);
            sw.controller.postMessage({ type: "connect" }, [channel.port2]);
        },
        send(batch) {
            if (closed || !sw.controller) return Promise.reject(new Error("no service worker"));
            return new Promise((resolve, reject) => {
                // a service worker stopped in the middle of a batch never answers: the outcome is unknown
                const timer = setTimeout(() => {
                    waiting.delete(batch.batchId);
                    reject(new Error("timeout"));
                }, timeout);
                waiting.set(batch.batchId, { resolve, reject, timer });
                // not through the port: this wakes a stopped service worker, a dead port loses the message
                sw.controller.postMessage({ type: "patch", ...batch });
            });
        },
        close() {
            if (closed) return;
            closed = true;
            sw.removeEventListener("message", onMessage);
            sw.removeEventListener("controllerchange", onControllerChange);
            port?.close();
            for (const send of waiting.values()) {
                clearTimeout(send.timer);
                send.reject(new Error("transport closed"));
            }
            waiting.clear();
            try { messages.close(); } catch { /* the reader left already */ }
        },
    };
    return transport;
}
```

And in the page. It has to be controlled by the service worker before the mirror connects: on the first visit, `clients.claim()` in the service worker's `activate` does that.

```js
import { createMirror } from "@jsebrech/minisync/mirror";
import { swTransport } from "./swTransport.js";

await navigator.serviceWorker.register("/sw.js", { type: "module" });
await navigator.serviceWorker.ready;
if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
}
const mirror = createMirror({ transport: swTransport() });
mirror.addEventListener("refresh", (event) => {
    if (event.detail.dropped) showNotice("Some of your edits couldn't be kept");
});
// a page restored from the back/forward cache may have missed messages
addEventListener("pageshow", (event) => { if (event.persisted) mirror.refresh(); });
await mirror.ready;
```

What this setup was checked for, with two tabs in Chrome:
- An edit in one tab appears in the other.
- Two tabs inserting into the same list at the same time: both rows are kept, in the same order in both tabs.
- A row deleted in one tab while the other edits it: the edit is dropped (`refresh`, `"conflict"`, 1 dropped), and the tabs agree.
- The service worker stopped after a save, then an edit: the edit is nacked (no live port), the mirror reconnects, sends it again, and it is applied. Nothing is dropped. The other tab may log a `refresh` with 0 dropped: when its reconnect arrives after that edit was applied, its snapshot is one version newer than what it has.
- An edit, the service worker stopped before it saved, then another edit: both tabs refresh to the saved state, which the second edit, written on top of the lost one, can't be kept on.
- A tab closed, then an edit in the other: the closed tab's stream is ended before the change is posted.

6 Saving and restarts
---------------------

**Acknowledge first, save in the background**, at most once per short window (`SAVE_DELAY` above). Saving (`LocalSync.saveLocal`, or `JSON.stringify(doc.getChanges())`) writes the whole document, so saving after every keystroke costs too much on a large one. The window is the cost: when the authority stops or crashes inside it, the edits it acknowledged since the last save are gone.

In a service worker, `event.waitUntil` on the message that brought the edit covers the save, so the browser doesn't stop it in between. It can still be killed (the browser closing, a crash), so a short window is better.

**A restart, step by step.** The authority restores the last save. That gives the version of the save, and every mirror reconnects (a WebSocket drops and reopens; a service worker posts `reconnect`):
- **Nothing was lost** (it had saved everything): a mirror gets a snapshot with the version and data it already has. Nothing happens, and a batch whose send failed is sent again and applied once.
- **Only the in-flight batch was lost**, after it was acknowledged but before its change message came: the snapshot is again what the mirror has. The mirror asks for one more, to be sure, and sends the batch again.
- **Edits were lost**: the snapshot is older than what mirrors saw. They take it (`refresh`), and drop the in-flight batch, since it was written on top of the lost state.

The service worker case, saved at v48, stopped after applying b6 (v49):

```
 Mirror (tab 7)                        SW authority                          Local store
       │                                     │ v49 in memory, saved: v48           │
       │                                     ╳ stopped (all ports die)             │
       │ still at v49                        │                                     │
       │ send b7 (controller.postMessage,    │                                     │
       │ wakes the SW)                       │                                     │
       ├────────────────────────────────────►│        restore: data at v48         │
       │                                     │◄────────────────────────────────────┤
       │ reconnect (to every client)         │                                     │
       │◄────────────────────────────────────┤                                     │
       │ nack b7: no live port (not applied) │                                     │
       │◄────────────────────────────────────┤                                     │
       │ connect (new MessageChannel)        │                                     │
       ├────────────────────────────────────►│ doc.stream() for tab 7              │
       │ snapshot {v48}                      │                                     │
       │◄────────────────────────────────────┤                                     │
       │ v48 ≠ b7.baseVersion v49:           │                                     │
       │ drop pending (b6 is gone everywhere,│                                     │
       │ and b7 was written on top of it)    │                                     │
```

Had it saved at v49, the snapshot would be v49, equal to the mirror's version and to b7's `baseVersion`: the mirror keeps b7 and sends it again, and it is applied once. Nothing visible changes.

**What can be lost, and when:**

| Event | Lost |
|---|---|
| The authority stops or crashes inside the save window | The edits acknowledged since the last save, on every page |
| A page's batch is rejected (`PatchError`) | That page's unconfirmed edits |
| A change makes a page's pending batch impossible (its object was deleted, an index is gone) | That page's unconfirmed edits |
| A connection breaks while a batch is in flight, and the authority applied another edit meanwhile | That batch |
| A page closes or reloads | Its edits not yet sent or not yet acknowledged (at most two batches) |

**Restoring reuses version numbers.** After a lossy restart, the restored Document counts up again through versions it already used, with other content. A mirror compares the data, not only the version, of a snapshot with its own version, so that is safe. Peers are another matter: see the next section.

7 Remote merges in the authority
--------------------------------

The authority's Document can also be a peer: it merges with the user's other devices (`RemoteSync` and a remote store) or with other peers (changes objects sent any way you like), through `getChanges`/`applyChanges`. Do this in the authority, never in a page.

```js
// in the authority, e.g. on a timer, or when the device comes online
await remoteSync.mergeFromRemoteClients(doc);   // or doc.applyChanges(changesFromAPeer)
await local.saveLocal(doc);                     // save after every exchange with a peer
await remoteSync.saveRemote(doc);
```

- **A merge reaches the pages like any other change**: one change message with `source: "remote"`, on every stream. Pages apply it and re-apply their pending edits on top.
- **A merge can drop a page's pending edits.** When a merged change removes an object a page is editing, the page's pending batch no longer applies and is dropped (`refresh`, `"conflict"`); an in-flight batch is rejected by the Document, with the same result.
- **Save after every exchange with a peer**: after `applyChanges`, and before sending what `getChanges` gave. Peers keep track of which versions they have seen. If the authority restarts from an older save after a peer saw newer versions, it reuses those version numbers for other content, the peer skips them, and the two never converge. Pages don't have this problem (they compare the data), but peers do. If the authority crashes before saving a merge, the remote store still has those changes, and the next sync merges them again.

8 Checklist
-----------

For a new authority:
- [ ] One process or service worker generation owns each Document.
- [ ] The Document is loaded before any stream opens (in a service worker: once per start, then `reconnect` to every page).
- [ ] One `doc.stream()` per connection, opened on connect, ended when the connection closes or reconnects.
- [ ] Every stream message is forwarded unchanged, in order. A stream errored as `"lagging"` ends the connection, so the page reconnects.
- [ ] A patch is answered after `applyPatch` returns: `ack`, or `nack` with `PatchError.toJSON()`, or `{ message }` for any other error.
- [ ] A patch from a connection without a live stream is nacked with a plain error, without applying it.
- [ ] Closed pages are pruned (in a service worker, with `clients.matchAll()` before each change is posted).
- [ ] Saving: acknowledged first, then saved within a short window; after every exchange with a peer, saved before anything else is sent.

For a new transport:
- [ ] `messages` is one stream for the life of the transport; snapshots of new connections are added to it.
- [ ] Messages arrive in order and unchanged. A connection that may have lost something is replaced by a new one, which starts with a snapshot.
- [ ] `connect()` asks for a new stream; what the old connection still had on its way is thrown away.
- [ ] `send()` resolves when applied, rejects with `PatchError.fromJSON(...)` when refused, and with a plain `Error` when the outcome is unknown: a dropped connection, a timeout. It never retries on its own.
- [ ] Sends waiting for an answer when the connection drops are rejected, or time out.
- [ ] `close()` ends `messages`, and is harmless after the reader has gone.

Restart cases to try: a restart after a save (nothing visible happens), a restart before a save (pages refresh and agree), a dropped connection while a batch is in flight, and a page closing while others edit.
