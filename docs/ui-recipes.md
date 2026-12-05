Using minisync in a UI
======================

The recipes build on [selections](../readme.md#selections). The pattern is the same in every framework. In the recipes, `doc` is a Document (when the data lives in the page), or a Mirror after `await mirror.ready` (when it lives in a service worker or on a server): the code is the same.
- **A component selects what it shows** with `doc.select(selector)`, and renders again when its selection tells it.
- **A list selects the array**, and renders each row with a row component that gets the row as a prop, keyed by `doc.keyOf(row, i)`. An unchanged row is the same object, so a row component that skips equal props (`memo`, `OnPush`, or Vue and Svelte by default) renders again only when its own row changed.

The recipes show a document `{ rows: [{ text }] }`. Edits go through `doc` as usual (`doc.set`, the proxy, `applyPatch`); the UI follows from the selections.

## React

`useSyncExternalStore`, with `memo` so that a row renders again only when its own row changed.

```jsx
import { memo, useMemo, useSyncExternalStore } from "react";

/** deps: what the selector uses from the component, as for useMemo */
export function useSelect(doc, selector, deps = []) {
    const selection = useMemo(() => doc.select(selector), [doc, ...deps]);
    return useSyncExternalStore(selection.subscribe, selection.get);
}

export function Rows({ doc }) {
    const rows = useSelect(doc, (d) => d.rows);
    return <ul>{rows.map((row, i) => <Row key={doc.keyOf(row, i)} row={row} />)}</ul>;
}

const Row = memo(function Row({ row }) {
    return <li>{row.text}</li>;
});
```

## Vue

A `shallowRef` per selection. A child component renders again only when its props change.

```js
// useSelect.js
import { onScopeDispose, shallowRef } from "vue";

export function useSelect(doc, selector) {
    const selection = doc.select(selector);
    const value = shallowRef(selection.get());
    onScopeDispose(selection.subscribe(() => { value.value = selection.get(); }));
    return value;
}
```

```vue
<!-- Rows.vue -->
<script setup>
import { useSelect } from "./useSelect.js";
import Row from "./Row.vue";
const props = defineProps(["doc"]);
const rows = useSelect(props.doc, (d) => d.rows);
</script>
<template>
  <ul><Row v-for="(row, i) in rows" :key="doc.keyOf(row, i)" :row="row" /></ul>
</template>

<!-- Row.vue -->
<script setup>
defineProps(["row"]);
</script>
<template><li>{{ row.text }}</li></template>
```

## Angular

A `signal` per selection, unsubscribed by the component's `DestroyRef`. With `OnPush`, a row renders again only when its input changed.

```ts
import { ChangeDetectionStrategy, Component, DestroyRef, Signal, inject, input, signal } from "@angular/core";
import { doc } from "./doc.js"; // a Document, or a ready Mirror

export function selectSignal<T>(selector: (d: any) => T): Signal<T> {
    const selection = doc.select(selector);
    const value = signal(selection.get());
    inject(DestroyRef).onDestroy(selection.subscribe(() => value.set(selection.get())));
    return value.asReadonly();
}

@Component({
    selector: "app-row",
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `<li>{{ row().text }}</li>`,
})
export class RowComponent {
    readonly row = input.required<{ text: string }>();
}

@Component({
    selector: "app-rows",
    imports: [RowComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `<ul>
        @for (row of rows(); track doc.keyOf(row, $index)) { <app-row [row]="row" /> }
    </ul>`,
})
export class RowsComponent {
    protected readonly doc = doc;
    readonly rows = selectSignal((d) => d.rows);
}
```

## Svelte 5

`createSubscriber` makes a selection a reactive source: reading `current` in a template subscribes, and unsubscribes when nothing reads it anymore.

```js
// selected.svelte.js
import { createSubscriber } from "svelte/reactivity";

export class Selected {
    #selection; #subscribe;
    constructor(doc, selector) {
        this.#selection = doc.select(selector);
        this.#subscribe = createSubscriber((update) => this.#selection.subscribe(update));
    }
    get current() {
        this.#subscribe();
        return this.#selection.get();
    }
}
```

```svelte
<!-- Rows.svelte -->
<script>
  import { Selected } from "./selected.svelte.js";
  import Row from "./Row.svelte";
  let { doc } = $props();
  const rows = new Selected(doc, (d) => d.rows);
</script>
<ul>
  {#each rows.current as row, i (doc.keyOf(row, i))}<Row {row} />{/each}
</ul>

<!-- Row.svelte -->
<script>
  let { row } = $props();
</script>
<li>{row.text}</li>
```

## Preact signals

A `signal` per selection, as for TC39 signals, and `memo` so that a row renders again only when its own row changed.

```jsx
import { signal } from "@preact/signals";
import { memo } from "preact/compat";

export function selectSignal(doc, selector) {
    const selection = doc.select(selector);
    const value = signal(selection.get());
    const stop = selection.subscribe(() => { value.value = selection.get(); });
    return [value, stop];
}

const [rows] = selectSignal(doc, (d) => d.rows);

export function Rows() {
    return <ul>{rows.value.map((row, i) => <Row key={doc.keyOf(row, i)} row={row} />)}</ul>;
}

const Row = memo(function Row({ row }) {
    return <li>{row.text}</li>;
});
```

## Web components (the context protocol)

A provider element hands out `doc` through the [context request protocol](https://github.com/webcomponents-cg/community-protocols/blob/main/proposals/context.md). An element selects what it shows when it is connected, and unsubscribes in `disconnectedCallback`. The list keeps one `<li>` per row, found again by `doc.keyOf(row, i)`, and writes only to those whose row changed.

```js
export const docContext = "minisync-doc";

class ContextRequestEvent extends Event {
    constructor(context, callback) {
        super("context-request", { bubbles: true, composed: true });
        this.context = context;
        this.callback = callback;
    }
}

/** <doc-provider>: set its `doc` before it is connected */
class DocProvider extends HTMLElement {
    #controller;
    connectedCallback() {
        this.#controller = new AbortController();
        this.addEventListener("context-request", (event) => {
            if (event.context !== docContext) return;
            event.stopPropagation();
            event.callback(this.doc);
        }, { signal: this.#controller.signal });
    }
    disconnectedCallback() {
        this.#controller.abort();
    }
}

/** an element that shows a selection: `select(d)` picks it, `render(value)` shows it, again when it changed */
class SelectingElement extends HTMLElement {
    #stop;
    connectedCallback() {
        this.dispatchEvent(new ContextRequestEvent(docContext, (doc) => {
            this.doc = doc;
            const selection = doc.select((d) => this.select(d));
            this.render(selection.get());
            this.#stop = selection.subscribe(() => this.render(selection.get()));
        }));
    }
    disconnectedCallback() {
        this.#stop?.();
    }
}

/** <doc-rows>: one <li> per row, by key, updated only when its row changed */
class DocRows extends SelectingElement {
    #items = new Map(); // key → { li, row }
    select(d) {
        return d.rows;
    }
    render(rows) {
        const items = new Map();
        this.replaceChildren(...rows.map((row, i) => {
            const key = this.doc.keyOf(row, i);
            const item = this.#items.get(key) ?? { li: document.createElement("li") };
            if (item.row !== row) {
                item.row = row;
                item.li.textContent = row.text;
            }
            items.set(key, item);
            return item.li;
        }));
        this.#items = items;
    }
}

customElements.define("doc-provider", DocProvider);
customElements.define("doc-rows", DocRows);

// <doc-provider><doc-rows></doc-rows></doc-provider>
const provider = Object.assign(document.createElement("doc-provider"), { doc });
provider.append(document.createElement("doc-rows"));
document.body.append(provider);
```

## Signals (TC39 proposal)

With [signal-polyfill](https://github.com/proposal-signals/signal-polyfill): a `Signal.State` per selection, set when the selection tells. The `effect` is the one from the proposal's readme, which runs a function again when the signals it read change.

```js
import { Signal } from "signal-polyfill";

/** a signal of a selection; call the returned stop to unsubscribe */
export function selectSignal(doc, selector) {
    const selection = doc.select(selector);
    const state = new Signal.State(selection.get());
    const stop = selection.subscribe(() => state.set(selection.get()));
    return [state, stop];
}

// rendering: only the rows whose object changed are written to
const [rows] = selectSignal(doc, (d) => d.rows);
const items = new Map(); // key → { li, row }
effect(() => {
    list.replaceChildren(...rows.get().map((row, i) => {
        const key = doc.keyOf(row, i);
        let item = items.get(key);
        if (!item) items.set(key, item = { li: document.createElement("li") });
        if (item.row !== row) {
            item.row = row;
            item.li.textContent = row.text;
        }
        return item.li;
    }));
});
```

(For brevity this keeps the items of removed rows; delete them when a key leaves the list.)
