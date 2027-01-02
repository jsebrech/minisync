/**
 * Unique ID generator
 */

import * as base64 from "./base64.ts";
import type { ClientID } from "../types.ts";

interface LastUid {
    at: number;
    uids: Set<number>;
}

let lastUid: LastUid = { at: 0, uids: new Set() };

// how many uids are made in one second, before using the next second (half of the 15 bits of randomness),
// so finding an unused one stays fast, and there are always unused ones
const UIDS_PER_SECOND = 2 ** 14;

/**
 * Returns a character string which is locally unique
 * It is based on the current date/time and crypto.getRandomValues
 * @returns string 8 characters, base64 = 48 bits
 */
function create(): ClientID {
    // seconds = 32 bits (until 2038), 33 bits afterwards
    // Seconds ensures low risk of collisions across time.
    const seconds: number = Math.floor((new Date()).getTime() / 1000);
    if (seconds > lastUid.at) {
        lastUid = { at: seconds, uids: new Set() };
    } else if (lastUid.uids.size >= UIDS_PER_SECOND) {
        // too many uids in this second, continue in the next one
        lastUid = { at: lastUid.at + 1, uids: new Set() };
    }
    // base64.encodeFloat needs a 48 bit number to get 8 chars
    while (true) {
        // 15 bits of randomness
        // random ensures low risk of collision inside a seconds
        const random: number = randomBits(16) & (2 ** 15 - 1);
        // uid = 15 bits of random + 32/33 bits of time
        const uid: number = (random * 2 ** 32) + lastUid.at;
        // end result is 47/48 bit random number
        // paranoia: keep track of generated id's to avoid collisions
        if (!lastUid.uids.has(uid)) {
            lastUid.uids.add(uid);
            return base64.encodeFloat(uid).padStart(8, "0");
        }
    }
}

/**
 * Add 48 bits of randomness to standard 8 char uid
 * @return {string} 16 character string
 */
function createLong(): ClientID {
    const random = (randomBits(32) * 2 ** 16) + randomBits(16);
    return create() + base64.encodeFloat(random).padStart(8, "0");
}

/**
 * Cryptographically random unsigned integer
 * @param bits 16 or 32
 */
function randomBits(bits: 16 | 32): number {
    return crypto.getRandomValues(bits === 16 ? new Uint16Array(1) : new Uint32Array(1))[0];
}

export {create as next};
export {createLong as nextLong};

/** What an id made by `next` looks like: 8 characters of the base64 alphabet (see base64.ts) */
export const idPattern = base64.patternOfLength(8);
