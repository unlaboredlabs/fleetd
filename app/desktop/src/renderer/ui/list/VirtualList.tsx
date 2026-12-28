import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { cx } from "../lib/cx";
import { setListScrolling } from "./scrollState";
import s from "./VirtualList.module.css";

/**
 * Pinning to the end, done by TanStack itself: anchored to the end, the view stays at the bottom when items are
 * appended AND when the last item grows in place (a streaming message), as long as the reader is within
 * `scrollEndThreshold` px of the end. Scrolled up, nothing moves. `away`: the reader has scrolled toward the start
 * since they were last at the end (readerLeft), so they aren't at it however close they still are.
 */
export function followOptions(followOutput: boolean | undefined, away = false) {
  return followOutput
    ? ({ anchorTo: "end", followOnAppend: true, scrollEndThreshold: endThreshold(away) } as const)
    : ({ anchorTo: "start", followOnAppend: false } as const);
}

/** Within this of the end, a reader who hasn't scrolled away from it is at it; one who has never is (-1). */
const endThreshold = (away: boolean): number => (away ? -1 : 24);

/**
 * Whether a row changing size moves the view by as much, so what is on screen stays where it was. A row wholly above
 * the view's top always does, whichever way the reader scrolls (TanStack's own rule skips it while they scroll up). A
 * row the view's top cuts through does only when the change came above what sits at that top (`moved`: how far, within
 * its row, the first thing starting at or below the view's top moved since it was last marked, topMark): a picture
 * loading in its part out of sight grows upward instead of pushing every row in view down, while a fold the reader opens
 * in view (a diff's Show all) or a reply streaming at its bottom leaves the view where it is. Unknown, nothing moves.
 */
export function keepsPlace(item: { readonly start: number; readonly end: number }, delta: number, offset: number, moved: number | undefined): boolean {
  if (item.end <= offset) return true;
  if (item.start >= offset || moved === undefined) return false;
  return Math.abs(moved - delta) < Math.abs(moved);
}

/** What sits at a list's top: the first element starting at or below it, in the row the top cuts through. */
export interface TopMark {
  readonly row: Element;
  readonly el: Element;
  /** Its top within its row, px. */
  readonly at: number;
}

/** The first element under `box` that starts at or below `top` (a screen y), descending only into what spans it. */
const startingBelow = (box: Element, top: number): Element | undefined => {
  for (const child of box.children) {
    const c = child.getBoundingClientRect();
    if (c.bottom <= top || c.height === 0) continue;
    if (c.top >= top) return child;
    const inner = startingBelow(child, top);
    if (inner !== undefined) return inner;
  }
  return undefined;
};

/**
 * Marks what sits at the scroller's top, in the row its top cuts through; undefined when no row is cut. "pending" while
 * that row's height on screen isn't the one the list holds for it (`known`): a change it hasn't measured yet (a
 * picture that just loaded, its ResizeObserver still to run in this frame), which a mark taken now would already
 * count in, so the change would read as nothing having moved.
 */
export function topMark(scroller: Element, rows: Element, known: (row: Element) => number | undefined): TopMark | "pending" | undefined {
  const top = scroller.getBoundingClientRect().top;
  for (const row of rows.children) {
    const r = row.getBoundingClientRect();
    if (r.bottom <= top) continue;
    if (r.top >= top) return undefined;
    const size = known(row);
    if (size === undefined || Math.abs(size - r.height) >= 1) return "pending";
    const el = startingBelow(row, top);
    return el === undefined ? undefined : { row, el, at: el.getBoundingClientRect().top - r.top };
  }
  return undefined;
}

/** How far `mark`'s element has moved within its row since it was marked; undefined once it isn't `row`'s. */
const movedSince = (mark: TopMark | undefined, row: Element | undefined): number | undefined =>
  mark === undefined || mark.row !== row || !mark.el.isConnected ? undefined : mark.el.getBoundingClientRect().top - mark.row.getBoundingClientRect().top - mark.at;

/** Where a scroller stood at a scroll event. */
export interface Scrolled {
  readonly top: number;
  readonly height: number;
  readonly view: number;
}

/**
 * Whether, from `was` to `now`, the reader left the end (true), came back to it (false), or neither (undefined). Only
 * the reader moves the view toward the start while the list and the view keep their sizes: a row measured above, a
 * page landing or the end trimmed changes the height, and the list's own moves go to the end.
 */
export function readerLeft(was: Scrolled, now: Scrolled): boolean | undefined {
  if (now.height - now.top - now.view <= 1) return false;
  if (now.top < was.top && now.height === was.height && now.view === was.view) return true;
  return undefined;
}

export interface VirtualListProps<T> {
  items: ReadonlyArray<T>;
  /** A stable key per item (its id), so measured heights survive inserts. */
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ReactNode;
  /** A first guess at a row's height (constant or per-item estimator); rows are measured after they render, so they can be any height. */
  estimateSize?: number | ((item: T, index: number) => number);
  /** Heights of rows measured before, by key, kept and read across lists: a row drawn again (a chat opened again) starts
   * at its height rather than the guess, so its first layout is its last. Only for keys unique across the lists. */
  heights?: Map<string | number, number>;
  /**
   * Stable content identity for a row (e.g. its underlying ChatItem reference): when a row remounts at the same width
   * with the same identity and a remembered height in `heights`, the synchronous layout read is skipped and
   * ResizeObserver handles any async change (images/fonts).
   */
  getHeightToken?: (item: T) => unknown;
  overscan?: number;
  /** Whether this list is the active visible pane (default true). False pauses layout work and hides aria-label for cached hidden chats. */
  active?: boolean;
  /** Space between rows, px. */
  gap?: number;
  /** Room before the first row, px, which a row scrolled to also keeps clear (a bar floating over the list's top). */
  paddingStart?: number;
  /** Room after the last row, px: inside the list, so its rows are drawn and clipped there (the chat's glide). */
  paddingEnd?: number;
  /** Keep the view pinned to the end while new items arrive, unless the reader has scrolled up (logs, chat). */
  followOutput?: boolean;
  /** Start at the end instead of the top. */
  startAtEnd?: boolean;
  /** Start near this item index instead of the top or end (e.g. opening a chat at a quoted or unread message). */
  initialIndex?: number | undefined;
  /** The view moved and its box is the size it was: not the window resizing. */
  onScrolled?: () => void;
  /** Notifies when the reader crosses past `24 px` from the end, coalesced onto the list's own scroll observer. */
  onAwayChange?: (away: boolean) => void;
  className?: string | undefined;
  /** For scroll-to-index and friends. */
  virtualizerRef?: RefObject<Virtualizer<HTMLDivElement, Element> | null>;
  "aria-label"?: string;
  /** `presentation` when the rows carry their own roles (a table's rows). */
  role?: "list" | "presentation";
  /** The list as one Tab stop, its own keys moving within it (the chat's: chat/keys.ts). */
  tabIndex?: number;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  onFocus?: (e: FocusEvent<HTMLDivElement>) => void;
  /**
   * After each commit, once the rows on screen are measured, before the frame paints: a list that holds a place (the
   * chat's end, a message it opened at) puts it there, so the first frame drawn is already the last (holdScroll).
   */
  onLayout?: () => void;
}

/**
 * Tells the virtualizer where its scroller now is, at once: a scroll set by hand (scrollTop) reaches TanStack only with
 * the next scroll event, a frame on, and until then it renders the rows of where the list was. A list opening at its
 * end drew its first frame at the rows' guessed heights' end, then jumped a frame later; this renders the rows at the
 * new place in the same frame, before it paints.
 */
export function holdScroll(v: Virtualizer<HTMLDivElement, Element>): void {
  const el = v.scrollElement;
  if (el && Math.abs((v.scrollOffset ?? 0) - el.scrollTop) >= 1) el.dispatchEvent(new Event("scroll"));
}

function jumpsViewport(instance: Virtualizer<HTMLDivElement, Element>, target: number): boolean {
  const view = (instance.scrollRect?.height ?? 0) - instance.options.paddingEnd;
  return view > 0 && Math.abs(target - (instance.scrollOffset ?? target)) >= view;
}

/** How many rows' heights a `heights` map keeps, the oldest dropped first. */
const HEIGHTS_MAX = 5000;
/** Width and content identity at which each remembered height was measured, paired weakly with the caller's `heights` map. */
const heightMeta = new WeakMap<Map<string | number, number>, Map<string | number, { readonly width: number; readonly token: unknown }>>();
const metaFor = (heights: Map<string | number, number>) => {
  let m = heightMeta.get(heights);
  if (m === undefined) {
    m = new Map();
    heightMeta.set(heights, m);
  }
  return m;
};
const remember = (heights: Map<string | number, number>, key: string | number, height: number, width?: number, token?: unknown): void => {
  if (width !== undefined && width > 0) metaFor(heights).set(key, { width, token });
  if (heights.get(key) === height) return;
  heights.delete(key);
  heights.set(key, height);
  if (heights.size > HEIGHTS_MAX) {
    const oldest = heights.keys().next().value;
    if (oldest !== undefined) {
      heights.delete(oldest);
      heightMeta.get(heights)?.delete(oldest);
    }
  }
};

/** Last observed viewport box per named list (e.g. chat vs side panel) so a switched list opens at its real width on render #1 without cross-polluting other lists. */
const lastViewportRects = new Map<string, { readonly width: number; readonly height: number }>();

/**
 * A long list that renders only what is on screen. It fills its parent's height and scrolls itself. Rows size to
 * their content (wrapped text included) and are re-measured when they resize.
 */
export function VirtualList<T>(props: VirtualListProps<T>) {
  const { items, getKey, getHeightToken, followOutput, startAtEnd, initialIndex, active = true, gap = 0, paddingStart = 0, paddingEnd = 0 } = props;
  const rectKey = props["aria-label"] ?? "";
  const initialViewportRect = rectKey !== "" ? lastViewportRects.get(rectKey) : undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const widthRef = useRef(initialViewportRect?.width ?? -1);
  const heightRef = useRef(initialViewportRect?.height ?? -1);
  // Batches scroll adjustments across all rows resized in one layout commit into a single scrollTo call.
  const deferring = useRef(false);
  const deferredScroll = useRef<{ target: number; behavior?: ScrollBehavior } | null>(null);
  const tokenOf = (item: T): unknown => (getHeightToken !== undefined ? getHeightToken(item) : item);
  const guessOf = (item: T | undefined, index: number): number => {
    const est = props.estimateSize;
    return est === undefined ? 28 : typeof est === "number" ? est : item === undefined ? 28 : est(item, index);
  };
  const onAwayChangeRef = useRef(props.onAwayChange);
  const onScrolledRef = useRef(props.onScrolled);
  const wasFarAway = useRef(false);
  /** The box has a new size the list hasn't heard of yet, so how far the view is from the end isn't known. */
  const resizing = useRef(false);
  const checkFarAway = useRef((top: number, height: number, view: number) => {
    if (resizing.current) return;
    const far = height - top - view > 24;
    if (far === wasFarAway.current) return;
    wasFarAway.current = far;
    onAwayChangeRef.current?.(far);
  });
  const followRef = useRef(followOutput);
  const remarkRaf = useRef(0);
  const mark = useRef<TopMark>(undefined);
  const lastRemarkKey = useRef("");
  const remark = useRef(() => {});
  const scheduleRemark = () => {
    if (remarkRaf.current !== 0) return;
    remarkRaf.current = requestAnimationFrame(() => {
      remarkRaf.current = 0;
      remark.current();
    });
  };
  const scrolledWas = useRef<Scrolled | null>(null);
  const virtualizerRefInternal = useRef<Virtualizer<HTMLDivElement, Element> | null>(null);
  const measuredNodes = useRef(new WeakMap<Element, { readonly item: T; readonly width: number }>());
  const remeasure = useRef(false);
  const readViewport = useRef<() => void>(undefined);
  const mountedRef = useRef(false);
  const awayRef = useRef(away);

  // TanStack Virtual returns a mutable instance the React Compiler can't memoize; this component opts out of it.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    useFlushSync: false,
    initialRect: initialViewportRect ?? { width: 0, height: 0 },
    // Sync inner height and rows translateY directly in ResizeObserver/scroll notifications before paint so rows
    // measured asynchronously by ResizeObserver during scrolling never flicker or jump a frame later.
    onChange: (instance) => {
      if (deferring.current) return;
      if (innerRef.current !== null) {
        const h = `${String(instance.getTotalSize())}px`;
        if (innerRef.current.style.height !== h) innerRef.current.style.height = h;
      }
      if (rowsRef.current !== null) {
        const firstChild = rowsRef.current.firstElementChild;
        const idx = firstChild instanceof HTMLElement ? Number(firstChild.dataset["index"]) : Number.NaN;
        const item = Number.isInteger(idx) ? instance.measurementsCache[idx] : undefined;
        if (item !== undefined) {
          const t = `translateY(${String(item.start)}px)`;
          if (rowsRef.current.style.transform !== t) rowsRef.current.style.transform = t;
        }
      }
    },
    // Reuse the last observed viewport rect synchronously on mount (zero forced clientWidth/clientHeight layout on bot
    // switches), then keep it exact with a single ResizeObserver reading contentBoxSize without touching DOM layout.
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const win = instance.targetWindow;
      if (!win) return;
      const apply = (w: number, h: number, fromObserver: boolean) => {
        const rw = Math.round(w);
        const rh = Math.round(h);
        widthRef.current = rw;
        heightRef.current = rh;
        if (fromObserver && rectKey !== "" && rw > 0 && rh > 0) lastViewportRects.set(rectKey, { width: rw, height: rh });
        cb({ width: rw, height: rh });
        const total = instance.getTotalSize();
        if (total > 0 && rh > 0) checkFarAway.current(instance.scrollOffset ?? 0, Math.max(total, rh), rh);
      };
      readViewport.current = () => apply(el.clientWidth, el.clientHeight, true);
      const knownRect = rectKey !== "" ? lastViewportRects.get(rectKey) : undefined;
      if (knownRect !== undefined && typeof win.ResizeObserver === "function") {
        apply(knownRect.width, knownRect.height, false);
      } else {
        apply(el.clientWidth, el.clientHeight, false);
      }
      if (typeof win.ResizeObserver !== "function") return;
      const ro = new win.ResizeObserver((entries) => {
        const box = entries[0]?.contentBoxSize[0];
        const w = box !== undefined ? box.inlineSize : el.clientWidth;
        const h = box !== undefined ? box.blockSize : el.clientHeight;
        const rw = Math.round(w);
        const rh = Math.round(h);
        // Ignore 0x0 reports from content-visibility: hidden pooled chats so cached rows stay mounted and laid out.
        if (rw <= 0 || rh <= 0) return;
        if (rw !== widthRef.current || rh !== heightRef.current) {
          // A phone's keyboard takes the view's foot, and turning it all of the view: a reader at the end stays there.
          resizing.current = false;
          const stays = followRef.current === true && instance.options.scrollEndThreshold >= 0 && !wasFarAway.current;
          apply(rw, rh, true);
          if (stays) el.scrollTop = el.scrollHeight;
          // Growing the box can clamp el.scrollTop down without firing scroll, leaving scrollOffset stale.
          holdScroll(instance);
        } else if (rectKey !== "") {
          lastViewportRects.set(rectKey, { width: rw, height: rh });
        }
      });
      ro.observe(el, { box: "content-box" });
      return () => ro.disconnect();
    },
    // Single consolidated scroll observer: reads el.scrollTop once per scroll event, drives TanStack + readerLeft +
    // awayFrom notifications, and defers topMark until scrolling pauses instead of calling getBoundingClientRect per frame.
    observeElementOffset: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const win = instance.targetWindow;
      if (!win) return;
      const useEnd = instance.options.useScrollendEvent && "onscrollend" in win;
      let idleTimer: number | undefined;
      let lastScrollAt = 0;
      let scrolling = false;
      const report = (top: number, isScrolling: boolean) => {
        scrolling = setListScrolling(scrolling, isScrolling);
        const view = heightRef.current > 0 ? heightRef.current : el.clientHeight;
        // A box that just changed size moves the view itself, before the list hears of it (observeElementRect, which keeps
        // a reader at the end there): that says nothing of where they were reading.
        const still = Math.abs(el.clientHeight - view) <= 1 && Math.abs(el.clientWidth - widthRef.current) <= 1;
        resizing.current = !still;
        cb(top, isScrolling);
        const total = instance.getTotalSize();
        const height = total > 0 ? Math.max(total, view) : el.scrollHeight;
        const now: Scrolled = { top, height, view };
        const was = scrolledWas.current;
        scrolledWas.current = now;
        if (still && was !== null && was.top !== top && was.view === view) onScrolledRef.current?.();
        if (followRef.current === true && was !== null) {
          const left = readerLeft(was, now);
          if (left === false || (left === true && (instance.options.scrollEndThreshold < 0 || still))) {
            instance.options.scrollEndThreshold = endThreshold(left);
            setAway(left);
          }
        }
        checkFarAway.current(top, height, view);
        scheduleRemark();
      };
      const checkIdle = () => {
        idleTimer = undefined;
        const delay = instance.options.isScrollingResetDelay;
        const remaining = delay - (performance.now() - lastScrollAt);
        if (remaining > 4) {
          idleTimer = win.setTimeout(checkIdle, remaining);
          return;
        }
        report(el.scrollTop, false);
      };
      const onScroll = (event: Event) => {
        const top = el.scrollTop;
        if (!useEnd) {
          lastScrollAt = performance.now();
          if (idleTimer === undefined) {
            idleTimer = win.setTimeout(checkIdle, instance.options.isScrollingResetDelay);
          }
        }
        if (event.isTrusted && jumpsViewport(instance, top)) flushSync(() => report(top, true));
        else report(top, true);
      };
      const onScrollEnd = () => {
        report(el.scrollTop, false);
      };
      el.addEventListener("scroll", onScroll, { passive: true });
      if (useEnd) el.addEventListener("scrollend", onScrollEnd, { passive: true });
      return () => {
        scrolling = setListScrolling(scrolling, false);
        el.removeEventListener("scroll", onScroll);
        if (useEnd) el.removeEventListener("scrollend", onScrollEnd);
        if (idleTimer !== undefined) win.clearTimeout(idleTimer);
      };
    },
    initialOffset: () => {
      if (items.length === 0) return 0;
      const viewH = (rectKey !== "" ? lastViewportRects.get(rectKey)?.height : undefined) ?? 0;
      if (initialIndex !== undefined && initialIndex >= 0 && initialIndex < items.length) {
        let sum = paddingStart;
        for (let i = 0; i < initialIndex; i++) {
          const it = items[i];
          sum += (it === undefined ? undefined : props.heights?.get(getKey(it, i))) ?? guessOf(it, i);
          sum += gap;
        }
        return initialIndex === 0 ? 0 : Math.max(0, sum - Math.floor(viewH / 2));
      }
      if (!startAtEnd) return 0;
      let total = paddingStart + paddingEnd + Math.max(0, items.length - 1) * gap;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        total += (it === undefined ? undefined : props.heights?.get(getKey(it, i))) ?? guessOf(it, i);
      }
      return Math.max(0, total - viewH);
    },
    estimateSize: (i) => {
      const item = items[i];
      return (item === undefined ? undefined : props.heights?.get(getKey(item, i))) ?? guessOf(item, i);
    },
    getItemKey: (i) => {
      const item = items[i];
      return item === undefined ? i : getKey(item, i);
    },
    scrollToFn: (offset, { adjustments = 0, behavior }, instance) => {
      const target = offset + adjustments;
      if (deferring.current && behavior !== "smooth") {
        deferredScroll.current = behavior === undefined ? { target } : { target, behavior };
        return;
      }
      // On initial startAtEnd mount, _willUpdate fires scrollTo(initialOffset) before our measurement useLayoutEffect;
      // defer that first scroll to useLayoutEffect([], startAtEnd) so mount pays at most one layout instead of two.
      if (!mountedRef.current && startAtEnd && initialIndex === undefined && behavior !== "smooth") return;
      const el = instance.scrollElement;
      if (!el) return;
      if (behavior === undefined) el.scrollTop = target;
      else el.scrollTo({ top: target, behavior });
      if (behavior === "auto" && followOutput && jumpsViewport(instance, target)) holdScroll(instance);
    },
    // Reuse ResizeObserver's borderBoxSize when available, and when called from React's ref callback (entry === undefined)
    // return the cached/estimated size so commitAttachRef never forces interleaved per-row layout thrash; during
    // scrolling ResizeObserver delivers exact sizes before paint with zero forced layout, and while idle our batched
    // useLayoutEffect below measures any unmeasured rows in one pass.
    measureElement: (el, entry, instance) => {
      const index = instance.indexFromElement(el);
      const item = items[index];
      const key = item === undefined ? index : getKey(item, index);
      const box = entry?.borderBoxSize[0];
      if (box !== undefined) {
        const measured = Math.round(box.blockSize);
        if (measured <= 0) {
          return instance.itemSizeCache.get(key) ?? (item === undefined ? undefined : props.heights?.get(key)) ?? guessOf(item, index);
        }
        if (item !== undefined) {
          measuredNodes.current.set(el, { item, width: widthRef.current });
          if (props.heights) remember(props.heights, key, measured, widthRef.current, tokenOf(item));
        }
        return measured;
      }
      if (entry === undefined) {
        return instance.itemSizeCache.get(key) ?? (item === undefined ? undefined : props.heights?.get(key)) ?? guessOf(item, index);
      }
      const measured = Math.round(el.getBoundingClientRect().height);
      if (item !== undefined) {
        measuredNodes.current.set(el, { item, width: widthRef.current });
        if (props.heights) remember(props.heights, key, measured, widthRef.current, tokenOf(item));
      }
      return measured;
    },
    overscan: props.overscan ?? 8,
    gap,
    paddingStart,
    scrollPaddingStart: paddingStart,
    paddingEnd,
    scrollPaddingEnd: paddingEnd,
    ...followOptions(followOutput, away),
  });
  // Keep latest callbacks/flags synchronized inside layout effect (never assigning refs during render).
  useLayoutEffect(() => {
    onAwayChangeRef.current = props.onAwayChange;
    onScrolledRef.current = props.onScrolled;
    followRef.current = followOutput;
    awayRef.current = away;
    virtualizerRefInternal.current = virtualizer;
    remark.current = () => {
      const scroller = scrollRef.current;
      const list = rowsRef.current;
      const v = virtualizerRefInternal.current;
      if (!scroller || !list || !v) {
        mark.current = undefined;
        return;
      }
      const offset = v.scrollOffset ?? scroller.scrollTop;
      if (offset <= 0) {
        mark.current = undefined;
        lastRemarkKey.current = "";
        return;
      }
      const sig = `${String(Math.round(offset))}:${String(v.getTotalSize())}`;
      if (sig === lastRemarkKey.current) return;
      const next = topMark(scroller, list, (row) => v.measurementsCache[Number((row as HTMLElement).dataset["index"])]?.size);
      if (next !== "pending") {
        mark.current = next;
        lastRemarkKey.current = sig;
      }
    };
  });
  useEffect(
    () => () => {
      if (remarkRaf.current !== 0) {
        cancelAnimationFrame(remarkRaf.current);
        remarkRaf.current = 0;
      }
    },
    [],
  );
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, v) => {
    const offset = v.scrollOffset ?? 0;
    // Fast path: rows wholly above or below the viewport top never need movedSince()'s DOM reads.
    if (item.end <= offset) {
      scheduleRemark();
      return true;
    }
    if (item.start >= offset) {
      scheduleRemark();
      return false;
    }
    const keep = keepsPlace(item, delta, offset, movedSince(mark.current, v.elementsCache.get(item.key)));
    scheduleRemark();
    return keep;
  };

  // Before the parent's layout effects run, so a parent can place the list before its first frame paints.
  const { virtualizerRef } = props;
  useLayoutEffect(() => {
    if (!virtualizerRef) return;
    virtualizerRef.current = virtualizer;
    return () => {
      virtualizerRef.current = null;
    };
  }, [virtualizer, virtualizerRef]);

  const rows = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (!active) return;
    const scroller = scrollRef.current;
    const list = rowsRef.current;
    if (!list || !scroller) return;
    if (widthRef.current < 0) {
      widthRef.current = scroller.clientWidth;
      heightRef.current = scroller.clientHeight;
    }
    const width = widthRef.current;
    const view = heightRef.current > 0 ? heightRef.current : scroller.clientHeight;
    const force = remeasure.current;
    remeasure.current = false;
    const resizes: Array<[number, number]> = [];
    const sizes = new Map<number, number>();
    for (const v of rows) sizes.set(v.index, v.size);
    const meta = props.heights ? heightMeta.get(props.heights) : undefined;
    // Phase 1 (pure reads): measure only newly mounted / changed rows in one layout pass, skipping already-measured
    // nodes and cached (width, token) rows.
    for (let i = 0; i < list.children.length; i++) {
      const child = list.children[i];
      if (!(child instanceof HTMLElement)) continue;
      const index = Number(child.dataset["index"]);
      const size = sizes.get(index);
      if (size === undefined) continue;
      sizes.delete(index);
      const item = items[index];
      const prev = measuredNodes.current.get(child);
      if (!force && prev !== undefined && item !== undefined && prev.item === item && (width <= 0 || prev.width === width)) continue;
      // Fast path for warm switches & re-scrolling over already-measured rows at the same width and content identity:
      // estimateSize already seeded the exact height; TanStack's ResizeObserver handles any async image/font change.
      if (!force && item !== undefined && props.heights && meta !== undefined && width > 0) {
        const key = getKey(item, index);
        const cachedH = props.heights.get(key);
        const cachedMeta = meta.get(key);
        if (cachedH !== undefined && cachedH === size && cachedMeta !== undefined && cachedMeta.width === width && cachedMeta.token === tokenOf(item)) {
          measuredNodes.current.set(child, { item, width });
          continue;
        }
      }
      const bounds = child.getBoundingClientRect();
      if (width <= 0 || Math.round(bounds.width) !== width) continue;
      const measured = Math.round(bounds.height);
      if (item !== undefined) {
        measuredNodes.current.set(child, { item, width });
        if (props.heights) remember(props.heights, getKey(item, index), measured, width, tokenOf(item));
      }
      if (size !== measured) resizes.push([index, measured]);
    }
    // Phase 2 (batched writes): apply all resizes with at most one DOM scroll adjustment.
    // When target fits within the already-laid-out totalSize (the common case when scrolling up), write scrollTop BEFORE
    // mutating innerRef.style.height so Chromium does not trigger a second synchronous layout to clamp scrollTo.
    if (resizes.length > 0) {
      const takePending = () => {
        const p = deferredScroll.current;
        deferredScroll.current = null;
        return p;
      };
      deferring.current = true;
      deferredScroll.current = null;
      try {
        for (const [index, measured] of resizes) virtualizer.resizeItem(index, measured);
      } finally {
        deferring.current = false;
      }
      const pending = takePending();
      const nextTotal = virtualizer.getTotalSize();
      const needsGrowFirst = pending !== null && (pending.behavior === "smooth" || pending.target + view > totalSize);
      if (needsGrowFirst && innerRef.current !== null && nextTotal !== totalSize) innerRef.current.style.height = `${String(nextTotal)}px`;
      if (pending !== null) {
        if (pending.behavior === undefined) scroller.scrollTop = pending.target;
        else scroller.scrollTo({ top: pending.target, behavior: pending.behavior });
      }
      if (!needsGrowFirst && innerRef.current !== null && nextTotal !== totalSize) innerRef.current.style.height = `${String(nextTotal)}px`;
      const firstChild = list.firstElementChild;
      const firstIdx = firstChild instanceof HTMLElement ? Number(firstChild.dataset["index"]) : Number.NaN;
      const firstItem = Number.isInteger(firstIdx) ? virtualizer.measurementsCache[firstIdx] : undefined;
      if (firstItem !== undefined) {
        const t = `translateY(${String(firstItem.start)}px)`;
        if (list.style.transform !== t) list.style.transform = t;
      }
    }
    // Following the end adds a growing row's height delta to the virtual offset. When the rows still fit,
    // the browser stays at zero without a scroll event, leaving the first rows unmounted until we sync it.
    if ((virtualizer.scrollOffset ?? 0) > 0 && virtualizer.getTotalSize() <= view) holdScroll(virtualizer);
    props.onLayout?.();
    const curOffset = virtualizer.scrollOffset ?? 0;
    const curHeight = Math.max(virtualizer.getTotalSize(), view);
    checkFarAway.current(curOffset, curHeight, view);
    if (resizes.length === 0) scheduleRemark();
  });

  const watchRows = active && startAtEnd === true && items.length > 0;
  useEffect(() => {
    const scroller = scrollRef.current;
    const list = rowsRef.current;
    if (!watchRows || !scroller || !list || typeof IntersectionObserver !== "function") return;
    let frame = 0;
    const check = () => {
      frame = 0;
      if (document.hidden || !list.isConnected) return;
      const view = scroller.getBoundingClientRect();
      if (view.height <= paddingEnd || !view.width) return;
      const sheet = list.getBoundingClientRect();
      if (sheet.height > 0 && sheet.bottom > view.top && sheet.top < view.bottom - paddingEnd) return;
      remeasure.current = true;
      readViewport.current?.();
      virtualizer.measure();
      virtualizer.scrollToEnd();
      holdScroll(virtualizer);
    };
    const schedule = () => {
      if (!frame && !document.hidden) frame = requestAnimationFrame(check);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => !entry.isIntersecting || entry.intersectionRect.height === 0)) schedule();
      },
      { root: scroller, rootMargin: `0px 0px -${String(paddingEnd)}px` },
    );
    observer.observe(list);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", schedule);
      cancelAnimationFrame(frame);
    };
  }, [watchRows, virtualizer, paddingEnd]);

  // Sync aria-label inside layout effect so hidden cached chats never match label queries.
  const ariaLabel = props["aria-label"];
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || ariaLabel === undefined || !active) return;
    el.setAttribute("aria-label", ariaLabel);
    return () => {
      el.removeAttribute("aria-label");
    };
  }, [ariaLabel, active]);

  // Initial startAtEnd placement on mount, and reset scroll/away state when a hidden cached chat becomes active again
  // (e.g. if history was trimmed while away, or new messages arrived). When `initialIndex` is set (New divider or
  // jump-to-message), leave placement to the parent's `openAt` effect.
  const wasInactiveRef = useRef(false);
  useLayoutEffect(() => {
    if (!active) {
      wasInactiveRef.current = true;
      return;
    }
    const el = scrollRef.current;
    const snapToEnd = (initial: boolean) => {
      if (el === null) {
        if (initial) virtualizer.scrollToIndex(items.length - 1, { align: "end" });
        return;
      }
      const view = heightRef.current > 0 ? heightRef.current : el.clientHeight;
      const total = virtualizer.getTotalSize();
      if (view > 0 && total > 0) {
        const target = Math.max(0, total - view);
        const off = Math.abs((virtualizer.scrollOffset ?? 0) - target) >= 1 || Math.abs(el.scrollTop - target) >= 1;
        if (initial || off) {
          el.scrollTop = target;
          const actual = el.scrollTop;
          scrolledWas.current = { top: actual, height: Math.max(total, view), view };
          holdScroll(virtualizer);
          checkFarAway.current(actual, Math.max(total, view), view);
        } else {
          checkFarAway.current(target, Math.max(total, view), view);
        }
      } else if (initial) {
        el.scrollTop = el.scrollHeight;
        holdScroll(virtualizer);
      }
    };
    if (wasInactiveRef.current) {
      const firstShow = !mountedRef.current;
      mountedRef.current = true;
      wasInactiveRef.current = false;
      scrolledWas.current = null;
      if (awayRef.current) {
        virtualizer.options.scrollEndThreshold = endThreshold(false);
        setAway(false);
      }
      if (startAtEnd && initialIndex === undefined && (!firstShow || items.length > 0)) snapToEnd(firstShow);
      return;
    }
    if (mountedRef.current) return;
    mountedRef.current = true;
    if (startAtEnd && initialIndex === undefined && items.length > 0) snapToEnd(true);
    // Only on mount / active visibility transitions: later growth is followOutput's job.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  return (
    <div
      ref={scrollRef}
      className={cx(s.scroller, props.className)}
      role={props.role ?? "list"}
      tabIndex={props.tabIndex}
      onKeyDown={props.onKeyDown}
      onFocus={props.onFocus}
    >
      <div ref={innerRef} className={s.inner} style={{ height: totalSize }}>
        {/* The rows on screen stack in flow under the first one's start, rather than each at its own measured start:
            a row that grows before it is measured again (rewrapped by a resize, a font or an image landing) pushes the
            rows under it down in the same layout, where rows placed by their old sizes would overlap it until then. */}
        <div ref={rowsRef} className={s.rows} style={{ transform: `translateY(${String(rows[0]?.start ?? 0)}px)`, gap }}>
          {rows.map((row) => {
            const item = items[row.index];
            if (item === undefined) return null;
            return (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={row.index}
                className={s.row}
                role={props.role === "presentation" ? "presentation" : "listitem"}
              >
                {props.renderItem(item, row.index)}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
