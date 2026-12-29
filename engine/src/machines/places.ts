// The hub's machine_roles loop (hub/machine_roles/loops.ts `runPrune`): the hourly prune of session places nobody
// needs, with spent Mac setup codes beside it. The loop's other half, `screens.run` (people's waits for a slot and
// their idle screens), goes with screen_open and screen_end, which are the browser area's.
//
// The hub runs it on a timer of its one process. Here it is a chain of jobs per team, one due at a time, held by a
// lease named for it whose holder is the chain's own id, so a second chain (started while the first one's job was
// retried past its lease) finds the lease another's and ends. Whatever writes a session place or a Mac code starts
// the chain (`keepPruned`) when it isn't running; a chain with nothing left to prune ends.
import { randomUUID } from "node:crypto";
import { hex, newKey, START_MS } from "fleetd/hub/machine_roles/placement";
import { acquireLease, addJob, type JobHandler, releaseLease, type Tx } from "../area.ts";
import { pruneMacCodes } from "./mac.ts";

export const PRUNE = "machines.prune";
const EVERY_SECONDS = 3_600;
/** The chain's lease outlives a run's lease and its retries. */
const HOLD_SECONDS = 3 * 3_600;
/** How long a hosted session's place outlives its end: its runner may still be uploading its recording. */
const KEEP_HOSTED_MS = 7 * 86_400_000;

/**
 * Drops places nobody needs: starts on the agent's own machine once they stopped counting, starts that never
 * answered, and hosted sessions a week after they ended or their recording landed. How many.
 */
async function prunePlaces(tx: Tx, now: number): Promise<number> {
  const started = now - START_MS;
  const kept = now - KEEP_HOSTED_MS;
  const gone = await tx`
    delete from session_places p where
      (hosted = 0 and started_ms <= ${started})
      or (hosted = 1 and session_id is null and started_ms <= ${started})
      or (sim = 1 and started_ms <= ${started} and not exists (select 1 from browser_sessions b where b.session_id = p.session_id))
      or (hosted = 1 and ended_ms is not null and ended_ms <= ${kept})
      or (hosted = 1 and started_ms <= ${kept} and exists (select 1 from browser_sessions b
            where b.session_id = p.session_id and b.state in ('recorded', 'lost', 'expired')))
    returning 1`;
  return gone.length;
}

/**
 * The screen of a simulator the agents' Mac `runner` may lend agent session `thread` with the step passed on now (`mac
 * sim start`, the hub's machine_roles `simPlace`): a hosted place of the agent's on the Mac, its key and session id
 * made now. The Mac reports the screen under the key once it lends one; a start that lent none is pruned. Never the
 * agent's open session, nor a screen slot on the Mac. `phone`: a `mac phone start`, whose screen is the Mac's real
 * iPhone.
 */
export async function simPlace(
  tx: Tx,
  runner: string,
  origin: { machineId: string; projectId: string },
  thread: string,
  taskId: string | undefined,
  now: number,
  phone = false,
): Promise<{ key: string; sessionId: string }> {
  const screen = { key: newKey(), sessionId: `B${hex(16)}` };
  await tx`insert into session_places (place_id, runner_id, origin_machine, origin_thread, project_id, task_id, hosted, session_id, started_ms, sim, phone)
    values (${screen.key}, ${runner}, ${origin.machineId}, ${thread}, ${origin.projectId}, ${taskId ?? null}, 1, ${screen.sessionId}, ${now}, 1, ${phone ? 1 : 0})`;
  await keepPruned(tx);
  return screen;
}

/** Whether session `sessionId` is a lend of a Mac's real iPhone (`mac phone start`), which the Phone tab shows rather
 * than Screens. */
export const isPhoneSession = async (tx: Tx, sessionId: string) =>
  (await tx`select 1 from session_places where session_id = ${sessionId} and phone = 1 limit 1`).length > 0;

/** Starts the team's prune chain unless one runs: for whatever writes a session place or a Mac code. */
export async function keepPruned(tx: Tx): Promise<void> {
  const chain = randomUUID();
  if (await acquireLease(tx, PRUNE, chain, HOLD_SECONDS)) await addJob(tx, PRUNE, { chain }, EVERY_SECONDS);
}

export const prune: JobHandler = async ({ tx, clock }, job) => {
  const { chain } = job.data as { chain: string };
  if (!(await acquireLease(tx, PRUNE, chain, HOLD_SECONDS))) return;
  const now = clock.now();
  const places = await prunePlaces(tx, now);
  const codes = await pruneMacCodes(tx, now);
  await tx`delete from machine_runs where expires_ms <= ${now}`;
  if (places + codes > 0) console.info(`machines: pruned ${places} session places and ${codes} spent Mac codes`);
  const [left] = await tx<{ n: string }[]>`
    select (select count(*) from session_places) + (select count(*) from pair_codes where machine_id is not null) + (select count(*) from machine_runs) as n`;
  if (Number(left?.n ?? 0) > 0) await addJob(tx, PRUNE, { chain }, EVERY_SECONDS);
  else await releaseLease(tx, PRUNE, chain);
};
