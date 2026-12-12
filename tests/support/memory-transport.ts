/**
 * The reference transport: a server, a mirror's connection to it, and the wire in between, all in memory.
 *
 * What it is for
 * - Testing the Mirror (src/mirror.ts) and fuzzing tabs and peers together, without real sockets or service workers,
 *   and with full control over timing and failures.
 * - Showing how to build a real transport. Each piece below has the shape of the real thing it stands in for.
 *
 * The three pieces, and what they stand for
 *
 *   MemoryAuthority  the server, or the service worker, that holds the Document. Only it edits the Document.
 *                    connect(clientId) → one doc.stream() for that client; send(clientId, batch) → doc.applyPatch.
 *   MemoryTransport  the client end of the wire: what a tab runs, the WebSocket or postMessage code. It implements
 *                    the Transport interface (src/types.ts) that a Mirror is given.
 *   MemoryNetwork    the wire itself. It decides when each thing arrives, and can lose sends and replies. Nothing
 *                    arrives until a spec (or the fuzzer) steps it, so every run is reproducible.
 *
 *          Mirror (one per tab)
 *            │ ▲
 *     send() │ │ messages (a snapshot, then every change)
 *            ▼ │
 *   ┌────────────────────┐         ┌────────────────┐         ┌──────────────────────────────┐
 *   │ MemoryTransport    │ ──up──► │                │ ──────► │ MemoryAuthority              │
 *   │ "tab-1"            │         │ MemoryNetwork  │         │   connect("tab-1") → stream  │
 *   │                    │ ◄─down─ │ (steps, delays,│ ◄────── │   send("tab-1", batch)       │
 *   │                    │ ◄reply─ │  losses)       │         │         │ ▲                  │
 *   └────────────────────┘         └────────────────┘         │         ▼ │ doc.stream()     │
 *                                                             │      Document                │
 *                                                             └──────────────────────────────┘
 *
 * Every client has three links on the network, and each link keeps its order:
 *   up     the transport's connect requests and sends, to the authority
 *   down   the authority's stream messages, and its "reconnect" notice after a restart
 *   reply  the answer to each send: resolved when applied, a PatchError when refused
 *
 * One edit, start to end
 * 1. The mirror calls transport.send(batch). The batch goes on the up link.
 * 2. When it arrives, authority.send applies it (doc.applyPatch). The answer goes on the reply link, and the
 *    Document's change message goes out on every client's stream, onto each one's down link.
 * 3. Each transport delivers what arrives to its `messages`. The sending mirror sees its own change message and
 *    its reply, in either order, as on a real wire.
 *
 * Using it in a spec
 *
 *   const network = new MemoryNetwork({ seed: 7, maxDelay: 3 });
 *   const authority = memoryAuthority(minisync.create({ rows: [] }));
 *   const transport = memoryTransport(authority, { network, clientId: "tab-1" });   // give it to a Mirror
 *   transport.connect();
 *   await network.settle();                     // deliver everything (or network.step() for one step at a time)
 *   transport.drop();                           // a dropped connection: it reconnects and gets a new snapshot
 *   transport.vanish();                         // a closed tab: silent, the authority prunes it later (liveClients)
 *   network.lose("tab-1", "reply");             // a send that applied, but whose answer never arrived
 *   authority.save(); authority.restart();      // a server restart: every client reconnects
 *
 * Everything crosses the network as JSON, as on a real wire: no object is shared between the two ends.
 */
import type { Document } from "../../src/document.ts";
import * as minisync from "../../src/minisync.ts";
import { PatchError } from "../../src/json/patch.ts";
import type { StreamMessage } from "../../src/publisher.ts";
import type { ChangesObject, PatchBatch, Transport } from "../../src/types.ts";

/** what goes over a wire is JSON */
const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value));

// =====================================================================================================================
// 1. The authority: the server, or the service worker
// =====================================================================================================================

export interface MemoryAuthorityOptions {
    /**
     * The clients that still exist (the stand-in for a service worker's clients.matchAll()). Before each change
     * message goes out, the streams of the others end. Without it, no client is ever pruned.
     */
    liveClients?: () => Iterable<string> | Promise<Iterable<string>>;
}

/**
 * Holds the Document, as a server or a service worker does, and knows nothing of networks or transports.
 * Each connected client has one stream of the Document, keyed by its client id. A send is acknowledged as soon as it
 * is applied. The Document is saved only when save() is called, so a restart can lose the edits after it.
 */
export class MemoryAuthority {
    private current: Document;
    private saved!: ChangesObject;
    // the open stream of each connected client, ended through its signal
    private readonly streams = new Map<string, AbortController>();
    private readonly reconnects = new Map<string, () => void>();
    private readonly liveClients?: MemoryAuthorityOptions["liveClients"];
    private pruning: Promise<void>|null = null;

    constructor(doc: Document, opts: MemoryAuthorityOptions = {}) {
        this.current = doc;
        this.liveClients = opts.liveClients;
        this.save();
    }

    /** the Document (a new one after restart()) */
    get doc(): Document {
        return this.current;
    }

    /** the clients with an open stream */
    clients(): string[] {
        return [...this.streams.keys()];
    }

    /**
     * Open a stream for a client: a socket opening, or a tab's "connect" with a new port. It ends that client's
     * previous stream. The stream starts with a snapshot, and ends when the client connects again, is pruned, or the
     * authority restarts. Cancelling it (the socket or port closing) ends the client's stream on the Document.
     */
    connect(client: string): ReadableStream<StreamMessage> {
        this.disconnect(client);
        const controller = new AbortController();
        const { signal } = controller;
        this.streams.set(client, controller);
        // opened now, so the snapshot comes before any change made after this call
        const source = this.current.stream({ signal }).getReader();
        let cancelled = false;
        return new ReadableStream<StreamMessage>({
            pull: async (out) => {
                const { value, done } = await source.read().catch((e: unknown) => {
                    // errored as "lagging": the client has no stream anymore
                    this.disconnect(client, controller);
                    throw e;
                });
                // the clients that are gone stop receiving before a change goes out
                if (!done && (value.type === "change")) await this.prune();
                if (cancelled) return;
                if (done || signal.aborted) out.close();
                else out.enqueue(value);
            },
            cancel: () => {
                cancelled = true;
                this.disconnect(client, controller);
            },
        }, { highWaterMark: 0 });
    }

    /** apply a client's batch, in call order. It rejects without applying when that client has no open stream */
    async send(client: string, batch: PatchBatch): Promise<void> {
        if (!this.streams.has(client)) throw new Error(`no open stream for ${client}`);
        this.current.applyPatch(batch.ops, { source: batch.source, batchId: batch.batchId });
    }

    /** what to call for a client when the authority restarts (a service worker posts "reconnect" to it) */
    onReconnect(client: string, listener: () => void): void {
        this.reconnects.set(client, listener);
    }

    save(): void {
        this.saved = overTheWire(this.current.getChanges());
    }

    /** restore the Document from the last save: every stream ends, and every client that had one reconnects */
    restart(): void {
        const connected = this.clients();
        for (const client of connected) this.disconnect(client);
        this.current = minisync.restore(overTheWire(this.saved));
        for (const client of connected) this.reconnects.get(client)?.();
    }

    /** end a client's stream (only that one, when given) */
    private disconnect(client: string, controller = this.streams.get(client)): void {
        controller?.abort();
        if (this.streams.get(client) === controller) this.streams.delete(client);
    }

    /** end the streams of clients that are gone. Calls made while one is pending share it */
    private prune(): Promise<void> {
        if (!this.liveClients) return Promise.resolve();
        const liveClients = this.liveClients;
        return this.pruning ??= (async () => {
            try {
                const live = new Set(await liveClients());
                for (const client of this.clients()) if (!live.has(client)) this.disconnect(client);
            } finally {
                this.pruning = null;
            }
        })();
    }
}

export function memoryAuthority(doc: Document, opts: MemoryAuthorityOptions = {}): MemoryAuthority {
    return new MemoryAuthority(doc, opts);
}

// =====================================================================================================================
// 2. The transport: the client end of the wire, which a Mirror is given
// =====================================================================================================================

/**
 * What a tab runs to talk to the authority: the Transport a Mirror uses. Everything it sends and receives goes
 * through the network:
 * - connect() sends a connect request up. When it arrives, the authority opens a stream for this client, and each
 *   of its messages goes back down, to be delivered to `messages`. Messages of a connection that has since ended
 *   are lost, as on a closed socket; the new connection starts with a snapshot.
 * - send() sends the batch up. When it arrives, the authority applies it, and the outcome comes back as a reply.
 * - After a restart, the authority's "reconnect" notice comes down the network too, so a send can arrive before it.
 */
export class MemoryTransport implements Transport {
    readonly messages: ReadableStream<StreamMessage>;
    readonly clientId: string;
    private readonly authority: MemoryAuthority;
    private readonly network: MemoryNetwork;
    private controller!: ReadableStreamDefaultController<StreamMessage>;
    // the authority's stream of the current connection
    private reader: ReadableStreamDefaultReader<StreamMessage>|null = null;
    // the connect requests made: only the connection of the last one is delivered
    private requests = 0;
    private closed = false;

    constructor(authority: MemoryAuthority, network: MemoryNetwork, clientId: string) {
        this.authority = authority;
        this.network = network;
        this.clientId = clientId;
        this.messages = new ReadableStream({
            start: (controller) => { this.controller = controller; },
            // the reader left: nothing will read the messages anymore
            cancel: () => { this.end(); },
        });
        authority.onReconnect(clientId, () => network.carry(clientId, "reconnect", () => this.connect()));
    }

    /**
     * Ask for a new connection. What the current connection still has on its way is thrown away at once, and so is a
     * connection asked for before this one that opens later, as when a page closes its old port or socket: after
     * connect(), the next snapshot is of a connection opened after the request arrived (and so after every send made
     * before it), which a mirror relies on to decide the fate of a failed send
     */
    connect(): void {
        if (this.closed) return;
        const request = ++this.requests;
        this.reader = null;
        this.network.carry(this.clientId, "connect", () => this.open(request));
    }

    send(batch: PatchBatch): Promise<void> {
        if (this.closed) return Promise.reject(new Error("transport closed"));
        const request = overTheWire(batch);
        return new Promise((resolve, reject) => {
            const reply = (outcome: () => void) =>
                this.network.carry(this.clientId, "reply", outcome, () => reject(new Error("reply lost")));
            this.network.carry(this.clientId, "send", () => {
                this.authority.send(this.clientId, request).then(() => reply(resolve), (e: unknown) => {
                    const error = e instanceof PatchError ? PatchError.fromJSON(overTheWire(e.toJSON()))
                        : new Error((e as Error).message);
                    reply(() => reject(error));
                });
            }, () => reject(new Error("send lost")));
        });
    }

    close(): void {
        if (this.end()) this.controller.close();
    }

    /** drop the connection: its sends and replies in flight are lost, and the transport reconnects */
    drop(): void {
        for (const kind of ["send", "reply"] as const) while (this.network.lose(this.clientId, kind));
        this.hangUp();
        this.connect();
    }

    /**
     * The tab is gone without closing its transport (a closed tab says nothing): it sends nothing more, and nothing
     * reaches it anymore. What it sent before is on the wire and still arrives. The authority isn't told, so its stream
     * stays open until it is pruned (liveClients)
     */
    vanish(): void {
        this.closed = true;
        // not cancelled: the authority goes on sending until it prunes this client, and those messages are lost
        this.reader = null;
    }

    /**
     * the connect request arrived: a new connection, which ends the previous one. A request that a later one replaced
     * opens nothing: that one will (the authority ends the previous stream then)
     */
    private open(request: number): void {
        if (this.closed || (request !== this.requests)) return;
        this.hangUp();
        const reader = this.reader = this.authority.connect(this.clientId).getReader();
        void this.forward(reader);
    }

    /** end the transport for good. Returns false when it already ended */
    private end(): boolean {
        if (this.closed) return false;
        this.closed = true;
        this.hangUp();
        return true;
    }

    /** end the current connection: what it still has in flight is lost, and the authority ends its stream */
    private hangUp(): void {
        void this.reader?.cancel();
        this.reader = null;
    }

    /** send a connection's messages down the network, until the authority ends it */
    private async forward(reader: ReadableStreamDefaultReader<StreamMessage>): Promise<void> {
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) return;
                this.network.carry(this.clientId, "message", () => {
                    // a message of a connection that ended is lost (a new snapshot follows)
                    if (reader === this.reader) this.controller.enqueue(overTheWire(value));
                });
            }
        } catch {
            // errored as "lagging": like a dropped connection, start again from a snapshot
            if (reader === this.reader) {
                this.reader = null;
                this.connect();
            }
        }
    }
}

export function memoryTransport(
    authority: MemoryAuthority, opts: { network: MemoryNetwork; clientId: string }
): MemoryTransport {
    return new MemoryTransport(authority, opts.network, opts.clientId);
}

// =====================================================================================================================
// 3. The network: when things arrive, and what is lost
// =====================================================================================================================

/** What travels on the network, and on which link of its client */
export type Kind = "connect" | "send" | "message" | "reconnect" | "reply";
const LINK: Record<Kind, string> = { connect: "up", send: "up", message: "down", reconnect: "down", reply: "reply" };

/** an item on its way: deliver() runs when it arrives, lost() if the network loses it */
interface InFlight {
    client: string;
    kind: Kind;
    due: number;
    deliver: () => void;
    lost: () => void;
}

/**
 * The wire between transports and the authority, with no real timers. Time moves only when step() is called (or
 * settle(), which steps until nothing is left), so a spec or the fuzzer decides exactly what happens when.
 * - Each item gets a seeded random delay of 0 to maxDelay steps; `delay` can choose it instead for some items.
 * - A link never reorders: an item is never due before the item sent before it on the same link of the same client.
 * - Nothing is lost on its own: only lose(), or a transport's drop() (which uses it), loses an item.
 */
export class MemoryNetwork {
    /** the delay in steps of an item, overriding the seeded one (undefined: draw it). It can't reorder a link */
    delay: (item: { client: string; kind: Kind }) => number|undefined = () => undefined;
    private queue: InFlight[] = [];
    private now = 0;
    private seed: number;
    private readonly maxDelay: number;

    constructor(opts: { seed?: number; maxDelay?: number } = {}) {
        this.seed = opts.seed ?? 1;
        this.maxDelay = opts.maxDelay ?? 0;
    }

    /** the items on their way, in the order sent */
    get inFlight(): readonly { client: string; kind: Kind }[] {
        return this.queue.map(({ client, kind }) => ({ client, kind }));
    }

    /** send an item: deliver() runs when it arrives, lost() if the network loses it */
    carry(client: string, kind: Kind, deliver: () => void, lost: () => void = () => {}): void {
        // the seed is drawn for every item, so an override doesn't shift the draws of the others
        const drawn = Math.floor(this.random() * (this.maxDelay + 1));
        // not before the last item on the same link, so a link keeps its order
        const behind = this.queue.filter((item) => (item.client === client) && (LINK[item.kind] === LINK[kind]));
        const due = Math.max(this.now + 1 + (this.delay({ client, kind }) ?? drawn), behind.at(-1)?.due ?? 0);
        this.queue.push({ client, kind, due, deliver, lost });
    }

    /** one step of time: deliver every item that is due */
    step(): void {
        this.now++;
        const due = this.queue.filter((item) => item.due <= this.now);
        this.queue = this.queue.filter((item) => item.due > this.now);
        for (const item of due) item.deliver();
    }

    /** step until nothing is in flight (or for a number of steps), letting the async code run in between */
    async settle(opts: { steps?: number } = {}): Promise<void> {
        for (let steps = opts.steps ?? Infinity; ; steps--) {
            await new Promise((resolve) => setImmediate(resolve));
            if (!this.queue.length || !steps) return;
            this.step();
        }
    }

    /** lose the first send or reply of a client that is in flight. Returns whether there was one */
    lose(client: string, kind: "send" | "reply"): boolean {
        const index = this.queue.findIndex((item) => (item.client === client) && (item.kind === kind));
        if (index < 0) return false;
        const [item] = this.queue.splice(index, 1);
        item.lost();
        return true;
    }

    // mulberry32
    private random(): number {
        let t = (this.seed = (this.seed + 0x6D2B79F5) | 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
}
