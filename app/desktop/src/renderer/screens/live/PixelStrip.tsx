import { useCallback, useLayoutEffect, useRef } from "react";
import { BEAT_MS, cx, useBeat } from "../../ui";
import { covered } from "../../ui/lib/covered";
import { CELLS, GRAIN_BEATS, SCREEN_CELLS, SCREEN_COLS, SCREEN_PICTURE, markOn, screenOn } from "../../../shared/glyph";
import s from "./pixelStrip.module.css";

type Mark = "working" | "waiting";

/** At fraction t of this beat. Working lights over one beat, holds for one and fades over two.
 * Waiting reverses its three-beat fade after one beat, so it only dips a third of the way from 1 to .4. */
export function markOpacity(state: Mark, phase: number, cell: number, beat: number, t: number): number {
  if (state === "waiting") {
    if (!markOn(state, phase, cell, beat)) return 1 - 0.2 * t;
    return markOn(state, phase, cell, beat + GRAIN_BEATS - 1) ? 1 : 0.8 + 0.2 * t;
  }
  return glide((b) => markOn(state, phase, cell, b), beat, t, 0.18);
}

/** A cell that lights over one beat, holds while `on` says so and fades over two, down to `dim`. */
function glide(on: (beat: number) => boolean, beat: number, t: number, dim: number): number {
  const fall = (1 - dim) / 2;
  const was = on(beat + GRAIN_BEATS - 1);
  if (on(beat)) return was ? 1 : dim + (1 - dim) * t;
  if (was) return 1 - fall * t;
  return on(beat + GRAIN_BEATS - 2) ? 1 - fall - fall * t : dim;
}

/** The screen's frame holds the working fade's middle shade; its light rises and fades as that mark's cells do, to nothing. */
export const screenOpacity = (cell: number, beat: number, t: number): number =>
  SCREEN_PICTURE.includes(cell) ? glide((b) => screenOn(cell, b), beat, t, 0) : 0.59;

const BARS = CELLS.filter((i) => i % 3 !== 1);

/** An agent at work or waiting. */
export function AgentMark({ state, phase = 0, idle = false, className }: { state: Mark; phase?: number; idle?: boolean; className?: string | undefined }) {
  const opacity = useCallback((cell: number, beat: number, t: number) => markOpacity(state, phase, cell, beat, t), [state, phase]);
  return <GridMark mark={state} cols={3} cells={CELLS} drawn={state === "waiting" ? BARS : CELLS} opacity={opacity} idle={idle} className={className} />;
}

/** Live screens: a frame with a light crossing its picture. */
export function ScreenMark() {
  return <GridMark mark="screen" cols={SCREEN_COLS} cells={SCREEN_CELLS} drawn={SCREEN_CELLS} opacity={screenOpacity} />;
}

interface GridMarkProps {
  mark: Mark | "screen";
  cols: number;
  cells: readonly number[];
  /** Those of `cells` the mark shows. */
  drawn: readonly number[];
  /** A cell's opacity at fraction t of a beat. */
  opacity: (cell: number, beat: number, t: number) => number;
  idle?: boolean;
  className?: string | undefined;
}

/** One 11px-high surface for the whole mark. Starting a CSS opacity transition per cell every beat kept
 * Chromium restyling the cells and rebuilding layers while typing. The app's beat still sets the phase. */
function GridMark({ mark, cols, cells, drawn, opacity, idle = false, className }: GridMarkProps) {
  const box = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const visible = useRef(true);
  const paintedTheme = useRef<string | null>(null);
  const frame = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (idle || !box.current) return;
    visible.current = true;
    paintedTheme.current = null;
    const observer = new IntersectionObserver(([entry]) => {
      visible.current = entry?.isIntersecting === true;
    });
    observer.observe(box.current);
    return () => {
      observer.disconnect();
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    };
  }, [idle, mark]);

  const step = useCallback(
    (beat: number) => {
      const shown = () => visible.current && document.documentElement.hasAttribute("data-beat") && !covered(box.current);
      if (!shown()) return;
      const surface = canvas.current;
      const ctx = surface?.getContext("2d");
      if (!surface || !ctx) return;
      // Resolve currentColor on the element. Looking up its style on each frame would force a style flush.
      const theme = document.documentElement.dataset["theme"] ?? "";
      if (paintedTheme.current !== theme) {
        ctx.fillStyle = getComputedStyle(surface).color;
        paintedTheme.current = theme;
      }
      const start = performance.now();
      // A beat on which every cell holds takes one frame.
      const moving = drawn.some((i) => opacity(i, beat, 0) !== opacity(i, beat, 1));
      const draw = (now: number) => {
        if (!shown()) return;
        const t = Math.min(1, Math.max(0, (now - start) / BEAT_MS));
        ctx.clearRect(0, 0, surface.width, surface.height);
        for (const i of drawn) {
          ctx.globalAlpha = opacity(i, beat, t);
          ctx.fillRect((i % cols) * 4, Math.floor(i / cols) * 4, 3, 3);
        }
        if (t < 1 && moving) frame.current = requestAnimationFrame(draw);
      };
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      draw(start);
      surface.toggleAttribute("data-painted", true);
    },
    [cols, drawn, opacity],
  );
  useBeat(!idle, step);
  return (
    <span ref={box} className={cx(s.agent, className)} data-mark={mark} aria-hidden>
      {cells.map((i) => (
        <span key={i} />
      ))}
      {!idle && <canvas ref={canvas} width={cols * 4 - 1} height={11} />}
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
