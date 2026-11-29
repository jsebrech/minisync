import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatPointer, isPrefix, parsePointer } from "../../src/json/pointer.ts";

describe("JSON Pointer", () => {

    it("parses and formats with ~0 and ~1 escaping", () => {
        assert.deepEqual(parsePointer(""), []);
        assert.deepEqual(parsePointer("/a~1b/c~0d/~01/"), ["a/b", "c~d", "~1", ""]);
        assert.equal(formatPointer(["a/b", "c~d", "~1", ""]), "/a~1b/c~0d/~01/");
        assert.equal(formatPointer([]), "");
    });

    it("compares tokens by prefix", () => {
        assert.ok(isPrefix([], ["a"]));
        assert.ok(isPrefix(["a"], ["a", "b"]));
        assert.ok(isPrefix(["a", "b"], ["a", "b"]));
        assert.ok(!isPrefix(["a", "b"], ["a"]));
        assert.ok(!isPrefix(["a"], ["ab"]));
    });

    it("rejects what isn't a pointer", () => {
        assert.throws(() => parsePointer("a"));
        assert.throws(() => parsePointer("/a~2"));
        assert.throws(() => parsePointer("/a~"));
    });
});
