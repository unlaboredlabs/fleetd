// The audit log is kept a year: a job of the team's, armed by the first line written while none waits, deletes what is
// older, and comes back a day later while any line is left. A run twice over (a lease that ran out) deletes nothing
// more.
import { addJob, type Run, type Tx } from "../area.ts";

export const PRUNE_JOB = "audit.prune";
export const KEPT_MS = 365 * 86_400_000;
const EVERY_SECONDS = 86_400;

/** Arms the team's prune when none is waiting. */
export async function armPrune(tx: Tx): Promise<void> {
  const waiting = await tx`select 1 from jobs where kind = ${PRUNE_JOB} limit 1`;
  if (waiting.length === 0) await addJob(tx, PRUNE_JOB, {}, EVERY_SECONDS);
}

/** Drops the lines older than a year; how many. */
export async function prune(tx: Tx, now: number): Promise<number> {
  const gone = await tx`delete from audit_log where at_ms < ${now - KEPT_MS}`;
  return gone.count;
}

export async function runPrune({ tx, clock }: Run): Promise<void> {
  await prune(tx, clock.now());
  const left = await tx`select 1 from audit_log limit 1`;
  if (left.length > 0) await addJob(tx, PRUNE_JOB, {}, EVERY_SECONDS);
}
