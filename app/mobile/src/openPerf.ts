// How fast the phone starts and opens a chat, measured on a simulator: a build made with EXPO_PUBLIC_FLEETD_PERF=1
// keeps each moment below (epoch ms, the simulator's clock, which is its Mac's) in open-perf.json in the app's
// documents, read back with `xcrun simctl get_app_container`. Any other build keeps nothing: Metro inlines the value,
// and each mark is a no-op.
//   js       this module ran, among the bundle's first (`bundleMs`: how long after the bundle began)
//   start    every module had run (index.ts)
//   vault    the paired workspace was read from secure storage (App.tsx)
//   session  the workspace's session started, with what the cache kept (App.tsx)
//   list     the chats list first drew rows
//   splash   the splash screen went, showing the app
//   live     the link to the workspace went live
//   tap      a chat was tapped in the list
//   shown    the opened chat first drew messages (`cached`: the ones it held, before its page)
//   page     the opened chat drew its newest page from the workspace
//   call     a chat_history answer: how long it took and how big it was
//   send     a message was sent
//   bubble   the chat drew it, on its way
export const perfOn = process.env.EXPO_PUBLIC_FLEETD_PERF === "1";

type Mark = { readonly at: number; readonly name: string } & Readonly<Record<string, unknown>>;
const MAX_MARKS = 2000;
const marks: Mark[] = [];
let writing = false;
let again = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

const flushNow = (): void => {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (writing) {
    again = true;
    return;
  }
  writing = true;
  // Loaded only in a measuring build, so what imports this (the session) stays free of native modules in its tests.
  const { File, Paths } = require("expo-file-system") as typeof import("expo-file-system");
  void new File(Paths.document, "open-perf.json")
    .write(JSON.stringify(marks))
    .catch(() => undefined)
    .finally(() => {
      writing = false;
      if (!again) return;
      again = false;
      flushNow();
    });
};

const write = (immediate = true): void => {
  if (immediate) return flushNow();
  if (flushTimer === null) flushTimer = setTimeout(flushNow, 400);
};

declare const __BUNDLE_START_TIME__: number | undefined;

export const perfMark = (name: string, data?: Readonly<Record<string, unknown>>): void => {
  if (!perfOn) return;
  const mark: Mark = { ...data, at: Date.now(), name };
  marks.push(mark);
  if (marks.length > MAX_MARKS) marks.splice(0, marks.length - MAX_MARKS);
  // Logged so Android/iOS log streams can read milestones directly alongside open-perf.json.
  if (name !== "js_frames" && name !== "ui_frames") console.info(`FLEETD_PERF:${JSON.stringify(mark)}`);
  write(name !== "js_frames" && name !== "ui_frames");
};

let jsLoopStarted = false;

/** Samples JS-thread rAF frame intervals into 500 ms buckets (measuring builds only). */
export const startJsFrameMeter = (): void => {
  if (!perfOn || jsLoopStarted || typeof requestAnimationFrame !== "function") return;
  jsLoopStarted = true;
  let prev = performance.now();
  let bucketStart = prev;
  let n = 0;
  let drop20 = 0;
  let drop33 = 0;
  let maxMs = 0;
  let stallMs = 0;
  const step = () => {
    const now = performance.now();
    const dt = now - prev;
    prev = now;
    // Ignore huge gaps caused by app backgrounding (> 2 s).
    if (dt > 0 && dt < 2000) {
      n += 1;
      if (dt > 20) drop20 += 1;
      if (dt > 33.34) drop33 += 1;
      if (dt > maxMs) maxMs = dt;
      if (dt > 16.7) stallMs += dt - 16.7;
    }
    if (now - bucketStart >= 500) {
      if (n > 0) {
        perfMark("js_frames", {
          spanMs: Math.round(now - bucketStart),
          n,
          drop20,
          drop33,
          maxMs: Math.round(maxMs * 10) / 10,
          stallMs: Math.round(stallMs * 10) / 10,
        });
      }
      bucketStart = now;
      n = 0;
      drop20 = 0;
      drop33 = 0;
      maxMs = 0;
      stallMs = 0;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
};

/** Records one UI-thread CADisplayLink/Choreographer 500 ms frame bucket (measuring builds only). */
export const recordUiFrames = (spanMs: number, n: number, drop20: number, drop33: number, maxMs: number, stallMs: number): void => {
  if (!perfOn || n <= 0) return;
  perfMark("ui_frames", {
    spanMs: Math.round(spanMs),
    n,
    drop20,
    drop33,
    maxMs: Math.round(maxMs * 10) / 10,
    stallMs: Math.round(stallMs * 10) / 10,
  });
};

if (perfOn) perfMark("js", { bundleMs: typeof __BUNDLE_START_TIME__ === "number" ? Math.round(performance.now() - __BUNDLE_START_TIME__) : undefined, origin: performance.timeOrigin });
