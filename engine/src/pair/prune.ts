// Spent codes dropped (the hub's pair/loops.ts, its sweep's `spent-codes`): device codes and invites used, revoked or
// expired more than a day ago go, so the table doesn't keep every code ever minted. The hub prunes on every sweep of
// its one process; here it is a job of the team's, armed when a code is minted and again by each run while codes
// are left, claimed by one instance at a time (src/jobs.ts). A run twice over (a lease that ran out) deletes nothing
// more. The agents' Mac's codes are the machines area's to prune.
import { addJob, type Run, type Tx } from "../area.ts";
import { prune } from "./codes.ts";

export const PRUNE_JOB = "pair.prune";
/** A day: codes.ts's SPENT_CODE_KEPT_MS, written out, as codes.ts imports this file to arm the job. */
export const PRUNE_EVERY_SECONDS = 24 * 60 * 60;

/** Arms the team's prune when none is waiting: when a code is minted. */
export async function armPrune(tx: Tx): Promise<void> {
  const waiting = await tx`select 1 from jobs where kind = ${PRUNE_JOB} limit 1`;
  if (waiting.length === 0) await addJob(tx, PRUNE_JOB, {}, PRUNE_EVERY_SECONDS);
}

/** Drops the spent codes, and comes back in a day while any code is left to spend. */
export async function runPrune({ tx, clock }: Run): Promise<void> {
  await prune(tx, clock.now());
  const left = await tx`select 1 from pair_codes where machine_id is null limit 1`;
  if (left.length > 0) await addJob(tx, PRUNE_JOB, {}, PRUNE_EVERY_SECONDS);
}
