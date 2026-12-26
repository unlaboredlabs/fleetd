// The one 1 Hz clock for every elapsed label: they all change on the same frame, once a second, and only while
// something with a running clock is mounted and the window is visible. Nothing ticks when idle.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let now = Date.now();
let timer: number | undefined;

const tick = () => {
  now = Date.now();
  for (const l of listeners) l();
  schedule();
};

const schedule = () => {
  window.clearTimeout(timer);
  timer = undefined;
  if (listeners.size === 0 || document.visibilityState === "hidden") return;
  // Lands just after the second turns, so every label flips together.
  timer = window.setTimeout(tick, 1000 - (Date.now() % 1000) + 2);
};

const onVisibility = () => (document.visibilityState === "hidden" ? schedule() : tick());

const subscribe = (l: () => void) => {
  if (listeners.size === 0) document.addEventListener("visibilitychange", onVisibility);
  listeners.add(l);
  now = Date.now();
  schedule();
  return () => {
    listeners.delete(l);
    if (listeners.size === 0) {
      document.removeEventListener("visibilitychange", onVisibility);
      schedule();
    }
  };
};

const noop = () => () => undefined;
const read = () => now;
const reads = new Map<number, () => number>();
const reader = (stepMs: number | undefined): (() => number) => {
  if (stepMs === undefined) return read;
  let stepped = reads.get(stepMs);
  if (stepped === undefined) {
    stepped = () => {
      // First read after an idle spell: the last tick may be hours old, and a day word must not show it for a frame.
      if (listeners.size === 0) now = Date.now();
      return now - (now % stepMs);
    };
    reads.set(stepMs, stepped);
  }
  return stepped;
};

/**
 * Local epoch ms, re-rendering once a second while `running`, or once per `stepMs` (rounded down to it, so a
 * minute step re-renders as the minute turns). When not running it returns the time of the last tick and never
 * re-renders on its own.
 */
export const useNow = (running: boolean, stepMs?: number): number => useSyncExternalStore(running ? subscribe : noop, reader(stepMs));

/** Local epoch ms, read again every `ms` for as long as it is on screen, whether or not the window can be seen. */
export const useNowEvery = (ms: number): number => {
  const [at, setAt] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setAt(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return at;
};

/**
 * Shared IntersectionObserver pool keyed by scroll root (`[role=list]`, or viewport when outside a list), so hundreds
 * of chat images and deferred cards share one observer instead of creating one per row.
 */
interface SeenPool {
  readonly io: IntersectionObserver;
  readonly listeners: Map<Element, () => void>;
}
const seenPools = new WeakMap<Element, SeenPool>();
let viewportPool: SeenPool | undefined;

const poolFor = (root: Element | null): SeenPool => {
  if (root === null) {
    if (viewportPool === undefined) {
      const listeners = new Map<Element, () => void>();
      const io = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            if (!e.isIntersecting) continue;
            const cb = listeners.get(e.target);
            if (cb !== undefined) {
              listeners.delete(e.target);
              io.unobserve(e.target);
              cb();
            }
          }
        },
        { root: null, rootMargin: "100% 0px" },
      );
      viewportPool = { io, listeners };
    }
    return viewportPool;
  }
  let pool = seenPools.get(root);
  if (pool === undefined) {
    const listeners = new Map<Element, () => void>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const cb = listeners.get(e.target);
          if (cb !== undefined) {
            listeners.delete(e.target);
            io.unobserve(e.target);
            cb();
          }
        }
      },
      { root, rootMargin: "100% 0px" },
    );
    pool = { io, listeners };
    seenPools.set(root, pool);
  }
  return pool;
};

/**
 * Whether the element given to the returned ref has come within a screen of being shown since it mounted; once it
 * has, it stays true. A row's read that only matters when shown (an image's bytes) waits for it: the chat mounts rows
 * it then drops at once while it measures them, and those never read. A screen ahead, in the list it scrolls in, so a
 * picture's bytes land while its row is still out of sight: one that loaded in view would grow there and push every
 * row under it down.
 */
export const useSeen = (): readonly [boolean, (el: Element | null) => void] => {
  const [seen, setSeen] = useState(false);
  const active = useRef<{ el: Element; pool: SeenPool } | null>(null);
  const seenRef = useRef(false);
  const ref = useCallback((el: Element | null) => {
    const prev = active.current;
    if (prev !== null) {
      if (prev.el === el) return;
      prev.pool.listeners.delete(prev.el);
      prev.pool.io.unobserve(prev.el);
      active.current = null;
    }
    if (el === null || seenRef.current) return;
    const pool = poolFor(el.closest("[role=list]"));
    active.current = { el, pool };
    pool.listeners.set(el, () => {
      if (active.current?.el === el) active.current = null;
      seenRef.current = true;
      setSeen(true);
    });
    pool.io.observe(el);
  }, []);
  useEffect(
    () => () => {
      const prev = active.current;
      if (prev !== null) {
        prev.pool.listeners.delete(prev.el);
        prev.pool.io.unobserve(prev.el);
        active.current = null;
      }
    },
    [],
  );
  return [seen, ref];
};
