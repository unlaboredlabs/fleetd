// A test hub's lead wakes on short real timers. The leads area's wake debouncer (hub/leads/lead_wakes.ts) waits its
// quiet window (10 s), max wait and coalesce on real timers, while a test hub's clock is a manual one that those waits
// never move: a test of a lead carrying on by itself waited the whole 10 s of real time for each wake. Here the same
// debouncer, with the same windows read from the same clock, sleeps a thousandth of each: every timer fires in the same
// order as before, 10 ms apart instead of 10 s.
import type { Hub } from "../src/hub/api/hub.ts";
import type { Trigger } from "../src/hub/api/leads.ts";
import { leads } from "../src/hub/leads/index.ts";
import { Debouncer, WAKE_COALESCE_MS, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS } from "../src/hub/leads/lead_wakes.ts";
import { REAL_TIME } from "./real_time.ts";

/** Replaces `hub`'s lead wake debouncer, before anything triggers a wake, with one whose timers are `scale` times shorter.
 * Nightly's real-time run (./real_time.ts) keeps the real one. */
export function quickWakes(hub: Hub, scale = 1000): void {
  if (REAL_TIME) return;
  const wakes = leads(hub).wakes as { debouncer: Debouncer<Trigger> };
  wakes.debouncer = new Debouncer(() => hub.clock.now(), WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS, WAKE_COALESCE_MS, (ms) => Bun.sleep(ms / scale));
}
