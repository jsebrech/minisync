/**
 * Report an error without throwing it at the caller: with reportError where there is one (browsers), otherwise as an
 * uncaught exception, which ends the process by default (Node)
 * @see https://developer.mozilla.org/en-US/docs/Web/API/Window/reportError
 */
export function report(error: unknown): void {
    const reportError = (globalThis as { reportError?: (e: unknown) => void }).reportError;
    if (reportError) reportError(error);
    else queueMicrotask(() => { throw error; });
}
