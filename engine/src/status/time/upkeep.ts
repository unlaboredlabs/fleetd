// The time area's hourly upkeep (the hub's prune timer in hub/time/index.ts): spans past retention go, then a window of
// labels no span names, and the team's bytes are taken again (its span count too, after a move's import). A job per
// team, `status.time`, that adds its next one; the first is added by the team's first span or projected event
// (`ensureUpkeep`).
import { addJob, type Run, type Tx } from "../../area.ts";
import { RUN_BACKFILL_KIND, scheduleUsageBackfill } from "../usage/fold.ts";
import { BOT_HOURS_KIND } from "./hours.ts";
import { projectPage } from "./project.ts";
import { DAY, lockWriter, prune, recount, retentionDays, sweepLabels } from "./store.ts";

export const UPKEEP_KIND = "status.time";
const EVERY_SECONDS = 3_600;
/** Prune batches per run; a run that leaves more comes back in a minute. */
const BATCHES = 20;

/** Adds the team's upkeep job when it has none; its caller holds the team's writer lock, so it is added once. */
export async function ensureUpkeep(tx: Tx): Promise<void> {
  if ((await tx`select 1 from jobs where kind = ${UPKEEP_KIND} limit 1`).length === 0) await addJob(tx, UPKEEP_KIND, {}, EVERY_SECONDS);
}

/** The existing summary job starts at the most recent finished hour and queues the next one itself. */
export async function scheduleBotHours(tx: Tx): Promise<void> {
  if (!(await tx`select 1 from jobs where kind = ${BOT_HOURS_KIND} limit 1`).length) await addJob(tx, BOT_HOURS_KIND, {});
}

export async function upkeep({ tx, clock }: Run): Promise<void> {
  await lockWriter(tx);
  // Events no notice brought (a walk that failed, a team gone quiet since): the log is caught up here at the latest.
  for (let i = 0; i < BATCHES && (await projectPage(tx)); i++) {}
  // An import or the first backfill can still be reading the oldest runs and their lead
  // assignments. Let the next upkeep prune them after the totals have been committed.
  const cutoff = clock.now() - (await retentionDays(tx)) * DAY;
  const [unfolded] = await tx`select 1 where exists (
    select 1 from time_spans where kind = 1 and start_ms < ${cutoff}
      and id > (select coalesce(max(n), 0) from usage_cursors where source = 'run_spans')
  ) or exists (
    select 1 from usage_run_spans r where r.is_open and r.start_ms < ${cutoff}
      and exists (select 1 from time_spans s where s.id = r.span_id and s.end_ms is not null offset 0)
  )`;
  if (unfolded) {
    await scheduleUsageBackfill(tx, RUN_BACKFILL_KIND);
    await addJob(tx, UPKEEP_KIND, {}, 60);
    return;
  }
  let more = true;
  for (let i = 0; i < BATCHES && more; i++) more = await prune(tx, clock.now());
  await sweepLabels(tx, clock.now());
  await recount(tx, clock.now());
  await scheduleBotHours(tx);
  await addJob(tx, UPKEEP_KIND, {}, more ? 60 : EVERY_SECONDS);
}
