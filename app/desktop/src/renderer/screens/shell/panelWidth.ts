// How wide the panel beside the chat is. You set it by dragging its edge or with the arrow keys on that edge; a
// double-click goes back to the default, which follows the window. Its three widths (its own, the wide one it takes
// while you read a PR's changes, and the narrow one of a simple bot's page) are set apart and kept across launches in
// this window's storage. Whatever was saved, it stays within bounds that leave the sidebar and the chat their room, so
// a narrowed window never squeezes the chat out.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

export type PanelMode = "simple" | "normal" | "wide";

export interface WidthBounds {
  readonly min: number;
  readonly max: number;
  /** Where a double-click puts it back. */
  readonly initial: number;
}

/** What the chat keeps beside a panel at its widest, past the sidebar. */
export const CHAT_MIN_PX = 360;
/** What the chat has beside the panel before the sidebar folds to give it room. The panel's lists, as they open, never
 *  fold it from NARROW_PX (sidebarState.ts) up; a page or a PR's changes do until both read well. */
export const CHAT_ROOM_PX: Readonly<Record<PanelMode, number>> = { simple: 420, normal: 420, wide: 560 };
/** An arrow key's step; with Shift, four of them. */
export const STEP_PX = 16;

const clamp = (n: number, lo: number, hi: number): number => Math.min(Math.max(n, lo), hi);

/** The same figures as tokens.css had for the fixed widths, with a max that leaves the sidebar as wide as it is
 *  (sidebarWidth.ts; 0 while hidden) and the chat its room. */
export const widthBounds = (mode: PanelMode, windowPx: number, sidebarPx: number): WidthBounds => {
  const room = windowPx - sidebarPx - CHAT_MIN_PX;
  // A page narrows down to a list's width before the chat gives up its own.
  const [min, cap, share, initialCap] =
    mode === "simple" ? [280, 560, 1, 320] : mode === "normal" ? [320, 800, 0.3, 520] : [clamp(room, 320, 480), 1400, 0.55, 1040];
  const max = Math.max(min, Math.min(cap, room));
  return { min, max, initial: Math.round(clamp(Math.min(windowPx * share, initialCap), min, max)) };
};

/** The width it shows: the one you set, within bounds, else its default. */
export const shownWidth = (set: number | null, bounds: WidthBounds): number => Math.round(set === null ? bounds.initial : clamp(set, bounds.min, bounds.max));

/** Whether the panel, as wide as you set it or as it opens, leaves the chat too little beside the sidebar: the sidebar
 *  folds then, rather than the chat. Judged as if the sidebar showed, so folding it never brings it back. */
export const crowds = (set: number | null, mode: PanelMode, windowPx: number, sidebarPx: number): boolean =>
  windowPx - sidebarPx - shownWidth(set, widthBounds(mode, windowPx, 0)) < CHAT_ROOM_PX[mode];

/** An arrow key, Home or End on an edge: the width it moves to, or null for a key it doesn't take. The panel's edge is
 *  on its left, so Left widens it; the sidebar's is on its right, where Right does. */
export const keyedWidth = (key: string, shift: boolean, now: number, bounds: WidthBounds, edge: "left" | "right" = "left"): number | null => {
  const step = shift ? STEP_PX * 4 : STEP_PX;
  const wider = edge === "left" ? "ArrowLeft" : "ArrowRight";
  switch (key) {
    case "ArrowLeft":
    case "ArrowRight":
      return clamp(key === wider ? now + step : now - step, bounds.min, bounds.max);
    case "Home":
      return bounds.min;
    case "End":
      return bounds.max;
    default:
      return null;
  }
};

export type SavedWidths = Readonly<Record<PanelMode, number | null>>;

const KEY = "fleetd.panel.width";
const NONE: SavedWidths = { simple: null, normal: null, wide: null };

const asWidth = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);

export const readWidths = (): SavedWidths => {
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "null");
    if (typeof v === "object" && v !== null) {
      const o = v as Record<string, unknown>;
      return { simple: asWidth(o["simple"]), normal: asWidth(o["normal"]), wide: asWidth(o["wide"]) };
    }
  } catch {
    // Unreadable: the defaults, as on a first launch.
  }
  return NONE;
};

/** The window's width, as its resizes move it. */
export function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    let frame = 0;
    const onResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setWidth(window.innerWidth));
    };
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
    };
  }, []);
  return width;
}

/** `crowds` in this window: a resize renders again only as it changes. */
export const useCrowds = (shown: boolean, set: number | null, mode: PanelMode, sidebarPx: number): boolean =>
  useSyncExternalStore(onResize, () => shown && crowds(set, mode, window.innerWidth, sidebarPx));

const onResize = (change: () => void) => {
  window.addEventListener("resize", change);
  return () => window.removeEventListener("resize", change);
};

/** The widths you set, and setting one (null resets it). Saved as each change lands, not on every drag frame. */
export function usePanelWidths(): [SavedWidths, (mode: PanelMode, width: number | null) => void] {
  const [widths, setWidths] = useState(readWidths);
  const set = useCallback((mode: PanelMode, width: number | null) => {
    setWidths((w) => {
      const next = { ...w, [mode]: width };
      try {
        window.localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // Without storage it keeps the width until the app quits.
      }
      return next;
    });
  }, []);
  return [widths, set];
}
