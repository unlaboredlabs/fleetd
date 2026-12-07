// An agent as the Agents panel's compact mode draws it (ui/DESIGN.md): the state glyph grown to a square of big cells
// (5 across in the panel), its frames in swarmFrames.ts. Like the glyph it steps on the app's one beat (ui/lib/beat),
// writing only the cells whose level changes (data-l), and morphs cell by cell, from the top-left corner, when its
// state changes. Its unlit cells are clear: the field under it draws the grid. Without a beat (reduced motion, the
// window hidden or out of focus) a live mark holds the frame it was on. It lives with the Agents panel, its one user,
// so it never comes with the sign-in page's first load.
import { useCallback, useMemo, useRef, type CSSProperties } from "react";
import { useBeat } from "../../ui";
import { covered } from "../../ui/lib/covered";
import { grid, isLive, levelAt, type SwarmState } from "./swarmFrames";
import s from "./SwarmMark.module.css";

/**
 * `side`: cells across, odd. `pitch`: px from one cell to the next, 1 px of it the gap. `phase`: where in its loop a live mark starts, 0 to 23 (swarmPhase), so a field of them is
 * out of step. `still`: no loop (an offline machine's agent).
 */
export function SwarmMark({ state, side, pitch = 4, phase = 0, still = false }: { state: SwarmState; side: number; pitch?: number; phase?: number; still?: boolean }) {
  const live = !still && isLive(state);
  const box = useRef<HTMLSpanElement>(null);
  const { cells } = grid(side);
  const step = useCallback(
    (beat: number) => {
      const spans = box.current?.children;
      if (!live || spans === undefined || covered(box.current)) return;
      for (const i of cells) {
        const cell = spans[i];
        const level = String(levelAt(state, phase, i, beat, side));
        if (cell !== undefined && cell.getAttribute("data-l") !== level) cell.setAttribute("data-l", level);
      }
    },
    [live, state, phase, side, cells],
  );
  useBeat(live, step);
  const style = useMemo(() => ({ "--side": side, "--cell": `${pitch - 1}px` }) as CSSProperties, [side, pitch]);
  return (
    <span ref={box} className={s.mark} style={style} data-state={state} data-live={live ? "" : undefined} aria-hidden>
      {cells.map((i) => (
        // The wipe's order: by the cell's distance from the top-left corner.
        <span key={i} className={s.cell} data-l={levelAt(state, phase, i, 0, side)} style={{ "--i": (i % side) + Math.floor(i / side) } as CSSProperties} />
      ))}
    </span>
  );
}
