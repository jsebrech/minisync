import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { annotate, applyOps, PatchError, resolve, type PatchOp } from "../../src/json/patch.ts";
import { TreeIndex } from "../../src/json/tree.ts";
import { applyToTree as apply, deepFreeze, row } from "../support/test-utils.ts";

/** the PatchError a batch throws */
function errorOf(tree: unknown, ops: unknown[]): PatchError {
    try {
        apply(tree, ops as PatchOp[]);
    } catch (e) {
        assert.ok(e instanceof PatchError, `not a PatchError: ${String(e)}`);
        return e;
    }
    assert.fail("the batch didn't throw");
}

describe("patch", () => {

    describe("applyOps: RFC 6902 appendix A", () => {

        const cases: Array<[string, unknown, PatchOp[], unknown]> = [
            ["A.1 add an object member", { foo: "bar" }, [{ op: "add", path: "/baz", value: "qux" }],
                { baz: "qux", foo: "bar" }],
            ["A.2 add an array element", { foo: ["bar", "baz"] }, [{ op: "add", path: "/foo/1", value: "qux" }],
                { foo: ["bar", "qux", "baz"] }],
            ["A.3 remove an object member", { baz: "qux", foo: "bar" }, [{ op: "remove", path: "/baz" }],
                { foo: "bar" }],
            ["A.4 remove an array element", { foo: ["bar", "qux", "baz"] }, [{ op: "remove", path: "/foo/1" }],
                { foo: ["bar", "baz"] }],
            ["A.5 replace a value", { baz: "qux", foo: "bar" }, [{ op: "replace", path: "/baz", value: "boo" }],
                { baz: "boo", foo: "bar" }],
            ["A.6 move a value", { foo: { bar: "baz", waldo: "fred" }, qux: { corge: "grault" } },
                [{ op: "move", from: "/foo/waldo", path: "/qux/thud" }],
                { foo: { bar: "baz" }, qux: { corge: "grault", thud: "fred" } }],
            ["A.7 move an array element", { foo: ["all", "grass", "cows", "eat"] },
                [{ op: "move", from: "/foo/1", path: "/foo/3" }], { foo: ["all", "cows", "eat", "grass"] }],
            ["A.8 test success", { baz: "qux", foo: ["a", 2, "c"] },
                [{ op: "test", path: "/baz", value: "qux" }, { op: "test", path: "/foo/1", value: 2 }],
                { baz: "qux", foo: ["a", 2, "c"] }],
            ["A.10 add a nested member object", { foo: "bar" },
                [{ op: "add", path: "/child", value: { grandchild: {} } }], { foo: "bar", child: { grandchild: {} } }],
            ["A.11 ignore unrecognized elements", { foo: "bar" },
                [{ op: "add", path: "/baz", value: "qux", xyz: 123 } as PatchOp], { foo: "bar", baz: "qux" }],
            ["A.14 ~ escape ordering", { "/": 9, "~1": 10 }, [{ op: "test", path: "/~01", value: 10 }],
                { "/": 9, "~1": 10 }],
            ["A.16 add an array value", { foo: ["bar"] }, [{ op: "add", path: "/foo/-", value: ["abc", "def"] }],
                { foo: ["bar", ["abc", "def"]] }],
            ["copy", { a: { b: [1] } }, [{ op: "copy", from: "/a", path: "/c" }], { a: { b: [1] }, c: { b: [1] } }],
            ["sequential application", { list: [] },
                [{ op: "add", path: "/list/-", value: 1 }, { op: "add", path: "/list/0", value: 0 },
                    { op: "move", from: "/list/1", path: "/n" }], { list: [0], n: 1 }],
        ];
        for (const [name, tree, ops, expected] of cases) {
            it(name, () => assert.deepEqual(apply(deepFreeze(tree), ops), expected));
        }

        it("A.9 test error", () => {
            assert.equal(errorOf({ baz: "qux" }, [{ op: "test", path: "/baz", value: "bar" }]).reason, "test");
        });

        it("A.12 add to a nonexistent target", () => {
            assert.equal(errorOf({ foo: "bar" }, [{ op: "add", path: "/baz/bat", value: "qux" }]).reason, "missing");
        });

        it("A.15 comparing strings and numbers", () => {
            const e = errorOf({ "/": 9, "~1": 10 }, [{ op: "test", path: "/~01", value: "10" }]);
            assert.equal(e.reason, "test");
        });

        it("test compares deeply, regardless of key order", () => {
            assert.doesNotThrow(() => apply({ a: { x: [1, { y: 2 }], z: null } },
                [{ op: "test", path: "/a", value: { z: null, x: [1, { y: 2 }] } }]));
            assert.equal(errorOf({ a: [1, 2] }, [{ op: "test", path: "/a", value: [1, 2, 3] }]).reason, "test");
        });
    });

    describe("applyOps: errors", () => {

        const tree = deepFreeze({ _s: { id: "root" }, list: [1, 2], obj: { a: 1, _s: { id: "o" } } });
        const ok: PatchOp = { op: "add", path: "/x", value: 1 };
        const cases: Array<[string, unknown, string]> = [
            ["an unknown op", { op: "frob", path: "/x" }, "invalid"],
            ["a path that isn't a pointer", { op: "add", path: "x", value: 1 }, "invalid"],
            ["a missing value", { op: "add", path: "/x" }, "invalid"],
            ["a missing from", { op: "move", path: "/x" }, "invalid"],
            ["a value that isn't JSON", { op: "add", path: "/x", value: () => 1 }, "invalid"],
            ["moving into its own child", { op: "move", from: "/obj", path: "/obj/b" }, "invalid"],
            ["an ids key that isn't a prefix", { op: "remove", path: "/list/0", ids: { "/obj": "o" } }, "invalid"],
            ["removing a missing key", { op: "remove", path: "/nope" }, "missing"],
            ["replacing a missing key", { op: "replace", path: "/nope", value: 1 }, "missing"],
            ["an index out of range", { op: "add", path: "/list/3", value: 1 }, "missing"],
            ["removing past the end", { op: "remove", path: "/list/2" }, "missing"],
            ["removing -", { op: "remove", path: "/list/-" }, "missing"],
            ["a missing parent", { op: "add", path: "/nope/x", value: 1 }, "missing"],
            ["an id that isn't there", { op: "remove", path: "/obj/a", ids: { "/obj": "gone" } }, "missing"],
            ["a test of a missing value", { op: "test", path: "/nope", value: 1 }, "missing"],
            ["a write under _s", { op: "replace", path: "/obj/_s/id", value: "x" }, "forbidden"],
            ["removing _s", { op: "remove", path: "/obj/_s" }, "forbidden"],
            ["moving _s", { op: "move", from: "/obj/_s", path: "/x" }, "forbidden"],
            ["a __proto__ key", { op: "add", path: "/__proto__", value: { polluted: true } }, "forbidden"],
            ["a __proto__ key in a value", { op: "add", path: "/x", value: JSON.parse('{"__proto__": {}}') },
                "forbidden"],
            ["a named property on an array", { op: "add", path: "/list/foo", value: 1 }, "forbidden"],
            ["writing the root", { op: "replace", path: "", value: {} }, "forbidden"],
        ];
        for (const [name, op, reason] of cases) {
            it(`${name} is ${reason}, at its op index`, () => {
                const e = errorOf(tree, [ok, op]);
                assert.equal(e.reason, reason, e.message);
                assert.equal(e.opIndex, 1);
            });
        }

        it("a failed test fails the whole batch, at its op index", () => {
            const e = errorOf(tree, [ok, ok, { op: "test", path: "/list/0", value: 2 }]);
            assert.equal(e.reason, "test");
            assert.equal(e.opIndex, 2);
        });

        it("PatchError survives a JSON round trip", () => {
            const e = errorOf(tree, [ok, { op: "remove", path: "/nope" }]);
            const back = PatchError.fromJSON(JSON.parse(JSON.stringify(e)));
            assert.ok(back instanceof PatchError);
            assert.ok(back instanceof Error);
            assert.equal(back.reason, "missing");
            assert.equal(back.opIndex, 1);
            assert.equal(back.message, e.message);
            assert.deepEqual(e.toJSON(), { reason: "missing", opIndex: 1, message: e.message });
        });
    });

    describe("applyOps: copy on write", () => {

        const make = () => deepFreeze({
            _s: { id: "root" },
            rows: [row("a", "A"), row("b", "B", { sub: { x: 1 } })],
            other: { deep: { y: 2 } },
        });

        it("never mutates the source, shares what it didn't touch, and freezes the result", () => {
            const tree = make();
            const before = JSON.stringify(tree);
            const next = apply(tree, [{ op: "replace", path: "/rows/1/sub/x", value: 5 }]) as ReturnType<typeof make>;
            assert.equal(JSON.stringify(tree), before);
            assert.equal((next.rows[1] as AnyRow).sub.x, 5);
            assert.equal(next.other, tree.other);
            assert.equal(next.rows[0], tree.rows[0]);
            assert.notEqual(next.rows[1], tree.rows[1]);
            assert.ok(Object.isFrozen(next) && Object.isFrozen(next.rows) && Object.isFrozen(next.rows[1]));
        });

        it("leaves nothing changed when a batch fails", () => {
            const tree = make();
            const before = JSON.stringify(tree);
            errorOf(tree, [{ op: "remove", path: "/rows/0" }, { op: "remove", path: "/nope" }]);
            assert.equal(JSON.stringify(tree), before);
        });

        it("keeps the id of a moved object, and copy drops it", () => {
            const next = apply(make(), [
                { op: "move", from: "/rows/0", path: "/other/moved" },
                { op: "copy", from: "/rows/0", path: "/other/copied" },
            ]) as AnyRow;
            assert.deepEqual(next.other.moved, row("a", "A"));
            assert.deepEqual(next.other.copied, { text: "B", sub: { x: 1 } });
        });

        it("leaves _s out of added values, also an id already in the tree, and keeps it withMeta", () => {
            const tree = make();
            const ops: PatchOp[] = [
                { op: "add", path: "/rows/-", value: row("a", "copy of A", { sub: { _s: { id: "x" } } }) },
                { op: "replace", path: "/other", value: { _s: { foo: 1 }, z: 1 } },
                { op: "test", path: "/rows/0", value: row("a", "A") },
            ];
            const next = applyOps(tree, TreeIndex.of(tree), ops).root as AnyRow;
            assert.deepEqual(next.rows[2], { text: "copy of A", sub: {} });
            assert.deepEqual(next.other, { z: 1 });
            // withMeta, _s is kept: an id that is already there fails, a new one is added with its id
            const withMeta = (ops: PatchOp[]) => applyOps(tree, TreeIndex.of(tree), ops, { withMeta: true }).root;
            assert.throws(() => withMeta(ops.slice(0, 1)), (e) => (e instanceof PatchError) && (e.reason === "invalid"));
            const added = withMeta([{ op: "add", path: "/rows/-", value: row("c", "C") }]) as AnyRow;
            assert.deepEqual(added.rows[2], row("c", "C"));
            // what isn't JSON is still rejected
            const reject = (value: unknown) => assert.throws(
                () => applyOps(tree, TreeIndex.of(tree), [{ op: "add", path: "/n", value }]),
                (e) => (e instanceof PatchError) && ["invalid", "forbidden"].includes(e.reason));
            reject({ n: NaN });
            reject(JSON.parse('{"__proto__": {}}'));
        });

        it("returns the ops as they applied, with concrete pointers", () => {
            const tree = make();
            const ops: PatchOp[] = [
                { op: "add", path: "/rows/0", value: row("new", "N") },
                { op: "replace", path: "/rows/0/text", value: "B!", ids: { "/rows/0": "b" } },
            ];
            const { resolved } = applyOps(tree, TreeIndex.of(tree), ops);
            assert.deepEqual(resolved, [
                { op: "add", path: "/rows/0", value: row("new", "N") },
                { op: "replace", path: "/rows/2/text", value: "B!" },
            ]);
        });
    });

    describe("resolving ids", () => {

        const tree = deepFreeze({
            _s: { id: "root" },
            rows: [row("a", "A"), row("b", "B")],
            sections: [{ _s: { id: "s1" }, rows: [] as unknown[] }],
        });

        it("an op without ids applies literally", () => {
            const next = apply(tree, [{ op: "replace", path: "/rows/1/text", value: "x" }]) as AnyRow;
            assert.equal(next.rows[1].text, "x");
        });

        it("hits the right object after an insert above it", () => {
            const [op] = annotate(tree, TreeIndex.of(tree), [{ op: "replace", path: "/rows/1/text", value: "x" }]);
            assert.deepEqual(op.ids, { "/rows/1": "b" });
            const shifted = apply(tree, [{ op: "add", path: "/rows/0", value: row("c", "C") }]);
            const next = apply(shifted, [op]) as AnyRow;
            assert.deepEqual(next.rows.map((r: AnyRow) => r.text), ["C", "A", "x"]);
        });

        it("removes the right object after it moved", () => {
            const [op] = annotate(tree, TreeIndex.of(tree), [{ op: "remove", path: "/rows/0" }]);
            assert.deepEqual(op.ids, { "/rows/0": "a" });
            const moved = apply(tree, [{ op: "move", from: "/rows/0", path: "/sections/0/rows/0" }]);
            const next = apply(moved, [op]) as AnyRow;
            assert.deepEqual(next.sections[0].rows, []);
            assert.deepEqual(next.rows, [row("b", "B")]);
        });

        it("moves with an anchored from across arrays and objects", () => {
            const ops = annotate(tree, TreeIndex.of(tree), [
                { op: "move", from: "/rows/1", path: "/sections/0/rows/-" },
            ]);
            assert.deepEqual(ops[0].ids, { "/rows/1": "b", "/sections/0": "s1" });
            // meanwhile, a new section came first and b moved into an object
            const changed = apply(tree, [
                { op: "add", path: "/sections/0", value: { _s: { id: "s0" }, rows: [] } },
                { op: "move", from: "/rows/1", path: "/parked" },
            ]);
            const next = apply(changed, ops) as AnyRow;
            assert.equal(next.parked, undefined);
            assert.deepEqual(next.sections[1].rows, [row("b", "B")]);
            assert.deepEqual(next.sections[0].rows, []);
        });

        it("moves an object to its own place, where it is when the move applies", () => {
            const [op] = annotate(tree, TreeIndex.of(tree), [{ op: "move", from: "/rows/1", path: "/rows/1" }]);
            // the path's longest anchored prefix is the from: the path is anchored at the moved object itself
            assert.deepEqual(op.ids, { "/rows/1": "b" });
            assert.deepEqual((apply(tree, [op]) as AnyRow).rows, [row("a", "A"), row("b", "B")]);
            // and after it moved elsewhere, it stays where it is now
            const moved = apply(tree, [{ op: "move", from: "/rows/1", path: "/parked" }]);
            const next = apply(moved, [op]) as AnyRow;
            assert.deepEqual(next.parked, row("b", "B"));
            assert.deepEqual(next.rows, [row("a", "A")]);
        });

        it("fails only when the object is gone or the index no longer exists", () => {
            const [edit, insert] = annotate(tree, TreeIndex.of(tree), [
                { op: "replace", path: "/rows/1/text", value: "x" },
                { op: "add", path: "/rows/2", value: 1 },
            ]);
            const gone = apply(tree, [{ op: "remove", path: "/rows/1" }]);
            assert.equal(errorOf(gone, [edit]).reason, "missing");
            const shorter = apply(tree, [{ op: "remove", path: "/rows/0" }, { op: "remove", path: "/rows/0" }]);
            assert.equal(errorOf(shorter, [insert]).reason, "missing");
        });

        it("resolve substitutes the longest matching prefix", () => {
            const index = TreeIndex.of(tree);
            const op = resolve({ op: "move", from: "/rows/1/text", path: "/sections/0/rows/0",
                ids: { "": "root", "/rows/1": "b", "/sections/0": "s1" } }, (id) => index.pathOf(id));
            assert.deepEqual(op, { op: "move", from: "/rows/1/text", path: "/sections/0/rows/0" });
            const moved = TreeIndex.of(apply(tree, [{ op: "move", from: "/rows/1", path: "/b" }]));
            assert.deepEqual(resolve({ op: "remove", path: "/rows/1/text", ids: { "/rows/1": "b" } },
                (id) => moved.pathOf(id)), { op: "remove", path: "/b/text" });
        });
    });

    describe("annotate", () => {

        const tree = deepFreeze({
            _s: { id: "root" },
            rows: [row("a", "A", { meta: { tags: { x: 1 } }, list: [1, 2] })],
            sections: [{ _s: { id: "s1" }, rows: [row("r1", "1"), row("r2", "2")] }],
        });
        const ann = (ops: PatchOp[]) => annotate(tree, TreeIndex.of(tree), ops).map((op) => op.ids);

        it("anchors an edit inside an id-less object at its nearest ancestor with an id", () => {
            assert.deepEqual(ann([{ op: "replace", path: "/rows/0/meta/tags/x", value: 2 }]), [{ "/rows/0": "a" }]);
        });

        it("anchors positions at the object that holds the array", () => {
            assert.deepEqual(ann([
                { op: "add", path: "/sections/0/rows/1", value: { text: "" } },
                { op: "remove", path: "/rows/0/list/1" },
                { op: "test", path: "/sections/0/rows/2/_s/id", value: "r2" },
            ]), [{ "/sections/0": "s1" }, { "/rows/0": "a" }, { "/sections/0": "s1" }]);
        });

        it("anchors removes and moves at the object itself, and needs no entry for the root", () => {
            assert.deepEqual(ann([
                { op: "remove", path: "/sections/0/rows/0" },
                { op: "move", from: "/rows/0", path: "/sections/0/rows/0" },
                { op: "add", path: "/top", value: 1 },
            ]), [{ "/sections/0/rows/0": "r1" }, { "/rows/0": "a", "/sections/0": "s1" }, undefined]);
        });

        it("annotates each op against the state the ops before it left", () => {
            // after the first op, /rows/0 is the new id-less row, anchored at nothing but the root
            assert.deepEqual(ann([
                { op: "add", path: "/rows/0", value: { text: "new" } },
                { op: "replace", path: "/rows/0/text", value: "x" },
                { op: "replace", path: "/rows/1/text", value: "y" },
            ]), [undefined, undefined, { "/rows/1": "a" }]);
        });

        it("throws when the ops don't apply", () => {
            assert.throws(() => annotate(tree, TreeIndex.of(tree), [{ op: "remove", path: "/nope" }]), PatchError);
        });
    });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test data of arbitrary shape
type AnyRow = any;
