let _logger: Logger;

export function defaultLogger() {
    if (!_logger) _logger = new ConsoleLogger();
    return _logger;
}

export interface LogMethod {
    (...args: unknown[]): Logger;
}

export type LogLevelString = "error" | "warn" | "info" | "debug" | "none";

export interface Logger {
    level: LogLevelString;
    error: LogMethod;
    warn: LogMethod;
    info: LogMethod;
    debug: LogMethod;
};

class ConsoleLogger implements Logger {
    level: LogLevelString = 'warn';
    error: LogMethod = (...args) => { 
        if (this.level !== "none") console.error(...args);
        return this;
    }
    warn: LogMethod = (...args) => { 
        if (['warn', 'info', 'debug'].includes(this.level)) console.warn(...args);
        return this; 
    }
    info: LogMethod = (...args) => { 
        if (this.level === 'debug' || this.level === 'info') console.info(...args);
        return this;
    }
    debug: LogMethod = (...args) => { 
        if (this.level === 'debug') console.debug(...args);
        return this; 
    }
}
