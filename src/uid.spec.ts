import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as uid from "./uid.ts";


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

    it("should be an 8 char string", () => {
        const id = uid.next();
        assert.equal(id.length, 8);
    });

    it("should also generate a 16 char string", () => {
        const id = uid.nextLong();
        assert.equal(id.length, 16);
    });

});
