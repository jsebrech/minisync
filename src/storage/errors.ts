import type { LinkReader } from "./types.ts";

/**
 * Thrown by a store's `putFile` when its `ifRevision` condition fails: the file was written, created or deleted by
 * someone else since it was read. Nothing was written.
 */
export class ConflictError extends Error {
    constructor(message: string = "the file was changed by someone else") {
        super(message);
        this.name = "ConflictError";
    }
}

/**
 * Thrown by `saveRemote` and `createFromRemote` for a client that was retired from the store (with `retireClient`):
 * nothing was written to the master index.
 */
export class RetiredError extends Error {
    /** the retired client */
    readonly clientID: string;

    constructor(clientID: string) {
        super(`client ${clientID} was retired from the store`);
        this.name = "RetiredError";
        this.clientID = clientID;
    }
}

/**
 * Thrown by a store when the user isn't logged in at the provider anymore (the session expired and can't be renewed,
 * or the user revoked the access): the app asks the user to connect again.
 */
export class AuthorizationRequiredError extends Error {
    /** the provider to connect to, such as "Dropbox" */
    readonly provider: string;

    constructor(provider: string, options?: ErrorOptions) {
        super(`the connection to ${provider} has to be authorized again`, options);
        this.name = "AuthorizationRequiredError";
        this.provider = provider;
    }
}

/**
 * Thrown by a store that can't share the way that was asked, or whose account can't, and by one whose server doesn't
 * allow this app to read from it. The message says which.
 */
export class UnsupportedAccessError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "UnsupportedAccessError";
    }
}

/**
 * Thrown by `unshare` when the link is still on after trying to turn it off, for a reason that the store can't see:
 * often the server doesn't let the app do it, but the connection may also have failed. The document is still shared.
 * Calling `unshare` again can work, also after the user turned off the link at the provider, on the page at `url`.
 */
export class UnshareFailedError extends Error {
    /** the provider's page where the user can turn off the link (not in the message) */
    readonly url: string;

    constructor(url: string, options?: ErrorOptions) {
        super("the link couldn't be turned off, and still works", options);
        this.name = "UnshareFailedError";
        this.url = url;
    }
}

/**
 * Thrown by a store's `getLinkedFile` when the provider refuses the link (it was turned off, or never existed).
 * Only for stores: `RemoteSync` turns it into an `AccessRequiredError`.
 */
export class LinkAccessError extends Error {
    /** the link that was refused (not in the message, as it gives access) */
    readonly link: string;

    constructor(link: string, options?: ErrorOptions) {
        super("the provider refuses the link", options);
        this.name = "LinkAccessError";
        this.link = link;
    }
}

/**
 * Thrown when a document or a file of its chain isn't there: by `createFromRemote` and `createFromPeers` when the
 * document isn't in the drive and none of the peers followed has it, and when a chain has a gap (a file that an
 * index refers to doesn't exist). Not for a link that can't be read (`AccessRequiredError`).
 */
export class MissingFileError extends Error {
    constructor(message: string = "the document is missing") {
        super(message);
        this.name = "MissingFileError";
    }
}

/** A reader that recognised a link, and the error it gave */
export interface ReadAttempt {
    reader: LinkReader;
    error: unknown;
}

/** Thrown when a link can't be read: by none of the readers that recognise it, or because no reader does */
export class AccessRequiredError extends Error {
    /** the link that can't be read (not in the message, as it gives access) */
    readonly link: string;
    /** the readers that recognised the link, with their errors: none if the app has no connection to its provider */
    readonly attempts: ReadAttempt[];

    constructor(link: string, attempts: ReadAttempt[]) {
        super(attempts.length ? "the link can't be read" : "the link isn't from a connected provider");
        this.name = "AccessRequiredError";
        this.link = link;
        this.attempts = attempts;
    }
}

/** Thrown by `addPeer` for a link that works, but isn't of a peer: nothing was changed */
export class InvalidPeerError extends Error {
    /** the link that can't be followed (not in the message, as it gives access) */
    readonly link: string;
    /** whether it is a link to another document, or the user's own link to this one */
    readonly reason: "other-document" | "own-link";

    constructor(link: string, reason: "other-document" | "own-link") {
        super(reason === "own-link" ? "the link is the user's own" : "the link is to another document");
        this.name = "InvalidPeerError";
        this.link = link;
        this.reason = reason;
    }
}
