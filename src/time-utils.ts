import type { Timestamp } from "./types.ts";

/**
 * Return a date string which can be compared using < and >
 * @param {Date} [date]
 * @returns {String}
 */
export function dateToString(date: Date): Timestamp {
    if (!(date instanceof Date)) date = new Date();
    return date.getUTCFullYear().toString().padStart(4, '0') +
           (date.getUTCMonth() + 1).toString().padStart(2, '0') +
           date.getUTCDate().toString().padStart(2, '0') +
           date.getUTCHours().toString().padStart(2, '0') +
           date.getUTCMinutes().toString().padStart(2, '0') +
           date.getUTCSeconds().toString().padStart(2, '0');
}

/**
 * Returns the time of a new change of a key or an object, which is always later than its previous change,
 * also in the same second (or if the clock is behind), so the latest change on a client wins
 * @param previous the time of the previous change
 */
export function nextTime(previous: Timestamp|undefined): Timestamp {
    const time = dateToString(new Date()) + ".0000";
    if (!previous || (previous < time)) return time;
    const [second, count] = previous.split(".");
    return second + "." + String(Number(count ?? 0) + 1).padStart(4, "0");
}

/**
 * Returns the latest of two times
 */
export function latestTime(a: Timestamp|null, b: Timestamp): Timestamp {
    return ((a !== null) && (a > b)) ? a : b;
}
