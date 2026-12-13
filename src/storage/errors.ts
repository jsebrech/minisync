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
