import { type ChangesObjectVersion, FORMAT_VERSION } from "../types.ts";

/**
 * Thrown when reading a file or changes object in a format version that this version of minisync doesn't support.
 * When `found` is higher than `supported`, a newer version of minisync wrote it, and the app has to be updated.
 */
export class IncompatibleVersionError extends Error {
    /** the format version of what was read (undefined if it has none) */
    readonly found: number|undefined;
    /** the format version that this version of minisync supports */
    readonly supported: number;

    constructor(found: number|undefined, dataType?: string) {
        super(`unsupported minisync format version ${found}${dataType ? ` of ${dataType}` : ""} ` +
            `(supported: ${FORMAT_VERSION})`);
        this.name = "IncompatibleVersionError";
        this.found = found;
        this.supported = FORMAT_VERSION;
    }
}

/**
 * Check the format version of a parsed file or changes object
 * @throws IncompatibleVersionError if it isn't the supported one
 */
export function checkFormatVersion(json: unknown): void {
    const header = (json as { _minisync?: Partial<ChangesObjectVersion> }|null)?._minisync;
    if (header?.version !== FORMAT_VERSION) throw new IncompatibleVersionError(header?.version, header?.dataType);
}
