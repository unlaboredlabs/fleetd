// The names along a chart's axis, so every bar and point can be read with its own: when they needn't all show, how a
// long one breaks into lines, and the room names on a slant take. Pure: the app measures its own font, on the desktop
// and on the phone.

/** How wide `text` draws, in px. */
export type Measure = (text: string) => number;

const STEP = /^\d[\d.,:]*$/u;

/**
 * Whether the x labels are a scale, numbers or times that only rise: some of them then say the ones between. Dates are
 * a scale too (format.ts dateAxis); names never are, so each one shows.
 */
export function risingScale(x: readonly string[]): boolean {
  const at = x.map((s) => (STEP.test(s) ? Number(s.replace(/,/gu, "").replace(/:/u, ".").replace(/:/gu, "")) : Number.NaN));
  return x.length > 1 && at.every((v, i) => Number.isFinite(v) && (i === 0 || v > (at[i - 1] ?? 0)));
}

/** `text` on lines no wider than `max`, broken between words, and within a word only where it alone is wider. */
export function wrapName(text: string, max: number, measure: Measure): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/u).filter((w) => w !== "")) {
    const joined = line === "" ? word : `${line} ${word}`;
    if (measure(joined) <= max) {
      line = joined;
      continue;
    }
    if (line !== "") lines.push(line);
    line = "";
    for (const c of word) {
      if (line !== "" && measure(line + c) > max) {
        lines.push(line);
        line = "";
      }
      line += c;
    }
  }
  return line === "" && lines.length > 0 ? lines : [...lines, line];
}

/** The widest a name on a slant runs; a longer one ends in an ellipsis, and its point's readout has it whole. */
export const SLANT_MAX = 150;
/** The least room between two points whose slanted names both draw. */
const SLANT_PITCH = 17;
const SLANT = Math.SQRT1_2;

/**
 * Names under the points of a line, turned 45° to end at their point: for points spread from `left` to `right`, how far
 * left the plot must start for every name to stay on the chart, how far down they reach, and every how many-th draws
 * (each one, unless the points are closer than a line of text).
 */
export function slantNames(widths: readonly number[], left: number, right: number): { readonly left: number; readonly drop: number; readonly every: number } {
  const n = widths.length;
  let start = left;
  let widest = 0;
  widths.forEach((w, i) => {
    // The end of its first letter stands past the name itself, by the text's height on a slant.
    const run = Math.min(w, SLANT_MAX) * SLANT + 8;
    widest = Math.max(widest, run);
    const t = n > 1 ? i / (n - 1) : 0.5;
    if (t < 1) start = Math.max(start, (run - right * t) / (1 - t));
  });
  start = Math.min(start, right - 40);
  const pitch = n > 1 ? (right - start) / (n - 1) : right - start;
  return { left: Math.ceil(start), drop: Math.ceil(widest) + 8, every: Math.max(1, Math.ceil(SLANT_PITCH / Math.max(1, pitch))) };
}
