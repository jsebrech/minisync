import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as base64 from "../../src/helpers/base64.ts";


describe("version", () => {

    it("should generate an initial version", () => {
        const version = base64.nextVersion();
        assert.equal(version.length, 1);
    });

    it("should be different after incrementing", () => {
        const previous: string[] = [];
        let version = "";
        for (let i = 0; i < 100; i++) {
            version = base64.nextVersion(version);
            assert.equal(previous.indexOf(version), -1);
            previous.push(version);
        }
    });

    it("should be larger after incrementing", () => {
        let previous = "";
        for (let i = 0; i < 100; i++) {
            const version = base64.nextVersion(previous, 5);
            assert.equal(version > previous, true);
            previous = version;
        }
    });

    it("should pad to the right length", () => {
        assert.equal(base64.nextVersion("").length, 1);
        assert.equal(base64.nextVersion("", 1).length, 1);
        assert.equal(base64.nextVersion("A", 1).length, 1);
        assert.equal(base64.nextVersion("AA", 5).length, 5);
        assert.equal(base64.nextVersion("AA", 100).length, 100);
    });

    it("should sort correctly after padding", () => {
        const a = base64.nextVersion("a", 5);
        const bb = base64.nextVersion("bb", 5);
        assert.equal(bb > a, true);
    });

});
