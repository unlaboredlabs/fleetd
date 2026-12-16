import { cx } from "../../ui";
import s from "./pixelStrip.module.css";

export function AgentMark({ state, className }: { state: "working" | "waiting"; className?: string | undefined }) {
  return (
    <span className={cx(s[state], className)} aria-hidden>
      <span />
      <span />
      {state === "working" ? <span /> : null}
    </span>
  );
}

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
