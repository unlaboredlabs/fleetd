// The swarm mark's frames (SwarmMark.tsx): the state glyph's dither cell grown to a square of big cells (5 across), for
// the Agents panel's compact mode. Each cell is at one of four levels on each beat: off (the ground shows), dim, mid or
// on. Each state has its own shape and its own motion, so they tell apart from across the room:
// - working: bars across that slide down, a line a beat, as a busy bar does;
// - thinking: a square ripple going out from the middle, ring after ring;
// - on its own job (a Monitor, CI, a box still up): a quiet frame, one cell going round it as a clock's hand;
// - needs you: an amber frame, its inside filling and emptying in ordered dither, slowly;
// - queued a dotted frame, paused two bars, done a tick, failed a cross: held, as the glyph's are.
// Pure, so the frames are plain data.

export type SwarmState = "working" | "thinking" | "job" | "waiting" | "queued" | "paused" | "done" | "failed";

/** A level: off, dim, mid, on. SwarmMark.module.css gives each its opacity. */
export type Level = 0 | 1 | 2 | 3;

/** A loop's length in beats: the beat's own (24). */
export const LOOP = 24;

/** The 4×4 Bayer matrix, as thresholds in (0, 1): the order a dither lights its cells in. */
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
].map((row) => row.map((v) => (v + 0.5) / 16));

/** A square of `side` cells: its ring clockwise from the top-left corner, and where each ring cell is on it. */
export interface Grid {
  readonly side: number;
  readonly cells: readonly number[];
  readonly ring: readonly number[];
  readonly onRing: ReadonlyMap<number, number>;
}

const gridOf = (side: number): Grid => {
  const last = side - 1;
  const ring = [
    ...Array.from({ length: side }, (_, x) => x),
    ...Array.from({ length: last }, (_, k) => (k + 1) * side + last),
    ...Array.from({ length: last }, (_, k) => last * side + (last - 1 - k)),
    ...Array.from({ length: last - 1 }, (_, k) => (last - 1 - k) * side),
  ];
  return { side, cells: Array.from({ length: side * side }, (_, i) => i), ring, onRing: new Map(ring.map((c, k) => [c, k])) };
};

const GRIDS = new Map<number, Grid>();
export const grid = (side: number): Grid => {
  let g = GRIDS.get(side);
  if (g === undefined) GRIDS.set(side, (g = gridOf(side)));
  return g;
};

/** Whether a state moves on the beat. */
export const isLive = (state: SwarmState): boolean => state === "working" || state === "thinking" || state === "job" || state === "waiting";

const mod = (a: number, n: number) => ((a % n) + n) % n;

/** Working: solid bars across, a lit line and a mid one in every three, sliding down a line a beat. */
const working = (y: number, t: number): Level => {
  const k = mod(y - t, 3);
  return k === 0 ? 3 : k === 1 ? 2 : 0;
};

/**
 * Thinking: a square ring going out from the middle a cell a beat, two fading behind it, then a beat's rest; the
 * frame holds dim, so the mark keeps its size while the ring is small.
 */
const thinking = (g: Grid, x: number, y: number, t: number): Level => {
  const mid = (g.side - 1) / 2;
  const d = Math.max(Math.abs(x - mid), Math.abs(y - mid));
  const front = mod(t, mid + 3);
  const back = front - d;
  const level = back === 0 ? 3 : back === 1 ? 2 : back === 2 ? 1 : 0;
  return d === mid ? (Math.max(level, 1) as Level) : level;
};

/** On its own job: the frame dim, a hand of two cells going round it a cell a beat, the middle cell its pin. */
const job = (g: Grid, cell: number, t: number): Level => {
  const mid = (g.side * g.side - 1) / 2;
  if (cell === mid) return 2;
  const k = g.onRing.get(cell);
  if (k === undefined) return 0;
  const behind = mod(t - k, g.ring.length);
  return behind === 0 ? 3 : behind === 1 ? 2 : 1;
};

/**
 * Needs you: the frame lit, and inside it ordered dither that fills to about half and empties again over a loop,
 * a few cells a beat: it holds the eye without being a slab.
 */
const waiting = (g: Grid, cell: number, x: number, y: number, t: number): Level => {
  if (g.onRing.has(cell)) return 3;
  const p = mod(t, LOOP) / LOOP;
  const fill = 0.08 + 0.5 * (1 - Math.abs(2 * p - 1));
  return (BAYER[y % 4]?.[x % 4] ?? 1) < fill ? 2 : 0;
};

/** The tick's cells for a side: down from the left to a point low of the middle, then up to the right corner. */
const tick = (side: number, x: number, y: number): boolean => {
  const mid = (side - 1) / 2;
  const edge = Math.floor(side / 7);
  const foot = { x: mid - 1, y: side - 1 - edge };
  if (x < edge || x > side - 1 - edge) return false;
  if (x <= foot.x) return y === foot.y - (foot.x - x) && foot.x - x <= Math.max(1, Math.floor(mid / 2));
  return y === foot.y - (x - foot.x);
};

const held = (state: "queued" | "paused" | "done" | "failed", g: Grid, cell: number, x: number, y: number): Level => {
  const last = g.side - 1;
  const inset = Math.floor(g.side / 7);
  switch (state) {
    case "queued": {
      // A dotted frame: every other cell of the ring.
      const k = g.onRing.get(cell);
      return k !== undefined && k % 2 === 0 ? 2 : 0;
    }
    case "paused": {
      // Two bars a cell in from the sides, a cell apart at the least.
      const w = Math.max(1, Math.round((2 * g.side) / 7));
      const bar = (x >= 1 && x < 1 + w) || (x > last - 1 - w && x <= last - 1);
      return bar && y >= inset && y <= last - inset ? 2 : 0;
    }
    case "done":
      return tick(g.side, x, y) ? 2 : 0;
    case "failed":
      return x >= inset && x <= last - inset && (x === y || x + y === last) ? 3 : 0;
  }
};

/** A cell's level in `state` on `beat`, for a mark `phase` beats into its loop, `side` cells across. */
export const levelAt = (state: SwarmState, phase: number, cell: number, beat: number, side: number): Level => {
  const g = grid(side);
  const x = cell % side;
  const y = Math.floor(cell / side);
  const t = beat + phase;
  switch (state) {
    case "working":
      return working(y, t);
    case "thinking":
      return thinking(g, x, y, t);
    case "job":
      return job(g, cell, t);
    case "waiting":
      return waiting(g, cell, x, y, t);
    default:
      return held(state, g, cell, x, y);
  }
};

/** Where a mark seeded by `seed` (an agent) starts its loop, 0 to 23: a field of them never steps as one. */
export const swarmPhase = (seed = ""): number => {
  let hash = 17;
  for (let i = 0; i < seed.length; i++) hash = (hash * 33 + seed.charCodeAt(i)) % 1_000_003;
  return hash % LOOP;
};
