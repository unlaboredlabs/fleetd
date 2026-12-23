// The app's one stepped clock for its loops (ui/DESIGN.md): while something live is on screen (a working or thinking
// glyph, words being made, the lead writing, a PR in CI), the beat advances every BEAT_MS, 0 to BEATS - 1, and hands
// each loop the new beat to write onto its own elements: a glyph marks the cells whose light changes (data-lit), a
// scan or a band takes the beat as data-step for its CSS. So every loop steps together, and a beat restyles only the
// few cells that change, never the page. Between beats nothing moves and no frame is drawn (a running CSS animation
// would keep a frame every vsync, and a key would wait for the next).
//
// The beat keeps its tempo whatever you do: it steps on the clock, so typing, clicking or scrolling neither slows it
// nor makes it stutter. But while you type it draws no frame of its own: a key, click or wheel within RIDE_MS of a
// step, before or after, takes the step onto its own frame, as a beat's frame drawn just before a key keeps the key
// off the screen until that frame is out (keypress p95 10-13 ms on CI's runner, 7 riding). A step held up by a long
// task lands as soon as the thread is free; either way the next stays on the clock.
//
// :root carries data-beat while the beat runs; no beat while the window is hidden or not focused, or with reduced
// motion: then :root has no data-beat, and each loop shows its still shape. Every beat is a frame of the whole page
// (about 5 ms of CPU on a machine that composites in software), so a window you aren't using draws none.
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { covered } from "./covered";

export const BEAT_MS = 120;
export const BEATS = 24;
/** How far a step moves to draw with a key, click or wheel: either way, a quarter beat at most. */
export const RIDE_MS = 30;

/** One loop's step: writes what the loop shows on `beat` onto its elements, touching only what changes. */
export type Step = (beat: number) => void;

const loops = new Set<{ step: Step }>();
let timer: number | undefined;
let beat = 0;
/** When beat 0 would have stepped, on performance.now()'s clock: beat n steps at `zero + n × BEAT_MS`. */
let zero = 0;
let inputAt = -Infinity;
/** A step fell due just after an input: it waits up to RIDE_MS for the next one. */
let held = false;

/** Steps to the beat the clock is on and waits for the next: a tick a long task held late doesn't slow the loops. */
const tick = (): void => {
  held = false;
  window.clearTimeout(timer);
  const now = performance.now();
  const n = Math.max(Math.round((now - zero) / BEAT_MS), 1);
  zero += n * BEAT_MS;
  beat = (beat + n) % BEATS;
  for (const loop of loops) loop.step(beat);
  timer = window.setTimeout(onDue, zero + BEAT_MS - now);
};

const onDue = (): void => {
  if (!held && performance.now() - inputAt < BEAT_MS) {
    held = true;
    timer = window.setTimeout(tick, RIDE_MS);
  } else tick();
};

const onInput = (): void => {
  inputAt = performance.now();
  if (timer !== undefined && (held || zero + BEAT_MS - inputAt <= RIDE_MS)) tick();
};

const reduced = (): boolean => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The window has the focus, as its focus and blur events say: a page opened from the address bar starts without it,
 * and steps all the same. */
let focused = true;

/** Motion may run: the window is on show and has the focus, and the system doesn't ask for reduced motion. */
export const awake = (): boolean => !document.hidden && !reduced() && focused;

/** How long after a key press someone still types: as long as the bots hold still for it (lib/botLife). */
const TYPING_MS = 1200;
let keyAt = -Infinity;

/** Someone is typing: motion of its own that can wait starts after, so no key waits for its frame. */
export const typing = (): boolean => performance.now() - keyAt < TYPING_MS;

const sync = (): void => {
  const root = document.documentElement;
  const run = loops.size > 0 && awake();
  if (run && timer === undefined) {
    root.dataset["beat"] = "";
    zero = performance.now();
    timer = window.setTimeout(onDue, BEAT_MS);
  } else if (!run && timer !== undefined) {
    window.clearTimeout(timer);
    timer = undefined;
    // A beat that starts again steps on the clock until your next input.
    held = false;
    inputAt = -Infinity;
    delete root.dataset["beat"];
  }
};

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("focus", () => {
    focused = true;
    sync();
  });
  // The focus has left the window by the next task, or moved to an iframe in it, which still counts.
  window.addEventListener("blur", () =>
    window.setTimeout(() => {
      focused = document.hasFocus();
      sync();
    }, 0),
  );
  // Capture, ahead of the app's own handlers: whatever they change draws on the same frame as the step.
  for (const type of ["keydown", "pointerdown", "wheel"] as const) window.addEventListener(type, onInput, { capture: true, passive: true });
  window.addEventListener("keydown", () => void (keyAt = performance.now()), { capture: true, passive: true });
  if (typeof window.matchMedia === "function") window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", sync);
}

/**
 * Keeps the beat going while `live` and mounted, calling `step` with each beat, and with the current one at once so
 * the loop shows the right frame before it paints. A new `step` (its state changed) takes over from the old one.
 */
export function useBeat(live: boolean, step: Step): void {
  useLayoutEffect(() => {
    if (!live) return undefined;
    // An entry of its own, so two loops sharing one function both count.
    const loop = { step };
    loops.add(loop);
    sync();
    step(beat);
    return () => {
      loops.delete(loop);
      sync();
    };
  }, [live, step]);
}

/** A ref for an element whose CSS steps on the beat: while `live` it carries the beat as data-step. */
export function useBeatRef<E extends HTMLElement>(live: boolean): RefObject<E | null> {
  const ref = useRef<E>(null);
  // Not under a modal (covered): the next beat after it goes catches it up.
  const step = useCallback((b: number) => {
    if (!covered(ref.current)) ref.current?.setAttribute("data-step", String(b));
  }, []);
  useBeat(live, step);
  return ref;
}
