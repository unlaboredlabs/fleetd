// The time area's hourly upkeep (the hub's prune timer in hub/time/index.ts): spans past retention go, then a window of
// labels no span names, and the team's bytes are taken again (its span count too, after a move's import). A job per
// team, `status.time`, that adds its next one; the first is added by the team's first span or projected event
// (`ensureUpkeep`). It waits while its team is idle (src/jobs.ts), so what is past its time is also deleted by a job
// that doesn't, once a day: `status.time_prune`.
import { addJob, type Run, type Tx } from "../../area.ts";
import { RUN_BACKFILL_KIND, scheduleUsageBackfill } from "../usage/fold.ts";
import { BOT_HOURS_KIND } from "./hours.ts";
import { projectPage } from "./project.ts";
import { DAY, lockWriter, prune, recount, retentionDays, sweepLabels } from "./store.ts";

export const UPKEEP_KIND = "status.time";
const EVERY_SECONDS = 3_600;
/** The day's own prune, which an idle team's rows go by. */
export const PRUNE_KIND = "status.time_prune";
const PRUNE_EVERY_SECONDS = 86_400;
/** Prune batches per run; a run that leaves more comes back in a minute. */
const BATCHES = 20;

/** Adds the team's upkeep and daily prune when it has none; its caller holds the team's writer lock, so each is added once. */
export async function ensureUpkeep(tx: Tx): Promise<void> {
  const held = await tx<{ kind: string }[]>`select kind from jobs where kind in (${UPKEEP_KIND}, ${PRUNE_KIND})`;
  for (const [kind, every] of [[UPKEEP_KIND, EVERY_SECONDS], [PRUNE_KIND, PRUNE_EVERY_SECONDS]] as const) if (!held.some((job) => job.kind === kind)) await addJob(tx, kind, {}, every);
}

/** The existing summary job starts at the most recent finished hour and queues the next one itself. */
export async function scheduleBotHours(tx: Tx): Promise<void> {
  if (!(await tx`select 1 from jobs where kind = ${BOT_HOURS_KIND} limit 1`).length) await addJob(tx, BOT_HOURS_KIND, {});
}

/**
 * Deletes the spans past their time: "more" while some are left. "unfolded", and nothing deleted,
 * while a run that would go isn't in the usage totals yet: their fold is queued.
 */
async function pruneOld(tx: Tx, nowMs: number): Promise<"done" | "more" | "unfolded"> {
  // An import or the first backfill can still be reading the oldest runs and their lead
  // assignments. Let the next upkeep prune them after the totals have been committed.
  const cutoff = nowMs - (await retentionDays(tx)) * DAY;
  const [unfolded] = await tx`select 1 where exists (
    select 1 from time_spans where kind = 1 and start_ms < ${cutoff}
      and id > (select coalesce(max(n), 0) from usage_cursors where source = 'run_spans')
  ) or exists (
    select 1 from usage_run_spans r where r.is_open and r.start_ms < ${cutoff}
      and exists (select 1 from time_spans s where s.id = r.span_id and s.end_ms is not null offset 0)
  )`;
  if (unfolded) {
    await scheduleUsageBackfill(tx, RUN_BACKFILL_KIND);
    return "unfolded";
  }
  let more = true;
  for (let i = 0; i < BATCHES && more; i++) more = await prune(tx, nowMs);
  return more ? "more" : "done";
}

export async function upkeep({ tx, clock }: Run): Promise<void> {
  await lockWriter(tx);
  // Events no notice brought (a walk that failed, a team gone quiet since): the log is caught up here at the latest.
  for (let i = 0; i < BATCHES && (await projectPage(tx)); i++) {}
  const pruned = await pruneOld(tx, clock.now());
  if (pruned !== "unfolded") {
    await sweepLabels(tx, clock.now());
    await recount(tx, clock.now());
    await scheduleBotHours(tx);
  }
  await addJob(tx, UPKEEP_KIND, {}, pruned === "done" ? EVERY_SECONDS : 60);
}

/**
 * `status.time_prune`: only deletes, so an idle team's costs little. Once the spans past their time are gone it goes
 * through every label from the first, a window a minute (`walking`), so none outlives its spans by weeks.
 */
export async function pruneDay({ tx, clock }: Run, data: unknown): Promise<void> {
  await lockWriter(tx);
  const pruned = await pruneOld(tx, clock.now());
  const walking = pruned === "done" && (await sweepLabels(tx, clock.now(), (data as { walking?: true }).walking !== true));
  await addJob(tx, PRUNE_KIND, walking ? { walking } : {}, pruned === "unfolded" ? EVERY_SECONDS : pruned === "more" || walking ? 60 : PRUNE_EVERY_SECONDS);
}
