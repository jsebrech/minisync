import type { ProgressFunction } from "../storage/types.ts";

/** Splits the progress of an operation over a number of equal parts, which can run at the same time */
export function progressOfAll(count: number, onProgress?: ProgressFunction): (part: number) => ProgressFunction {
    const completed = new Array<number>(count).fill(0);
    return (part) => (completion) => {
        completed[part] = completion;
        onProgress?.(completed.reduce((a, b) => a + b, 0) / count);
    };
}
