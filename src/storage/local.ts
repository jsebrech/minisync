import { Document } from "../document.ts";
import * as minisync from "../minisync.ts";
import type { ObjectID } from "../types.ts";
import type { Store } from "./types.ts";

/** Syncing documents to device-local stores */
export class LocalSync {

    private store: Store;

    constructor(store: Store) {
        this.store = store;
    }

    /**
     * Save a document to a local store
     * @param document Document to aave
     * @return The document's ID (to restore from)
     */
    public async saveLocal(document: Document): Promise<ObjectID> {
        const handle = await this.store.putFile({
            path: ["documents"],
            fileName: document.getID() + ".json",
            contents: JSON.stringify(document.getChanges())
        });
        if (!handle) throw new Error("Unexpected error saving document");
        return document.getID();
    }

    /**
     * Restore a document from a local store
     * @param id The document id to restore
     * @return The restored document
     */
    public async restoreLocal(id: ObjectID): Promise<Document> {
        const data = await this.store.getFile({
            path: ["documents"],
            fileName: id + ".json"
        });
        if (!data) throw new Error(`restoreLocal: document '${id}' not found`);
        return minisync.restore(JSON.parse(data.contents));
    }
}
