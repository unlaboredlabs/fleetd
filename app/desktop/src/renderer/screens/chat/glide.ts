// New bubbles glide in (decision ui.bubble-entrance: option A of the bubble-motion report). The conversation moves as
// one sheet: a new message, or the last one growing (a streamed reply's text taking its dots' place, a picture
// loading), adds its height under the end the reader is at, and the rows are drawn
// where they were, the new one hanging behind the composer's glass island (the list runs on under it to the window's
// edge), then spring up by that height. So a bubble rises from behind the island with the rows above it, and nothing
// ever crosses anything. A single translate, separate from the virtualizer's transform, travels only as far as the
// rows retained above the new viewport. A second arrival replaces it rather than pushing the sheet farther down.
// The bubble itself only fades in (view.module.css .enter); text never scales. Scrolled up, or with reduced motion,
// the list takes its new place at once.
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { springCurve, type Spring } from "../../ui/lib/spring";
import { isMineRow, type Row } from "./model";
import s from "./view.module.css";

/** The springs, all critically damped. The phone runs the same (app/mobile/src/ui/motion.ts GLIDE). */
export const GLIDE = {
  /** A reply: 95% there at 212 ms. */
  theirs: { stiffness: 500, damping: 44.7, mass: 1 },
  /** Your send, quicker, since you made it happen: 187 ms. */
  mine: { stiffness: 650, damping: 51, mass: 1 },
  /** The last message growing: 180 ms. */
  grow: { stiffness: 700, damping: 53, mass: 1 },
} as const satisfies Record<string, Spring>;

/** Where the conversation stood when last looked at: its scroll, and its last few rows' keys and starts. */
export interface Place {
  readonly height: number;
  readonly top: number;
  readonly view: number;
  readonly width: number;
  /** Where the rows end, px, short of the room the list keeps after them (the composer's island). */
  readonly end: number;
  /** Oldest first. A few, since the last may go as a message comes. */
  readonly tail: readonly { readonly key: string; readonly start: number }[];
}

/** How many of the last rows a Place keeps. */
const TAIL = 4;

/** The newest of `was`'s last rows still in the list: where it started then and starts now, and the rows after it. */
export function anchorOf(was: Place, rows: readonly Row[], startOf: (key: string) => number | undefined): { readonly was: number; readonly now: number | undefined; readonly after: readonly Row[] } | undefined {
  for (const t of [...was.tail].reverse()) {
    const at = rows.findIndex((r) => r.key === t.key);
    if (at !== -1) return { was: t.start, now: startOf(t.key), after: rows.slice(at + 1) };
  }
  return undefined;
}

/**
 * The spring the list makes room on, from `was` to `now`, or undefined when it doesn't glide. It glides only when it
 * grew under the end the reader was at (within `atEnd` px of it: the virtualizer's scrollEndThreshold, which is
 * negative once the reader has scrolled away from the end), and the newest row that stayed (`anchor`, anchorOf)
 * hasn't moved: an older
 * page landing above, or the window resizing, isn't a new message. A message of yours after it glides on your send's
 * spring, any other on a reply's, and none (the last row grew) on the growing one. The island growing with its words
 * only adds room after the rows: the last message moves up with the pill in the same frame, as the pill grows, so a
 * line wrap doesn't redraw the conversation and its glass for a spring's frames while you type.
 */
export function glideOf(was: Place, now: Pick<Place, "height" | "view" | "width" | "end">, anchor: ReturnType<typeof anchorOf>, atEnd: number): Spring | undefined {
  if (now.height <= was.height || now.end === was.end || was.height - was.top - was.view > atEnd) return undefined;
  if (now.view !== was.view || now.width !== was.width || anchor === undefined || anchor.now !== anchor.was) return undefined;
  if (anchor.after.length === 0) return GLIDE.grow;
  return anchor.after.some(isMineRow) ? GLIDE.mine : GLIDE.theirs;
}

/**
 * The glide on a VirtualList's rows. It follows the end itself as the list grows, in the same frame (a ResizeObserver
 * runs after layout and before paint), so the jump to the end and the rows drawn back where they were land together.
 */
export function useGlide(list: RefObject<Virtualizer<HTMLDivElement, Element> | null>, rows: readonly Row[], active = true): void {
  const rowsNow = useRef(rows);
  useLayoutEffect(() => {
    rowsNow.current = rows;
  });
  useEffect(() => {
    if (!active) return;
    const v = list.current;
    const el = v?.scrollElement;
    const inner = el?.firstElementChild;
    const sheet = inner?.firstElementChild;
    if (!v || !el || !inner || !(sheet instanceof HTMLElement)) return;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    let motion: Animation | undefined;
    const stop = () => {
      motion?.cancel();
      motion = undefined;
    };
    const finishEntrance = () => {
      stop();
      for (const bubble of sheet.querySelectorAll(`.${s.enter}`)) {
        for (const animation of bubble.getAnimations()) animation.finish();
      }
    };
    const lookCached = (): Place => {
      const rect = v.scrollRect;
      const view = rect !== null && rect.height > 0 ? rect.height : el.clientHeight;
      const width = rect !== null && rect.width > 0 ? rect.width : el.clientWidth;
      const total = v.getTotalSize();
      const height = total > 0 ? Math.max(total, view) : el.scrollHeight;
      const top = v.scrollOffset ?? el.scrollTop;
      return {
        height,
        top,
        view,
        width,
        end: v.measurementsCache.at(-1)?.end ?? 0,
        tail: v.measurementsCache.slice(-TAIL).map((m) => ({ key: String(m.key), start: m.start })),
      };
    };
    const look = (): Place => ({
      height: el.scrollHeight,
      top: el.scrollTop,
      view: el.clientHeight,
      width: el.clientWidth,
      end: v.measurementsCache.at(-1)?.end ?? 0,
      tail: v.measurementsCache.slice(-TAIL).map((m) => ({ key: String(m.key), start: m.start })),
    });
    let was = lookCached();
    // The reader scrolling. A scroll that came with the list growing (the virtualizer following the end) is left to
    // the observer, which still has to see where it was before. Avoid reading el.scrollHeight/clientHeight/clientWidth
    // on every scroll tick: use the virtualizer's cached total size and only update top while height is unchanged.
    const onScroll = () => {
      if (v.options.scrollEndThreshold < 0) return stop();
      const total = v.getTotalSize();
      const height = total > 0 ? Math.max(total, was.view) : el.scrollHeight;
      if (height === was.height) {
        was = { ...was, top: v.scrollOffset ?? el.scrollTop };
      }
    };
    const ro = new ResizeObserver((entries) => {
      const box = entries[0]?.contentBoxSize[0];
      if (box !== undefined && box.blockSize <= 0) return;
      // Once the reader has scrolled away from the end, inner height changes (upward paging, measurements) can never
      // glide; skip DOM layout reads and O(N) tail scans entirely until they return to the end.
      if (v.options.scrollEndThreshold < 0) {
        was = lookCached();
        return;
      }
      const before = was;
      was = look();
      const visible = was.view - v.options.paddingEnd;
      if (was.top - before.top >= visible) return finishEntrance();
      if (reduce.matches || document.hidden) return stop();
      const anchor = anchorOf(before, rowsNow.current, (key) => v.measurementsCache.find((m) => m.key === key)?.start);
      const spring = glideOf(before, was, anchor, v.options.scrollEndThreshold);
      if (spring === undefined) return;
      el.scrollTop = el.scrollHeight;
      was = look();
      const by = was.top - before.top;
      if (by <= 0) return;
      if (by >= visible) return finishEntrance();
      stop();
      const topRow = v.getVirtualItemForOffset(was.top);
      if (!topRow) return;
      const first = v.measurementsCache[Math.max(0, topRow.index - v.options.overscan)];
      if (!first) return;
      const travel = Math.min(by, was.top - first.start);
      if (travel <= 0) return;
      const { ms, ease } = springCurve(spring);
      motion = sheet.animate([{ translate: `0 ${String(travel)}px` }, { translate: "0 0" }], { duration: ms, easing: ease });
    });
    ro.observe(inner);
    document.addEventListener("visibilitychange", stop);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      stop();
      document.removeEventListener("visibilitychange", stop);
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, [active, list]);
}
