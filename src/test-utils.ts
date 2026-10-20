import assert from "node:assert/strict";
import type { Syncable } from "./syncable.ts";

export function compareObjects(obj1: any, obj2: any, includeS?: boolean, path?: string) {
    for (const key in obj1) {
        if (!includeS && (key === "_s")) continue;
        if (Object.hasOwn(obj1, key)) {
            const testing = (path || "") + "[" + key + "]";
            assert.equal(typeof obj1[key], typeof obj2[key]);
            if (typeof obj1[key] === "object") {
                assert.equal(Array.isArray(obj1[key]), Array.isArray(obj2[key]));
                compareObjects(obj1[key], obj2[key], includeS, testing);
            } else {
                assert.equal(obj1[key], obj2[key]);
            }
        }
    }
}

export function getData(s: Syncable) {
    return (s as any).data;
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
