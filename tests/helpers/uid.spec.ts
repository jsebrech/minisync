import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import * as uid from "../../src/helpers/uid.ts";


describe("uid", () => {

    it("should be unique many times", () => {
        const ids: string[] = [];
        let id: string;
        for (let i = 0; i < 1000; i++) {
            id = uid.next();
            assert.equal(ids.indexOf(id), -1);
            ids.push(id);
        }
    });

    it("should stay unique when more uids are made in one second than it has random values for", () => {
        mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
        try {
            const ids = new Set<string>();
            for (let i = 0; i < 100000; i++) ids.add(uid.next());
            assert.equal(ids.size, 100000);
        } finally {
            mock.timers.reset();
        }
    });

    it("should be an 8 char string", () => {
        const id = uid.next();
        assert.equal(id.length, 8);
    });

    it("should also generate a 16 char string", () => {
        const id = uid.nextLong();
        assert.equal(id.length, 16);
    });

});
