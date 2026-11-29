import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffTrees } from "../../src/json/diff.ts";
import { PatchError, type PatchOp } from "../../src/json/patch.ts";
import { formatPointer, isPrefix, parsePointer } from "../../src/json/pointer.ts";
import { applyToTree as apply, deepFreeze, row } from "../support/test-utils.ts";

describe("diffTrees", () => {

    it("gives no ops for the same tree", () => {
        const tree = deepFreeze({ _s: { id: "root" }, a: [1] });
        assert.deepEqual(diffTrees(tree, tree), { ops: [], changed: [] });
    });

    it("gives one move for an object moved between arrays, and lists both parents", () => {
        const prev = deepFreeze({ _s: { id: "root" },
            s1: { _s: { id: "s1" }, rows: [row("a", "A"), row("b", "B")] },
            s2: { _s: { id: "s2" }, rows: [] as unknown[] } });
        const next = apply(prev, [{ op: "move", from: "/s1/rows/0", path: "/s2/rows/0" }]);
        const { ops, changed } = diffTrees(prev, next);
        assert.deepEqual(ops, [{ op: "move", from: "/s1/rows/0", path: "/s2/rows/0" }]);
        assert.deepEqual(changed.sort(), ["root", "s1", "s2"]);
    });

    it("keeps identity when keys swap their objects", () => {
        const prev = deepFreeze({ _s: { id: "root" }, a: row("x", "X"), b: row("y", "Y") });
        const next = deepFreeze({ _s: { id: "root" }, a: prev.b, b: prev.a });
        const { ops } = diffTrees(prev, next);
        assert.deepEqual(apply(prev, ops), next);
        assert.ok(ops.every((op) => op.op === "move"), JSON.stringify(ops));
    });

    it("keeps identity when nesting is inverted", () => {
        const prev = deepFreeze({ _s: { id: "root" }, a: { _s: { id: "x" }, b: { _s: { id: "y" }, t: 1 } } });
        const next = deepFreeze({ _s: { id: "root" }, a: { _s: { id: "y" }, t: 1, c: { _s: { id: "x" } } } });
        const { ops } = diffTrees(prev, next);
        assert.deepEqual(apply(prev, ops), next);
        assert.ok(ops.every((op) => op.op === "move"), JSON.stringify(ops));
    });

    it("moves an object out of a removed wrapper into a new one", () => {
        const prev = deepFreeze({ _s: { id: "root" }, old: { _s: { id: "w1" }, list: [row("a", "A")] } });
        const next = deepFreeze({ _s: { id: "root" }, fresh: { _s: { id: "w2" }, list: [prev.old.list[0]] } });
        const { ops } = diffTrees(prev, next);
        assert.deepEqual(apply(prev, ops), next);
        assert.equal(ops.filter((op) => op.op === "move").length, 1, JSON.stringify(ops));
        assert.ok(!JSON.stringify(ops).includes('"A"'), "the moved row isn't sent again");
    });

    it("reorders an array with moves only", () => {
        const prev = deepFreeze({ _s: { id: "root" }, rows: ["a", "b", "c", "d"].map((id) => row(id, id)) });
        const next = deepFreeze({ _s: { id: "root" }, rows: [...prev.rows].reverse() });
        const { ops } = diffTrees(prev, next);
        assert.deepEqual(apply(prev, ops), next);
        assert.equal(ops.length, 3);
        assert.ok(ops.every((op) => op.op === "move"));
    });

    it("lists a deep edit's row and all its ancestors, and never an array", () => {
        const prev = deepFreeze({ _s: { id: "root" },
            sections: [{ _s: { id: "s1" }, rows: [row("a", "A", { meta: { n: 1 } }), row("b", "B")] }] });
        const next = apply(prev, [{ op: "replace", path: "/sections/0/rows/0/meta/n", value: 2 }]);
        const { ops, changed } = diffTrees(prev, next);
        assert.deepEqual(ops, [{ op: "replace", path: "/sections/0/rows/0/meta/n", value: 2 }]);
        assert.deepEqual(changed.sort(), ["a", "root", "s1"]);
    });

    it("doesn't list an added or removed object, only its parent", () => {
        const prev = deepFreeze({ _s: { id: "root" }, s: { _s: { id: "s" }, rows: [row("a", "A")] } });
        const next = apply(prev, [
            { op: "remove", path: "/s/rows/0" },
            { op: "add", path: "/s/rows/0", value: row("b", "B") },
        ]);
        assert.deepEqual(diffTrees(prev, next).changed.sort(), ["root", "s"]);
    });

    describe("on random trees", () => {
        for (let seed = 1; seed <= 400; seed++) {
            it(`seed ${seed}`, () => checkDiff(seed));
        }
    });
});

// --- random trees for diffTrees ---

function prng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

interface Located { node: object; tokens: string[] }

/** every object and array in a tree (not _s), with its pointer */
function containers(tree: unknown, tokens: string[] = [], out: Located[] = []): Located[] {
    if (tree && (typeof tree === "object")) {
        out.push({ node: tree, tokens });
        for (const [key, value] of Object.entries(tree)) {
            if (key !== "_s") containers(value, [...tokens, key], out);
        }
    }
    return out;
}

function idOf(node: unknown): string|undefined {
    return (node && (typeof node === "object") && !Array.isArray(node))
        ? (node as { _s?: { id?: string } })._s?.id : undefined;
}

/** id -> node of every object with an id */
function idsIn(tree: unknown): Map<string, object> {
    const result = new Map<string, object>();
    for (const { node } of containers(tree)) {
        const id = idOf(node);
        if (id) result.set(id, node);
    }
    return result;
}

/** id -> ids of all its ancestors */
function ancestorsIn(tree: unknown): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    const walk = (node: unknown, above: string[]) => {
        if (!node || (typeof node !== "object")) return;
        const id = idOf(node);
        if (id) result.set(id, new Set(above));
        const below = id ? [...above, id] : above;
        for (const [key, value] of Object.entries(node)) if (key !== "_s") walk(value, below);
    };
    walk(tree, []);
    return result;
}

function randomTree(rnd: () => number, newId: () => string): unknown {
    const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)];
    const primitive = () => pick([0, 1, 2, "x", "y", true, null]);
    const value = (depth: number): unknown => {
        const r = rnd();
        if ((depth > 3) || (r < 0.3)) return primitive();
        if (r < 0.65) return object(depth, true);
        if (r < 0.72) return object(depth, false);
        return Array.from({ length: Math.floor(rnd() * 5) }, () => value(depth + 1));
    };
    const object = (depth: number, withId: boolean) => {
        const result: Record<string, unknown> = withId ? { _s: { id: newId() } } : {};
        for (const key of ["a", "b", "c", "d"]) if (rnd() < 0.5) result[key] = value(depth + 1);
        return result;
    };
    return deepFreeze({ ...object(0, false), _s: { id: "root" }, list: [object(1, true), object(1, true)] });
}

/** a random edit of the tree, as an op that may not apply */
function randomOp(rnd: () => number, tree: unknown, newId: () => string): PatchOp {
    const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)];
    const all = containers(tree);
    const objects = all.filter(({ node }) => !Array.isArray(node));
    const arrays = all.filter(({ node }) => Array.isArray(node));
    const movable = all.filter(({ tokens }) => tokens.length > 0);
    const at = (target: Located, forAdd: boolean): string => {
        if (Array.isArray(target.node)) {
            const length = target.node.length + (forAdd ? 1 : 0);
            return formatPointer([...target.tokens, String(Math.floor(rnd() * Math.max(length, 1)))]);
        }
        return formatPointer([...target.tokens, pick(["a", "b", "c", "d", "e"])]);
    };
    const target = () => ((arrays.length && (rnd() < 0.6)) ? pick(arrays) : pick(objects));
    const r = rnd();
    if (r < 0.15) return { op: "add", path: at(pick(objects), true), value: pick([0, 3, "z", false]) };
    if (r < 0.3) return { op: "remove", path: at(target(), false) };
    if (r < 0.45) {
        const value = rnd() < 0.7
            ? { _s: { id: newId() }, n: 1, kids: rnd() < 0.5 ? [{ _s: { id: newId() } }] : [] }
            : pick([[1, 2], { plain: true }]);
        return { op: "add", path: at(target(), true), value };
    }
    if (!movable.length) return { op: "test", path: "", value: tree };
    return { op: "move", from: formatPointer(pick(movable).tokens), path: at(target(), true) };
}

function checkDiff(seed: number): void {
    const rnd = prng(seed);
    let counter = 0;
    const newId = () => `o${counter++}`;
    const prev = randomTree(rnd, newId);
    const prevAncestors = ancestorsIn(prev);
    // an inversion (an object moved below one that was below it) is checked by its own spec
    const inverted = (tree: unknown) => [...ancestorsIn(tree)].some(([id, above]) =>
        [...above].some((a) => prevAncestors.get(a)?.has(id)));

    let next = prev;
    const edits = 1 + Math.floor(rnd() * 8);
    for (let i = 0; i < edits; i++) {
        try {
            const candidate = apply(next, [randomOp(rnd, next, newId)]);
            if (!inverted(candidate)) next = candidate;
        } catch (e) {
            if (!(e instanceof PatchError)) throw e;
        }
    }

    const { ops, changed } = diffTrees(prev, next);
    assert.deepEqual(apply(prev, ops), next, `ops: ${JSON.stringify(ops)}`);

    const prevIds = idsIn(prev);
    const nextIds = idsIn(next);
    const both = new Set([...nextIds.keys()].filter((id) => prevIds.has(id)));
    // an object in both trees is never removed and re-added, and moves once at most. Twice only when objects
    // trade places between keys (which needs a parking key), or when an element made way for a move into the
    // element after it (RFC 6902 forbids a from that is a prefix of the path: an element moves up by one first)
    const madeWay = (op: PatchOp) => {
        if ((op.op !== "move") || !op.from) return false;
        const [from, path] = [parsePointer(op.from), parsePointer(op.path)];
        return (from.length === path.length) && isPrefix(from.slice(0, -1), path)
            && (Number(from[from.length - 1]) === Number(path[path.length - 1]) + 1);
    };
    const parked = ops.some((op) => op.path.includes("minisync-park") || madeWay(op));
    const moves = new Map<string, number>();
    let state = prev;
    for (const op of ops) {
        const tokens = parsePointer(op.op === "move" ? op.from! : op.path);
        let value: unknown = state;
        for (const token of tokens) value = (value as Record<string, unknown>)?.[token];
        if (op.op === "move") {
            const id = idOf(value);
            if (id) moves.set(id, (moves.get(id) ?? 0) + 1);
        } else {
            const touched = [...idsIn(op.op === "remove" || op.op === "replace" ? value : undefined).keys(),
                ...idsIn(op.value).keys()];
            for (const id of touched) assert.ok(!both.has(id), `${id} removed or added by ${JSON.stringify(op)}`);
        }
        state = apply(state, [op]);
    }
    for (const [id, count] of moves) {
        assert.ok(count <= (parked ? 2 : 1), `${id} moved ${count} times: ${JSON.stringify(ops)}`);
    }

    const expected = [...both].filter((id) => prevIds.get(id) !== nextIds.get(id)).sort();
    assert.deepEqual([...changed].sort(), expected);
}
