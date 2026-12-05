// Real time, nightly. A pull request's run of the suite moves time itself where it can (a manual clock, a debouncer's
// timers scaled down, a stand-in's wait set short), so it runs in about a minute; a few tests are about real time
// itself (Bun's idle cut, a kernel's socket buffers, a process that won't stop) and can't. With FLEETD_REAL_TIME=1
// (Nightly's `fleetd real time` job, .github/workflows/mac.yml) the suite runs on real timers throughout: the
// shortened waits go back to their real lengths and the real-time tests run too, so a fake clock never hides a timing
// bug for more than a day.
import { test } from "bun:test";

export const REAL_TIME = process.env.FLEETD_REAL_TIME === "1";

/** A test that waits real seconds by design: run nightly (FLEETD_REAL_TIME=1), skipped on a pull request's run. */
export const realTimeTest = test.if(REAL_TIME);
