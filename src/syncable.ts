import { isNewerVersion, nextVersion } from "./base64.ts";
import {Document} from "./document.ts";
import {
    type AnyValue, type AnyWithState, type ArrayRemovedObject, type ArrayWithState,
    type ClientState, type KeyStates, type ObjectID, type State, type Timestamp, type Version,
} from "./types.ts";
import { dateToString, latestTime, nextTime } from "./time-utils.ts";
import * as uid from "./uid.ts";

// the first version of a document, the version objects without a creation version were created in
const FIRST_VERSION: Version = nextVersion(undefined, 10);

/**
 * JSON object wrapper which tracks changes inside the JSON object
 */
export class Syncable {

    // the Document this Syncable exists in
    protected document!: Document;
    // the data this Syncable wraps
    protected data!: AnyWithState;
    // the proxy for the data (one per object, so the same object always gives the same proxy)
    private proxy?: AnyValue;

    /**
     * Syncable class constructor, wraps one synchronizing object in a document
     * @param document The master document this is linked to
     * @param data The data object it wraps
     * @param restore True if restoring from changes object
     */
    constructor(document?: Document, data?: object, restore?: boolean) {
        if (document) this.setDocument(document);
        if (data) this.setData(data, restore);
    }

    /**
     * Return the raw data object inside this Syncable
     * Is recursive, so the data object returned contains only the raw data
     * @returns {Object|Array|Number|String|Boolean}
     */
    public getData(): AnyValue {
        if (this.isRemoved()) return null;
        if (typeof this.data !== "object") return this.data;
        const result: Record<string, unknown> = {};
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
        return result;
    }

    /**
     * Return the internal data object, without converting back to normal form
     * @returns {*}
     * @internal
     */
    public getInternalData(): AnyWithState {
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
        state.t = nextTime(state.t);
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
    public getProxy(): AnyValue {
        if (this.proxy) return this.proxy;
        this.proxy = new Proxy(this.data, {
            get: (target: AnyWithState, property: string) => {
                if (property === "_s") return undefined;
                // if we're trying to call a method
                if (typeof this.data[property] === "function") {
                    const method = (this as unknown as Record<string, unknown>)[property];
                    // do we have a Syncable variation of that method? call that instead
                    if (typeof method === "function") {
                        return (...args: unknown[]) => method.apply(this, args);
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
            set: (target: AnyWithState, property: string, value: unknown) => {
                return this.set(property, value);
            },
            ownKeys: (target: AnyWithState) => {
                const keys: string[] = Object.getOwnPropertyNames(target);
                return keys.filter((value: string) => value !== "_s");
            },
            has: (target: AnyWithState, property: string) => {
                if (property === "_s") return false;
                return property in target;
            },
            setPrototypeOf: () => {
                throw new Error("setPrototypeOf not supported on minisync objects");
            },
            defineProperty: () => {
                throw new Error("defineProperty not supported on minisync objects");
            },
            deleteProperty: (target: AnyWithState, property: string) => {
                return this.remove(property);
            }
        });
        proxyWrappers.set(this.proxy, this);
        return this.proxy;
    }

    /**
     * Set a property on the data object, incrementing the version marker
     * @param key dot-separated property path
     * @param value
     */
    public set(key: string, value: unknown): boolean {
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
            const time = nextTime(keyTime(this.data, key));
            this.updateState();
            if (stateOf(this.data[key])) this.document.invalidateIndex();
            // the inserted value is created in the new version
            this.data[key] = prepareInsert(this.document, value);
            this.setKeyTime(key, time);
            return true;
        }
        return false;
    }

    /**
     * Record the time a key was set or removed, which decides conflicts between changes of that key,
     * and the version it changed in (the current version of this object), which decides whether to send it
     * @param key
     * @param time
     * @param [removed] whether the key was removed
     */
    protected setKeyTime(key: string, time: Timestamp, removed?: boolean): void {
        const state = this.getState();
        const [states, otherStates] = removed ? [state.rk ??= {}, state.k] : [state.k ??= {}, state.rk];
        states[key] = [time, state.u];
        if (otherStates) delete otherStates[key];
    }

    /**
     * Whether a value of this object changed since a version
     * @param key
     * @param version
     */
    protected keyChangedSince(key: string, version: Version): boolean {
        return isNewerVersion(keyVersion(this.getState(), key), version);
    }

    /**
     * Get a property from the data object
     * @param key dot-separated property path
     * @param [ifRemoved] also return it if it was removed
     * @returns {Syncable|SyncableArray|any}
     */
    public get(key: string|number, ifRemoved?: boolean): AnyValue {
        const keyParts = String(key).split(".");
        key = keyParts.shift() || '';
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks down the path, starting here
        let parent: Syncable|null = this;
        // [1], foo[1], foo[1][2]
        if (key.includes("[")) {
            // foo[1], foo[1][2]
            if (key.indexOf("[") > 0) {
                // strip off "foo", keep [1], [1][2]
                parent = parent.get(key.split("[").shift()!);
                key = key.slice(key.indexOf("["));
            }
            // copy out last array index
            const index = key.slice(0, key.length - 1).split("[").pop()!;
            // if there are nested indices (e.g. [1][2])
            if (key.split("[").length > 2) {
                key = key.split("[").slice(0, -1).join("[");
                parent = parent?.get(key);
            }
            key = index;
        }
        let value = makeSyncable(this.document, parent?.getInternalData()?.[key]);
        if (value && keyParts.length) {
            value = (value as Syncable).get(keyParts.join("."));
        }
        // don't return removed values
        if ((value instanceof Syncable) && value.isRemoved() && !ifRemoved) value = null;
        return value;
    }

    /**
     * Remote this object or one of its child properties
     * @param [key] the child property to remove, or none to remove this object
     * @return true if the remove was successful
     */
    public remove(key?: string): boolean {
        if (!key) {
            if (!this.isRemoved()) {
                const state = this.getState();
                state.r = this.document.nextDocVersion();
                state.t = dateToString(new Date());
                this.document.invalidateIndex();
                return true;
            }
        } else if (Object.hasOwn(this.data, key)) {
            // the time of the removal is kept, so it is passed on and wins over older changes of the key
            const time = nextTime(keyTime(this.data, key));
            this.updateState();
            if (stateOf(this.data[key])) this.document.invalidateIndex();
            delete this.data[key];
            this.setKeyTime(key, time, true);
            return true;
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
        resultSetter?: (result: AnyWithState, key: string, value: unknown) => void
    ): AnyWithState|null {
        // without a version this is a full snapshot, which includes everything,
        // also empty objects and objects that were never changed locally (version null after merging)
        // if this object changed or was removed since that version, it must be passed on,
        // even if it has no values left (they were all removed)
        let result = (!version || isNewerVersion(this.getVersion(), version) || isNewerVersion(this.isRemoved(), version))
            ? this.getChangesResultObject(version) : null;
        for (const key in this.data) {
            if (Object.hasOwn(this.data, key) && (key !== "_s")) {
                let value = this.get(key, true);
                if (value instanceof Syncable) {
                    value = value.getChangesSince(version);
                    if (value !== null) {
                        if (!result) result = this.getChangesResultObject(version);
                        if (!resultSetter) {
                            result[key] = value;
                        } else {
                            resultSetter(result, key, value);
                        }
                    }
                } else {
                    if (!version || this.keyChangedSince(key, version)) {
                        if (!result) result = this.getChangesResultObject(version);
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
     * @param [version] the version changes are reported since (only key changes since then are included)
     * @returns {{_s: {id: String, u: string, t: String}}}
     */
    public getChangesResultObject(version?: Version): AnyWithState {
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
        const state = this.getState();
        if (state.c) result._s.c = state.c;
        const k = keyStatesSince(state.k, version);
        if (k) result._s.k = k;
        const rk = keyStatesSince(state.rk, version);
        if (rk) result._s.rk = rk;
        return result;
    }

    /**
     * Merge the changes of the remote value object with the local value object
     * @protected
     * @param changes Object containing all the key/value pairs to update
     * @param changesSince The version the remote client sent changes since (null for all data)
     * @param clientState Client state for the client we're synchronizing from
     */
    protected mergeChanges(changes: AnyWithState, changesSince: Version|null, clientState: ClientState): void {
        if (!changes?._s) return;
        // the keys the remote sent, and the keys it removed
        const keys = new Set([...Object.keys(changes), ...Object.keys(changes._s.rk ?? {})]);
        keys.delete("_s");
        // the keys that were changed by merging, with the time of their change, and whether they were removed
        const merged: [string, Timestamp, boolean][] = [];
        for (const key of keys) {
            const remoteValue: unknown = Object.hasOwn(changes, key) ? changes[key] : undefined;
            const remoteState = stateOf(remoteValue);
            const remoteTime = keyTime(changes, key)!;
            const localValue: unknown = this.data[key];
            const localState = stateOf(localValue);
            const localTime = keyTime(this.data, key);
            // the same object on both sides (set at the same time): merge the changes inside of it
            if (localState && remoteState && (localState.id === remoteState.id)) {
                const child: Syncable = this.get(key, true);
                // removing is final: ignore remote changes to an object that was removed locally
                if (!child.isRemoved()) child.mergeChanges(remoteValue as AnyWithState, changesSince, clientState);
                continue;
            }
            // otherwise the newest change of the key wins, setting or removing it
            // (if they are just as new, a fixed choice between them is made)
            if ((localTime !== undefined) && ((remoteTime < localTime) ||
                ((remoteTime === localTime) && (valueOrder(remoteValue) <= valueOrder(localValue))))) continue;
            if (remoteValue === undefined) {
                delete this.data[key];
            } else if (remoteState) {
                // an object is only sent with its values if it changed since changesSince
                if (changesSince && !isNewerVersion(remoteState.u, changesSince)) continue;
                this.data[key] = this.createFromRemote(remoteValue, changesSince, clientState);
            } else {
                this.data[key] = remoteValue;
            }
            merged.push([key, remoteTime, remoteValue === undefined]);
        }
        if (merged.length) {
            // pass on the merged changes to other clients, with the time of the newest change
            this.adoptChange(merged.reduce((newest, [, time]) => latestTime(newest, time), this.getTimeStamp()));
            // the merged keys changed in the version they were merged in
            for (const [key, time, removed] of merged) this.setKeyTime(key, time, removed);
        }
        // if the other was removed, remove it here also,
        // even if the local value is newer
        if (changes._s.r) this.remove();
    }

    /**
     * Create a local object or array for a remote one (other values are returned as they are):
     * the same object as the remote one, never changed locally (version null),
     * with the remote values merged into it as if nothing was received from the remote before
     * (otherwise its values that didn't change since the last received version are not copied)
     * @param remoteValue The remote object, in the format of a changes object
     * @param changesSince The version the remote client sent changes since (null for all data)
     * @param clientState Client state for the client we're synchronizing from
     * @returns The internal data of the created object
     */
    protected createFromRemote(remoteValue: unknown, changesSince: Version|null, clientState: ClientState): unknown {
        const remoteState = stateOf(remoteValue);
        if (!remoteState) return remoteValue;
        const created = ((remoteState.a) ? [] : {}) as { _s?: object };
        created._s = { id: remoteState.id, u: null, t: remoteState.t };
        const child = makeSyncable(this.document, created) as Syncable;
        child.mergeChanges(remoteValue as AnyWithState, changesSince, { clientID: clientState.clientID });
        // the new object must be passed on to other clients, so record its timestamp was the remote's timestamp
        child.adoptChange(remoteState.t);
        return created;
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
     * Returns the Syncable for an object or array in the document, other values as they are
     * @param value
     */
    protected wrap(value: unknown): unknown {
        return makeSyncable(this.document, value);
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
    protected setData(data: object|null, restore?: boolean): void {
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

// the Syncable of each proxy made by getProxy()
const proxyWrappers = new WeakMap<object, Syncable>();

/**
 * Wraps an object or array in a Syncable, other values are returned as they are
 * (an object always gets the same Syncable)
 */
function makeSyncable(document: Document, data: unknown, restore?: boolean): unknown {
    if (!data || (typeof data !== "object") || (data instanceof Syncable)) return data;
    const cached = restore ? undefined : document.wrappers.get(data);
    if (cached) return cached;
    const wrapper = (Array.isArray(data) || (restore && stateOf(data)?.a))
        ? new SyncableArray(document, data as SyncableArrayData | unknown[], restore)
        : new Syncable(document, data, restore);
    document.wrappers.set(wrapper.getInternalData(), wrapper);
    return wrapper;
}

/**
 * Returns the Syncable for a Syncable or a proxy made by getProxy(), undefined for other values
 */
function toSyncable(value: unknown): Syncable|undefined {
    if (value instanceof Syncable) return value;
    return (value && (typeof value === "object")) ? proxyWrappers.get(value) : undefined;
}

function makeRaw(data: unknown): unknown {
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
    constructor(document: Document, data: SyncableArrayData | unknown[], restore?: boolean) {
        if (restore) {
            const arrayObj = data as SyncableArrayData;
            // the values get the state of the array before they are wrapped (otherwise a new state is made for them)
            const values = arrayObj.v as ArrayWithState;
            values._s = arrayObj._s;
            super(document, values, restore);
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
    public getData(): AnyValue[] {
        let result: unknown[] = [];
        if (Array.isArray(this.data)) {
            // make a copy, and recurse
            result = this.data.slice();
            result.forEach((value, i) => {
                const v = makeSyncable(this.document, value);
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
            (result, key, value): void => { (result as SyncableArrayData).v[Number(key)] = value; }
        );
    }

    /**
     * Overridden from parent, arrays merge by position instead of by key
     */
    protected setKeyTime(): void {
        // no key times for arrays
    }

    /**
     * Overridden from parent, the values of an array changed if the array changed
     */
    protected keyChangedSince(key: string, version: Version): boolean {
        return isNewerVersion(this.getVersion(), version);
    }

    /**
     * Overridden from parent
     * @returns {{_s: {id: String, u: string, t: String}}}
     */
    public getChangesResultObject(version?: Version): SyncableArrayData {
        const result = super.getChangesResultObject(version) as SyncableArrayData;
        result._s.a = true;
        result.v = [];
        if (this.getRemoved().length) {
            result._s.ri = this.getRemoved();
        }
        return result;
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

            // did we receive the complete array or a sparse version?
            // the remote only sends the complete array if it changed since changesSince,
            // otherwise it is only there because something nested inside of it changed
            const complete: boolean = !changesSince || isNewerVersion(changes._s.u, changesSince);
            // is the remote version of the array newer than what we last received of them?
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
            const remoteRemoved = new Set((changes._s.ri ?? []).map((removed: ArrayRemovedObject) => removed.id));
            // ids we never saw before but were removed remotely (and need to be passed on to the peers)
            const unknownRemovals = new Set(remoteRemoved);
            for (const removed of this.getRemoved()) unknownRemovals.delete(removed.id);
            if (remoteRemoved.size) {
                const removedHere: unknown[] = [];
                replaceValues(this.data, this.data.filter((value) => {
                    const id = stateOf(value)?.id;
                    if ((id === undefined) || !remoteRemoved.has(id)) return true;
                    removedHere.push(value);
                    unknownRemovals.delete(id);
                    return false;
                }));
                if (removedHere.length) this.markRemoved(removedHere);
            }

            // the local objects by id
            const localObjects = new Map<ObjectID, unknown>();
            for (const value of this.data) {
                const state = stateOf(value);
                if (state) localObjects.set(state.id, value);
            }

            // synchronize all value objects present in both local and remote
            for (const remoteValue of changes.v) {
                const remoteState = stateOf(remoteValue);
                const localValue = remoteState && localObjects.get(remoteState.id);
                if (localValue) {
                    const child: AnyValue = this.wrap(localValue);
                    child.mergeChanges(remoteValue, changesSince, clientState);
                }
            }

            // merge reorderings
            if (remoteChanged) {
                // the remote values in between the objects that exist on both sides,
                // including empty intervals, so values removed remotely are also removed locally
                const intervals: ValueInterval[] = [];
                let interval: unknown[] = [];
                let lastID: string|null = null;
                for (const remoteValue of changes.v) {
                    const remoteState = stateOf(remoteValue);
                    if (remoteState && localObjects.has(remoteState.id)) {
                        intervals.push({ after: lastID, before: remoteState.id, values: interval });
                        interval = [];
                        lastID = remoteState.id;
                    } else {
                        // primitive value or object not occurring in both, remember for next step
                        interval.push(remoteValue);
                    }
                }
                intervals.push({ after: lastID, before: null, values: interval });

                // the local values in between the objects that exist on both sides, by the id of the object before them
                // (null for the values before the first one): they stay behind that object when it is moved
                const shared = new Set(intervals.map((interval) => interval.before));
                const ranges = new Map<ObjectID|null, unknown[]>([[null, []]]);
                let range = ranges.get(null)!;
                for (const value of this.data) {
                    const id = stateOf(value)?.id;
                    if ((id !== undefined) && shared.has(id)) {
                        ranges.set(id, range = []);
                    } else {
                        range.push(value);
                    }
                }

                // put the objects that exist on both sides in the remote order,
                // with each interval between them merged with the corresponding local range
                const removedIDs = new Set(this.getRemoved().map((removed) => removed.id));
                const merged: unknown[] = [];
                for (const interval of intervals) {
                    const local = ranges.get(interval.after)!;
                    const values = otherIsNewer
                        ? this.mergeInterval(interval, local, removedIDs, clientState)
                        // the local values win, but objects added remotely are kept, like local objects are kept above
                        : this.addRemoteObjects(interval, local, removedIDs, clientState);
                    for (const value of values) merged.push(value);
                    if (interval.before !== null) merged.push(localObjects.get(interval.before));
                }
                replaceValues(this.data, merged);
            }

            // pass on the merged array to other clients, with the time of the change that won
            // (also a newer remote change that didn't change the values here, so its time is passed on)
            if (unknownRemovals.size || (before.length !== this.data.length) ||
                before.some((value, i) => value !== this.data[i]) || (otherIsNewer && (changes._s.t > localTime))) {
                this.adoptChange(otherIsNewer ? changes._s.t : localTime);
            }
            if (unknownRemovals.size) {
                const state = this.getState();
                if (!Array.isArray(state.ri)) state.ri = [];
                for (const id of unknownRemovals) state.ri.push({id, r: state.u});
            }
            // if the other was removed, remove it here also, even if the local value is newer
            if (changes._s.r) this.remove();
        }
    }

    /**
     * Merge a remote interval (= array of values) with the corresponding local range, when the remote values win
     * @param interval A range between two syncable objects, null as id to specify array start/end
     * @param local The local values in the range
     * @param removedIDs The ids of the objects removed locally (removing is final, they are not added again)
     * @param clientState Client state for the client we're synchronizing from
     * @returns The merged values: the remote values, followed by the local objects and arrays (but not primitives)
     */
    public mergeInterval(
        interval: ValueInterval, local: unknown[], removedIDs: Set<ObjectID>, clientState: ClientState
    ): unknown[] {
        // take the entire remote range of values, except objects removed locally,
        // with objects and arrays created locally from the wire format (complete, the array changed remotely)
        const values: unknown[] = interval.values
            .filter((value) => !removedIDs.has(stateOf(value)?.id as ObjectID))
            .map((value) => this.createFromRemote(value, null, clientState));
        // add all local value objects and arrays, but not primitives
        for (const value of local) {
            if (stateOf(value)) values.push(value);
        }
        return values;
    }

    /**
     * Merge a remote interval with the corresponding local range, when the local values win:
     * the objects that were added remotely are added to the end of the local range,
     * the same place where mergeInterval() keeps the local objects when the remote values win
     * @param interval A range between two syncable objects, null as id to specify array start/end
     * @param local The local values in the range
     * @param removedIDs The ids of the objects removed locally (removing is final, they are not added again)
     * @param clientState Client state for the client we're synchronizing from
     * @returns The merged values
     */
    public addRemoteObjects(
        interval: ValueInterval, local: unknown[], removedIDs: Set<ObjectID>, clientState: ClientState
    ): unknown[] {
        const added: unknown[] = interval.values
            .filter((value) => {
                const state = stateOf(value);
                return state && !removedIDs.has(state.id);
            })
            .map((value) => this.createFromRemote(value, null, clientState));
        return [...local, ...added];
    }

    /**
     * Remove the item / object at the specified index
     * @param index
     * @result {*} The removed value
     */
    public removeAt(index: number): AnyValue {
        const [value] = this.data.splice(index, 1);
        const result = makeRaw(makeSyncable(this.document, value));
        this.markRemoved([value]);
        return result;
    }

    /**
     * Record the removal of values that were taken out of the array: the array changed,
     * and the objects among them are removed, which is passed on to other clients
     * @param values
     */
    private markRemoved(values: unknown[]): void {
        const state: State = this.updateState();
        for (const value of values) {
            const item = makeSyncable(this.document, value);
            if (item instanceof Syncable) {
                item.remove();
                if (!Array.isArray(state.ri)) state.ri = [];
                state.ri.push({id: item.getID(), r: state.u});
            }
        }
    }

    /**
     * Overridden from Syncable, an object that is replaced is removed through splice(),
     * which passes on its removal to other clients
     */
    public set(key: string, value: unknown): boolean {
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

    public forEach(callback: (value: AnyValue, index: number, array: AnyValue[]) => void, thisArg?: unknown): void {
        this.data.forEach((value: unknown, index: number, arr: unknown[]): void => {
            callback.call(thisArg, makeSyncable(this.document, value), index, arr);
        }, this);
    }

    /**
     * Array.indexOf
     * @param searchElement
     * @param [fromIndex]
     * @param [isObjectID] true if the searchElement is the ID of an object
     * @returns {*}
     */
    public indexOf(searchElement: unknown, fromIndex?: number, isObjectID?: boolean): number {
        if (isObjectID) {
            return this.data.findIndex((value, i) => (i >= (fromIndex ?? 0)) && (stateOf(value)?.id === searchElement));
        }
        return this.data.indexOf(toSyncable(searchElement)?.getInternalData() ?? searchElement, fromIndex);
    }

    public lastIndexOf(searchElement: unknown, fromIndex?: number): number {
        searchElement = toSyncable(searchElement)?.getInternalData() ?? searchElement;
        return (fromIndex === undefined)
            ? this.data.lastIndexOf(searchElement)
            : this.data.lastIndexOf(searchElement, fromIndex);
    }

    public pop(): AnyValue {
        const item = this.data.slice().pop();
        const index: number = this.lastIndexOf(item);
        this.removeAt(index);
        if (stateOf(item)) delete (item as Partial<AnyWithState>)._s;
        return item;
    }

    public push(...items: unknown[]): number {
        this.updateState();
        return this.data.push(...items.map((item) => prepareInsert(this.document, item)));
    }

    public reverse(): this {
        this.updateState();
        this.data.reverse();
        return this;
    }

    public shift(): AnyValue {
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
    public splice(index: number, howMany?: number, ...elements: unknown[]): AnyValue[] {
        const removed: unknown[] = [];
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
    public slice(begin: number, end: number): AnyValue[] {
        return this.data.slice(begin, end);
    }

    public unshift(element: unknown): number {
        this.updateState();
        return this.data.unshift(prepareInsert(this.document, element));
    }

    /**
     * Determines whether the specified callback function returns true for any element of an array.
     * @param callbackfn A function that accepts up to three arguments.
     *        The some method calls the callbackfn function for each element in array1
     *        until the callbackfn returns true, or until the end of the array.
     * @param thisArg An object to which the this keyword can refer in the callbackfn function.
     *        If thisArg is omitted, undefined is used as the this value.
     */
    public some(callbackfn: (value: AnyValue, index: number, array: AnyValue[]) => unknown, thisArg?: unknown): boolean {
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
    public reduceRight(callbackfn: ReduceCallback, initialValue?: AnyValue): AnyValue {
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
    public reduce(callbackfn: ReduceCallback, initialValue?: AnyValue): AnyValue {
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
    public map<U>(callbackfn: (value: AnyValue, index: number, array: AnyValue[]) => U, thisArg?: unknown): U[] {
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
    public every(callbackfn: (value: AnyValue, index: number, array: AnyValue[]) => unknown, thisArg?: unknown): boolean {
        return this.getData().every(callbackfn, thisArg);
    }

    /**
     * Returns a string that contains the concatenation of two or more strings.
     * @param items The strings to append to the end of the string.
     */
    public concat(...items: unknown[]): AnyValue[] {
        return this.getData().concat(...items);
    }

    /**
     * Sorts the elements of an array in place and returns the array
     * @param comparefn Optional compare function
     */
    public sort(comparefn?: (a: AnyValue, b: AnyValue) => number): AnyValue[] {
        const compare = comparefn || ((a: unknown, b: unknown) => {
            if (String(a) < String(b)) return -1;
            if (String(a) > String(b)) return 1;
            return 0;
        });
        const wrapperFn = (a: unknown, b: unknown) => {
            return compare(makeRaw(a), makeRaw(b));
        };
        this.data.sort(wrapperFn);
        this.updateState();
        return this.getData();
    }
}

interface SyncableArrayData extends AnyWithState {
    _s: State;
    v: unknown[];
}

type ReduceCallback = (previousValue: AnyValue, currentValue: AnyValue, currentIndex: number, array: AnyValue[]) => AnyValue;

interface ValueInterval {
    after: ObjectID|null;
    before: ObjectID|null;
    values: unknown[];
}

/**
 * Returns the time a key of an object was last set or removed
 * @param data the object data, with its state
 * @param key
 * @returns the time ("" if it wasn't set since the object was created), undefined if it was never set
 */
function keyTime(data: AnyWithState, key: string): Timestamp|undefined {
    const state = data._s;
    if (Object.hasOwn(data, key)) return state.k?.[key]?.[0] ?? "";
    return state.rk?.[key]?.[0];
}

/**
 * Returns the version a key of an object was last set or removed in,
 * a key that wasn't set since the object was created changed in the version the object was created in
 */
function keyVersion(state: State, key: string): Version {
    return state.k?.[key]?.[1] ?? state.rk?.[key]?.[1] ?? state.c ?? FIRST_VERSION;
}

/**
 * Returns a copy of the key states that changed since a version (all of them if no version), null if none did
 */
function keyStatesSince(states: KeyStates|undefined, version?: Version): KeyStates|null {
    if (!states) return null;
    const result = Object.fromEntries(Object.entries(states).filter(([, [, v]]) => !version || isNewerVersion(v, version)));
    return Object.keys(result).length ? result : null;
}

/**
 * Prepare a value to be inserted in a document: objects and arrays are copied (the document never shares data
 * with the caller or with another place in the document), and get a state that they were created in the current version
 */
function prepareInsert(document: Document, value: unknown): unknown {
    const wrapper = toSyncable(value);
    if (wrapper) value = wrapper.getData();
    else if (value && (typeof value === "object")) value = copyData(value);
    else return value;
    initState(document, value, true);
    document.invalidateIndex();
    return value;
}

/**
 * Replace the values of an array (without passing them as arguments, which fails for very large arrays)
 */
function replaceValues(array: unknown[], values: unknown[]): void {
    array.length = values.length;
    for (let i = 0; i < values.length; i++) array[i] = values[i];
}

/**
 * Returns a copy of JSON data, without any minisync state in it (the copy gets its own state)
 */
export function copyData<T>(value: T): T {
    return JSON.parse(JSON.stringify(value, (key, v: unknown) => (key === "_s") ? undefined : v));
}

/**
 * Create the state of all objects and arrays inside a value that don't have one yet,
 * so they are created in the current version of the document
 * @param document
 * @param value
 * @param [created] the objects were created after the document (record the version they were created in)
 */
export function initState(document: Document, value: unknown, created?: boolean): void {
    if (!value || (typeof value !== "object")) return;
    const data = value as Partial<AnyWithState>;
    if (!data._s) {
        const version = document.getDocVersion();
        data._s = { id: uid.next(), u: version, t: dateToString(new Date()) };
        if (created) data._s.c = version;
    }
    for (const key in data) {
        if (Object.hasOwn(data, key) && (key !== "_s")) initState(document, data[key], created);
    }
}

/**
 * An arbitrary but fixed order of the values of a key (undefined is removed), to choose between changes that are just as new
 * (removing comes first, so setting a key again in the second it was removed wins)
 */
function valueOrder(value: unknown): string {
    if (value === undefined) return "";
    const state = stateOf(value);
    return state ? "o" + state.id : "v" + JSON.stringify(value);
}

/**
 * Returns the state of an object or array value, undefined for other values
 */
function stateOf(value: unknown): State|undefined {
    return (value && (typeof value === "object")) ? (value as Partial<AnyWithState>)._s : undefined;
}
