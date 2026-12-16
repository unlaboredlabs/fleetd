// An agent's work as a strip of square cells, the StateGlyph's kind (ui/DESIGN.md), a size up to read at a glance: at
// work, its last seconds of work from the hub's sparkline (each column one 2 s bucket, its height how much the agent did
// in it), so each agent keeps its own rhythm, the one its work has; waiting, one row filled as far as what it waits on
// has got (its checks, its reviews). It moves only when its data does: a new bucket shifts the columns one step left, a
// cell's light fades in or out quickly, and nothing loops on its own.
import { cx } from "../../ui";
import s from "./pixelStrip.module.css";

const ROWS = 3;

/** How many cells a bucket lights, 0 to 3: the hub's sample is 16 a tool call, plus a cell's worth of text or tokens
 * (1 a 32 characters, 8 tokens); a call lights two, a second call or its text the third. */
export const levelOf = (sample: number): number => (sample <= 0 ? 0 : sample < 16 ? 1 : sample < 32 ? 2 : 3);

export type PixelStripProps =
  | { readonly kind: "work"; readonly samples: readonly number[]; readonly cols: number }
  | { readonly kind: "progress"; readonly done: number; readonly total: number; readonly cols: number };

/** Each column's lit height, oldest first; a short sparkline padded on the left, as quiet time before it. Progress
 * is one row: a column lit for each share done. */
export const heightsOf = (p: PixelStripProps): number[] => {
  if (p.kind === "work") {
    const tail = p.samples.slice(-p.cols);
    return [...Array.from({ length: p.cols - tail.length }, () => 0), ...tail.map(levelOf)];
  }
  const lit = p.total <= 0 ? 0 : Math.round((Math.min(p.done, p.total) / p.total) * p.cols);
  return Array.from({ length: p.cols }, (_, i) => (i < lit ? 1 : 0));
};

export function PixelStrip(props: PixelStripProps & { readonly className?: string | undefined; readonly label?: string | undefined }) {
  const heights = heightsOf(props);
  const rows = props.kind === "work" ? ROWS : 1;
  return (
    <span
      className={cx(s.strip, props.className)}
      data-kind={props.kind}
      style={{ gridTemplateColumns: `repeat(${props.cols}, var(--cell))` }}
      {...(props.label === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": props.label })}
    >
      {Array.from({ length: rows }, (_, row) =>
        heights.map((h, col) => <span key={`${row}-${col}`} className={s.cell} data-lit={h >= rows - row ? "" : undefined} />),
      )}
    </span>
  );
}
