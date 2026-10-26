import { isNewerVersion } from "./base64.ts";
import {Document} from "./document.ts";
import {
    type AnyValue, type AnyWithState, type ArrayRemovedObject, type ArrayWithState,
    type ClientState, dateToString, type ObjectID, type State, type Version
} from "./types.ts";
import * as uid from "./uid.ts";

/**
 * JSON object wrapper which tracks changes inside the JSON object
 */
export class Syncable {

    // the Document this Syncable exists in
    protected document!: Document;
    // the data this Syncable wraps
    protected data!: AnyWithState;
    // the proxy object created for this Syncable
    protected proxy: any;

    /**
     * Syncable class constructor, wraps one synchronizing object in a document
     * @param document The master document this is linked to
     * @param data The data object it wraps
     * @param restore True if restoring from changes object
     */
    constructor(document?: Document, data?: object | any[], restore?: boolean) {
        if (document) this.setDocument(document);
        if (data) this.setData(data, restore);
    }

    /**
     * Return the raw data object inside this Syncable
     * Is recursive, so the data object returned contains only the raw data
     * @returns {Object|Array|Number|String|Boolean}
     */
    public getData(): any {
        if (this.isRemoved()) return null;
        let result: any = this.data;
        if (typeof this.data === "object") {
            result = {};
            for (const i in this.data) {
                if (Object.hasOwn(this.data, i) && (i !== "_s")) {
                    const v = makeSyncable(this.document, this.data[i]);
                    if (v instanceof Syncable) {
                        if (v.isRemoved()) continue;
                        result[i] = v.getData();
                    } else {
                        result[i] = v;
                    }
                }
            }
        }
        if (result && result._s) delete result._s;
        return result;
    }

    /**
     * Return the internal data object, without converting back to normal form
     * @returns {*}
     * @internal
     */
    public getInternalData(): any {
        return this.data;
    }

    /**
     * Return the minisync state object tied to this data object
     * Properties:
     * - id: string,
     * - t: string, timestamp of last change
     * - u:string (last updated in version)
     * - r: string (removed in version)
     * - ri: array (for SyncableArray, [{id: string, r: string}]
     *              = removed item id's and version they were removed)
     * @returns {*}
     */
    public getState(): State {
        if (!this.data) throw new Error("data property not set");
        if (!this.data._s) {
            if (!this.document) throw new Error("document property not set");
            const s: State = {
                id: uid.next(),
                u: '', // placeholder
                t: dateToString(new Date())
            };
            this.data._s = s; // getDocVersion needs the _s
            s.u = this.document.getDocVersion();
        }
        return this.data._s;
    }

    /**
     * Update the internal state object
     * @returns {{id: string}|*|{id: *, u: string}}
     */
    public updateState(): State {
        const state = this.getState();
        state.u = this.document.nextDocVersion();
        state.t = dateToString(new Date());
        return state;
    }

    /**
     * Return the unique id of this object
     * @returns {String}
     */
    public getID(): ObjectID {
        return this.getState().id;
    }

    /**
     * Return the version the properties on this object were last updated
     * @returns {string}
     */
    public getVersion(): Version {
        return this.getState().u;
    }

    /**
     * Return the timestamp this object was last updated
     * @returns {String}
     */
    public getTimeStamp(): string {
        return this.getState().t;
    }

    /**
     * Return a proxy object for the wrapped object that keeps track of changes
     * You still have to synchronize through the original Document object
     * @returns {any}
     */
    public getProxy(): any {
        return new Proxy(this.data, {
            get: (target: any, property: string) => {
                if (property === "_s") return undefined;
                // if we're trying to call a method
                if (typeof this.data[property] === "function") {
                    const method = (this as any)[property];
                    // do we have a Syncable variation of that method? call that instead
                    if (typeof method === "function") {
                        return (...args: any[]) => method.apply(this, args);
                    // otherwise, pretend it doesn't exist
                    } else {
                        return undefined;
                    }
                } else {
                    let prop = this.get(property);
                    if (prop instanceof Syncable) prop = prop.getProxy();
                    return prop;
                }
            },
            set: (target: any, property: string, value: any) => {
                return this.set(property, value);
            },
            ownKeys: (target: any) => {
                const keys: string[] = Object.getOwnPropertyNames(target);
                return keys.filter((value: string) => value !== "_s");
            },
            has: (target: any, property: string) => {
                if (property === "_s") return false;
                return property in target;
            },
            setPrototypeOf: () => {
                throw new Error("setPrototypeOf not supported on minisync objects");
            },
            defineProperty: () => {
                throw new Error("defineProperty not supported on minisync objects");
            },
            deleteProperty: (target: any, property: string) => {
                return this.remove(property);
            }
        });
    }

    /**
     * Set a property on the data object, incrementing the version marker
     * @param key dot-separated property path
     * @param value
     */
    public set(key: string, value: any): boolean {
        // convert Syncable instances back into basic JSON
        value = makeRaw(value);
        const keyParts = String(key).split(".");
        key = keyParts.pop() || '';
        // foo.bar
        if (keyParts.length) {
            return this.get(keyParts.join(".")).set(key, value);
        // foo[2], foo[2][1]
        } else if (key.slice(-1) === "]") {
            const index = key.slice(0, key.length - 1).split("[").pop();
            key = key.split("[").slice(0, -1).join("[");
            return this.get(key).set(index, value);
        // bar, 2
        } else if (key.length && !this.isRemoved()) {
            this.data[key] = value;
            this.updateState();
            // create the state of a new object now, so it has the time at which it was set
            makeSyncable(this.document, value);
            return true;
        }
        return false;
    }

    /**
     * Get a property from the data object
     * @param key dot-separated property path
     * @param [ifRemoved] also return it if it was removed
     * @returns {Syncable|SyncableArray|any}
     */
    public get(key: string|number, ifRemoved?: boolean): Syncable | SyncableArray | any {
        const keyParts = String(key).split(".");
        key = keyParts.shift() || '';
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks down the path, starting here
        let value: Syncable|null = this;
        // [1], foo[1], foo[1][2]
        if (key.includes("[")) {
            // foo[1], foo[1][2]
            if (key.indexOf("[") > 0) {
                // strip off "foo", keep [1], [1][2]
                value = value.get(key.split("[").shift()!);
                key = key.slice(key.indexOf("["));
            }
            // copy out last array index
            const index = key.slice(0, key.length - 1).split("[").pop()!;
            // if there are nested indices (e.g. [1][2])
            if (key.split("[").length > 2) {
                key = key.split("[").slice(0, -1).join("[");
                value = value?.get(key);
            }
            key = index;
        }
        value = ((value ? value.getInternalData() : null) || {})[key];
        value = makeSyncable(this.document, value);
        if (value && keyParts.length) {
            value = value.get(keyParts.join("."));
        }
        // don't return removed values
        if ((value instanceof Syncable) && value.isRemoved() && !ifRemoved) value = null;
        return value;
    }

    /**
     * Remote this object or one of its child properties
     * @param [key] the child property to remove, or none to remove this object
     * @param [time] the time of the removal, when passing on a remote removal (default now)
     * @return true if the remove was successful
     */
    public remove(key?: string, time?: string): boolean {
        if (!key) {
            if (!this.isRemoved()) {
                const state = this.getState();
                state.r = this.document.nextDocVersion();
                state.t = time ?? dateToString(new Date());
                return true;
            }
        } else {
            // keep removed objects, they pass on their removal to other clients
            const v: any = this.get(key, true);
            if (v instanceof Syncable) {
                return v.remove();
            } else {
                delete this.data[key];
                this.updateState();
                return true;
            }
        }
        return false;
    }

    /**
     * Returns the version at which this was removed, if any
     * @returns {String|undefined}
     */
    public isRemoved(): string|undefined {
        return (this.data && this.getState().r);
    }

    /**
     * Return a data object with all the changed objects since a version
     * @param version (string)
     * @param [resultSetter] (Function) Function that sets a value on a result object
     * @returns {*} this object and all its changed properties (if any)
     */
    public getChangesSince(
        version?: Version,
        resultSetter?: (result: AnyWithState, key: string | number, value: any) => void
    ): AnyWithState|null {
        // without a version this is a full snapshot, which includes everything,
        // also empty objects and objects that were never changed locally (version null after merging)
        // if this object changed or was removed since that version, it must be passed on,
        // even if it has no values left (they were all removed)
        let result = (!version || isNewerVersion(this.getVersion(), version) || isNewerVersion(this.isRemoved(), version))
            ? this.getChangesResultObject() : null;
        // if the values of this object are sent, the unchanged child objects and arrays are sent as a stub (without values),
        // so the remote can tell them apart from values that were removed
        // (with all values or a changed array, all children are sent with their values, so stubs are never needed)
        const withStubs = !!result;
        for (const key in this.data) {
            if (Object.hasOwn(this.data, key) && (key !== "_s")) {
                let value = this.get(key, true);
                if (value instanceof Syncable) {
                    const child = value;
                    value = child.getChangesSince(version);
                    if ((value === null) && withStubs) value = child.getStub();
                    if (value !== null) {
                        if (!result) result = this.getChangesResultObject();
                        if (!resultSetter) {
                            result[key] = value;
                        } else {
                            resultSetter(result, key, value);
                        }
                    }
                } else {
                    if (!version || isNewerVersion(this.getVersion(), version)) {
                        if (!result) result = this.getChangesResultObject();
                        if (!resultSetter) {
                            result[key] = value;
                        } else {
                            resultSetter(result, key, value);
                        }
                    }
                }
            }
        }
        return result;
    }

    /**
     * Returns an object containing an empty result object for this value object
     * @protected
     * @returns {{_s: {id: String, u: string, t: String}}}
     */
    public getChangesResultObject(): AnyWithState {
        const result: AnyWithState = {
            _s: {
                id: this.getID(),
                u: this.getVersion(),
                t: this.getTimeStamp()
            }
        };
        if (this.isRemoved()) {
            result._s.r = this.isRemoved();
        }
        return result;
    }

    /**
     * Returns a reference to this object without its values,
     * for a parent object that sends its values while this object didn't change
     */
    public getStub(): AnyWithState {
        return Syncable.prototype.getChangesResultObject.call(this);
    }

    /**
     * Merge the changes of the remote value object with the local value object
     * @protected
     * @param changes Object containing all the key/value pairs to update
     * @param changesSince The version the remote client sent changes since (null for all data)
     * @param clientState Client state for the client we're synchronizing from
     */
    protected mergeChanges(changes: AnyWithState, changesSince: Version|null, clientState: ClientState): void {
        if (!changes) return;
        // the remote only sends the values of an object if it changed since changesSince,
        // otherwise the object is only there because something nested inside of it changed
        const complete: boolean = !changesSince || isNewerVersion(changes._s?.u, changesSince);
        // if the remote version of the object is newer than the last received
        const otherIsNewer: boolean = complete && ( changes._s &&
            ( isNewerVersion(changes._s.u, clientState.lastReceived) &&
                // and the local data version is older the last local document version
                // that was acknowledged by the remote (no conflict)
                ( !isNewerVersion(this.getVersion(), clientState.lastAcknowledged) ||
                    // or the remote timestamp is not older than the local timestamp
                    // (conflict solved in favor of remote value)
                    (changes._s.t >= this.getTimeStamp())
                )
            )
        );
        // the remote values changed since they were last received, but they lost a conflict with the local values
        const otherLost: boolean = complete && !otherIsNewer && isNewerVersion(changes._s?.u, clientState.lastReceived);
        const localTime = this.getTimeStamp();
        // whether merging changed the values of this object
        let changed = false;
        const remoteKeys: string[] = Object.keys(changes);
        remoteKeys.forEach((key: string) => {
            if (key === "_s") return;
            const remoteValue: any = changes[key];
            // if primitive value
            // copy remote non-object properties to local object
            if (!remoteValue || !remoteValue._s) {
                const localValue = this.get(key, true);
                // a newer local removal of the object at this key wins over the remote value (see above)
                if ((localValue instanceof Syncable) && localValue.isRemoved() &&
                    isNewerVersion(localValue.isRemoved(), clientState.lastAcknowledged) &&
                    (localValue.getTimeStamp() > changes._s.t)) return;
                // if the remote version of the object is newer than the last received
                if ( otherIsNewer &&
                        // and the property value is different from the local value
                    (this.get(key) !== remoteValue) ) {
                    this.set(key, remoteValue);
                    changed = true;
                // a value that replaced an object the remote already had wins, even if the other values lost,
                // because the remote keeps the value when receiving that object (see below)
                } else if (otherLost && (localValue instanceof Syncable) &&
                    !isNewerVersion(localValue.getVersion(), clientState.lastAcknowledged) &&
                    !isNewerVersion(localValue.isRemoved(), clientState.lastAcknowledged)) {
                    this.set(key, remoteValue);
                    changed = true;
                }
            // synchronize child objects
            } else {
                let localValue = this.get(key, true);
                const sameObject = (localValue instanceof Syncable) && (localValue.getID() === remoteValue._s.id);
                // removing is final: ignore remote changes to an object that was removed locally
                if (sameObject && localValue.isRemoved()) return;
                // a different object replaced the local one (set() always creates a new object),
                if (!sameObject) {
                    // a newly removed object removes the key: the newest of the removal and the local value wins
                    // (the time of a value is the time of its object, the newest time it could have been set)
                    if (remoteValue._s.r) {
                        if (!isNewerVersion(remoteValue._s.r, clientState.lastReceived)) return;
                        if (localValue instanceof Syncable) {
                            if (localValue.isRemoved() || (localValue.getTimeStamp() > remoteValue._s.t)) return;
                            localValue.remove(undefined, remoteValue._s.t);
                        } else if (localValue !== undefined) {
                            if (localTime > remoteValue._s.t) return;
                            this.remove(key);
                            changed = true;
                        }
                        return;
                    }
                    // only an object sent with its values can replace the local value, not a stub
                    const childComplete = !changesSince || isNewerVersion(remoteValue._s.u, changesSince);
                    if (!childComplete) return;
                    // if it didn't change since it was last received, the local value replaced it
                    if (!isNewerVersion(remoteValue._s.u, clientState.lastReceived)) return;
                    // if the local one also changed since the last sync, the newest wins
                    if (localValue instanceof Syncable) {
                        const localChanged = isNewerVersion(localValue.getVersion(), clientState.lastAcknowledged) ||
                            isNewerVersion(localValue.isRemoved(), clientState.lastAcknowledged);
                        if (localChanged && (remoteValue._s.t < localValue.getTimeStamp())) return;
                    // a local value wins like the other values of this object,
                    // a key that doesn't exist locally gets the remote object (objects added on both sides are kept)
                    } else if (otherLost && (localValue !== undefined)) return;
                    // if the local one was removed, removal wins
                    if (this.isRemoved()) return;
                    // we will overwrite the local object with the remote
                    // create it as the same object as the remote one, never changed locally (version null),
                    const created: any = (remoteValue._s.a) ? [] : {};
                    created._s = { id: remoteValue._s.id, u: null, t: remoteValue._s.t };
                    this.data[key] = created;
                    localValue = this.get(key, true);
                }
                // merge nested values, into a created object as if nothing was received from the remote before
                // (otherwise its values that didn't change since the last received version are not copied)
                localValue.mergeChanges(remoteValue, changesSince,
                    sameObject ? clientState : { clientID: clientState.clientID });
                // the new object must be passed on to other clients, so record its timestamp was the remote's timestamp
                if (!sameObject) localValue.adoptChange(remoteValue._s.t);
            }
        }, this);
        if (otherIsNewer || otherLost) {
            // unchanged child objects and arrays are sent as a stub, and removed ones are marked as removed,
            // so the keys the remote didn't send were removed remotely
            Object.keys(this.getInternalData()).forEach((key: string) => {
                if (remoteKeys.includes(key)) return;
                const localValue = this.get(key, true);
                if (localValue instanceof Syncable) {
                    // an object the remote already had was removed after replacing it by a value,
                    // which wins like a value that replaced it (see above)
                    if (!localValue.isRemoved() &&
                        !isNewerVersion(localValue.getVersion(), clientState.lastAcknowledged)) {
                        localValue.remove(undefined, changes._s.t);
                    }
                // local-only values lose like the other local values
                } else if (otherIsNewer) {
                    this.remove(key);
                    changed = true;
                }
            });
        }
        if (changed) this.adoptChange(otherIsNewer ? changes._s.t : localTime);
        // if the other was removed, remove it here also,
        // even if the local value is newer
        const otherIsRemoved: boolean = !!(changes._s && changes._s.r);
        if (otherIsRemoved) this.remove(undefined, changes._s.t);
    }

    /**
     * Mark this object as changed by merging a remote change: it gets a new local version,
     * so the change is passed on to other clients, but keeps the time of the change
     * (merging is not a newer change, so it must not win conflicts with changes made in between)
     * @param time Timestamp of the change
     */
    protected adoptChange(time: string): void {
        this.updateState().t = time;
    }

    /**
     * Sets the Document instance inside which this object exists
     * @param document
     */
    protected setDocument(document: Document): void {
        this.document = document;
    }

    /**
     * Sets a new value for this Syncable object
     * @param data
     * @param restore If true, we are restoring from a saved changes object
     */
    protected setData(data: object | any[], restore?: boolean): void {
        this.data = data as AnyWithState;
        // make sure the state is initialized in the data object
        if (this.data) {
            this.getState();
            if (restore) {
                for (const key in this.data) {
                    if (Object.hasOwn(this.data, key) && (key !== "_s")) {
                        const value = makeSyncable(this.document, this.data[key], true);
                        if (value instanceof Syncable) {
                            this.data[key] = value.data;
                        }
                    }
                }
            }
        }
    }

}

function makeSyncable(document: Document, data: any, restore?: boolean): Syncable | any;
function makeSyncable(document: Document, data: Syncable, restore?: boolean): Syncable;
function makeSyncable(document: Document, data: any[]|SyncableArray, restore ?: boolean): SyncableArray;
function makeSyncable(document: Document, data: any, restore?: boolean): Syncable | SyncableArray {
    const restoringArray = restore && data && data._s && data._s.a;
    if (Array.isArray(data) || restoringArray) {
        return new SyncableArray(document, data, restore);
    } else if (data && (typeof data === "object") && !(data instanceof Syncable)) {
        return new Syncable(document, data as object, restore);
    } else return data;
}

function makeRaw(data: any): any {
    if (data instanceof Syncable) data = data.getData();
    return data;
}

/**
 * JSON array wrapper which tracks changes inside the JSON array
 */
export class SyncableArray extends Syncable {

    declare protected data: ArrayWithState;

    /**
     * Syncable Array class constructor, wraps one synchronizing array in a document
     * @param document The master document this is linked to
     * @param data The data array it wraps
     * @param restore Whether we are restoring from a changes object
     * @constructor
     */
    constructor(document: Document, data: SyncableArrayData | any[], restore?: boolean) {
        if (restore) {
            const arrayObj = data as SyncableArrayData;
            super(document, arrayObj.v, restore);
            this.data._s = arrayObj._s;
        } else {
            if (!Array.isArray(data)) data = [];
            super(document, data, restore);
        }
    }

    /**
     * Overridden getData() for the array subtype
     * Converts the object back into a simple array (no added properties)
     * @returns {Array}
     */
    public getData(): any[] {
        let result: any[] = [];
        if (Array.isArray(this.data)) {
            // make a copy, and recurse
            result = this.data.slice();
            result.forEach((value, i) => {
                const v: any = makeSyncable(this.document, value);
                if (v instanceof Syncable && !v.isRemoved()) {
                    result[i] = v.getData();
                }
            });
        }
        return result;
    }

    /**
     * Return a data object with all the changed objects since a version
     * @param version (string)
     * @returns {*} this object and all its changed properties
     */
    public getChangesSince(version?: Version): AnyWithState|null {
        // the remote can only merge changes to the array itself from the complete array,
        // so if the array changed, include all of its values instead of only the changed ones
        const arrayChanged = isNewerVersion(this.getVersion(), version);
        return super.getChangesSince(arrayChanged ? undefined : version,
            (result, key, value): void => { result.v[key] = value; }
        );
    }

    /**
     * Overridden from parent
     * @returns {{_s: {id: String, u: string, t: String}}}
     */
    public getChangesResultObject(): SyncableArrayData {
        const result: any = super.getChangesResultObject();
        result._s.a = true;
        result.v = [];
        if (this.getRemoved().length) {
            result._s.ri = this.getRemoved();
        }
        return result as SyncableArrayData;
    }

    /**
     * Overridden from Syncable, merge changes for an array type
     * @param changes
     * @param changesSince The version the remote client sent changes since (null for all data)
     * @param clientState
     */
    public mergeChanges(changes: SyncableArrayData, changesSince: Version|null, clientState: ClientState): void {
        /*
         Assumptions:

         - changes = object with:
         _s: state object
         v: array of values

         - v: complete array, all items from the source client are present
         - v[i] can be primitive or object/array
         - object values may be sparse (don't contain child values)
         */

        if (changes && changes._s && Array.isArray(changes.v)) {
            // to detect whether merging changed this array
            const before = this.data.slice();
            const localTime = this.getTimeStamp();

            // decide on conflicts before merging, because merging changes the local version and time
            // the remote only sends the complete array if it changed since changesSince,
            // otherwise it is only there because something nested inside of it changed
            const complete: boolean = !changesSince || isNewerVersion(changes._s.u, changesSince);
            // the remote version of the array is newer than the last received
            const remoteChanged: boolean = complete && isNewerVersion(changes._s.u, clientState.lastReceived);
            const otherIsNewer: boolean =
                ( remoteChanged && (
                    // and the local data version is older the last local document version
                    // that was acknowledged by the remote (no conflict)
                    !isNewerVersion(this.getVersion(), clientState.lastAcknowledged) ||
                    // or the remote timestamp is not older than the local timestamp
                    // (conflict solved in favor of remote value)
                    (changes._s.t >= localTime)
                ));

            // remove items that were removed remotely
            // (the removal of items that were never here must also be passed on to other clients that have them)
            const unknownRemovals: string[] = [];
            if (Array.isArray(changes._s.ri)) {
                const removedIDs = this.getRemoved().map((removed) => removed.id);
                changes._s.ri?.forEach((removed: ArrayRemovedObject) => {
                    const index = this.indexOf(removed.id, 0, true);
                    if (index !== -1) {
                        this.splice(index, 1);
                    } else if (!removedIDs.includes(removed.id)) {
                        unknownRemovals.push(removed.id);
                    }
                }, this);
            }

            // maps value id to index
            const localIDs: IDMap = this.getIdMap();
            const remoteIDs: IDMap = {};

            // synchronize all value objects present in both local and remote
            changes.v.forEach((remoteValue: AnyWithState, remoteIndex: number): void => {
                if (remoteValue && remoteValue._s) {
                    remoteIDs[remoteValue._s.id] = remoteIndex;
                    const localIndex = localIDs[remoteValue._s.id];
                    if (localIndex !== undefined) {
                        const localValue = this.get(localIDs[remoteValue._s.id]);
                        localValue.mergeChanges(remoteValue, changesSince, clientState);
                    }
                }
            }, this);

            if (remoteChanged) {
                const sortedData = this.sortByRemote(changes.v);
                this.data.splice(0, this.data.length, ...sortedData);

                // the remote values in between the objects that exist on both sides,
                // including empty intervals, so values removed remotely are also removed locally
                const intervals: ValueInterval[] = [];
                let interval: AnyValue[] = [];
                let lastID: string|null = null;
                for (const remoteValue of changes.v) {
                    if (remoteValue && remoteValue._s && (localIDs[remoteValue._s.id] !== undefined)) {
                        intervals.push({ after: lastID, before: remoteValue._s.id, values: interval });
                        interval = [];
                        lastID = remoteValue._s.id;
                    } else {
                        // primitive value or object not occurring in both, remember for next step
                        interval.push(remoteValue);
                    }
                }
                intervals.push({ after: lastID, before: null, values: interval });

                // synchronize the intervals between the objects that exist on both sides
                if (otherIsNewer) {
                    while (intervals.length) {
                        this.mergeInterval(intervals.shift()!);
                    }
                } else {
                    // the local values win, but objects added remotely are kept, like local objects are kept above
                    for (const interval of intervals) this.addRemoteObjects(interval);
                }
            }

            // pass on the merged array to other clients, with the time of the change that won
            if (unknownRemovals.length || (before.length !== this.data.length) ||
                before.some((value, i) => value !== this.data[i])) {
                this.adoptChange(otherIsNewer ? changes._s.t : localTime);
            }
            if (unknownRemovals.length) {
                const state = this.getState();
                if (!Array.isArray(state.ri)) state.ri = [];
                for (const id of unknownRemovals) state.ri.push({id, r: state.u});
            }
            // if the other was removed, remove it here also, even if the local value is newer
            if (changes._s.r) this.remove(undefined, changes._s.t);
        }
    }

    /**
     * Sort the local data array based on the sorting order of the remote array
     * Does not update the local data.
     * @param remote Array of remote data
     * @return Array The sorted data
     */
    public sortByRemote(remote: AnyValue[]): AnyValue[] {
        const data = this.data;
        if (!Array.isArray(remote)) return data;
        const localIDs = this.getIdMap();
        // construct map of remote object ID's that also exist locally
        const sharedIDs: string[] = [];
        remote.forEach((remoteValue: AnyValue): void => {
            if (!remoteValue || !remoteValue._s) return;
            if (localIDs[remoteValue._s.id] === undefined) return;
            sharedIDs.push(remoteValue._s.id);
        }, this);
        // split local array into chunks
        const chunks: AnyValue[][] = [];
        let chunk: AnyValue[] = [];
        data.forEach((localValue: AnyValue): void => {
            // if the current value is a shared value, start a new chunk
            if (localValue && localValue._s &&
                (sharedIDs.includes(localValue._s.id))) {
                chunks.push(chunk);
                chunk = [localValue];
            } else {
                chunk.push(localValue);
            }
        }, this);
        if (chunk.length) chunks.push(chunk);
        // the values before the first shared object stay in front,
        // the chunks starting with a shared object are sorted by remote order
        const [first = [], ...rest] = chunks;
        rest.sort((a: AnyValue[], b: AnyValue[]): number =>
            sharedIDs.indexOf(a[0]._s.id) - sharedIDs.indexOf(b[0]._s.id));
        // concatenate chunks
        return [first, ...rest].flat();
    }

    /**
     * Merge a remote interval (= array of values) into a local range
     * @param {object} interval
     * A range between two syncable objects, null as id to specify array start/end
     * { after: string = id, before: string = id, data: array }
     */
    public mergeInterval(interval: ValueInterval): void {
        const start: number = interval.after ? (this.indexOf(interval.after, 0, true) + 1) : 0;
        const end: number = interval.before ? this.indexOf(interval.before, 0, true) : this.length();
        // take the local range of values corresponding to the interval
        const local: AnyValue[] = this.slice(start, end);
        // take the entire remote range of values, except objects removed locally (removing is final),
        // converted from the wire format (arrays are sent as {_s, v: [...]}, and must be converted to [...])
        const removedIDs = this.getRemoved().map((removed) => removed.id);
        const values: AnyValue[] = interval.values.filter((value) => !(value && value._s &&
            removedIDs.includes(value._s.id))).map((value) => {
            const syncable = makeSyncable(this.document, value, true);
            return (syncable instanceof Syncable) ? syncable.getInternalData() : syncable;
        });
        // add all local value objecs and arrays, but not primitives
        local.forEach((value: AnyValue): void => {
            if (value && value._s) values.push(value);
        });
        // replace the local value range by the augmented remote range
        this.data.splice(start, end - start, ...values);
    }

    /**
     * Add the objects of a remote interval that were added remotely to the end of the local range,
     * the same place where mergeInterval() keeps the local objects when the remote values win
     * (except objects removed locally, removing is final)
     * @param interval A range between two syncable objects, null as id to specify array start/end
     */
    public addRemoteObjects(interval: ValueInterval): void {
        const removedIDs = this.getRemoved().map((removed) => removed.id);
        const added: AnyValue[] = interval.values
            .filter((value) => value && value._s && !removedIDs.includes(value._s.id) &&
                (this.indexOf(value._s.id, 0, true) === -1))
            .map((value) => (makeSyncable(this.document, value, true) as Syncable).getInternalData());
        if (!added.length) return;
        const end: number = interval.before ? this.indexOf(interval.before, 0, true) : this.length();
        this.data.splice(end, 0, ...added);
    }

    /**
     * Returns object mapping value object id to index in array where it is found
     * @return object
     */
    public getIdMap(): IDMap {
        let localValue: Syncable;
        // build index mapping local object id's to positions
        const localIDs: IDMap = {};
        for (let i = 0; i < this.length(); i++) {
            localValue = this.get(String(i));
            if (localValue instanceof Syncable) {
                localIDs[localValue.getID()] = i;
            }
        }
        return localIDs;
    }

    /**
     * Remove the item / object at the specified index
     * @param index
     * @result {*} The removed value
     */
    public removeAt(index: number): any {
        const item: AnyValue = makeSyncable(this.document, this.data.splice(index, 1).pop());
        const result: any = makeRaw(item);
        const state: State = this.updateState();
        if (item instanceof Syncable) {
            item.remove();
            if (!Array.isArray(state.ri)) state.ri = [];
            state.ri.push({id: item.getID(), r: state.u});
        }
        return result;
    }

    /**
     * Overridden from Syncable, an object that is replaced is removed through splice(),
     * which passes on its removal to other clients
     */
    public set(key: string, value: any): boolean {
        if (/^\d+$/.test(key) && (this.get(key) instanceof Syncable)) {
            this.splice(Number(key), 1, value);
            return true;
        }
        return super.set(key, value);
    }

    /**
     * Returns the array of removed object id's
     * @returns {Array}
     */
    public getRemoved(): ArrayRemovedObject[] {
        const state = this.getState();
        return state ? (state.ri || []) : [];
    }

    /**
     * Returns the length of the array
     * @returns {number}
     */
    public length(): number {
        return this.data.length;
    }

    public forEach(callback: any, thisArg: any): void {
        this.data.forEach((value: any, index: number, arr: any[]): void => {
            value = makeSyncable(this.document, value);
            callback.call(thisArg, value, index, arr);
        }, this);
    }

    /**
     * Array.indexOf
     * @param searchElement
     * @param [fromIndex]
     * @param [isObjectID] true if the searchElement is the ID of an object
     * @returns {*}
     */
    public indexOf(searchElement: any, fromIndex: number, isObjectID?: boolean): number {
        if (searchElement instanceof Syncable) {
            searchElement = searchElement.getID();
            isObjectID = true;
        }
        if (isObjectID) {
            for (let i = 0; i < this.data.length; i++) {
                const value = this.get(String(i));
                if (value instanceof Syncable) {
                    if (value.getID() === searchElement) return i;
                }
            }
            return -1;
        } else {
            return this.data.indexOf(searchElement, fromIndex);
        }
    }

    public lastIndexOf(searchElement: any, fromIndex?: number): number {
        if (searchElement instanceof Syncable) {
            searchElement = searchElement.getInternalData();
        }
        return this.data.lastIndexOf(searchElement, fromIndex);
    }

    public pop(): any {
        const item: any = this.data.slice().pop();
        const index: number = this.lastIndexOf(item);
        this.removeAt(index);
        if (item && item._s) delete item._s;
        return item;
    }

    public push(...items: any[]): any {
        this.updateState();
        // create the state of new objects now, so they have the time at which they were added
        items.forEach((item) => makeSyncable(this.document, item));
        return this.data.push(...items);
    }

    public reverse(): any {
        this.updateState();
        this.data.reverse();
        return this;
    }

    public shift(): any {
        if (!this.data || !this.data.length) return null;
        const v = makeRaw(this.get("0"));
        this.removeAt(0);
        return v;
    }

    /**
     * array.splice()
     * @param index position to splice at
     * @param [howMany] number of elements to remove,
     * @param elements The elements to insert
     */
    public splice(index: number, howMany?: number, ...elements: any[]): any {
        const removed: any[] = [];
        while (howMany && howMany-- > 0) {
            removed.push(this.removeAt(index));
        }
        while (elements.length > 0) {
            this.data.splice(index, 0, null);
            this.set(String(index), elements.pop());
        }
        return removed;
    }

    /**
     * array.slice()
     * @param begin
     * @param [end]
     * @returns {Array}
     */
    public slice(begin: number, end: number): any[] {
        return this.data.slice(begin, end);
    }

    public unshift(element: any): any {
        this.updateState();
        // create the state of a new object now, so it has the time at which it was added
        makeSyncable(this.document, element);
        return this.data.unshift(element);
    }

    /**
     * Determines whether the specified callback function returns true for any element of an array.
     * @param callbackfn A function that accepts up to three arguments.
     *        The some method calls the callbackfn function for each element in array1
     *        until the callbackfn returns true, or until the end of the array.
     * @param thisArg An object to which the this keyword can refer in the callbackfn function.
     *        If thisArg is omitted, undefined is used as the this value.
     */
    public some(callbackfn: any, thisArg?: any): boolean {
        return this.getData().some(callbackfn, thisArg);
    }

    /**
     * Calls the specified callback function for all the elements in an array, in descending order.
     * The return value of the callback function is the accumulated result,
     * and is provided as an argument in the next call to the callback function.
     * @param callbackfn A function that accepts up to four arguments.
     * The reduceRight method calls the callbackfn function one time for each element in the array.
     * @param initialValue If initialValue is specified, it is used as the initial value to start the accumulation.
     * The first call to the callbackfn function provides this value as an argument instead of an array value.
     */
    public reduceRight(callbackfn: any, initialValue?: any): any {
        return this.getData().reduceRight(callbackfn, initialValue);
    }

    /**
     * Calls the specified callback function for all the elements in an array.
     * The return value of the callback function is the accumulated result,
     * and is provided as an argument in the next call to the callback function.
     * @param callbackfn A function that accepts up to four arguments.
     * The reduce method calls the callbackfn function one time for each element in the array.
     * @param initialValue If initialValue is specified, it is used as the initial value to start the accumulation.
     * The first call to the callbackfn function provides this value as an argument instead of an array value.
     */
    public reduce(callbackfn: any, initialValue?: any): any {
        return this.getData().reduce(callbackfn, initialValue);
    }

    /**
     * Calls a defined callback function on each element of an array,
     * and returns an array that contains the results.
     * @param callbackfn A function that accepts up to three arguments.
     * The map method calls the callbackfn function one time for each element in the array.
     * @param thisArg An object to which the this keyword can refer in the callbackfn function.
     * If thisArg is omitted, undefined is used as the this value.
     */
    public map<U>(callbackfn: (value: any, index: number, array: any[]) => U, thisArg?: any): U[] {
        return this.getData().map(callbackfn, thisArg);
    }

    /**
     * Adds all the elements of an array separated by the specified separator string.
     * @param separator A string used to separate one element of an array from the next in the resulting String.
     * If omitted, the array elements are separated with a comma.
     */
    public join(separator?: string): string {
        return this.getData().join(separator);
    }

    /**
     * Determines whether all the members of an array satisfy the specified test.
     * @param callbackfn A function that accepts up to three arguments.
     * The every method calls the callbackfn function for each element in array1 until the callbackfn returns false,
     * or until the end of the array.
     * @param thisArg An object to which the this keyword can refer in the callbackfn function.
     * If thisArg is omitted, undefined is used as the this value.
     */
    public every(callbackfn: any, thisArg?: any): boolean {
        return this.getData().every(callbackfn, thisArg);
    }

    /**
     * Returns a string that contains the concatenation of two or more strings.
     * @param items The strings to append to the end of the string.
     */
    public concat(...items: any[]): any[] {
        return this.getData().concat(...items);
    }

    /**
     * Sorts the elements of an array in place and returns the array
     * @param comparefn Optional compare function
     */
    public sort(comparefn?: any): any[] {
        comparefn = comparefn || ((a: any, b: any) => {
            if (String(a) < String(b)) return -1;
            if (String(a) > String(b)) return 1;
            return 0;
        });
        const wrapperFn = (a: AnyValue, b: AnyValue) => {
            return comparefn(makeRaw(a), makeRaw(b));
        };
        this.data.sort(wrapperFn);
        this.updateState();
        return this.getData();
    }
}

interface SyncableArrayData extends AnyWithState {
    _s: State;
    v: any[];
}

interface IDMap {
    [index: string]: number;
}

interface ValueInterval {
    after: ObjectID|null;
    before: ObjectID|null;
    values: AnyValue[];
}
