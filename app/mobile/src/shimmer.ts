// The numbers behind the light that passes through the working row's words (ui/Shimmer.tsx), as the desktop's
// (app/desktop/src/renderer/screens/chat/Shimmer.tsx): pure, so it is tested without a phone.

// The light's whole look on the phone: to change it, change these.
/** How often a light comes: it takes about 0.9 s through "Thinking", then a rest. */
export const EVERY_MS = 2700;
/** The light's width, pt, and how fast it goes, pt/s. */
export const BEAM = 94;
export const SPEED = 130;
/** How often it moves on, a second: too little at a time to see on an edge this soft. */
export const FPS = 30;
/** How far apart the lights are. */
export const APART = (SPEED * EVERY_MS) / 1000;
/** The lights along the veil: enough for the widest line on an iPad and one more on its way in. */
const LIGHTS = 4;
/** The veil's width, and where it starts, so that at rest the nearest light waits just before the first letter. */
export const VEIL = LIGHTS * APART;
export const VEIL_LEFT = -BEAM - APART;

const rgb = (hex: string): readonly number[] => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

/** How thick a veil of `ground` quiets `label` to `quiet`, 0 to 1. */
export const thickness = (label: string, quiet: string, ground: string): number => {
  const [l, q, g] = [rgb(label), rgb(quiet), rgb(ground)];
  const sum = (a: readonly number[], b: readonly number[]) => a.reduce((n, x, i) => n + Math.abs(x - (b[i] ?? 0)), 0);
  return sum(l, q) / sum(l, g);
};

/** The light across its width, broad at the top: how far across, and how much of the veil is gone there. */
const RISE = [[0, 0], [0.12, 0.04], [0.235, 0.23], [0.35, 0.6], [0.445, 0.9]] as const;
const BELL = [...RISE, [0.5, 1] as const, ...RISE.map(([x, gone]) => [1 - x, gone] as const).reverse()];

/** The veil's gradient: the ground's colour, a soft-edged gap every APART. */
export const veil = (label: string, quiet: string, ground: string): { readonly colors: [string, string, ...string[]]; readonly locations: [number, number, ...number[]] } => {
  const thick = thickness(label, quiet, ground);
  const at = (gone: number) => `rgba(${rgb(ground).join(",")},${(thick * (1 - gone)).toFixed(3)})`;
  const stops = Array.from({ length: LIGHTS }, (_, k) => BELL.map(([x, gone]) => ({ color: at(gone), at: (k * APART + x * BEAM) / VEIL }))).flat();
  return {
    colors: [...stops.map((s) => s.color), at(0)] as unknown as [string, string, ...string[]],
    locations: [...stops.map((s) => s.at), 1] as unknown as [number, number, ...number[]],
  };
};

/**
 * Where the light is over words `width` wide at `now`, and what is left of its way: the lights come on one clock, so
 * new words find it where it is. Undefined at rest; `next` is when to look again.
 */
export const pass = (width: number, now: number): { readonly from: number; readonly to: number; readonly ms: number; readonly next: number } | { readonly next: number } => {
  const into = now % EVERY_MS;
  const next = EVERY_MS - into;
  const to = Math.min(APART, width + BEAM);
  const from = (into * SPEED) / 1000;
  return width <= 0 || from >= to ? { next } : { from, to, ms: ((to - from) * 1000) / SPEED, next };
};

/** How long after a letter someone still types: no light starts then, as on the desktop. */
const TYPING_MS = 1200;
let typedAt = -Infinity;
/** The composer's words changed under the person's hands. */
export const typed = (now: number = Date.now()): void => void (typedAt = now);
export const typing = (now: number = Date.now()): boolean => now - typedAt < TYPING_MS;
