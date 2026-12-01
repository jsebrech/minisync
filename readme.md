MiniSync
========

A library for P2P synchronization of JSON objects, 
enabling a set of peers to synchronize changes to shared documents without relying on a central server.

A **minisync document** (a `Document`) wraps the JSON object: it holds the data along with the metadata needed to synchronize
it between peers. `getData()` gives the plain JSON object, and changes made through the document are what is synchronized.

For easy integration into frontends it also supports a mirror function that keeps web pages in sync with minisync documents held elsewhere, in a service worker or on a server. Each page keeps a small mirror of a document's JSON, and UI frameworks plug in through streams of JSON Patch changes.

Version
-------

- 0.1.0 - initial release, only tested by unit tests
- 0.2.0 - migrated to typescript, changed minisync() to minisync.from()
- 0.3.0 - local and remote (dropbox) storage / sync API
- 0.4.0 - add UMD builds, publish to npm
- 0.5.0 - ESM-only single-file build, async/await storage API
- 0.6.0 (in progress) - changes format v2 (not compatible with earlier versions), only changed keys are sent,
  values are copied into the document, fast merging of large arrays, moving objects and arrays (removing then putting back) while preserving identity,
  `minisync.create()` replaces `minisync.from()`, paths are JSON Pointers now,
  streams of changes as JSON Patch, `applyPatch`, and the Mirror for web pages

Usage
-----

minisync is an ES module without dependencies, built as two files:
- `dist/minisync.js`: the Document, merging and storage.
- `dist/minisync-mirror.js`: the Mirror, for web pages that show a minisync document held elsewhere. It has none of the
  merge code.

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

An example of peers Alice and Bob exchanging a document:

Client 1: Alice, making a document and sending to Bob

```js
    // create from scratch
    const doc = minisync.create({ foo: 'initial state goes here' });
    // make changes
    doc.set('/foo', {bar: ['baz']});
    doc.set('/foo/bar/1', 'quu');
    // get a changes object that contains everything (can be sent to any client)
    const changes = doc.getChanges();
    // persist locally for later restore
    localStorage.setItem('mydocument', JSON.stringify(changes));
    // send this changes object to bob, along with alice's client id: doc.getClientID()
    ...
```

Client 2: Bob, opening the document, changing it, and sending to Alice
    
```js
    // create document initially from master changes object received from alice (joins it as a new client)
    const doc = minisync.create(changes);
    // make a change
    doc.get('/foo/bar').push('foo you too');
    // make delta object for alice
    const bobsdelta = doc.getChangesForClient(alicesClientID);
    // send changes to alice
    ...
```

Alice, receiving Bob's changes, making more changes

```js 
    // restore from earlier saved state (as the same client)
    const doc = minisync.restore(JSON.parse(localStorage.getItem('mydocument')));
    // receive changes from bob
    doc.applyChanges(bobsdelta);
    // make a change
    doc.set('/foo/bar', []);
    // get a changes object for bob (delta containing only changes new to bob)
    const alicesdelta = doc.getChangesForClient(bobsClientID);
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

Client ID's are generated. Call `getClientID()` to obtain the current client's id.

The Document
------------

### Creating, restoring and syncing

- `let doc = minisync.create(data)` makes a new `Document` from plain data, or, given a changes object from `getChanges()`,
  joins that document as a new client.
- `doc.getChanges()` gives a changes object with everything, `doc.getChangesForClient(id)` only what that client hasn't
  confirmed yet
- `doc.applyChanges(changes)` merges a changed object into the document.
- `let doc = minisync.restore(changes)` resumes as the client that saved the changes object, at the version it was saved at.

### Document paths

Paths are JSON Pointers ([RFC 6901](https://www.rfc-editor.org/rfc/rfc6901)), relative to the object or array
they are used on: `"/rows/2/text"`, with `~1` for a `/` and `~0` for a `~` in a key. `""` is the object itself.

### Reading from a document

- `getData(pointer?)` returns a plain copy of the data, or of the value at a pointer (`undefined` if there is
  none).
- `get(pointer)` returns the primitive value, or for an object or array a `Syncable`, which has `get()`, `set()`, `remove()`
  and `getData()` as well. `get("/rows/2/_s/id")` (or `getData("/rows/2/_s/id")`) returns the id of an object.
- An array's Syncable has a `length`, and iterates over its values (`for (const row of doc.get("/rows"))`, spread),
  with objects and arrays as Syncables.
- `getProxy()` returns a proxy that can be used like the plain object, for reading and for changing. The same object
  always returns the same object or proxy, so they can be compared, e.g. `list.indexOf(list[2])`.

### Changing a document

There are three ways to change a document. Each is synchronized, and each shows up on the document's streams.

**`set` and Syncables.**
- `set(pointer, value)` sets any object's property, or an entry in an array (`"/rows/-"` appends).
- An array's Syncable has the methods that change an array: `push()`, `pop()`, `shift()`, `unshift()`, `splice()`,
  `reverse()`, `sort()`. For everything else, use `getProxy()`.
- `remove(key)` removes a key of an object.

**The proxy.** All array methods and iteration work, and what they give back is also tracked:
```js
const rows = doc.getProxy().rows;
rows.find((row) => row.id === id).text = "changed";
for (const row of rows) row.done = true;
rows.length = 2; // passed on to other clients, like fill(), copyWithin(), and all other changes
```

**`applyPatch(ops)`**: a JSON Patch, for imports, migrations, scripted edits and code that thinks in JSON Patch (see
[Patches](#patches)). It applies all ops or none: when one fails, it throws a `PatchError` and nothing changed. It
returns `{ version }`, the document's version after the patch.

```js
doc.applyPatch([
    { op: "add", path: "/rows/-", value: { text: "new row" } },
    { op: "move", from: "/rows/0", path: "/done/-" },
]);
```

Only properties set through these ways are synchronized: the data that `getData()` returns is a copy.

**Copies and moves.**
- Objects and arrays are copied when they are put in a document (by `create()`, `set()`, `push()`, an `add` op, ...),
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
  A `move` JSON patch op does the same. Inserting an object that is still in the document (insert first, then remove, or a
  `copy` op) copies it, with new ids.
- An object can't be put inside of itself.

### Ids

Every object and array in a document has an id, the same on every client. Ids are made by the document only.
- `idOf(value)` returns the id of an object or array of the document, given its proxy or Syncable (the proxy hides
  `_s`). It throws for anything else. A Syncable also has `getID()`.
- `pathOf(id)` returns the current pointer of an object or array, or null if it isn't in the document (anymore).
- `getByID(id)` returns its Syncable, or null.

To refer to an object from another place, store its id, and look it up with `pathOf()` or `getByID()`.

### Streams

`stream({ signal })` returns a `ReadableStream` of the document's changes: first a snapshot of the whole document,
then a change message for every change, from any source, as JSON Patch.

```js
for await (const msg of doc.stream({ signal })) {
    if (msg.type === "snapshot") show(msg.data);       // getData("", {ids: true})
    else apply(msg.ops);                                // RFC 6902 ops, valid on the state before the change
}
```

```ts
type StreamMessage =
    | { type: "snapshot"; docId; version; data }
    | { type: "change"; docId; prevVersion; version;
        source: "local" | "remote" | string;   // "local": set, the proxy, applyPatch; "remote": applyChanges, string: applyPatch with custom source
        batchId?: string;                      // from applyPatch's options
        changed: string[];                     // ids of the objects whose content changed
        ops: PatchOp[] };
```

- Edits are batched per microtask: many edits in one tick give one change message. `applyPatch` gives one message per
  call, before it returns.
- `version` is the document's version (`getDocVersion()`) after the change, `prevVersion` the one before it. A change
  continues where the message before it left off, so a reader can check that it missed nothing.
- `changed` lists the ids of the objects whose content changed, directly or anywhere inside them, up to the root. A
  moved or removed object isn't listed itself (its old and new parents are), nor is an added one (its parent is).
  Arrays are never listed: a change to an array is reported through the object that holds it. So a component that
  shows one object checks `msg.changed.includes(id)`.
- A stream ends when its `signal` aborts, when it is cancelled, or when a `for await` loop over it is left. A reader
  that falls more than 1000 messages behind gets its stream errored (`"lagging"`).
- A stream has one reader. To give many components the changes, read one stream and fan it out (see
  [Using it in a UI](#using-it-in-a-ui)).
- Changes are tracked only while a stream is open: a document nobody streams pays nothing.

Patches
-------

`applyPatch` takes [RFC 6902](https://www.rfc-editor.org/rfc/rfc6902) JSON Patch ops (`add`, `remove`, `replace`,
`move`, `copy`, `test`), with plain RFC 6901 paths, and stream messages carry them. Any JSON Patch library can apply a
stream's ops to its snapshot's `data`.

- **All or nothing, strictly.** A batch that has an op that doesn't apply (a failed `test`, a path that isn't there,
  an index out of range) fails as a whole, with a `PatchError`: its `reason` (`"test"`, `"missing"`, `"invalid"`,
  `"forbidden"`) and `opIndex`. `error.toJSON()` and `PatchError.fromJSON(json)` carry it across a wire.
- **Ids.** `…/_s/id` reads an object's id, and `…/_s` reads `{id}`, so a `test` op can check one. Writing under `_s`
  is `forbidden`, and `_s` in an added value is ignored: new objects get new ids, only `move` keeps an object's id.
- **Why ops from a mirror carry `ids`.** A mirror's edits reach the holder later, after other changes may have moved the objects they edit. The mirror adds an `ids` member to each op that annotates it with the stable minisync id of the moved object.
  It is an extra member that RFC 6902 lets other libraries ignore, and you never need to write it yourself.

Mirrors and servers
-------------------

A web page (a tab, a window, an iframe: any page of the site) that shows a minisync document held elsewhere, in a
service worker or on a server, uses a **Mirror**: a plain JSON copy of the document's data that shows the page's edits
at once, sends them to the document's holder in the background, and follows everyone else's changes. It has the
Document's reading and streaming API (`getData`, `pathOf`, `idOf`, `stream`), and `applyPatch(ops)` to edit.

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

Instructions for building the holder's side (`doc.stream()` per page, `doc.applyPatch(ops, {source, batchId})`), the `Transport` interface, and
recipes for a WebSocket server and for a service worker are in [docs/mirror-server.md](docs/mirror-server.md).

Using it in a UI
----------------

The pattern is the same in every framework, on a Document (embedded in the page) and on a Mirror alike:
- **Read one stream per store**, and fan it out to the components that want it. Minisync keeps no listener list.
- **A component watches one object by id**: on a message whose `changed` includes its id, it reads the object again
  with `getData`.
- **A list watches the object that holds the array.** It renders each row with a row component, keyed by the row's
  id, which re-renders only when its row changed.

This fan-out is shared by the recipes below. It also caches each object's value until a message lists its id, so
reading the same object twice gives the same value (which `useSyncExternalStore` and signals need).

```js
// hub.js: one stream of a store (a Document, or a Mirror after `await mirror.ready`), fanned out
export function createHub(store, { signal } = {}) {
    const listeners = new Set();
    const values = new Map(); // id → the object's value, until a message changes it
    (async () => {
        for await (const msg of store.stream({ signal })) {
            // the stream starts with a snapshot of the state the store has now: nothing changed
            if (msg.type === "snapshot") continue;
            for (const id of msg.changed) values.delete(id);
            for (const listener of listeners) listener(msg);
        }
    })();
    return {
        /** the id of the document's root object */
        rootId: store.getData("/_s/id"),
        /** call fn(msg) for every change message; returns the unsubscribe */
        subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        /** the object with this id, with `_s: {id}` (undefined if it is gone) */
        get(id) {
            if (!values.has(id)) {
                const path = store.pathOf(id);
                values.set(id, (path === null) ? undefined : store.getData(path, { ids: true }));
            }
            return values.get(id);
        },
    };
}
```

```js
const doc = minisync.create({ rows: [] });    // or: const doc = createMirror({ transport }); await doc.ready;
const hub = createHub(doc);
```

The recipes show a document `{ rows: [{ text }] }`. Edits go through the store as usual (`doc.set`, the proxy,
`applyPatch`); the UI follows from the stream. On a Mirror, a row the page just added has no id until the holder
confirms it, so the lists render such a row in place until then.

### React

`useSyncExternalStore`, with `memo` so a row re-renders only when its own object changed.

```jsx
import { memo, useCallback, useSyncExternalStore } from "react";

export function useObject(hub, id) {
    const subscribe = useCallback((onChange) => hub.subscribe((msg) => {
        if (msg.changed.includes(id)) onChange();
    }), [hub, id]);
    return useSyncExternalStore(subscribe, () => hub.get(id));
}

export function Rows({ hub }) {
    const root = useObject(hub, hub.rootId);
    return <ul>{root.rows.map((row, i) => row._s
        ? <Row key={row._s.id} hub={hub} id={row._s.id} />
        : <li key={`new-${i}`}>{row.text}</li>)}</ul>;
}

const Row = memo(function Row({ hub, id }) {
    const row = useObject(hub, id);
    return <li>{row.text}</li>;
});
```

### Vue

A `shallowRef` per watched object. A child component re-renders only when its props or its own refs change.

```js
// useObject.js
import { onScopeDispose, shallowRef } from "vue";

export function useObject(hub, id) {
    const value = shallowRef(hub.get(id));
    onScopeDispose(hub.subscribe((msg) => {
        if (msg.changed.includes(id)) value.value = hub.get(id);
    }));
    return value;
}
```

```vue
<!-- Rows.vue -->
<script setup>
import { useObject } from "./useObject.js";
import Row from "./Row.vue";
const props = defineProps(["hub"]);
const root = useObject(props.hub, props.hub.rootId);
</script>
<template>
  <ul>
    <template v-for="(row, i) in root.rows" :key="row._s?.id ?? `new-${i}`">
      <Row v-if="row._s" :hub="hub" :id="row._s.id" />
      <li v-else>{{ row.text }}</li>
    </template>
  </ul>
</template>

<!-- Row.vue -->
<script setup>
import { useObject } from "./useObject.js";
const props = defineProps(["hub", "id"]);
const row = useObject(props.hub, props.id);
</script>
<template><li>{{ row.text }}</li></template>
```

### Angular

A `signal` per watched object. The store's stream lives as long as the service that holds it: its `DestroyRef` aborts
an `AbortController`.

```ts
import { ChangeDetectionStrategy, Component, DestroyRef, Injectable, OnInit, Signal, inject, input, signal }
    from "@angular/core";
import { createHub } from "./hub.js";
import { doc } from "./doc.js"; // a Document, or a ready Mirror

type Hub = ReturnType<typeof createHub>;

@Injectable({ providedIn: "root" })
export class DocService {
    readonly hub: Hub;
    constructor() {
        const controller = new AbortController();
        inject(DestroyRef).onDestroy(() => controller.abort());
        this.hub = createHub(doc, { signal: controller.signal });
    }
}

export function objectSignal(hub: Hub, id: string, destroyRef: DestroyRef): Signal<any> {
    const value = signal(hub.get(id));
    destroyRef.onDestroy(hub.subscribe((msg) => {
        if (msg.changed.includes(id)) value.set(hub.get(id));
    }));
    return value.asReadonly();
}

@Component({
    selector: "app-row",
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `<li>{{ row().text }}</li>`,
})
export class RowComponent implements OnInit {
    readonly id = input.required<string>();
    private readonly hub = inject(DocService).hub;
    private readonly destroyRef = inject(DestroyRef);
    row!: Signal<any>;
    ngOnInit() {
        this.row = objectSignal(this.hub, this.id(), this.destroyRef);
    }
}

@Component({
    selector: "app-rows",
    imports: [RowComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `<ul>
        @for (row of root().rows; track row._s?.id ?? $index) {
            @if (row._s) { <app-row [id]="row._s.id" /> } @else { <li>{{ row.text }}</li> }
        }
    </ul>`,
})
export class RowsComponent {
    private readonly hub = inject(DocService).hub;
    readonly root = objectSignal(this.hub, this.hub.rootId, inject(DestroyRef));
}
```

### Svelte 5

`createSubscriber` makes the hub's messages a reactive source: reading `current` in a template subscribes, and
unsubscribes when nothing reads it anymore.

```js
// object.svelte.js
import { createSubscriber } from "svelte/reactivity";

export class ObjectValue {
    #hub; #id; #subscribe;
    constructor(hub, id) {
        this.#hub = hub;
        this.#id = id;
        this.#subscribe = createSubscriber((update) => hub.subscribe((msg) => {
            if (msg.changed.includes(id)) update();
        }));
    }
    get current() {
        this.#subscribe();
        return this.#hub.get(this.#id);
    }
}
```

```svelte
<!-- Rows.svelte -->
<script>
  import { ObjectValue } from "./object.svelte.js";
  import Row from "./Row.svelte";
  let { hub } = $props();
  const root = new ObjectValue(hub, hub.rootId);
</script>
<ul>
  {#each root.current.rows as row, i (row._s?.id ?? `new-${i}`)}
    {#if row._s}<Row {hub} id={row._s.id} />{:else}<li>{row.text}</li>{/if}
  {/each}
</ul>

<!-- Row.svelte -->
<script>
  import { ObjectValue } from "./object.svelte.js";
  let { hub, id } = $props();
  const row = new ObjectValue(hub, id);
</script>
<li>{row.current.text}</li>
```

### Signals (TC39 proposal)

With [signal-polyfill](https://github.com/proposal-signals/signal-polyfill): a `Signal.State` per watched object,
set from the hub. The `effect` is the one from the proposal's readme, which re-runs a function when the signals it read
change.

```js
import { Signal } from "signal-polyfill";

/** a signal of each object by id, made when first asked for */
export function objectSignals(hub) {
    const states = new Map();
    hub.subscribe((msg) => {
        for (const id of msg.changed) states.get(id)?.set(hub.get(id));
    });
    return (id) => {
        if (!states.has(id)) states.set(id, new Signal.State(hub.get(id)));
        return states.get(id);
    };
}

// rendering: each row element has an effect of its own, so only the changed row is written to
const objectSignal = objectSignals(hub);
const elements = new Map(); // row id → its <li>
effect(() => {
    const rows = objectSignal(hub.rootId).get().rows;
    list.replaceChildren(...rows.map((row) => {
        if (!row._s) return Object.assign(document.createElement("li"), { textContent: row.text });
        let li = elements.get(row._s.id);
        if (!li) {
            elements.set(row._s.id, li = document.createElement("li"));
            // untracked: the list's effect doesn't depend on the row's
            Signal.subtle.untrack(() => effect(() => { li.textContent = objectSignal(row._s.id).get()?.text ?? ""; }));
        }
        return li;
    }));
});
```

(For brevity this keeps the effects of removed rows; dispose of them when a row's id leaves the list.)

### Preact signals

A `signal` per watched object, as for TC39 signals, and `memo` so that a row re-renders only when its own signal
changed.

```jsx
import { signal } from "@preact/signals";
import { memo } from "preact/compat";

export function objectSignals(hub) {
    const signals = new Map();
    hub.subscribe((msg) => {
        for (const id of msg.changed) {
            const value = signals.get(id);
            if (value) value.value = hub.get(id);
        }
    });
    return (id) => {
        if (!signals.has(id)) signals.set(id, signal(hub.get(id)));
        return signals.get(id);
    };
}

const objectSignal = objectSignals(hub);

export function Rows() {
    const root = objectSignal(hub.rootId).value;
    return <ul>{root.rows.map((row, i) => row._s
        ? <Row key={row._s.id} id={row._s.id} />
        : <li key={`new-${i}`}>{row.text}</li>)}</ul>;
}

const Row = memo(function Row({ id }) {
    return <li>{objectSignal(id).value.text}</li>;
});
```

### Web components (the context protocol)

A provider element holds the hub and hands it out through the
[context request protocol](https://github.com/webcomponents-cg/community-protocols/blob/main/proposals/context.md).
It opens the stream when it is connected and aborts it in `disconnectedCallback`.

```js
import { createHub } from "./hub.js";

export const docContext = "minisync-doc";

class ContextRequestEvent extends Event {
    constructor(context, callback) {
        super("context-request", { bubbles: true, composed: true });
        this.context = context;
        this.callback = callback;
    }
}

/** <doc-provider>: set its `store` (a Document, or a ready Mirror) before it is connected */
class DocProvider extends HTMLElement {
    #controller;
    connectedCallback() {
        this.#controller = new AbortController();
        const hub = createHub(this.store, { signal: this.#controller.signal });
        this.addEventListener("context-request", (event) => {
            if (event.context !== docContext) return;
            event.stopPropagation();
            event.callback(hub);
        }, { signal: this.#controller.signal });
    }
    disconnectedCallback() {
        this.#controller.abort();
    }
}

/** an element that shows one object: it renders again when a message changed it */
class ObjectElement extends HTMLElement {
    #stop;
    connectedCallback() {
        this.dispatchEvent(new ContextRequestEvent(docContext, (hub) => {
            this.hub = hub;
            const id = this.objectId ?? hub.rootId;
            this.render(hub.get(id));
            this.#stop = hub.subscribe((msg) => { if (msg.changed.includes(id)) this.render(hub.get(id)); });
        }));
    }
    disconnectedCallback() {
        this.#stop?.();
    }
}

/** <doc-rows>: keeps one <doc-row> per row, by id. A row that stays in place isn't touched */
class DocRows extends ObjectElement {
    #rows = new Map();
    render(root) {
        const elements = root.rows.map((row) => {
            if (!row._s) return Object.assign(document.createElement("li"), { textContent: row.text });
            let element = this.#rows.get(row._s.id);
            if (!element) this.#rows.set(row._s.id, element = Object.assign(new DocRow(), { objectId: row._s.id }));
            return element;
        });
        elements.forEach((element, i) => {
            if (this.children[i] !== element) this.insertBefore(element, this.children[i] ?? null);
        });
        while (this.children.length > elements.length) this.lastElementChild.remove();
    }
}

class DocRow extends ObjectElement {
    render(row) {
        this.textContent = row?.text ?? "";
    }
}

customElements.define("doc-provider", DocProvider);
customElements.define("doc-rows", DocRows);
customElements.define("doc-row", DocRow);

// <doc-provider><doc-rows></doc-rows></doc-provider>
const provider = Object.assign(document.createElement("doc-provider"), { store: doc });
provider.append(document.createElement("doc-rows"));
document.body.append(provider);
```

A row that moves is disconnected and connected again, so it subscribes again and renders once.

Storage
-------

`minisync.storage.LocalSync` can be used for storing a document locally,
in `minisync.storage.LocalStorageStore` or `minisync.storage.IndexedDBStore`.

`minisync.storage.RemoteSync` can be used to store a document remotely, to sync between clients from the same user, and to sync between different users (peers).
`minisync.storage.DropboxStore` stores documents in Dropbox, using an instance of the
[Dropbox SDK](https://github.com/dropbox/dropbox-sdk-js)'s `Dropbox` class that you provide.

See the respective code files for how to use.

Saving is up to the app. Save after every exchange with a peer (after `applyChanges`, and before sending what `getChanges` gave): a document restored from an older save reuses version numbers its peers have already seen, and they won't converge (see `docs/design.md`).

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
- `npm run fuzz` runs a randomized convergence test of peers, mirrored pages (`--tabs`) and observers, and `npm run bench` measures delta sizes, merges and streams.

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
- Changes as JSON Patch streams, for UIs and for web pages that mirror a document held elsewhere

Limitations
-----------

This is experimental code and therefore likely to break between versions,
causing data loss across all clients when a new minisync version is deployed!

**JSON only.**
- Data can only be changed through the minisync api (`set`, Syncables, the proxy, `applyPatch`).
- Only an object can be synchronized, but the object can have arbitrary nested properties, including arrays.
- Setting a property on an array throws an error (an `add` op gives a `"forbidden"` `PatchError`), and an array has
  no holes (`delete rows[0]`, or making an array longer, puts `null` in those positions).
- `_s` is minisync's key: it holds an object's id in `getData("", {ids: true})`, can't be written, and is ignored in
  data put into a document. `__proto__` keys are refused.

**How conflicts resolve.**
- Conflicting changes are resolved by "latest change wins" rule.
- Synchronizes values of objects per key, and the order of arrays as a whole (see below for details).
- When the same object is moved concurrently, the latest move wins. A removal wins over concurrent changes
  of the removed object, but not over a concurrent move of it, whatever their times.
- When concurrent moves put objects inside of each other, one or both of those moves are undone
  (the objects go back to where they were). If that place was overwritten or removed as well, the objects are gone.
- Moving an object to another document is a copy (and removing the original).
- **In a mirror, the document wins.** A page's edit that its holder rejects, or that a change makes impossible (its
  object was removed), is dropped. Two pages inserting at the same spot both keep their rows; a page's row may move
  one position once the holder has ordered them.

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
