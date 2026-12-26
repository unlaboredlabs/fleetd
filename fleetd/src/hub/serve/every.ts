// A background loop the way the Rust hub's run: the step, then a sleep, until the hub stops. A step that throws is
// logged and the loop goes on.
import type { Hub } from "../api/hub.ts";

/** Waits `ms`, or less once `signal` aborts. */
export const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** Runs `step` now and then every `ms` after the last one ended, until `hub.shutdown`. */
export function every(hub: Hub, what: string, ms: number, step: () => Promise<void> | void): void {
  const signal = hub.shutdown.signal;
  void (async () => {
    while (!signal.aborted) {
      try {
        await step();
      } catch (e) {
        console.error(`${what} failed:`, e);
      }
      await pause(ms, signal);
    }
  })();
}

/**
 * Runs `pass` again and again until `signal` aborts or it answers "done". One that throws is logged and tried again a
 * second later, so a loop outlives what a full disk refused it, and does it once there is room.
 */
export async function keepRunning(what: string, signal: AbortSignal, pass: () => Promise<"done" | void>): Promise<void> {
  while (!signal.aborted) {
    try {
      if ((await pass()) === "done") return;
    } catch (error) {
      if (signal.aborted) return;
      console.error(`${what} failed, trying again:`, error);
      await pause(1_000, signal);
    }
  }
}

/** Runs `fn` on each of `items`, at most `limit` at once, until all are done or one throws. */
export async function runPool<T>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
}
