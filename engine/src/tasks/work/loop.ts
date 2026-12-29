// The work loop (the hub's hub/work/loops.ts) as a job per team, `tasks.work`, every five minutes as the hub's
// sweep: it expires the claims not renewed for 12 h (the sweep's `work-claims` check). The rest of the hub's loop is
// ./landings.ts (the landing scanner, which ends the claims a landed commit matches), ./bind.ts (the bind loop) and
// ./follow.ts (what wakes them when a machine is back).
//
// One chain of jobs per team, one due at a time: a run adds the next. The chain is held by the lease `tasks.work`,
// its holder the chain's own id, renewed at each run, so a second chain (started while the first one's job was
// retried past its lease) finds the lease another's and ends. A team's claim starts the chain when none runs; a run
// that leaves no active claim ends it.
import { randomUUID } from "node:crypto";
import { acquireLease, addJob, type JobHandler, releaseLease, type Tx } from "../../area.ts";
import { expireDue } from "./ledger.ts";
import * as store from "./store.ts";

export const WORK_JOB = "tasks.work";
/** The hub's SWEEP_EVERY_MS. */
const EVERY_SECONDS = 300;
/** A chain's lease outlives a run's lease and its retries. */
const HOLD_SECONDS = 3 * 3_600;

type Chain = { chain: string };

/** Starts the team's chain when none runs. */
export async function startLoop(tx: Tx): Promise<void> {
  const chain = randomUUID();
  if (await acquireLease(tx, WORK_JOB, chain, HOLD_SECONDS)) await addJob(tx, WORK_JOB, { chain } satisfies Chain, EVERY_SECONDS);
}

export const workLoop: JobHandler = async (run, job) => {
  const { chain } = job.data as Chain;
  if (!(await acquireLease(run.tx, WORK_JOB, chain, HOLD_SECONDS))) return;
  // Every claim it may expire, locked before its first event (./ledger.ts says the order).
  await store.lockActive(run.tx);
  await expireDue(run.tx, run.clock);
  const [left] = await run.tx<{ n: string }[]>`select count(*) as n from work_claims where state = 'active'`;
  if (Number(left?.n ?? 0) > 0) await addJob(run.tx, WORK_JOB, { chain } satisfies Chain, EVERY_SECONDS);
  else await releaseLease(run.tx, WORK_JOB, chain);
};
