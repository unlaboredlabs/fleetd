// Warnings the train can hit on every look (a file it can't use, GitHub refusing a read), as the hub logs them (its
// train/repeats.ts `warnHourly`, not exported, its rule copied): the first time, then at most hourly while the same
// trouble repeats, with how many were held back; another trouble at the same key logs at once. What is remembered is
// this instance's (`perInstance`), and bounded: past KEPT keys, those not logged within the hour go, then the oldest.
import { perInstance, type Service } from "../area.ts";

const EVERY_MS = 60 * 60 * 1000;
const KEPT = 4096;

type Repeat = { what: string; loggedMs: number; held: number };
const seen = perInstance(() => new Map<string, Repeat>());

/** `console.warn(line)` unless `key` logged the same `what` within the hour. */
export function warnHourly(service: Service, key: string, what: string, line: string): void {
  const now = service.clock.now();
  const repeats = seen(service);
  const r = repeats.get(key);
  if (r && r.what === what) {
    if (now - r.loggedMs < EVERY_MS) {
      r.held += 1;
      return;
    }
    const held = r.held;
    r.loggedMs = now;
    r.held = 0;
    console.warn(held === 0 ? line : `${line} (${held} like it held back)`);
    return;
  }
  if (repeats.size >= KEPT) for (const [k, v] of repeats) if (now - v.loggedMs >= EVERY_MS) repeats.delete(k);
  // Every one logged within the hour: the oldest goes, so many teams' troubles never grow it past KEPT.
  if (repeats.size >= KEPT) repeats.delete(repeats.keys().next().value as string);
  repeats.set(key, { what, loggedMs: now, held: 0 });
  console.warn(line);
}
