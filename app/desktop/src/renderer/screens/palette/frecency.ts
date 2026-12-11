// Frecency for the palette: what you run often and lately rises (rank.ts ranks by it). Apart from the ranking, which
// loads with the palette, since the palette's state notes each run from the first chat on.

/** How much each id has been used: a count weighted by how lately (see `frecency`). */
export type Frecency = ReadonlyMap<string, number>;

/** One id's use: how many runs and when the last was (ms). */
export interface Use {
  readonly count: number;
  readonly last: number;
}

const DAY = 86_400_000;

/** Runs count less as they age: fully within a day, then less each week and month. */
export const frecency = (use: Use, now: number): number => {
  const age = now - use.last;
  const weight = age < DAY ? 1 : age < 7 * DAY ? 0.6 : age < 30 * DAY ? 0.3 : 0.1;
  return use.count * weight;
};

/** At most this many ids are remembered; the least used go first. */
const KEEP = 50;

/**
 * Records a run of `id` at `now`, keeping `id` and the `KEEP - 1` other ids with the highest frecency: a new item
 * must not be dropped the moment it is first run, or it could never rise.
 */
export const noteUse = (uses: Readonly<Record<string, Use>>, id: string, now: number): Record<string, Use> => {
  const ran: Use = { count: (uses[id]?.count ?? 0) + 1, last: now };
  const others = Object.entries(uses).filter(([k]) => k !== id);
  const kept = others.length < KEEP ? others : others.sort(([, a], [, b]) => frecency(b, now) - frecency(a, now)).slice(0, KEEP - 1);
  return Object.fromEntries([[id, ran], ...kept]);
};
