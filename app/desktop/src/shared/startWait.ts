// How long an agent's computer takes to start, beside what it is doing now ("starting its computer · usually about 40
// seconds"), as the desktop, the web and the phone say it. The usual time is the hub's own, measured from starts that
// went through (`usualMs` on the `starting` activity): with none sent, no time is promised, only the time so far.

/** Past the usual time by half, and by this much at least, a start is clearly slower than usual. */
const SLOWER_BY = 1.5;
const SLOWER_BY_MS = 15_000;

/** A measured time in round words: "10 seconds", "1 minute", "3 minutes". */
const about = (ms: number): string => {
  if (ms < 57_500) return `${String(Math.max(5, Math.round(ms / 5_000) * 5))} seconds`;
  const min = Math.max(1, Math.round(ms / 60_000));
  return min === 1 ? "1 minute" : `${String(min)} minutes`;
};

/** What a start says of its time, `elapsedMs` in; undefined while there is nothing measured to say. */
export const startWait = (elapsedMs: number, usualMs?: number): { readonly words: string; readonly slow: boolean } | undefined => {
  const min = Math.floor(elapsedMs / 60_000);
  const soFar = min < 1 ? undefined : `${String(min)} min so far`;
  if (usualMs === undefined || usualMs <= 0) return soFar === undefined ? undefined : { words: soFar, slow: false };
  if (elapsedMs <= Math.max(usualMs * SLOWER_BY, usualMs + SLOWER_BY_MS)) return { words: `usually about ${about(usualMs)}`, slow: false };
  return { words: soFar === undefined ? "longer than usual" : `longer than usual, ${soFar}`, slow: true };
};
