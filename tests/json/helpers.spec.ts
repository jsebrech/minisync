import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { copyData, deepEqual } from "../../src/json/helpers.ts";

describe("JSON helpers", () => {

    it("deepEqual follows JSON equality", () => {
        assert.ok(deepEqual({ a: [1, { b: null }] }, { a: [1, { b: null }] }));
        assert.ok(deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 }));
        assert.ok(!deepEqual({ a: 1 }, { a: 1, b: undefined }));
        assert.ok(!deepEqual([1], { 0: 1 }));
        assert.ok(!deepEqual(1, "1"));
    });

    it("copyData copies without any _s", () => {
        const source = { _s: { id: "a" }, x: [{ _s: { id: "b" }, y: 1 }] };
        const copy = copyData(source);
        assert.deepEqual(copy, { x: [{ y: 1 }] });
        assert.notEqual(copy.x, source.x);
    });

    it("copyData drops a __proto__ key instead of setting the prototype", () => {
        const copy = copyData(JSON.parse('{"__proto__": {"polluted": true}, "k": 1}') as object);
        assert.deepEqual(copy, { k: 1 });
        assert.equal(Object.getPrototypeOf(copy), Object.prototype);
        assert.ok(!Object.hasOwn(copy, "__proto__"));
    });
});
