// The hub's `every` (its hub/sweep/index.ts): a loop that runs every so often until the hub stops, one run at a time.
// The outage, watchdog and sweep loops run on it.
//
// What it is on the hub, and what it is here:
// - A timer in the hub's one process, started at its start. Here a loop is a chain of jobs per team, one due at a
//   time: each run adds the next, due a period later, so the loop runs once per period whichever instance takes it.
// - One run at a time, by the timer's own turn. Here the chain is its loop's row of `task_loops`, which names the
//   chain's due job. A run first takes the row (FOR UPDATE, until it commits) as that job; a job the row doesn't name
//   (a copy left by a try that added the next and then died before its end was written) ends without running. A run
//   names the job it adds in the same transaction, so there is never a second chain; a row whose job is gone holds
//   nothing, and the next start takes it over.
// - Started once with the hub. Here a loop runs while the team has what it looks at (for the outage and the
//   watchdog, a machine that linked here): a run that finds nothing ends the chain, and the team's next events start
//   it again (`wake`, from the area's `events` hook). A run that throws is tried again by the frame, its wait
//   doubling up to an hour, for as long as its job exists: a loop is never parked for good.
// - A run walks the team in pages: one that fills its page adds the next, due at once, from where it stopped.
import { addJob, failure, type Job, perInstance, type Service, type Tx } from "../../area.ts";

/** What a run of a loop's job carries: which of its walks (`part`) and where its page starts; absent, the first. */
export type Step = { readonly after?: string; readonly part?: string };

/** How often one instance looks whether a team's loop needs starting. */
const WAKE_EVERY_MS = 60_000;
/** Above this many teams remembered, the ones looked at longer ago than WAKE_EVERY_MS are forgotten. */
const WAKE_KEPT = 1_000;

/** Takes the loop's chain for `job`'s run, until the transaction ends: false when the chain is another job's. */
export async function holds(tx: Tx, kind: string, job: Job): Promise<boolean> {
  const [row] = await tx<{ job_id: string }[]>`select job_id from task_loops where kind = ${kind} for update`;
  return row?.job_id === job.jobId;
}

/** Adds the chain's next run, due in `seconds`, from `step`, and hands it the chain. */
export async function next(tx: Tx, kind: string, job: Job, seconds: number, step: Step): Promise<void> {
  const id = await addJob(tx, kind, step, seconds);
  const moved = await tx`update task_loops set job_id = ${id} where kind = ${kind} and job_id = ${job.jobId} returning 1`;
  if (moved.length !== 1) throw new Error(`${kind}: the loop's chain is no longer its run's`);
}

/** Ends the chain: nothing to look at. The team's next events start it again. */
export async function end(tx: Tx, kind: string, job: Job): Promise<void> {
  const ended = await tx`delete from task_loops where kind = ${kind} and job_id = ${job.jobId} returning 1`;
  if (ended.length !== 1) throw new Error(`${kind}: the loop's chain is no longer its run's`);
}

/** Starts the loop's chain when none runs (its row names a job that still exists), its first run due in `seconds`; true when it did. */
export async function start(tx: Tx, kind: string, seconds = 0): Promise<boolean> {
  // The row first, naming no job, so a second start waits on it below and then reads what the first wrote.
  await tx`insert into task_loops (kind, job_id) values (${kind}, gen_random_uuid()) on conflict do nothing`;
  const [row] = await tx<{ job_id: string }[]>`select job_id from task_loops where kind = ${kind} for update`;
  if (!row) throw new Error(`${kind}: the loop's row is missing`);
  if ((await tx`select 1 from jobs where job_id = ${row.job_id}`).length > 0) return false;
  const id = await addJob(tx, kind, {} satisfies Step, seconds);
  await tx`update task_loops set job_id = ${id} where kind = ${kind}`;
  return true;
}

/** The team has a machine that linked to this service: what the outage and the watchdog look at. */
export async function hasMachine(tx: Tx): Promise<boolean> {
  const [row] = await tx`select 1 from machine_links limit 1`;
  return row !== undefined;
}

/** A loop as `wake` starts it: its job kind, and whether the team has anything for it to look at. */
export type Loop = { readonly kind: string; needed(tx: Tx): Promise<boolean> };

/**
 * This instance's looks: when it last found each team's loop running, by `<kind>\0<team>`, and the teams it is
 * looking at now, each with whether more events came meanwhile.
 */
const looks = perInstance(() => ({ running: new Map<string, number>(), now: new Map<string, boolean>() }));

/**
 * A team has new events: each loop not found running in the last minute is started, in one short transaction, when
 * the team has something for it and no chain runs. A team with nothing for a loop is looked at again at its next
 * events, and events that come during a look make one more look after it, so a change the look began too early to see
 * is never missed. Never throws: a failure is logged, and the next events look again.
 */
export function wake(service: Service, team: string, loops: readonly Loop[]): void {
  const at = looks(service);
  if (at.now.has(team)) {
    at.now.set(team, true);
    return;
  }
  const now = service.clock.now();
  const key = (loop: Loop) => `${loop.kind}\0${team}`;
  const due = loops.filter((loop) => now - (at.running.get(key(loop)) ?? Number.NEGATIVE_INFINITY) >= WAKE_EVERY_MS);
  if (due.length === 0) return;
  if (at.running.size > WAKE_KEPT) for (const [k, seen] of at.running) if (now - seen >= WAKE_EVERY_MS) at.running.delete(k);
  at.now.set(team, false);
  void (async () => {
    try {
      const found = await service.db.transaction(team, async (tx) => {
        const running: Loop[] = [];
        // Deduplicate shared `needed` predicates (e.g., all 4 loops share `hasMachine`) inside one check.
        const checked = new Map<Loop["needed"], boolean>();
        for (const loop of due) {
          let ok = checked.get(loop.needed);
          if (ok === undefined) {
            ok = await loop.needed(tx);
            checked.set(loop.needed, ok);
          }
          if (!ok) continue;
          await start(tx, loop.kind);
          running.push(loop);
        }
        return running;
      });
      for (const loop of found) at.running.set(key(loop), now);
    } catch (error) {
      console.warn(`loops: not started for a team: ${failure(error)}`);
    } finally {
      const again = at.now.get(team) === true;
      at.now.delete(team);
      if (again) wake(service, team, loops);
    }
  })();
}
