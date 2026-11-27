/**
 * Published trees: a document as plain JSON, frozen, structurally shared between versions (an unchanged subtree is
 * the same node in both), with every object carrying its id as `_s: {id}` (arrays carry none). The Document and the
 * Mirror both keep one, and everything in src/json works on them.
 *
 * This file holds what that means (an object's id, the keys that hold data) and how to find a node in such a tree:
 * the TreeIndex, and the Locator interface that the engine and the diff implement for their working trees.
 */
import type { ObjectID } from "../types.ts";
import { child, type Container, isContainer, isObject } from "./helpers.ts";
import { formatPointer } from "./pointer.ts";

// =====================================================================================================================
// 1. The conventions: ids and data keys
// =====================================================================================================================

/** The id of an object in a published tree (its `_s.id`), undefined for anything else */
export function nodeID(value: unknown): ObjectID|undefined {
    if (!isObject(value)) return undefined;
    const state = value._s;
    const id = isObject(state) ? state.id : undefined;
    return (typeof id === "string") ? id : undefined;
}

/** The keys of a container that hold data (all but `_s`) */
export function dataKeys(node: Container): string[] {
    return Array.isArray(node) ? Object.keys(node) : Object.keys(node).filter((key) => key !== "_s");
}

// =====================================================================================================================
// 2. Locating nodes: TreeIndex
// =====================================================================================================================


/** @internal Where a container is: its parent, and its key there (for an object parent; arrays look up the position) */
export interface Link {
    parent: Container;
    key: string;
}

/** @internal What locating a node needs: the root, the link of each node, and the node of each id */
export interface Locator {
    readonly root: unknown;
    linkOf(node: Container): Link|null|undefined;
    nodeOf(id: ObjectID): Container|undefined;
}

/**
 * @internal The pointer tokens of a node in the tree of a locator, null if it isn't in it.
 * A link that no longer holds (the parent doesn't have the node there) means the node was removed.
 */
export function tokensOfNode(locator: Locator, node: Container): string[]|null {
    const tokens: string[] = [];
    let current = node;
    while (current !== locator.root) {
        const link = locator.linkOf(current);
        if (!link) return null;
        if (Array.isArray(link.parent)) {
            const index = link.parent.indexOf(current);
            if (index < 0) return null;
            tokens.push(String(index));
        } else {
            if (child(link.parent, link.key) !== current) return null;
            tokens.push(link.key);
        }
        current = link.parent;
    }
    return tokens.reverse();
}

/** id -> object, and the place of every object and array, of a published tree */
export class TreeIndex {
    root: unknown;
    /** @internal */
    readonly byId = new Map<ObjectID, Container>();
    /** @internal */
    readonly links = new WeakMap<Container, Link|null>();

    private constructor(root: unknown) {
        this.root = root;
    }

    /** Index a whole tree */
    static of(root: unknown): TreeIndex {
        const index = new TreeIndex(root);
        if (isContainer(root)) {
            index.links.set(root, null);
            index.addSubtree(root);
        }
        return index;
    }

    private addSubtree(node: Container): void {
        const id = nodeID(node);
        if (id !== undefined) this.byId.set(id, node);
        for (const key of dataKeys(node)) {
            const value = (node as Record<string, unknown>)[key];
            if (isContainer(value)) {
                this.links.set(value, { parent: node, key });
                this.addSubtree(value);
            }
        }
    }

    /** @internal */
    linkOf(node: Container): Link|null|undefined {
        return this.links.get(node);
    }

    /** @internal */
    nodeOf(id: ObjectID): Container|undefined {
        return this.byId.get(id);
    }

    /** The current pointer of an object, null if it isn't in the tree */
    pathOf(id: ObjectID): string|null {
        const tokens = this.tokensOf(id);
        return tokens && formatPointer(tokens);
    }

    /** @internal the pointer tokens of an object, null if it isn't in the tree */
    tokensOf(id: ObjectID): string[]|null {
        const node = this.byId.get(id);
        return node ? tokensOfNode(this, node) : null;
    }

    /**
     * @internal Follow a diff from the indexed tree to the next one: the containers of the next tree that the diff
     * visited get their children linked, and the ids that left are dropped
     */
    update(next: unknown, scan: IndexUpdate): void {
        // an object the diff only saw in the tree it started from can still be in the next tree: inside a container
        // that moved by reference, which the diff looked into where it was before it found it again
        const inMoved = new Map<Container, boolean>();
        const isInMoved = (node: Container): boolean => {
            const walked: Container[] = [];
            let current = node;
            let result: boolean|undefined;
            while (result === undefined) {
                if (scan.refMoved.has(current)) {
                    result = true;
                } else if (inMoved.has(current)) {
                    result = inMoved.get(current)!;
                } else {
                    walked.push(current);
                    const link = this.links.get(current);
                    if (link) current = link.parent; else result = false;
                }
            }
            for (const n of walked) inMoved.set(n, result);
            return result;
        };
        for (const [id, node] of scan.prevIds) {
            if (!scan.nextIds.has(id) && (this.byId.get(id) === node) && !isInMoved(node)) this.byId.delete(id);
        }
        for (const node of scan.nextVisited) {
            const id = nodeID(node);
            if (id !== undefined) this.byId.set(id, node);
            for (const key of dataKeys(node)) {
                const value = (node as Record<string, unknown>)[key];
                if (isContainer(value)) this.links.set(value, { parent: node, key });
            }
        }
        for (const node of scan.refMoved) {
            const id = nodeID(node);
            if (id !== undefined) this.byId.set(id, node);
        }
        this.root = next;
        if (isContainer(next)) this.links.set(next, null);
    }
}

/**
 * @internal What a diff tells the index of the tree it started from, so the index can follow it to the next tree
 */
export interface IndexUpdate {
    /** id -> node, of the objects the diff visited in each tree */
    prevIds: ReadonlyMap<ObjectID, Container>;
    nextIds: ReadonlyMap<ObjectID, Container>;
    /** the containers of the next tree the diff visited: their children are linked again */
    nextVisited: Iterable<Container>;
    /** containers in both trees (===) at another place, not looked into */
    refMoved: ReadonlySet<Container>;
}
