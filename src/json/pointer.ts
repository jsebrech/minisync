/**
 * JSON Pointer (RFC 6901): parsing, formatting, and the rules for its tokens.
 */

/**
 * Parse a JSON Pointer (RFC 6901) into its reference tokens
 * @throws if it isn't a valid JSON Pointer
 */
export function parsePointer(pointer: string): string[] {
    if (pointer === "") return [];
    if ((typeof pointer !== "string") || (pointer[0] !== "/") || /~([^01]|$)/.test(pointer)) {
        throw new Error(`${JSON.stringify(pointer)} is not a JSON pointer (it must be "" or start with "/", with ~ escaped as ~0 and / as ~1)`);
    }
    return pointer.slice(1).split("/").map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/** Format reference tokens as a JSON Pointer (RFC 6901) */
export function formatPointer(tokens: readonly string[]): string {
    let result = "";
    for (const token of tokens) result += "/" + token.replaceAll("~", "~0").replaceAll("/", "~1");
    return result;
}

/** A token that is an array index: a number without leading zeros (RFC 6901) */
export const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

/** Whether the tokens of a pointer are a prefix of (or the same as) the tokens of another */
export function isPrefix(prefix: readonly string[], tokens: readonly string[]): boolean {
    return (prefix.length <= tokens.length) && prefix.every((token, i) => token === tokens[i]);
}
