import { useCallback, useRef } from "react";
import { cx, useBeat } from "../../ui";
import { covered } from "../../ui/lib/covered";
import { CELLS, markOn } from "../../../shared/glyph";
import s from "./pixelStrip.module.css";

/**
 * Agents at work or waiting, on the state glyph's 3×3 cells and the app's beat (shared/glyph.ts markOn): each beat marks
 * the cells whose light changes and CSS eases them. The beat is the app's, not the mark's, so a count changing or a mark
 * mounting never restarts it. `phase`: where in the loop it starts, 0 to 3, so a list of them is out of step.
 * `idle`: none in that state, its cells dim and still.
 */
export function AgentMark({ state, phase = 0, idle = false, className }: { state: "working" | "waiting"; phase?: number; idle?: boolean; className?: string | undefined }) {
  const box = useRef<HTMLSpanElement>(null);
  const step = useCallback(
    (beat: number) => {
      const cells = box.current?.children;
      if (cells === undefined || covered(box.current)) return;
      for (const i of CELLS) cells[i]?.toggleAttribute("data-lit", markOn(state, phase, i, beat));
    },
    [state, phase],
  );
  useBeat(!idle, step);
  return (
    <span ref={box} className={cx(s.agent, className)} data-mark={state} data-idle={idle ? "" : undefined} aria-hidden>
      {CELLS.map((i) => (
        <span key={i} />
      ))}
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
