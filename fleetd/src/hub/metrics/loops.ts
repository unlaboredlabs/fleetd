import type { Hub } from "../api/hub.ts";
import { statusInputs } from "../status/rows.ts";
import { every } from "../sweep/index.ts";
import { systemGh } from "../train/gh.ts";
import { GitHubSource } from "./github.ts";
import { weeks } from "./index.ts";
import { catchUp, run } from "./project.ts";
import type { HostSources } from "./source.ts";
import { foldSome } from "./pipeline_store.ts";
import { GitHubReviews } from "./escapes_github.ts";
import { pass as reviewsPass } from "./escapes_store.ts";
import { prune } from "./store.ts";
import { run as runSweep, sweepArea } from "./sweep.ts";

const PRUNE_EVERY_MS = 3_600_000;
/** How often the train's new merges are folded into its figures (pipeline_store.ts). */
const FOLD_EVERY_MS = 60_000;
/** How often merged PRs' reviews and the bugs that slipped past them are folded (escapes_store.ts). */
const REVIEWS_EVERY_MS = 2 * 60_000;

/** The shipped hub's sources: GitHub through the hub's `gh`, under its login (source/mod.rs `HostSources::real`). */
export const realSources = (): HostSources => ({ github: new GitHubSource(systemGh), reviews: new GitHubReviews(systemGh) });

/**
 * Starts this module's loops (Rust: metrics::start): the projector, the host sweep over `sources` (the hub's `gh` on a
 * shipped hub; a test passes none or fakes), the fold of the train's merges into its figures each minute, and the
 * hourly prune of landed changes and touches past the retention, in batches. Each stops on `hub.shutdown`. It also gives the status rows their 7-day merges, caught up first so they
 * count the merge whose event the read may be answering (rows.rs).
 */
export function start(hub: Hub, sources: HostSources = realSources()): void {
  run(hub);
  statusInputs(hub).weeks = (now, tz) => {
    try {
      catchUp(hub);
    } catch (error) {
      console.warn("status: metrics not caught up:", error);
    }
    return weeks(hub.db.conn, now, tz);
  };
  sweepArea(hub).sources = sources;
  void runSweep(hub);
  every(hub, FOLD_EVERY_MS, async () => {
    while (hub.db.transaction((c) => foldSome(c, hub.clock.now()))) await Bun.sleep(0);
  });
  every(hub, REVIEWS_EVERY_MS, () => reviewsPass(hub, sources.reviews));
  every(hub, PRUNE_EVERY_MS, async () => {
    while (hub.db.transaction((c) => prune(c, hub.clock.now()))) await Bun.sleep(0);
  });
}
