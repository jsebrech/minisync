/**
 * Helpers for plain JSON values. (The conventions of published trees, `_s` and ids, are in tree.ts.)
 */

/** A JSON object or array */
export type Container = Record<string, unknown> | unknown[];

/** An object or an array */
export function isContainer(value: unknown): value is Container {
    return (typeof value === "object") && (value !== null);
}

/** An object that isn't an array */
export function isObject(value: unknown): value is Record<string, unknown> {
    return isContainer(value) && !Array.isArray(value);
}

/** Equality of two JSON values (RFC 6902 test): objects regardless of key order */
export function deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!isContainer(a) || !isContainer(b) || (Array.isArray(a) !== Array.isArray(b))) return false;
    if (Array.isArray(a)) {
        const other = b as unknown[];
        return (a.length === other.length) && a.every((value, i) => deepEqual(value, other[i]));
    }
    const keys = Object.keys(a);
    const other = b as Record<string, unknown>;
    if (keys.length !== Object.keys(other).length) return false;
    return keys.every((key) => Object.hasOwn(other, key) && deepEqual(a[key], other[key]));
}

/**
 * Equality of arrays by their items and of objects by their values (with Object.is), and of anything else with
 * Object.is. For selectors that derive a new array or object from the same parts.
 */
export function shallowEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (!isContainer(a) || !isContainer(b) || (Array.isArray(a) !== Array.isArray(b))) return false;
    const keys = Object.keys(a);
    const other = b as Record<string, unknown>;
    if (keys.length !== Object.keys(other).length) return false;
    return keys.every((key) => Object.hasOwn(other, key) && Object.is((a as Record<string, unknown>)[key], other[key]));
}

/**
 * A key for an item of a list in a UI: its id, or `new-${index}` for one without (a mirror's row that the holder
 * hasn't confirmed yet). The two can't be the same: ids never have a "-".
 */
export function keyOf(value: unknown, index: number): string {
    const state = isObject(value) ? value._s : undefined;
    const id = isObject(state) ? state.id : undefined;
    return (typeof id === "string") ? id : `new-${index}`;
}

/** The value of an own key of a container, undefined if it has none (never one of the prototype) */
export function child(node: Container, key: string): unknown {
    return Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined;
}

/**
 * A copy of JSON data, without any minisync state in it (the copy gets its own state),
 * and without keys named __proto__ (they would change the prototype of the objects they are in)
 */
export function copyData<T>(value: T): T {
    return JSON.parse(JSON.stringify(value, (key, v: unknown) => ((key === "_s") || (key === "__proto__")) ? undefined : v));
}

/**
 * A plain copy of a document's internal data (objects and arrays with their state in `_s`),
 * with the state of each object reduced to `{id}` (ids), or left out. Arrays get no id, JSON can't hold it.
 */
export function plainData(value: unknown, ids?: boolean): unknown {
    if (!isContainer(value)) return value;
    if (Array.isArray(value)) return value.map((item) => plainData(item, ids));
    const result: Record<string, unknown> = ids ? { _s: { id: (value._s as { id: unknown }).id } } : {};
    for (const key of Object.keys(value)) if (key !== "_s") result[key] = plainData(value[key], ids);
    return result;
}

/** Freeze a value and everything in it, as a published tree is */
export function deepFreeze<T>(value: T): T {
    if (isContainer(value) && !Object.isFrozen(value)) {
        for (const item of Object.values(value)) deepFreeze(item);
        Object.freeze(value);
    }
    return value;
}
