import { getLogger, type LogDetails, type LogEntry } from "../../src/helpers/logging.ts";

/** Keeps what minisync logs, as an app does: all of it, out of the console */
export class LogKeeper {
    entries: LogEntry[] = [];
    private readonly listening = new AbortController();

    constructor() {
        getLogger().level = "debug";
        getLogger().addEventListener("log", (event) => {
            this.entries.push((event as CustomEvent<LogEntry>).detail);
            event.preventDefault();
        }, { signal: this.listening.signal });
    }

    /** the entries with a message */
    of(message: string): LogEntry[] {
        return this.entries.filter((entry) => entry.message === message);
    }

    /** the details of the entries with a message */
    details(message: string): LogDetails[] {
        return this.of(message).map((entry) => entry.details ?? {});
    }

    /** the details of the last entry with a message */
    last(message: string): LogDetails {
        const details = this.details(message).at(-1);
        if (!details) throw new Error(`no entry "${message}"`);
        return details;
    }

    messages(): string[] {
        return this.entries.map((entry) => entry.message);
    }

    clear(): void {
        this.entries = [];
    }

    stop(): void {
        this.listening.abort();
        getLogger().level = "warn";
    }
}
