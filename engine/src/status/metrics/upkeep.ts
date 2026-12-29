// The `metrics` loop (the hub's hub/metrics/loops.ts): the projector's catch-up, the host sweep's tick, the fold of the
// train's merges into its figures and the hourly prune, as one job per team, `status.metrics`, every minute. A run, in
// one transaction under the metrics writer lock, folds the log's events no notice brought, folds the train's new
// merges (./pipeline_store.ts), prunes landed changes and touches past the retention or the team's bounds once an
// hour, starts the sweep's chain of short steps when none runs (./sweep.ts), and adds the next run. The jobs
// loop gives a due job to one instance, so the loop runs once across instances. The first job is added by the team's
// first projected page or metrics read (`ensureUpkeep`), whose caller holds the team's metrics writer lock, so it is
// added once.
import { addJob, type Job, type Run, type Tx } from "../../area.ts";
import { cursor, setCursor } from "../time/store.ts";
import { scheduleUsageBackfill } from "../usage/fold.ts";
import { foldSome } from "./pipeline_store.ts";
import { projectPage } from "./project.ts";
import { lockWriter, prune } from "./store.ts";
import { startSweep } from "./sweep.ts";

export const UPKEEP_KIND = "status.metrics";
/** The sweep's tick (the hub's TICK_MS). */
const EVERY_SECONDS = 60;
const PRUNE_EVERY_MS = 3_600_000;
const PRUNED = "metrics:pruned";
/** Keep Usage activity and model totals caught up every 5 minutes while the team is awake (parked when idle). */
export const USAGE_EVERY_MS = 5 * 60_000;
const USAGE_FOLDED = "usage:backfill";
/** Pages and prune batches per run; a run that leaves more prunes again at the next. */
const BATCHES = 20;
/** Fold batches per run: a few queries per merge, so the backfill of a team's merges takes a few runs. */
const FOLD_BATCHES = 4;

export async function ensureUpkeep(tx: Tx): Promise<void> {
  if ((await tx`select 1 from jobs where kind = ${UPKEEP_KIND} limit 1`).length === 0) await addJob(tx, UPKEEP_KIND, {}, EVERY_SECONDS);
}

export async function upkeep({ tx, clock }: Run, job: Job): Promise<void> {
  await lockWriter(tx);
  // A second chain (two writers each added one before either committed) ends here.
  await tx`delete from jobs where kind = ${UPKEEP_KIND} and job_id <> ${job.jobId}`;
  let folding = true;
  for (let i = 0; i < BATCHES && folding; i++) folding = await projectPage(tx);
  const now = clock.now();
  let more = true;
  for (let i = 0; i < FOLD_BATCHES && more; i++) more = await foldSome(tx, now);
  const pruned = (await cursor(tx, PRUNED)) ?? 0;
  if (now - pruned >= PRUNE_EVERY_MS) {
    let pruning = true;
    for (let i = 0; i < BATCHES && pruning; i++) pruning = await prune(tx, now);
    // One that left more goes on at the next run.
    if (!pruning) await setCursor(tx, PRUNED, now);
  }
  const usageFolded = (await cursor(tx, USAGE_FOLDED)) ?? 0;
  if (now - usageFolded >= USAGE_EVERY_MS) {
    await scheduleUsageBackfill(tx);
    await setCursor(tx, USAGE_FOLDED, now);
  }
  await startSweep(tx);
  await addJob(tx, UPKEEP_KIND, {}, EVERY_SECONDS);
}
