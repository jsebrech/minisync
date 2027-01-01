import type { Document } from "../document.ts";

/** The level of an entry, the most severe first */
export type LogLevel = "error" | "warn" | "info" | "debug";

/**
 * What an entry is about: ids, versions, times, counts and fixed words, never content. The exception is `error`,
 * an error as it was caught, which can quote content.
 */
export type LogDetails = Record<string, unknown>;

/** One log entry: the detail of the builtin logger's "log" event */
export interface LogEntry {
    level: LogLevel;
    /** a fixed text: everything that varies is in the details */
    message: string;
    details?: LogDetails;
}

/** What minisync logs to (see setLogger). It must not call minisync, which would log more */
export interface Logger {
    /** the most detailed level this logger wants */
    level: "none" | LogLevel;
    error(message: string, details?: LogDetails): void;
    warn(message: string, details?: LogDetails): void;
    info(message: string, details?: LogDetails): void;
    debug(message: string, details?: LogDetails): void;
}

const LEVELS: Logger["level"][] = ["none", "error", "warn", "info", "debug"];
const wants = (logger: Logger, level: LogLevel) => LEVELS.indexOf(logger.level) >= LEVELS.indexOf(level);

/**
 * The builtin logger. It dispatches "log" (a cancelable CustomEvent with a LogEntry) for every entry its level lets
 * through, then writes it to the console, unless a listener called preventDefault().
 */
export class ConsoleLogger extends EventTarget implements Logger {
    level: Logger["level"] = "warn";

    error(message: string, details?: LogDetails): void { this.write("error", message, details); }
    warn(message: string, details?: LogDetails): void { this.write("warn", message, details); }
    info(message: string, details?: LogDetails): void { this.write("info", message, details); }
    debug(message: string, details?: LogDetails): void { this.write("debug", message, details); }

    private write(level: LogLevel, message: string, details?: LogDetails): void {
        if (!wants(this, level)) return;
        const detail: LogEntry = details ? { level, message, details } : { level, message };
        if (!this.dispatchEvent(new CustomEvent<LogEntry>("log", { detail, cancelable: true }))) return;
        if (details) console[level](message, details);
        else console[level](message);
    }
}

let builtin: ConsoleLogger|null = null;
let custom: Logger|null = null;

/** Log to another logger than the builtin one, null for the builtin one again (for this bundle, at any time) */
export function setLogger(logger: Logger|null): void {
    custom = logger;
}

/** The logger in use: the builtin one, unless another was set (`getLogger<MyLogger>()` has its type) */
export function getLogger<T extends Logger = ConsoleLogger>(): T {
    return (custom ?? (builtin ??= new ConsoleLogger())) as T;
}

/** Whether entries of a level are logged now, for work that is only done for the log */
export function logs(level: LogLevel): boolean {
    try {
        return wants(getLogger<Logger>(), level);
    } catch (e) {
        report(e);
        return false;
    }
}

/**
 * Log an entry. All logging in minisync goes through here. An error a logger throws is reported, never thrown.
 * @param message a fixed text
 * @param details makes the details, only called when the entry is logged (undefined ones are left out)
 */
export function log(level: LogLevel, message: string, details?: () => LogDetails): void {
    if (!logs(level)) return;
    try {
        const known = details && Object.fromEntries(Object.entries(details()).filter(([, value]) => value !== undefined));
        getLogger<Logger>()[level](message, known);
    } catch (e) {
        report(e);
    }
}

/** What every log entry about a document has. Not from getClientID(), which makes a client id if there is none */
export function logIDs(document: Document): LogDetails {
    const { id, clientID } = document.getState();
    return { documentID: id, clientID };
}

/** How long it is since a performance.now(), in ms */
export function since(start: number): number {
    return Math.round(performance.now() - start);
}

/**
 * Report an error without throwing it at the caller: with reportError where there is one (browsers), otherwise as an
 * uncaught exception, which ends the process by default (Node)
 * @see https://developer.mozilla.org/en-US/docs/Web/API/Window/reportError
 */
export function report(error: unknown): void {
    const reportError = (globalThis as { reportError?: (e: unknown) => void; }).reportError;
    if (reportError) reportError(error);
    else queueMicrotask(() => { throw error; });
}
