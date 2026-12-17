/**
 * The peer actions of the fuzzer: random edits on a client's Document (through its Syncables and its proxy, including
 * moves), synchronizing one client to another with getChanges/applyChanges, and replacing a client by a new one created
 * from a full snapshot (a client that rejoins, or a new device that joins).
 *
 * The library isn't imported here: the fuzzer patches Date before loading it, so everything this module needs from
 * the run (the random generator, the clock, the options, and the test for an array) is passed to peerActions.
 */
import type { Document } from "../../src/document.ts";
import type { AnyValue } from "../../src/types.ts";
import type { TabWorld } from "./tabs.ts";

/**
 * A step in a run: an edit on one client, a synchronization from one client to another, a client that joins anew
 * from a snapshot, or (with --tabs) a tab step or a network step (tabs.ts), which are given the run's tabs
 */
export interface Step {
    description: string;
    /** "network" for a network step, "tab" for a tab step: minimizing removes those first, in that order */
    layer?: "network" | "tab";
    /** for a synchronization: the clients it goes from and to */
    sync?: { from: number; to: number };
    /** for a join: the client that was replaced by a new one, and the client whose snapshot it joined from */
    join?: { client: number; from: number };
    /** smaller versions of the step (a tab step without one of its actions), which the minimizer tries */
    variants?: () => Step[];
    run: (clients: Document[], tabs: TabWorld|null) => void | Promise<void>;
}

/** What the peer actions take from the run */
export interface PeerContext {
    /** The run's random generator: a number from 0 to 1 */
    random: () => number;
    /** Advance the clock for a step on a client, and use that client's clock */
    tick: (client: number) => void;
    /** The share of edits that move an object or array */
    moves: number;
    /** Whether a value is a SyncableArray (of the library the fuzzer loaded) */
    isArray: (value: AnyValue) => boolean;
    /** Create a Document from a full changes object, as a new client with this id (minisync.create) */
    create: (changes: object, clientID: string) => Document;
}

/** The peer actions of a run */
export interface PeerActions {
    /** A random edit on a client, drawn from its current data */
    randomEdit: (clients: Document[], client: number) => Step;
    /** A synchronization from one client to another */
    syncStep: (from: number, to: number) => Step;
    /**
     * Replace a client by a new one with another id, created from a client's full snapshot: from its own, it rejoins
     * (and loses nothing), from another's, it is a new device (and the replaced client's unsynced edits are lost)
     */
    joinStep: (client: number, from: number, clientID: string) => Step;
    /**
     * Two clients both generate changes before either applies them (crossing messages):
     * first generates for second, second generates for first, then both apply
     */
    crossingStep: (first: number, second: number) => Step;
}

const json = (o: unknown) => JSON.parse(JSON.stringify(o));

/** Whether every value in a (sparse) value also occurs in the other value (the values of an array, in any position) */
function isSubset(part: unknown, whole: unknown): boolean {
    if (!part || (typeof part !== "object")) return part === whole;
    if (!whole || (typeof whole !== "object")) return false;
    if (Array.isArray(part)) return part.every((value) => (whole as unknown[]).some((other) => isSubset(value, other)));
    return Object.keys(part).every((key) =>
        Object.hasOwn(whole, key) && isSubset((part as Record<string, unknown>)[key], (whole as Record<string, unknown>)[key]));
}

/** Make the peer actions of a run */
export function peerActions(fuzz: PeerContext): PeerActions {
    const { random, tick, isArray } = fuzz;
    const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)];

    function syncStep(from: number, to: number): Step {
        return {
            description: `sync c${from} -> c${to}`,
            sync: { from, to },
            run: (clients) => {
                tick(to);
                const changes = clients[from].getChangesForClient(clients[to].getClientID());
                // a delta never contains more than everything
                if (changes.changes && !isSubset(changes.changes, clients[from].getChanges().changes)) {
                    throw new Error(`delta from c${from} to c${to} has values that a full snapshot doesn't have`);
                }
                clients[to].applyChanges(json(changes));
            }
        };
    }

    function joinStep(client: number, from: number, clientID: string): Step {
        return {
            description: (client === from) ? `c${client} rejoins as ${clientID}`
                : `c${client} is replaced by ${clientID}, joining from c${from}`,
            join: { client, from },
            run: (clients) => {
                tick(client);
                clients[client] = fuzz.create(json(clients[from].getChanges()), clientID);
            }
        };
    }

    function crossingStep(first: number, second: number): Step {
        return {
            description: `cross c${first} <-> c${second}`,
            sync: { from: first, to: second },
            run: (clients) => {
                // both generate changes before either applies them
                tick(first);
                const changesFirst = json(clients[first].getChangesForClient(clients[second].getClientID()));
                tick(second);
                const changesSecond = json(clients[second].getChangesForClient(clients[first].getClientID()));
                clients[first].applyChanges(changesSecond);
                clients[second].applyChanges(changesFirst);
            }
        };
    }

    /** Pick a random path to edit: a top-level key, or a path to an object or array nested inside of it */
    function randomPath(doc: Document): string {
        let path = "/" + pick(["a", "b", "c", "l", "m", "n"]);
        let value = doc.get(path);
        for (let depth = 0; (depth < 4) && (random() < 0.4); depth++) {
            if (!value || (typeof value.get !== "function")) break;
            const keys: string[] = isArray(value)
                ? Array.from({ length: value.length }, (_, i) => String(i))
                : Object.keys(value.getData());
            const nested = keys.filter((key) => {
                const child = value.get(pointerTo(key));
                return child && (typeof child.get === "function");
            });
            if (!nested.length) break;
            const key = pick(nested);
            path += pointerTo(key);
            value = value.get(pointerTo(key));
        }
        return path;
    }

    /** The JSON Pointer of a key, relative to its object or array */
    const pointerTo = (key: string): string => "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");

    /** Remove the value at a path (only for paths that end in an object key) */
    function removePath(doc: Document, path: string): void {
        const [parentPath, key] = splitPath(path);
        const parent = doc.get(parentPath);
        if (parent && (typeof parent.remove === "function") && !isArray(parent)) {
            parent.remove(key);
        }
    }

    /** Split a path in the path of its parent ("" for the document) and its key or array index */
    function splitPath(path: string): [string, string] {
        const slash = path.lastIndexOf("/");
        return [path.slice(0, slash), path.slice(slash + 1).replaceAll("~1", "/").replaceAll("~0", "~")];
    }

    /** Whether a path ends in an array index */
    const isIndexPath = (doc: Document, path: string): boolean => isArray(doc.get(splitPath(path)[0]));

    /** Whether a path is inside another path (or the same) */
    const isInside = (path: string, other: string) => (path === other) || path.startsWith(other + "/");

    /**
     * Make a random move of an object or array: in the same array or object, or into another one
     * (null if the path isn't an object or array)
     */
    function randomMove(clients: Document[], client: number, from: string): Step | null {
        const doc = clients[client];
        const value = doc.get(from);
        if (!value || (typeof value.get !== "function")) return null;
        const [parent] = splitPath(from);
        // half of the moves stay in the same parent (reordering an array, or renaming a key)
        let to = (random() < 0.5) ? parent : randomPath(doc);
        if (to !== "") {
            const container = doc.get(to);
            if (!container || (typeof container.get !== "function")) to = "";
        }
        if ((to !== "") && isInside(to, from)) return null;
        const target = (to === "") ? doc : doc.get(to);
        const toArray = isArray(target);
        const position = toArray ? Math.floor(random() * (target.length + 1)) : 0;
        const key = toArray ? "" : pick(["x", "y", "k" + Math.floor(random() * 15), "mv"]);
        const description = toArray ? `move("${from}", "${to}", ${position})` : `move("${from}", "${to}", "${key}")`;
        const [parentPath, last] = splitPath(from);
        const inArray = isIndexPath(doc, from);
        return {
            description: `c${client}.${description}`,
            run: (cs) => {
                tick(client);
                const d = cs[client];
                // when replaying, the move is skipped if the paths no longer resolve to an object or array
                const moved = d.get(from);
                const destination = (to === "") ? d : d.get(to);
                if (!moved || (typeof moved.get !== "function") || !destination || (typeof destination.get !== "function")) return;
                if (isArray(destination) !== toArray) return;
                const source = d.get(parentPath);
                // remove it, then put it in the other place (which moves it)
                const removed = inArray ? source.splice(Number(last), 1)[0] : source.remove(last);
                if (toArray) {
                    destination.splice(Math.min(position, destination.length), 0, removed);
                } else {
                    destination.set(pointerTo(key), removed);
                }
            }
        };
    }

    /** Make a random edit step, based on the current data of the client */
    function randomEdit(clients: Document[], client: number): Step {
        const key = randomPath(clients[client]);
        if (random() < fuzz.moves) {
            const move = randomMove(clients, client, key);
            if (move) return move;
        }
        const current = clients[client].get(key);
        const r = random();
        const edit = (description: string, run: (doc: Document) => void): Step => ({
            description: `c${client}.${description}`,
            run: (cs) => { tick(client); run(cs[client]); }
        });
        // removing a value, object or array (afterwards it is set again with the edits below)
        if (current !== undefined && !isIndexPath(clients[client], key) && random() < 0.1) {
            return edit(`remove("${key}")`, (doc) => removePath(doc, key));
        }
        // edits that refer to an index are skipped when replaying if the index no longer exists
        const array = (doc: Document) => {
            const value = doc.get(key);
            return isArray(value) ? value : null;
        };
        if (isArray(current)) {
            const index = Math.floor(random() * current.length);
            const value = pick<unknown>([1, 2, "x", { o: Math.floor(random() * 9) }, { o: 1, f: { x: 2 } }]);
            const number = Math.floor(random() * 9);
            const replacement = pick<unknown>([5, "s", { x: 1 }, [1, { o: 2 }]]);
            // changes through the proxy that only native arrays have
            if (random() < 0.15) {
                const length = Math.floor(random() * 40);
                const other = Math.floor(random() * current.length);
                const [description, run] = pick<[string, (proxy: AnyValue) => void]>([
                    [`length = ${length}`, (proxy) => { proxy.length = length; }],
                    [`fill(${JSON.stringify(value)}, ${index}, ${index + 2})`, (proxy) => proxy.fill(structuredClone(value), index, index + 2)],
                    [`copyWithin(${index}, ${other})`, (proxy) => proxy.copyWithin(index, other)],
                    [`delete [${index}]`, (proxy) => { delete proxy[index]; }],
                    ["sort()", (proxy) => proxy.sort()]
                ]);
                return edit(`get("${key}").getProxy().${description}`, (doc) => { const a = array(doc); if (a) run(a.getProxy()); });
            }
            if (r < 0.05) {
                const values = Array.from({ length: 10 }, (_, i) => (i % 2) ? i : { o: i });
                return edit(`get("${key}").push(...${JSON.stringify(values)})`,
                    (doc) => array(doc)?.push(...structuredClone(values)));
            } else if (r < 0.3) {
                return edit(`get("${key}").push(${JSON.stringify(value)})`,
                    (doc) => array(doc)?.push(structuredClone(value)));
            } else if ((r < 0.5) && current.length) {
                return edit(`get("${key}").splice(${index}, 1)`,
                    (doc) => { if (index < (array(doc)?.length ?? 0)) array(doc).splice(index, 1); });
            } else if ((r < 0.7) && current.length) {
                return edit(`set("${key}/${index}", ${number})`,
                    (doc) => { if (index < (array(doc)?.length ?? 0)) doc.set(`${key}/${index}`, number); });
            } else if (r < 0.8) {
                return edit(`set("${key}", [])`, (doc) => doc.set(key, []));
            } else {
                return edit(`set("${key}", ${JSON.stringify(replacement)})`,
                    (doc) => doc.set(key, structuredClone(replacement)));
            }
        } else if (current && (typeof current.get === "function")) {
            // the map gets many keys, the other objects a few
            const property = key.startsWith("/m") ? "k" + Math.floor(random() * 15) : pick(["x", "y"]);
            const number = Math.floor(random() * 9);
            const nested = pick<unknown>([{ x: number }, { x: 1, y: { z: number } }, [number, { o: 1 }]]);
            const replacement = pick<unknown>([[1, 2], [{ o: 1 }, 3], 7]);
            // edits on the object are skipped when replaying if it is no longer an object
            const object = (doc: Document) => {
                const value = doc.get(key);
                return (value && (typeof value.get === "function") && !isArray(value)) ? value : null;
            };
            if (r < 0.4) {
                return edit(`set("${key}/${property}", ${number})`,
                    (doc) => { if (object(doc)) doc.set(`${key}/${property}`, number); });
            } else if (r < 0.55) {
                return edit(`set("${key}/${property}", ${JSON.stringify(nested)})`,
                    (doc) => { if (object(doc)) doc.set(`${key}/${property}`, structuredClone(nested)); });
            } else if (r < 0.75) {
                return edit(`get("${key}").remove("${property}")`, (doc) => object(doc)?.remove(property));
            } else {
                return edit(`set("${key}", ${JSON.stringify(replacement)})`,
                    (doc) => doc.set(key, structuredClone(replacement)));
            }
        } else {
            const value = pick<unknown>([1, "s", { x: 1 }, [1, 2], [{ o: 1 }, "p"], []]);
            return edit(`set("${key}", ${JSON.stringify(value)})`, (doc) => doc.set(key, structuredClone(value)));
        }
    }

    return { randomEdit, syncStep, joinStep, crossingStep };
}
