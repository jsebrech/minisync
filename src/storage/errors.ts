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
