/**
 * JSON Patch (RFC 6902) on published trees: the ops, and the engine that applies them. Pure code: no Syncables,
 * no Document, so the Mirror bundle can use it.
 *
 * ```
 *   ops ──► applyOps(tree, index, ops) ──► next tree       (Document.applyPatch, the Mirror)
 *           annotate(tree, index, ops) ──► ops with ids    (the Mirror, before it sends a batch)
 * ```
 *
 * The counterpart, two trees back into ops, is diffTrees in diff.ts. What a published tree is, and how to find a
 * node in one, is in tree.ts.
 */
import type { ObjectID } from "../types.ts";
import { child, type Container, deepEqual, isContainer, isObject } from "./helpers.ts";
import { ARRAY_INDEX, formatPointer, isPrefix, parsePointer } from "./pointer.ts";
import { dataKeys, type Link, type Locator, nodeID, tokensOfNode, type TreeIndex } from "./tree.ts";

// =====================================================================================================================
// 1. Types: ops and PatchError
// =====================================================================================================================

export type PatchOpName = "add" | "remove" | "replace" | "move" | "copy" | "test";

/** An RFC 6902 operation, with the ids of the objects its pointers went through when it was written */
export interface PatchOp {
    op: PatchOpName;
    /** RFC 6901 pointer */
    path: string;
    /** RFC 6901 pointer, for move and copy */
    from?: string;
    /** for add, replace and test */
    value?: unknown;
    /** pointer prefix of path or from -> the id of the object at that prefix when the op was written */
    ids?: Record<string, ObjectID>;
}

export type PatchErrorReason = "test" | "missing" | "invalid" | "forbidden";

/** Why a batch of ops didn't apply. Serializable with toJSON / fromJSON */
export class PatchError extends Error {
    /** test: a test op failed, missing: an id, path or index isn't there, invalid: a malformed op,
     * forbidden: a write under _s, a __proto__ key, or a named property on an array */
    readonly reason: PatchErrorReason;
    /** the index of the op in the batch that failed */
    readonly opIndex: number;

    constructor(reason: PatchErrorReason, opIndex: number, message: string) {
        super(message);
        this.name = "PatchError";
        this.reason = reason;
        this.opIndex = opIndex;
    }

    toJSON(): { reason: PatchErrorReason; opIndex: number; message: string } {
        return { reason: this.reason, opIndex: this.opIndex, message: this.message };
    }

    static fromJSON(json: { reason: PatchErrorReason; opIndex: number; message: string }): PatchError {
        return new PatchError(json.reason, json.opIndex, json.message);
    }
}

// =====================================================================================================================
// 2. Resolving ops: their shape, and their ids to current pointers
// =====================================================================================================================

const OP_NAMES = new Set(["add", "remove", "replace", "move", "copy", "test"]);

/** An op whose shape was checked, with its pointers parsed and the id each one is anchored at */
interface ParsedOp {
    path: string[];
    from?: string[];
    /** the longest ids key that is a prefix of path, and its id */
    pathAnchor?: [string[], ObjectID];
    fromAnchor?: [string[], ObjectID];
}

function parseOrFail(pointer: unknown, opIndex: number, what: string): string[] {
    if (typeof pointer !== "string") throw new PatchError("invalid", opIndex, `${what} must be a string`);
    try {
        return parsePointer(pointer);
    } catch (e) {
        throw new PatchError("invalid", opIndex, (e as Error).message);
    }
}

/** Check the shape of an op, and parse its pointers and ids */
function parseOp(op: PatchOp, opIndex: number): ParsedOp {
    if (!isObject(op) || !OP_NAMES.has(op.op)) {
        throw new PatchError("invalid", opIndex, `op must be one of ${[...OP_NAMES].join(", ")}`);
    }
    const result: ParsedOp = { path: parseOrFail(op.path, opIndex, "path") };
    if ((op.op === "move") || (op.op === "copy")) result.from = parseOrFail(op.from, opIndex, "from");
    if (((op.op === "add") || (op.op === "replace") || (op.op === "test")) && (op.value === undefined)) {
        throw new PatchError("invalid", opIndex, `${op.op} needs a value`);
    }
    if (op.ids !== undefined) {
        if (!isObject(op.ids)) throw new PatchError("invalid", opIndex, "ids must be an object");
        for (const [key, id] of Object.entries(op.ids)) {
            if (typeof id !== "string") {
                throw new PatchError("invalid", opIndex, `the id of ids["${key}"] must be a string`);
            }
            const prefix = parseOrFail(key, opIndex, "an ids key");
            const ofPath = isPrefix(prefix, result.path);
            const ofFrom = (result.from !== undefined) && isPrefix(prefix, result.from);
            if (!ofPath && !ofFrom) {
                throw new PatchError("invalid", opIndex, `ids key "${key}" isn't a prefix of path or from`);
            }
            if (ofPath && (!result.pathAnchor || (prefix.length > result.pathAnchor[0].length))) {
                result.pathAnchor = [prefix, id];
            }
            if (ofFrom && (!result.fromAnchor || (prefix.length > result.fromAnchor[0].length))) {
                result.fromAnchor = [prefix, id];
            }
        }
    }
    return result;
}

/** Substitute the current pointer of the anchor's object for the anchor's prefix */
function substitute(
    tokens: string[], anchor: [string[], ObjectID]|undefined, opIndex: number,
    locate: (id: ObjectID) => string[]|null
): string[] {
    if (!anchor) return tokens;
    const [prefix, id] = anchor;
    const at = locate(id);
    if (!at) throw new PatchError("missing", opIndex, `object ${id} isn't in the document`);
    return [...at, ...tokens.slice(prefix.length)];
}

/**
 * Resolve the ids of an op to current pointers.
 * (The engine resolves a move's path in the state after its from was removed, as RFC 6902 applies it.)
 * @param pathOf the current pointer of an object, null if it isn't there
 * @returns the op with concrete pointers and without ids
 * @throws PatchError (opIndex 0) for a malformed op or an id that isn't there
 */
export function resolve(op: PatchOp, pathOf: (id: ObjectID) => string|null): PatchOp {
    const parsed = parseOp(op, 0);
    const locate = (id: ObjectID) => {
        const pointer = pathOf(id);
        return (pointer === null) ? null : parsePointer(pointer);
    };
    const path = substitute(parsed.path, parsed.pathAnchor, 0, locate);
    const from = parsed.from && substitute(parsed.from, parsed.fromAnchor, 0, locate);
    return concreteOp(op, path, from);
}

function concreteOp(op: PatchOp, path: string[], from: string[]|undefined, ids?: Record<string, ObjectID>): PatchOp {
    const result: PatchOp = { op: op.op, path: formatPointer(path) };
    if (from !== undefined) result.from = formatPointer(from);
    if (op.value !== undefined) result.value = op.value;
    if (ids && Object.keys(ids).length) result.ids = ids;
    return result;
}

// =====================================================================================================================
// 3. The engine: applyOps and annotate
// =====================================================================================================================

export interface ApplyResult {
    /** the new tree: structurally shared with the source, frozen */
    root: unknown;
    /** the ops with concrete pointers, as they applied in sequence */
    resolved: PatchOp[];
    /** with the annotate option: the ops anchored by identity, as annotate gives them */
    annotated?: PatchOp[];
}

/**
 * Apply a batch of ops to a published tree, copy on write. All or nothing: the source is never written to.
 * Ops with ids resolve them against the state the ops before them left.
 * @param opts withMeta: put the `_s` of the values that add and replace put in, their ids, in the tree too
 * (for applying a change message). Without it `_s` is left out (for an edit: only the Document makes ids).
 * annotate: also anchor the ops by identity, in the same pass (the Mirror's local edit)
 * @throws PatchError, with the index of the op that failed
 */
export function applyOps(
    tree: unknown, index: TreeIndex, ops: readonly PatchOp[], opts: { withMeta?: boolean; annotate?: boolean } = {}
): ApplyResult {
    const batch = new Batch(tree, index, !!opts.annotate, !!opts.withMeta);
    batch.run(ops);
    return { root: batch.root, resolved: batch.resolved, ...(opts.annotate ? { annotated: batch.annotated } : {}) };
}

/**
 * Anchor plain ops by identity: give each op the ids of the objects it depends on, in the state it applies to
 * (each op in the state the ops before it left)
 * @throws PatchError if the ops don't apply to the tree
 */
export function annotate(tree: unknown, index: TreeIndex, ops: readonly PatchOp[]): PatchOp[] {
    return applyOps(tree, index, ops, { annotate: true }).annotated!;
}

/** How a pointer is anchored: at the value itself when it is an object with an id, or at what holds it */
type AnchorRole = "self" | "holder";

/**
 * One run of the engine over a batch of ops. It writes only to copies it made itself (`owned`), 
 * and keeps the changes to the index in an overlay on top of the source index, 
 * so the source tree and index are never written to.
 * Each op is resolved, checked, optionally anchored (annotate), and applied, in that order.
 */
class Batch implements Locator {
    root: unknown;
    readonly resolved: PatchOp[] = [];
    readonly annotated: PatchOp[] = [];
    private readonly base: TreeIndex;
    private readonly annotating: boolean;
    /** put the _s of the values that add and replace put in in the tree (otherwise it is left out) */
    private readonly withMeta: boolean;
    /** the containers made in this batch, which may be written to (and are frozen at the end) */
    private readonly owned = new Set<Container>();
    /** links and ids changed in this batch, on top of the base index */
    private readonly links = new Map<Container, Link|null>();
    private readonly ids = new Map<ObjectID, Container>();
    /** container of the source tree -> its copy in this batch */
    private readonly copies = new Map<Container, Container>();
    private opIndex = 0;

    constructor(tree: unknown, base: TreeIndex, annotating: boolean, withMeta = false) {
        this.root = tree;
        this.base = base;
        this.annotating = annotating;
        this.withMeta = withMeta;
    }

    // --- locating: the source index, with this batch's changes on top ---

    linkOf(node: Container): Link|null|undefined {
        if (this.links.has(node)) return this.links.get(node);
        // a node of the source tree: its parent may have been copied in this batch
        const link = this.base.linkOf(node);
        const copy = link && this.copies.get(link.parent);
        return copy ? { parent: copy, key: link.key } : link;
    }

    nodeOf(id: ObjectID): Container|undefined {
        return this.ids.has(id) ? this.ids.get(id) : this.base.nodeOf(id);
    }

    private locate(id: ObjectID): string[]|null {
        const node = this.nodeOf(id);
        return node ? tokensOfNode(this, node) : null;
    }

    private fail(reason: PatchErrorReason, message: string): never {
        throw new PatchError(reason, this.opIndex, message);
    }

    // --- running the batch: one op at a time ---

    run(ops: readonly PatchOp[]): void {
        if (!Array.isArray(ops)) throw new PatchError("invalid", 0, "a patch must be an array of ops");
        const locate = (id: ObjectID) => this.locate(id);
        for (this.opIndex = 0; this.opIndex < ops.length; this.opIndex++) {
            const op = ops[this.opIndex];
            const parsed = parseOp(op, this.opIndex);
            const ids: Record<string, ObjectID> = {};
            const from = parsed.from && substitute(parsed.from, parsed.fromAnchor, this.opIndex, locate);
            let path: string[];
            if (op.op === "move") {
                // the path of a move is a pointer in the state after the value was removed from its from
                this.checkPointer(from!, true);
                if (this.annotating) this.anchor(ids, from!, "self");
                const value = this.read(from!);
                // a path anchored at the moved value itself (a move to its own place, or into itself) resolves to
                // where that value is now: once it is removed, it is nowhere
                const ownPlace = (parsed.pathAnchor !== undefined) && (nodeID(value) === parsed.pathAnchor[1])
                    ? substitute(parsed.path, parsed.pathAnchor, this.opIndex, locate) : null;
                this.remove(from!);
                path = ownPlace ?? substitute(parsed.path, parsed.pathAnchor, this.opIndex, locate);
                this.checkPointer(path, true);
                if ((from!.length < path.length) && isPrefix(from!, path)) {
                    this.fail("invalid", "an object or array can't be moved into itself");
                }
                if (this.annotating) this.anchor(ids, path, "holder");
                this.insert(path, value, false);
            } else {
                path = substitute(parsed.path, parsed.pathAnchor, this.opIndex, locate);
                if (from) this.checkPointer(from, false);
                this.checkPointer(path, op.op !== "test");
                if (this.annotating) {
                    this.anchor(ids, path, ((op.op === "remove") || (op.op === "replace")) ? "self" : "holder");
                    if (from) this.anchor(ids, from, "self");
                }
                this.applyOne(op, path, from);
            }
            if (this.annotating) this.annotated.push(concreteOp(op, path, from, ids));
            this.resolved.push(concreteOp(op, path, from));
        }
        for (const node of this.owned) Object.freeze(node);
    }

    /** the rules about which pointers an op may use */
    private checkPointer(tokens: string[], write: boolean): void {
        if (tokens.includes("__proto__")) this.fail("forbidden", "__proto__ is not a key");
        if (!write) return;
        if (!tokens.length) this.fail("forbidden", "the root can't be written to or moved");
        if (tokens.includes("_s")) this.fail("forbidden", "_s can't be written to or moved");
    }

    private applyOne(op: PatchOp, path: string[], from: string[]|undefined): void {
        switch (op.op) {
            case "add":
                this.insert(path, this.importValue(op.value, !this.withMeta), false);
                break;
            case "remove":
                this.remove(path);
                break;
            case "replace":
                this.insert(path, this.importValue(op.value, !this.withMeta), true);
                break;
            case "copy":
                this.insert(path, this.importValue(this.read(from!), true), false);
                break;
            case "test":
                if (!deepEqual(this.read(path), op.value)) {
                    this.fail("test", `the value at ${formatPointer(path)} isn't ${JSON.stringify(op.value)}`);
                }
                break;
        }
    }

    // --- reading and writing the tree, copy on write ---

    /** the key in a container that a token names, failing when it is out of range or not an index */
    private keyIn(node: Container, token: string, forInsert: boolean): string {
        if (!Array.isArray(node)) return token;
        const length = node.length;
        if (token === "-") {
            if (forInsert) return String(length);
            this.fail("missing", "- is past the end of the array");
        }
        if (!ARRAY_INDEX.test(token)) {
            if (/^\d+$/.test(token)) this.fail("invalid", `${token} is not an array index`);
            this.fail("forbidden", `an array has no property ${JSON.stringify(token)}`);
        }
        const index = Number(token);
        if (index > (forInsert ? length : length - 1)) this.fail("missing", `index ${token} is out of range`);
        return token;
    }

    /** the value at a pointer, failing when there is nothing */
    private read(tokens: string[]): unknown {
        let value: unknown = this.root;
        for (const token of tokens) {
            if (!isContainer(value)) this.fail("missing", `nothing at ${formatPointer(tokens)}`);
            const key = this.keyIn(value, token, false);
            if (!Object.hasOwn(value, key)) this.fail("missing", `nothing at ${formatPointer(tokens)}`);
            value = (value as Record<string, unknown>)[key];
        }
        return value;
    }

    /**
     * a copy of a container that this batch may write to. Its children aren't relinked one by one:
     * linkOf maps the parent of their source link to its copy
     */
    private own(node: Container, link: Link|null): Container {
        const copy: Container = Array.isArray(node) ? node.slice() : { ...node };
        this.owned.add(copy);
        this.links.set(copy, link);
        this.copies.set(node, copy);
        const id = nodeID(copy);
        if (id !== undefined) this.ids.set(id, copy);
        return copy;
    }

    /** the container at a pointer, made writable along with its ancestors */
    private writable(tokens: string[]): Container {
        if (!isContainer(this.root)) this.fail("missing", "the document is not an object or array");
        if (!this.owned.has(this.root)) this.root = this.own(this.root, null);
        let node = this.root as Container;
        for (const token of tokens) {
            const key = this.keyIn(node, token, false);
            const value = child(node, key);
            if (!isContainer(value)) this.fail("missing", `no object or array at ${formatPointer(tokens)}`);
            let next = value;
            if (!this.owned.has(next)) {
                next = this.own(next, { parent: node, key });
                (node as Record<string, unknown>)[key] = next;
            }
            node = next;
        }
        return node;
    }

    private insert(tokens: string[], value: unknown, replace: boolean): void {
        const parent = this.writable(tokens.slice(0, -1));
        const token = tokens[tokens.length - 1];
        if (Array.isArray(parent)) {
            const key = this.keyIn(parent, token, !replace);
            if (replace) parent[Number(key)] = value;
            else parent.splice(Number(key), 0, value);
            if (isContainer(value)) this.links.set(value, { parent, key: "" });
        } else {
            if (replace && !Object.hasOwn(parent, token)) this.fail("missing", `nothing at ${formatPointer(tokens)}`);
            parent[token] = value;
            if (isContainer(value)) this.links.set(value, { parent, key: token });
        }
        this.registerIds(value);
    }

    private remove(tokens: string[]): void {
        const parent = this.writable(tokens.slice(0, -1));
        const token = tokens[tokens.length - 1];
        if (Array.isArray(parent)) {
            parent.splice(Number(this.keyIn(parent, token, false)), 1);
        } else {
            if (!Object.hasOwn(parent, token)) this.fail("missing", `nothing at ${formatPointer(tokens)}`);
            delete parent[token];
        }
    }

    // --- values put in the tree: copied, frozen at the end, their ids indexed ---

    /** a writable copy of a value put in the document, without its ids for a copy */
    private importValue(value: unknown, strip: boolean): unknown {
        if ((value === null) || (typeof value === "string") || (typeof value === "boolean")) return value;
        if (typeof value === "number") {
            if (!Number.isFinite(value)) this.fail("invalid", `${value} is not a JSON number`);
            return value;
        }
        if (!isContainer(value)) this.fail("invalid", `a ${typeof value} is not a JSON value`);
        if (Array.isArray(value)) {
            const copy = value.map((item) => this.importValue(item, strip));
            this.ownNew(copy);
            return copy;
        }
        const copy: Record<string, unknown> = {};
        for (const key of Object.keys(value)) {
            if (key === "__proto__") this.fail("forbidden", "__proto__ is not a key");
            if (key === "_s") {
                if (!strip) {
                    const id = nodeID(value);
                    if (id === undefined) this.fail("invalid", "_s must be {id}");
                    copy._s = Object.freeze({ id });
                }
            } else {
                copy[key] = this.importValue(value[key], strip);
            }
        }
        this.ownNew(copy);
        return copy;
    }

    private ownNew(copy: Container): void {
        this.owned.add(copy);
        for (const key of dataKeys(copy)) {
            const value = (copy as Record<string, unknown>)[key];
            if (isContainer(value)) this.links.set(value, { parent: copy, key });
        }
    }

    /** index the ids of a value that was just put in place, failing on an id that is already there */
    private registerIds(value: unknown): void {
        if (!isContainer(value)) return;
        const id = nodeID(value);
        if (id !== undefined) {
            const existing = this.nodeOf(id);
            if (existing && (existing !== value) && tokensOfNode(this, existing)) {
                this.fail("invalid", `object ${id} is already in the document`);
            }
            this.ids.set(id, value);
        }
        if (this.owned.has(value)) for (const key of dataKeys(value)) this.registerIds((value as Record<string, unknown>)[key]);
    }

    // --- anchors, for annotate ---

    /** add the anchor of a pointer, in the current state, to the ids of an op */
    private anchor(ids: Record<string, ObjectID>, tokens: string[], role: AnchorRole): void {
        const anchor = this.anchorOf(tokens, role);
        if (anchor) ids[formatPointer(anchor[0])] = anchor[1];
    }

    /** the deepest object with an id (not the root) that a pointer depends on, as [its tokens, its id] */
    private anchorOf(tokens: string[], role: AnchorRole): [string[], ObjectID]|null {
        // a pointer into _s is about the identity of that object: it depends on what holds it
        const s = tokens.indexOf("_s");
        if (s >= 0) {
            tokens = tokens.slice(0, s);
            role = "holder";
        }
        const nodes: unknown[] = [this.root];
        for (const token of tokens) {
            const node = nodes[nodes.length - 1];
            if (!isContainer(node)) break;
            nodes.push(child(node, token));
        }
        for (let length = (role === "self") ? tokens.length : tokens.length - 1; length > 0; length--) {
            const id = nodeID(nodes[length]);
            if (id !== undefined) return [tokens.slice(0, length), id];
        }
        return null;
    }
}
