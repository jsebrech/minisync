import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { getLogger, log, type LogDetails, type LogEntry, type Logger, setLogger } from "../../src/helpers/logging.ts";
import * as minisync from "../../src/minisync.ts";

describe("logging", () => {

    const LEVELS = ["error", "warn", "info", "debug"] as const;
    /** what was written to the console */
    let written: unknown[][];
    /** the errors reported (instead of thrown at the caller) */
    let reported: unknown[];
    let listeners: AbortController;

    beforeEach(() => {
        written = [];
        reported = [];
        listeners = new AbortController();
        for (const level of LEVELS) mock.method(console, level, (...args: unknown[]) => { written.push([level, ...args]); });
        (globalThis as { reportError?: (e: unknown) => void }).reportError = (e) => { reported.push(e); };
        setLogger(null);
        getLogger().level = "warn";
    });

    afterEach(() => {
        mock.restoreAll();
        listeners.abort();
        delete (globalThis as { reportError?: unknown }).reportError;
        setLogger(null);
    });

    const listen = (fn: (entry: LogEntry, event: Event) => void) => getLogger().addEventListener("log",
        (event) => fn((event as CustomEvent<LogEntry>).detail, event), { signal: listeners.signal });
    const logAll = () => { for (const level of LEVELS) log(level, level); };

    /** a logger as an app makes one */
    class ListLogger implements Logger {
        level: Logger["level"] = "debug";
        entries: LogEntry[] = [];
        error(message: string, details?: LogDetails) { this.entries.push({ level: "error", message, details }); }
        warn(message: string, details?: LogDetails) { this.entries.push({ level: "warn", message, details }); }
        info(message: string, details?: LogDetails) { this.entries.push({ level: "info", message, details }); }
        debug(message: string, details?: LogDetails) { this.entries.push({ level: "debug", message, details }); }
    }

    it("follows the level when it changes", () => {
        const heard: string[] = [];
        listen(({ level }) => heard.push(level));
        for (const [level, count] of [["debug", 4], ["info", 3], ["warn", 2], ["error", 1], ["none", 0]] as const) {
            getLogger().level = level;
            written = [];
            heard.length = 0;
            logAll();
            assert.deepEqual(written.map(([l]) => l), LEVELS.slice(0, count), `console at ${level}`);
            assert.deepEqual(heard, LEVELS.slice(0, count), `listeners at ${level}`);
        }
    });

    it("sends the event before the console, which preventDefault keeps it out of", () => {
        listen((entry, event) => {
            written.push(["event", entry]);
            if (entry.level === "warn") event.preventDefault();
        });
        log("warn", "one", () => ({ a: 1 }));
        log("error", "two");
        assert.deepEqual(written, [
            ["event", { level: "warn", message: "one", details: { a: 1 } }],
            ["event", { level: "error", message: "two" }],
            ["error", "two"],
        ]);
    });

    it("uses another logger instead, also for objects made before, until null", () => {
        const doc = minisync.create({ a: 1 });
        const heard: LogEntry[] = [];
        listen((entry) => heard.push(entry));
        const builtin = getLogger();
        builtin.level = "debug";
        const logger = new ListLogger();
        setLogger(logger);
        assert.equal(getLogger<ListLogger>(), logger);
        doc.applyPatch([{ op: "replace", path: "/a", value: 2 }]);
        log("info", "m");
        assert.equal(logger.entries.at(-1)!.message, "m");
        assert.ok(logger.entries.length > 1, "the document logs to it");
        logger.level = "warn";
        const count = logger.entries.length;
        log("info", "m");
        assert.equal(logger.entries.length, count, "its level counts");
        assert.deepEqual([written, heard], [[], []], "the builtin one gets nothing");
        setLogger(null);
        assert.equal(getLogger(), builtin);
        log("info", "back");
        assert.deepEqual(written, [["info", "back"]]);
        assert.deepEqual(heard, [{ level: "info", message: "back" }], "with its level and listeners as they were");
    });

    it("reports the error of a logger that throws", () => {
        const error = new Error("from the logger");
        const logger = new ListLogger();
        logger.debug = () => { throw error; };
        setLogger(logger);
        const doc = minisync.create({ a: 1 });
        const other = minisync.create(doc.getChanges());
        doc.set("/a", 2);
        reported = [];
        other.applyChanges(doc.getChanges());
        assert.equal(other.get("/a"), 2);
        assert.deepEqual(reported, [error]);
    });
});
