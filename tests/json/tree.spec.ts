import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nodeID, TreeIndex } from "../../src/json/tree.ts";

describe("published trees", () => {

    it("nodeID reads the id of an object, and nothing else", () => {
        assert.equal(nodeID({ _s: { id: "a" } }), "a");
        assert.equal(nodeID({ _s: { id: 1 } }), undefined);
        assert.equal(nodeID([1]), undefined);
        assert.equal(nodeID(null), undefined);
        assert.equal(nodeID({ id: "a" }), undefined);
    });

    it("TreeIndex finds the pointer of an object by id", () => {
        const index = TreeIndex.of({ _s: { id: "root" }, a: [{ b: { _s: { id: "x~/" } } }] });
        assert.equal(index.pathOf("root"), "");
        assert.equal(index.pathOf("x~/"), "/a/0/b");
        assert.equal(index.pathOf("nope"), null);
    });
});
