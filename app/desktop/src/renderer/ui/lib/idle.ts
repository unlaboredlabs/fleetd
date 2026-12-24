// What may wait until the app has shown itself: a chunk the first chat doesn't draw (Shiki's highlighter, Settings)
// loads once the first frame is out and the thread is idle, so it never competes with the start for the network or
// the main thread, and is in place before anyone opens it.
import { createElement, lazy, Suspense, useEffect, useLayoutEffect, useReducer, useState, useSyncExternalStore, type ComponentType, type LazyExoticComponent, type ReactNode } from "react";

/**
 * How long a preload waits for markShown before going ahead anyway (a screen that never calls it). Long: on a slow
 * link the chat takes many seconds to show, and a preload let go before it shares the link with it (Settings' 90 KB
 * held a 256 kbit/s first chat back ~4 s).
 */
export const SHOWN_WAIT_MS = 30_000;

let shown: () => void = () => undefined;
const shownOnce = new Promise<void>((resolve) => (shown = resolve));
let isShown = false;
const shownListeners = new Set<() => void>();

/** The app has drawn what it opened on: the chat's first messages (ChatScreen says so). */
export const markShown = (): void => {
  if (isShown) return;
  isShown = true;
  shown();
  for (const l of shownListeners) l();
};

/**
 * Whether the app has drawn what it opened on (markShown), or `capMs` has passed since the caller mounted: a part
 * beside the first screen (the web's side panel) waits on it to ask for its code, so it never competes with the chat.
 */
export const useShownYet = (capMs: number): boolean => {
  const marked = useSyncExternalStore(
    (l) => {
      shownListeners.add(l);
      return () => shownListeners.delete(l);
    },
    () => isShown,
  );
  const [capped, setCapped] = useState(false);
  useEffect(() => {
    if (marked) return;
    const t = setTimeout(() => setCapped(true), capMs);
    return () => clearTimeout(t);
  }, [marked, capMs]);
  return marked || capped;
};

/** After the next frame and an idle moment (a second at most); without frames (a hidden tab), once they come back. */
const nextIdle = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof requestAnimationFrame !== "function") return resolve();
    requestAnimationFrame(() => {
      if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 1000 });
      else setTimeout(resolve, 0);
    });
  });

let painted: Promise<void> | undefined;

/** Settles once, at the next frame and idle moment from its first call: the first paint of what called it. */
export const afterFirstPaint = (): Promise<void> => (painted ??= nextIdle());

export type Preloadable<P> = LazyExoticComponent<ComponentType<P>> & {
  /** Loads the component's chunk now; renders after it never suspend. */
  readonly preload: () => Promise<ComponentType<P>>;
};

/**
 * React's lazy() with a preload. A plain lazy suspends on its first render even when its chunk is already loaded, and
 * React then holds the screen's reveal back ~300 ms; this one hands React the loaded component at once, so a screen
 * preloaded before it opens shows on the next frame.
 */
export function preloadable<P>(load: () => Promise<ComponentType<P>>): Preloadable<P> {
  let loaded: ComponentType<P> | undefined;
  let loading: Promise<ComponentType<P>> | undefined;
  const preload = () =>
    (loading ??= load().then(
      (c) => (loaded = c),
      (e: unknown) => {
        // A failed load (offline, a new build's names) is tried again by the next render or preload.
        loading = undefined;
        throw e;
      },
    ));
  const component = lazy(() => {
    const ready = loaded;
    // Settled in the same call: React reads a lazy that resolves synchronously as loaded, with no suspense.
    if (ready !== undefined)
      return {
        then: (done: (m: { default: ComponentType<P> }) => void) => done({ default: ready }),
      } as Promise<{ default: ComponentType<P> }>;
    const given = preload().then((c) => ({ default: c }));
    // Once React has it too: React listens as soon as this returns, so a listener added after hears after.
    queueMicrotask(() => void given.then(arrived, () => undefined));
    return given;
  });
  return Object.assign(component, { preload });
}

/** How many preloadables have arrived after a render asked for them. */
let arrivals = 0;
const arrivalsNow = () => arrivals;
const awaiting = new Set<() => void>();
const arrived = (): void => {
  arrivals++;
  for (const again of awaiting) again();
};

/**
 * Suspense for preloadables: shows what is inside on the frame its code is there. React's own holds it back until
 * 300 ms after the fallback showed (its throttle on a render that only fills in a fallback), though most code is there
 * in 24 to 140 ms; a render asked for by anything else isn't held, so this one renders again as the code arrives.
 */
export function Arriving({ fallback, children }: { fallback: ReactNode; children?: ReactNode }): ReactNode {
  const [, again] = useReducer((n: number) => n + 1, 0);
  return createElement(Suspense, { fallback: createElement(Awaited, { since: arrivalsNow(), again, children: fallback }) }, children);
}

/** The fallback while it shows: asks for the render again at each arrival, one that came before it was listening included. */
function Awaited({ since, again, children }: { since: number; again: () => void; children?: ReactNode }): ReactNode {
  useLayoutEffect(() => {
    awaiting.add(again);
    if (arrivals !== since) again();
    return () => void awaiting.delete(again);
  }, [since, again]);
  return children;
}

/**
 * Preloads each once the app has shown what it opened on (markShown, or SHOWN_WAIT_MS) and is idle, ignoring a failure
 * (the render that needs it tries again).
 */
export const preloadWhenIdle = (...each: ReadonlyArray<{ readonly preload: () => Promise<unknown> }>): void =>
  afterShown(() => {
    for (const p of each) p.preload().catch(() => undefined);
  });

/**
 * What a control that opens a page spreads: the page's code loads as the pointer or the keyboard reaches the control,
 * so it is mostly there by the click. Once loaded it costs nothing.
 */
export const preloadOnReach = (page: { readonly preload: () => Promise<unknown> }): { readonly onPointerEnter: () => void; readonly onFocus: () => void } => {
  const load = () => void page.preload().catch(() => undefined);
  return { onPointerEnter: load, onFocus: load };
};

/** Runs `fn` once the app has shown what it opened on (markShown, or SHOWN_WAIT_MS) and is idle. */
export const afterShown = (fn: () => void): void =>
  void Promise.race([shownOnce, new Promise((resolve) => setTimeout(resolve, SHOWN_WAIT_MS))])
    .then(nextIdle)
    .then(fn);

// Vite wraps import().then(...) in its preload handler. Retry inside that promise, before a preload
// error triggers the web app's fresh-build reload. A browser remembers failed module URLs, so use
// the same local build's modulepreload link with a fresh query for this one attempt.
export const retryChunk = <T>(chunk: string, name = chunk) => async (error: unknown): Promise<T> => {
  const link = document.head.querySelector<HTMLLinkElement>(`link[rel="modulepreload"][href^="${location.origin}/assets/${chunk}-"][href$=".js"]`);
  if (!link) throw error;
  const module = await import(/* @vite-ignore */ `${link.href}?retry`) as Record<string, T>;
  const component = module[name];
  if (!component) throw error;
  return component;
};
