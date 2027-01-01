import assert from "node:assert/strict";
import type { Document } from "../../src/document.ts";
import type { Syncable } from "../../src/syncable.ts";
import type { AnyWithState, Peer } from "../../src/types.ts";
import { applyOps, type PatchOp } from "../../src/json/patch.ts";
import { TreeIndex } from "../../src/json/tree.ts";

export function compareObjects(
    obj1: Record<string, unknown>|null, obj2: Record<string, unknown>|null, includeS?: boolean, path?: string
) {
    if (obj1 === null || obj2 === null) {
        assert.equal(obj1, obj2, `different values at ${path || "root"}`);
        return;
    }
    // both sides must have the same keys, except inside state objects,
    // which differ after a round trip through JSON (markers like a: true are added, undefined values dropped)
    if (!path?.includes("[_s]")) {
        const keys = (obj: object) => Object.keys(obj).filter((key) => includeS || key !== "_s").sort();
        assert.deepEqual(keys(obj1), keys(obj2), `different keys at ${path || "root"}`);
    }
    for (const key in obj1) {
        if (!includeS && (key === "_s")) continue;
        if (Object.hasOwn(obj1, key)) {
            const testing = (path || "") + "[" + key + "]";
            assert.equal(typeof obj1[key], typeof obj2[key]);
            if (typeof obj1[key] === "object") {
                assert.equal(Array.isArray(obj1[key]), Array.isArray(obj2[key]));
                compareObjects(obj1[key] as Record<string, unknown>|null, obj2[key] as Record<string, unknown>|null,
                    includeS, testing);
            } else {
                assert.equal(obj1[key], obj2[key]);
            }
        }
    }
}

export function getData(s: Syncable): AnyWithState {
    return s.getInternalData();
}

/**
 * Change the client ID of a document (a private method), so a test can use readable client IDs
 */
export function setClientID(document: Document, id: string): void {
    (document as unknown as { setClientID(id: string): void }).setClientID(id);
}

/** Add a peer that isn't saved yet to a document, without reading its link as `RemoteSync.addPeer` does */
export function follow(document: Document, peer: Peer): void {
    document.setPeers([...document.getPeers(), { ...peer, unsaved: true }]);
}

/**
 * Type name of a value, distinguishing null and arrays from objects
 * (same semantics as chai's a()/an() assertions)
 */
export function typeOf(v: unknown): string {
    if (v === null) return "null";
    if (Array.isArray(v)) return "array";
    if (typeof v === "object") return Object.prototype.toString.call(v).slice(8, -1).toLowerCase();
    return typeof v;
}

/**
 * In-memory implementation of the Storage API, for testing localStorage-based code in node
 */
export class MemoryStorage implements Storage {
    private items = new Map<string, string>();

    get length() {
        return this.items.size;
    }

    public clear(): void {
        this.items.clear();
    }

    public getItem(key: string): string | null {
        return this.items.get(key) ?? null;
    }

    public key(index: number): string | null {
        return [...this.items.keys()][index] ?? null;
    }

    public removeItem(key: string): void {
        this.items.delete(key);
    }

    public setItem(key: string, value: string): void {
        this.items.set(key, String(value));
    }
}

/** Apply a batch of JSON Patch ops to a plain tree, returning the new tree (ids included, as for a change message) */
export function applyToTree(tree: unknown, ops: PatchOp[]): unknown {
    return applyOps(tree, TreeIndex.of(tree), ops, { withMeta: true }).root;
}

/**
 * Whether two JSON values are deeply equal, ignoring the order of object keys (as two canonically stringified values
 * compare). Allocation-free, and with an identity short-circuit, so frozen, structurally shared trees compare in the
 * size of their difference. The values are JSON: no undefined object properties, NaN, functions or symbols in them.
 */
export function sameJSON(a: unknown, b: unknown): boolean {
    return sameValue(a, b, false);
}

/**
 * Whether two JSON values are deeply equal, ignoring object keys named _s (minisync's state: ids and times).
 * For comparing states captured at different times, whose object ids differ: a fuzzer replay makes its ids at a
 * later time than the run that was recorded.
 */
export function sameData(a: unknown, b: unknown): boolean {
    return sameValue(a, b, true);
}

function sameValue(a: unknown, b: unknown, ignoreState: boolean): boolean {
    if (a === b) return true;
    if (!a || !b || (typeof a !== "object") || (typeof b !== "object")) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        const other = b as unknown[];
        if (a.length !== other.length) return false;
        for (let i = 0; i < a.length; i++) if (!sameValue(a[i], other[i], ignoreState)) return false;
        return true;
    }
    const record = a as Record<string, unknown>;
    const other = b as Record<string, unknown>;
    const keys = ignoreState ? Object.keys(record).filter((key) => key !== "_s") : Object.keys(record);
    const otherKeys = ignoreState ? Object.keys(other).filter((key) => key !== "_s") : Object.keys(other);
    if (keys.length !== otherKeys.length) return false;
    for (const key of keys) {
        if (!Object.hasOwn(other, key)) return false;
        if (!sameValue(record[key], other[key], ignoreState)) return false;
    }
    return true;
}

export { deepFreeze } from "../../src/json/helpers.ts";

/** A row of a published tree: an object with an id */
export const row = (id: string, text: string, more: object = {}) => ({ _s: { id }, text, ...more });
