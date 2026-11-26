/**
 * diffTrees: the ops that turn one published tree into another, the counterpart of applyOps (patch.ts).
 *
 * Subtrees that are === are skipped, objects are matched by id wherever they are (an object that moved gives one
 * move, never a removal and an add), arrays by a keyed diff. It works in two steps: scanTrees finds the parts that
 * differ and matches their nodes, then the Emitter makes the ops by applying them to a working copy of the changed
 * parts, so each op is valid in the state the ops before it left.
 */
import type { ObjectID } from "../types.ts";
import { child, type Container, isContainer } from "./helpers.ts";
import type { PatchOp } from "./patch.ts";
import { formatPointer } from "./pointer.ts";
import { dataKeys, type IndexUpdate, type Link, type Locator, nodeID, tokensOfNode } from "./tree.ts";

// =====================================================================================================================
// 1. The entry point, and scanTrees: what differs, and which nodes match
// =====================================================================================================================

export interface DiffResult {
    /** plain RFC 6902 ops that turn prev into next when applied in order */
    ops: PatchOp[];
    /** the ids of the objects in both trees whose nodes differ */
    changed: ObjectID[];
}

/**
 * The difference between two published trees. Subtrees that are === are skipped, objects are matched by id
 * (an object moved anywhere gives one move), and arrays are diffed by key.
 */
export function diffTrees(prev: unknown, next: unknown): DiffResult {
    const { ops, changed } = diff(prev, next);
    return { ops, changed };
}

/**
 * @internal The diff, with what the scan found (the Publisher updates its index from it). Scanning is repeated,
 * without matching them by key, when containers without an id turned out to be in the other tree by reference.
 */
export function diff(prev: unknown, next: unknown): DiffInternal {
    if (prev === next) {
        return { ops: [], changed: [], scan: scanTrees({}, {}, new Set())[0] };
    }
    if (!pairable(prev, next)) {
        throw new Error("diffTrees: the roots must both be arrays, or objects with the same id");
    }
    const noPair = new Set<Container>();
    let scan: Scan;
    for (;;) {
        const [result, conflicts] = scanTrees(prev, next as Container, noPair);
        scan = result;
        if (!conflicts.length) break;
        for (const node of conflicts) noPair.add(node);
    }
    const changed: ObjectID[] = [];
    for (const [id, n] of scan.nextIds) {
        const p = scan.prevIds.get(id);
        if (p && (p !== n)) changed.push(id);
    }
    const ops = new Emitter(prev, next as Container, scan).run();
    return { ops, changed, scan };
}

/** @internal The parts of two trees a diff looked at */
export interface Scan extends IndexUpdate {
    /** id -> node, of the objects visited in each tree */
    prevIds: Map<ObjectID, Container>;
    nextIds: Map<ObjectID, Container>;
    /** next -> prev, for containers matched to each other (the same id, or the same key in matched objects) */
    pairs: Map<Container, Container>;
    prevVisited: Set<Container>;
    nextVisited: Set<Container>;
    /** containers that are in both trees (===) but at another place, not looked into */
    refMoved: Set<Container>;
}

/** @internal */
export interface DiffInternal extends DiffResult {
    scan: Scan;
}

/** objects with the same id (or both without one), or two arrays */
function pairable(a: unknown, b: unknown): a is Container {
    if (!isContainer(a) || !isContainer(b) || (Array.isArray(a) !== Array.isArray(b))) return false;
    return Array.isArray(a) || (nodeID(a) === nodeID(b));
}

/**
 * Find what differs between two trees, looking only at the parts that aren't shared.
 * Containers without an id are matched by their key, unless they are in noPair.
 * @returns the scan, and the containers without an id that were matched by key although they are in the other
 * tree by reference (elsewhere): the scan must be done again without matching those
 */
function scanTrees(prev: Container, next: Container, noPair: Set<Container>): [Scan, Container[]] {
    const scan: Scan = {
        prevIds: new Map(), nextIds: new Map(), pairs: new Map(),
        prevVisited: new Set(), nextVisited: new Set(), refMoved: new Set(),
    };
    // containers whose place in the other tree isn't known: not matched by key or id where they are
    const prevTops: Container[] = [];
    const nextTops: Container[] = [];
    const prevTopSet = new Set<Container>();
    const nextTopSet = new Set<Container>();
    const addTop = (node: unknown, tops: Container[], set: Set<Container>) => {
        if (isContainer(node) && !set.has(node)) {
            tops.push(node);
            set.add(node);
        }
    };
    const visit = (node: Container, ids: Map<ObjectID, Container>, visited: Set<Container>) => {
        visited.add(node);
        const id = nodeID(node);
        if (id !== undefined) ids.set(id, node);
    };
    const refMoved = (node: Container) => {
        scan.refMoved.add(node);
        const id = nodeID(node);
        if (id !== undefined) {
            scan.prevIds.set(id, node);
            scan.nextIds.set(id, node);
        }
    };
    const pair = (p: Container, n: Container) => {
        if ((p === n) || scan.pairs.has(n)) return;
        scan.pairs.set(n, p);
        visit(p, scan.prevIds, scan.prevVisited);
        visit(n, scan.nextIds, scan.nextVisited);
        if (Array.isArray(p)) {
            // the elements both arrays have at both ends, in the same place, are shared: only the middle differs
            const [start, end] = sharedEnds(p, n as unknown[]);
            const prevMiddle = p.slice(start, p.length - end);
            const nextArray = (n as unknown[]).slice(start, (n as unknown[]).length - end);
            const inPrev = new Set<unknown>(prevMiddle);
            const inNext = new Set<unknown>(nextArray);
            const prevById = new Map<ObjectID, Container>();
            for (const value of prevMiddle) {
                const id = nodeID(value);
                if (id !== undefined) prevById.set(id, value as Container);
            }
            const matched = new Set<Container>();
            for (const value of nextArray) {
                if (!isContainer(value) || inPrev.has(value)) continue;
                const id = nodeID(value);
                const other = (id !== undefined) ? prevById.get(id) : undefined;
                if (other && !inNext.has(other)) {
                    matched.add(other);
                    pair(other, value);
                } else {
                    addTop(value, nextTops, nextTopSet);
                }
            }
            for (const value of prevMiddle) {
                if (isContainer(value) && !inNext.has(value) && !matched.has(value)) addTop(value, prevTops, prevTopSet);
            }
        } else {
            const nextObject = n as Record<string, unknown>;
            for (const key of new Set([...dataKeys(p), ...dataKeys(nextObject)])) {
                const pv = child(p, key);
                const nv = child(nextObject, key);
                if (pv === nv) continue;
                if (pairable(pv, nv) && !noPair.has(pv) && !noPair.has(nv as Container)) {
                    pair(pv, nv as Container);
                } else {
                    addTop(pv, prevTops, prevTopSet);
                    addTop(nv, nextTops, nextTopSet);
                }
            }
        }
    };
    // look into a container that is only known in one tree, down to what the other tree has by reference
    const descend = (
        node: Container, ids: Map<ObjectID, Container>, visited: Set<Container>, otherTops: Set<Container>
    ) => {
        if (visited.has(node)) return;
        visit(node, ids, visited);
        for (const key of dataKeys(node)) {
            const value = (node as Record<string, unknown>)[key];
            if (!isContainer(value)) continue;
            if (otherTops.has(value) || scan.refMoved.has(value)) refMoved(value);
            else descend(value, ids, visited, otherTops);
        }
    };

    pair(prev, next);
    let prevDone = 0;
    let nextDone = 0;
    let progress = true;
    while (progress) {
        progress = false;
        while (prevDone < prevTops.length) {
            const node = prevTops[prevDone++];
            if (nextTopSet.has(node) || scan.refMoved.has(node)) refMoved(node);
            else descend(node, scan.prevIds, scan.prevVisited, nextTopSet);
        }
        while (nextDone < nextTops.length) {
            const node = nextTops[nextDone++];
            if (prevTopSet.has(node) || scan.refMoved.has(node)) refMoved(node);
            else descend(node, scan.nextIds, scan.nextVisited, prevTopSet);
        }
        // an object found in both trees, changed: match its content
        for (const [id, n] of scan.nextIds) {
            const p = scan.prevIds.get(id);
            if (p && (p !== n) && !scan.pairs.has(n) && pairable(p, n)) {
                pair(p, n);
                progress = true;
            }
        }
    }
    const conflicts: Container[] = [];
    for (const [n, p] of scan.pairs) {
        if ((nodeID(n) !== undefined) || (n === next)) continue;
        const nInPrev = scan.prevVisited.has(n) || prevTopSet.has(n) || scan.refMoved.has(n);
        const pInNext = scan.nextVisited.has(p) || nextTopSet.has(p) || scan.refMoved.has(p);
        if (nInPrev || pInNext) conflicts.push(n, p);
    }
    return [scan, conflicts];
}

// =====================================================================================================================
// 2. The Emitter: the ops, made by applying them to a working copy as it goes
// =====================================================================================================================

/** the key under which an object is parked while objects trade places (removed again within the same diff) */
const PARK_KEY = "minisync-park-";

/** A step of the diff that may have to wait until other steps made room */
interface Task {
    /** do the step, false if it can't be done yet. With force, an occupant in the way is parked */
    attempt(force: boolean): boolean;
}

/**
 * Builds the ops of a diff by applying them to a working copy of the changed parts of the previous tree,
 * so each op's pointers are those of the state the ops before it left.
 */
class Emitter implements Locator {
    readonly root: Container;
    private readonly next: Container;
    private readonly scan: Scan;
    private readonly ops: PatchOp[] = [];
    /** prev container -> its working copy */
    private readonly work = new Map<Container, Container>();
    private readonly workById = new Map<ObjectID, Container>();
    private readonly links = new Map<Container, Link|null>();
    /** next container -> the working node that becomes it */
    private readonly counterparts = new Map<Container, Container>();
    /** working nodes that are in the next tree: they must be moved, never removed */
    private readonly needed = new Set<Container>();
    private readonly placed = new Set<Container>();
    private readonly queue: Container[] = [];
    private queueDone = 0;
    private readonly transformed = new Map<Container, Container>();
    private readonly scheduled = new Set<Container>();
    private readonly deferred: Task[] = [];
    private readonly holes = new Map<Container, boolean>();
    private parkCount = 0;

    constructor(prev: Container, next: Container, scan: Scan) {
        this.next = next;
        this.scan = scan;
        for (const node of scan.prevVisited) {
            const copy: Container = Array.isArray(node) ? node.slice() : Object.assign(Object.create(null), node);
            this.work.set(node, copy);
        }
        for (const [node, copy] of this.work) {
            for (const key of dataKeys(node)) {
                const value = (node as Record<string, unknown>)[key];
                if (!isContainer(value)) continue;
                const working = this.work.get(value) ?? value;
                (copy as Record<string, unknown>)[key] = working;
                this.links.set(working, { parent: copy, key });
            }
        }
        for (const [id, node] of scan.prevIds) this.workById.set(id, this.work.get(node) ?? node);
        this.root = this.work.get(prev)!;
        this.links.set(this.root, null);
        for (const p of scan.pairs.values()) this.needed.add(this.work.get(p) ?? p);
        for (const [id] of scan.nextIds) {
            const node = this.workById.get(id);
            if (node) this.needed.add(node);
        }
        for (const node of scan.refMoved) this.needed.add(this.work.get(node) ?? node);
        // a node in both trees by reference that was looked into on both sides
        for (const node of scan.nextVisited) {
            const copy = this.work.get(node);
            if (copy) this.needed.add(copy);
        }
        this.needed.delete(this.root);
        this.placed.add(this.root);
    }

    linkOf(node: Container): Link|null|undefined {
        return this.links.get(node);
    }

    nodeOf(id: ObjectID): Container|undefined {
        return this.workById.get(id);
    }

    // --- running: a queue of next containers to transform, and tasks that wait until there is room ---

    run(): PatchOp[] {
        this.counterparts.set(this.next, this.root);
        this.queue.push(this.next);
        this.drain();
        while (this.deferred.length) {
            if (this.retry(false)) continue;
            if (!this.retry(true)) throw new Error("diffTrees: the trees can't be matched");
        }
        this.cleanUp();
        return this.ops;
    }

    /** try the waiting tasks once, true if one of them went ahead */
    private retry(force: boolean): boolean {
        for (let i = 0; i < this.deferred.length; i++) {
            if (this.deferred[i].attempt(force)) {
                this.deferred.splice(i, 1);
                this.drain();
                return true;
            }
        }
        return false;
    }

    private drain(): void {
        while (this.queueDone < this.queue.length) {
            const n = this.queue[this.queueDone++];
            const w = this.counterpart(n);
            if (!w || (w === n) || this.scheduled.has(n)) continue;
            this.scheduled.add(n);
            if (Array.isArray(n)) {
                this.task(() => this.arrayTask(n, w as unknown[]));
            } else {
                this.transformed.set(n, w);
                this.objectTask(n, w as Record<string, unknown>);
            }
        }
    }

    private task(attempt: (force: boolean) => boolean): void {
        if (!attempt(false)) this.deferred.push({ attempt });
    }

    // --- locating working nodes ---

    private tokensOf(node: Container): string[] {
        const tokens = tokensOfNode(this, node);
        if (!tokens) throw new Error("diffTrees: lost track of a node");
        return tokens;
    }

    private inTree(node: Container): boolean {
        return tokensOfNode(this, node) !== null;
    }

    /** is node inside ancestor (or ancestor itself) */
    private inside(node: Container, ancestor: Container): boolean {
        let current: Container|undefined = node;
        while (current) {
            if (current === ancestor) return true;
            current = this.links.get(current)?.parent;
        }
        return false;
    }

    /** the working node that becomes a next container, undefined if it is new */
    private counterpart(n: Container): Container|undefined {
        const known = this.counterparts.get(n);
        if (known) return known;
        const id = nodeID(n);
        let found = (id !== undefined) ? this.workById.get(id) : undefined;
        if (!found) {
            const p = this.scan.pairs.get(n);
            if (p) found = this.work.get(p) ?? p;
            // a node of the previous tree that is in the next one as it is (moved, or still in its place)
            else found = this.work.get(n) ?? (this.links.has(n) ? n : undefined);
        }
        // a working node is never taken out of the tree while the next tree needs it (it is parked instead),
        // so one that is linked into it is in it
        if (found && ((found === this.root) || this.links.has(found))) {
            this.counterparts.set(n, found);
            return found;
        }
        return undefined;
    }

    /** is there a needed node inside an occupant (but not inside exclude) that hasn't been put in its place */
    private blocks(occupant: unknown, exclude?: Container): boolean {
        if (!isContainer(occupant)) return false;
        for (const node of this.needed) {
            if (this.placed.has(node) || !this.inside(node, occupant)) continue;
            if (exclude && this.inside(node, exclude)) continue;
            return true;
        }
        return false;
    }

    // --- working tree edits, each emitting its op ---

    private emit(op: PatchOp): void {
        this.ops.push(op);
    }

    private detach(node: Container): void {
        const link = this.links.get(node);
        if (!link) return;
        if (Array.isArray(link.parent)) link.parent.splice(link.parent.indexOf(node), 1);
        else delete link.parent[link.key];
    }

    private setKey(w: Record<string, unknown>, key: string, value: unknown): void {
        w[key] = value;
        if (isContainer(value)) this.links.set(value, { parent: w, key });
    }

    /**
     * RFC 6902 forbids a move whose from is a proper prefix of its path. That happens when the target is in the
     * element right after the moved node in an array (it takes the node's index once the node is removed),
     * so that element is moved in front of the node first. The order of the other elements stays as it is.
     */
    private clearPrefix(node: Container, target: Container): void {
        const link = this.links.get(node);
        if (!link || !Array.isArray(link.parent)) return;
        const array = link.parent;
        const index = array.indexOf(node);
        const after = array[index + 1];
        if (!isContainer(after) || !this.inside(target, after)) return;
        const base = this.tokensOf(array);
        this.emit({ op: "move", from: formatPointer([...base, String(index + 1)]),
            path: formatPointer([...base, String(index)]) });
        array.splice(index + 1, 1);
        array.splice(index, 0, after);
    }

    private moveToKey(node: Container, w: Record<string, unknown>, key: string): void {
        this.clearPrefix(node, w);
        const from = this.tokensOf(node);
        this.detach(node);
        this.emit({ op: "move", from: formatPointer(from), path: formatPointer([...this.tokensOf(w), key]) });
        this.setKey(w, key, node);
    }

    /** move what is at a key out of the way, to a key the next tree doesn't have */
    private park(w: Record<string, unknown>, key: string, n: Record<string, unknown>): void {
        let parking: string;
        do parking = PARK_KEY + this.parkCount++; while (Object.hasOwn(w, parking) || Object.hasOwn(n, parking));
        const occupant = w[key];
        const base = this.tokensOf(w);
        this.emit({ op: "move", from: formatPointer([...base, key]), path: formatPointer([...base, parking]) });
        delete w[key];
        this.setKey(w, parking, occupant);
    }

    // --- new values ---

    /** does a new next value hold nodes of the working tree (which must be moved into it) */
    private hasHoles(n: Container): boolean {
        let result = this.holes.get(n);
        if (result === undefined) {
            result = dataKeys(n).some((key) => {
                const value = (n as Record<string, unknown>)[key];
                return isContainer(value) && ((this.counterpart(value) !== undefined) || this.hasHoles(value));
            });
            this.holes.set(n, result);
        }
        return result;
    }

    /**
     * The working node for a new next container: the next node itself when it holds nothing of the working tree,
     * otherwise a copy without those parts, which are moved in later
     */
    private skeleton(n: Container): Container {
        if (!this.hasHoles(n)) {
            this.counterparts.set(n, n);
            return n;
        }
        let result: Container;
        if (Array.isArray(n)) {
            result = [];
            for (const value of n) {
                if (isContainer(value)) {
                    if (this.counterpart(value)) continue;
                    const part = this.skeleton(value);
                    result.push(part);
                    this.links.set(part, { parent: result, key: "" });
                } else {
                    result.push(value);
                }
            }
        } else {
            const object: Record<string, unknown> = Object.create(null);
            for (const key of Object.keys(n)) {
                const value = n[key];
                if ((key === "_s") || !isContainer(value)) {
                    object[key] = value;
                } else if (!this.counterpart(value)) {
                    this.setKey(object, key, this.skeleton(value));
                }
            }
            result = object;
        }
        this.counterparts.set(n, result);
        this.queue.push(n);
        return result;
    }

    /** a plain copy of a skeleton, for the value of an op (frozen next nodes inside it are shared) */
    private snapshot(value: unknown): unknown {
        if (!isContainer(value) || Object.isFrozen(value)) return value;
        if (Array.isArray(value)) return value.map((item) => this.snapshot(item));
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(value)) result[key] = this.snapshot(value[key]);
        return result;
    }

    // --- making a working container like its next container: objects key by key, arrays by a keyed diff ---

    private objectTask(n: Record<string, unknown>, w: Record<string, unknown>): void {
        for (const key of dataKeys(n)) {
            const nv = n[key];
            if (!isContainer(nv)) {
                if (Object.hasOwn(w, key) && (w[key] === nv)) continue;
                this.task((force) => {
                    if (this.blocks(w[key])) {
                        if (!force) return false;
                        this.park(w, key, n);
                    }
                    const op = Object.hasOwn(w, key) ? "replace" : "add";
                    this.emit({ op, path: formatPointer([...this.tokensOf(w), key]), value: nv });
                    this.setKey(w, key, nv);
                    return true;
                });
                continue;
            }
            const c = this.counterpart(nv);
            if (c) {
                this.queue.push(nv);
                if (w[key] === c) {
                    this.placed.add(c);
                    continue;
                }
                this.task((force) => {
                    if (this.inside(w, c)) return false;
                    if (this.blocks(w[key], c)) {
                        if (!force) return false;
                        this.park(w, key, n);
                    }
                    this.moveToKey(c, w, key);
                    this.placed.add(c);
                    return true;
                });
            } else {
                this.task((force) => {
                    if (this.blocks(w[key])) {
                        if (!force) return false;
                        this.park(w, key, n);
                    }
                    const op = Object.hasOwn(w, key) ? "replace" : "add";
                    const value = this.skeleton(nv);
                    this.emit({ op, path: formatPointer([...this.tokensOf(w), key]), value: this.snapshot(value) });
                    this.setKey(w, key, value);
                    return true;
                });
            }
        }
    }

    private arrayTask(n: unknown[], w: unknown[]): boolean {
        // the elements at both ends that are already the next ones (the same node, or an equal primitive) stay:
        // only the middle is matched
        const [start, end] = sharedEnds(w, n);
        const nextEnd = n.length - end;
        const workEnd = w.length - end;

        // what each next element of the middle is in the working tree
        const counterparts: Array<Container|undefined> = [];
        for (let i = start; i < nextEnd; i++) {
            const value = n[i];
            counterparts[i] = isContainer(value) ? this.counterpart(value) : undefined;
        }
        for (let i = start; i < nextEnd; i++) {
            const c = counterparts[i];
            if (c && this.inside(w, c)) return false;
        }
        this.transformed.set(n, w);

        // match next elements to working elements of the middle: by node, primitives by value in order
        const positions = new Map<unknown, number>();
        const primitives = new Map<string, number[]>();
        for (let j = start; j < workEnd; j++) {
            const value = w[j];
            if (isContainer(value)) {
                positions.set(value, j);
            } else {
                const key = primitiveKey(value);
                let list = primitives.get(key);
                if (!list) primitives.set(key, list = []);
                list.push(j);
            }
        }
        const match: Array<number|undefined> = new Array(n.length);
        for (let i = start; i < nextEnd; i++) {
            const value = n[i];
            if (isContainer(value)) {
                const c = counterparts[i];
                match[i] = c ? positions.get(c) : undefined;
            } else {
                match[i] = primitives.get(primitiveKey(value))?.shift();
            }
        }
        const kept = longestIncreasing(match);

        // tags[j]: the next index the working element at j becomes, -1 for one that goes away or elsewhere
        const tags: number[] = new Array<number>(w.length).fill(-1);
        for (let j = 0; j < start; j++) tags[j] = j;
        for (let k = 0; k < end; k++) tags[workEnd + k] = nextEnd + k;
        match.forEach((j, i) => {
            if (j !== undefined) tags[j] = i;
        });
        let cursor = start;
        for (let i = start; i < nextEnd; i++) {
            const value = n[i];
            if (kept.has(i)) {
                while (tags[cursor] !== i) cursor++;
                cursor++;
            } else if (match[i] !== undefined) {
                const at = tags.indexOf(i);
                const item = w[at];
                w.splice(at, 1);
                tags.splice(at, 1);
                if (at < cursor) cursor--;
                if (at !== cursor) {
                    const base = this.tokensOf(w);
                    this.emit({ op: "move", from: formatPointer([...base, String(at)]),
                        path: formatPointer([...base, String(cursor)]) });
                }
                w.splice(cursor, 0, item);
                tags.splice(cursor, 0, i);
                cursor++;
            } else if (counterparts[i]) {
                const c = counterparts[i]!;
                this.clearPrefix(c, w);
                const from = this.tokensOf(c);
                this.detach(c);
                this.emit({ op: "move", from: formatPointer(from),
                    path: formatPointer([...this.tokensOf(w), String(cursor)]) });
                w.splice(cursor, 0, c);
                tags.splice(cursor, 0, i);
                this.links.set(c, { parent: w, key: "" });
                cursor++;
            } else {
                const item = isContainer(value) ? this.skeleton(value) : value;
                this.emit({ op: "add", path: formatPointer([...this.tokensOf(w), String(cursor)]),
                    value: this.snapshot(item) });
                w.splice(cursor, 0, item);
                tags.splice(cursor, 0, i);
                if (isContainer(item)) this.links.set(item, { parent: w, key: "" });
                cursor++;
            }
            if (isContainer(value)) {
                const c = this.counterparts.get(value);
                if (c) this.placed.add(c);
                this.queue.push(value);
            }
        }
        return true;
    }

    // --- the end: removing what is left over ---

    /** remove what the next tree doesn't have, now that everything it has is in place */
    private cleanUp(): void {
        for (const [n, w] of this.transformed) {
            if (!this.inTree(w)) continue;
            if (Array.isArray(w)) {
                const nextArray = n as unknown[];
                let i = 0;
                let j = 0;
                while (j < w.length) {
                    const value = w[j];
                    const wanted = nextArray[i];
                    const same = (i < nextArray.length)
                        && ((value === wanted) || (isContainer(wanted) && (this.counterparts.get(wanted) === value)));
                    if (same) {
                        i++;
                        j++;
                    } else {
                        this.emit({ op: "remove", path: formatPointer([...this.tokensOf(w), String(j)]) });
                        w.splice(j, 1);
                    }
                }
            } else {
                const object = w;
                for (const key of dataKeys(object)) {
                    if (!Object.hasOwn(n, key)) {
                        this.emit({ op: "remove", path: formatPointer([...this.tokensOf(object), key]) });
                        delete object[key];
                    }
                }
            }
        }
    }
}

// --- helpers of the array diff ---

/** how many elements two arrays have in common at the start and at the end (the same node or primitive) */
function sharedEnds(a: readonly unknown[], b: readonly unknown[]): [number, number] {
    const most = Math.min(a.length, b.length);
    let start = 0;
    while ((start < most) && (a[start] === b[start])) start++;
    let end = 0;
    while ((end < most - start) && (a[a.length - 1 - end] === b[b.length - 1 - end])) end++;
    return [start, end];
}

function primitiveKey(value: unknown): string {
    return `${typeof value}:${String(value)}`;
}

/** the indices (into match) of a longest strictly increasing subsequence of the defined values */
function longestIncreasing(match: Array<number|undefined>): Set<number> {
    const tails: number[] = [];
    const previous: number[] = new Array(match.length).fill(-1);
    for (let i = 0; i < match.length; i++) {
        const value = match[i];
        if (value === undefined) continue;
        let low = 0;
        let high = tails.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (match[tails[mid]]! < value) low = mid + 1;
            else high = mid;
        }
        if (low > 0) previous[i] = tails[low - 1];
        tails[low] = i;
    }
    const result = new Set<number>();
    for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = previous[i]) result.add(i);
    return result;
}
