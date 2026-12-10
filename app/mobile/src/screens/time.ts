// The clock the screens word times by: the phone's locale and zone, ticking each minute so "Today" turns "Yesterday".
// One clock for every view (minuteClock.ts).
import { useSyncExternalStore } from "react";
import type { Clock } from "../chatView";
import { clock } from "../minuteClock";

let cachedMs = -1;
let cachedClock: Clock = { nowMs: 0 };

const snapshotClock = (): Clock => {
  const now = clock.now();
  if (now !== cachedMs) {
    cachedMs = now;
    cachedClock = { nowMs: now };
  }
  return cachedClock;
};

export const useNow = (): Clock => useSyncExternalStore(clock.subscribe, snapshotClock);
