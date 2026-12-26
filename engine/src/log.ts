export function kind(error: unknown): string { const e = error as { errno?: unknown; code?: unknown; name?: unknown }; if (typeof e?.errno === "string") return e.errno; if (typeof e?.code === "string") return e.code; return typeof e?.name === "string" ? e.name : "error"; }
export const failure = (error: unknown): string => `${kind(error)}: ${error instanceof Error ? error.message : String(error)}`;

/** A transaction the database ended for another's sake, all it did undone: a deadlock lost, or a serialization failure. Run again, it goes through. */
export const conflicted = (error: unknown): boolean => ["40P01", "40001"].includes(kind(error));
