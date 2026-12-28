import {Document} from "./document.ts";
import * as storage from "./storage/index.ts";
import type { ChangesObject } from "./types.ts";

// Public API

/**
 * Create a minisync Document
 * @param data The raw data to create a new Document for,
 * or a changes object (made with getChanges) to join that Document as a new client
 * @return The minisync Document
 */
export function create(data?: ChangesObject | object): Document {
    return new Document(data ?? {});
}

/**
 * Restore a Document from a changes object (as the client that created it)
 * @param data A complete changes object generated with document.getChanges
 * @return The minisync Document
 */
export function restore(data: ChangesObject): Document {
    return new Document(data, true);
}

// the local and remote storage api's
export { storage };

// what minisync logs, for debugging (this bundle's own logger: the Mirror's has another)
export { getLogger, setLogger } from "./helpers/logging.ts";
export type { ConsoleLogger, LogDetails, LogEntry, Logger, LogLevel } from "./helpers/logging.ts";

// thrown when reading what an incompatible version of minisync wrote
export { IncompatibleVersionError } from "./helpers/format-version.ts";

// patches and streams: what an authority (a server, a service worker) and UI code need
export { PatchError } from "./json/patch.ts";
export type { PatchErrorReason, PatchOp } from "./json/patch.ts";
export type { ChangeMessage, SnapshotMessage, StreamMessage } from "./publisher.ts";
// selections, for UI code
export { keyOf, shallowEqual } from "./json/helpers.ts";
export type { SelectOptions, Selection } from "./publisher.ts";
export type { PatchTarget } from "./types.ts";
export type { Document } from "./document.ts";
