import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nextTime } from "../../src/helpers/time-utils.ts";

describe("nextTime", () => {

    it("should stay in order when a time ahead of the clock is counted up past 9999", () => {
        let time = "21001231235959.0000";
        for (let i = 0; i < 10001; i++) {
            const next = nextTime(time);
            assert.ok(next > time, `${next} should be later than ${time}`);
            time = next;
        }
        // a new count is appended to the count that ran out of digits
        assert.equal(time, "21001231235959.99990002");
    });

});
