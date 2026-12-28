// A team's queue tried again (the hub's `retryQueue` as it runs when the hub starts, when a machine is back and when
// its node has caught up).
//
// On the hub that is memory: the process that queued a task is the one that starts it later, and a restart reads the
// queue once. Here the instance that left a task queued may be gone, so the retry is a job (`RETRY`, ./tasks.ts) any
// instance takes: whatever leaves a task queued asks for one (`retryDue`), a machine going live asks for one now, and
// the job asks for the next while a task of an open order still waits. A task whose instance died between taking its
// slot and writing its start is in that queue too: `startsJob` has it tried again as soon as that instance is counted
// dead, and its machine answers with the thread it already has (./launch.ts). A task whose run died waits in it for
// its recovery's time: the hub's timer for that is a retry due then (./follow.ts, ./tasks.ts).
//
// Agents held back on fleetd's computers go to their bot's own computer in that job too, once it has room (`goHome`).
//
// The job only says the queue is due: the starts wait on machines, so they run off its transaction, one round per
// team at a time on this instance. The job sets its round off before it commits, and the round begins once it has
// (`committed`): a round begun before would queue its tasks again with the job's next retry unseen, and ask for a
// second one. A round lost with its instance is the next job's.
import { type JobHandler, perInstance, type Service } from "../area.ts";
import { ofTheDead } from "../jobs.ts";
import { goHome } from "../plugs/tasks.ts";
import { starts } from "./launch.ts";
import { RETRY_SECONDS, retryDue, startsDue } from "./tasks.ts";

/** `after`: the jobs whose transactions the next pass waits for. */
type Round = { again: boolean; after: string[]; done: Promise<void> };

const rounds = perInstance(() => new Map<string, Round>());

/**
 * Tries the team's queue off the caller; asked again meanwhile, it goes once more after. Asked by a job (`after`, its
 * id), from inside that job's transaction: the pass waits for it to end.
 */
export function retrySoon(service: Service, team: string, after?: string): void {
  const running = rounds(service);
  const round = running.get(team);
  if (round) {
    round.again = true;
    if (after !== undefined) round.after.push(after);
    return;
  }
  const mine: Round = { again: true, after: after === undefined ? [] : [after], done: Promise.resolve() };
  running.set(team, mine);
  mine.done = (async () => {
    try {
      while (mine.again) {
        mine.again = false;
        await committed(service, team, mine.after.splice(0));
        await starts(service).retry(team);
      }
    } catch (error) {
      console.warn(`tasks: a team's queue was not tried again: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running.delete(team);
    }
  })();
}

/**
 * The jobs' transactions have ended. Each job's row is read by its id alone, `for update`: that waits for the
 * transaction that runs it, which locked the row before it set the round off (`retryJob`) and deletes it as it ends,
 * to commit or roll back.
 */
async function committed(service: Service, team: string, jobs: string[]): Promise<void> {
  if (jobs.length === 0) return;
  await service.db.transaction(team, async (tx) => {
    for (const job of jobs) await tx`select 1 from jobs where job_id = ${job} for update`;
  });
}

/** Every round this instance runs has ended (tests). */
export async function retriesSettled(service: Service): Promise<void> {
  for (let running = rounds(service); running.size > 0; ) await Promise.all([...running.values()].map((round) => round.done));
}

export const retryJob: JobHandler = async ({ tx, team, service }, job) => {
  const held = await goHome(tx, service);
  // One whose order closed or stopped takes no slot, and keeps no job coming.
  const [waits] = await tx`
    select 1 from tasks t where t.state = 'queued'
      and not exists (select 1 from workstreams w where 'W' || w.n = t.workstream_id and w.state <> 'open') limit 1`;
  if (waits || held) await retryDue(tx, RETRY_SECONDS);
  if (!waits) return;
  // Its row locked first: the round's wait for this transaction (`committed`) takes it after, never before.
  await tx`select 1 from jobs where job_id = ${job.jobId} for update`;
  retrySoon(service, team, job.jobId);
};

/** The team's starts with their machines: one whose instance died is tried again now, not at the queue's next round. */
export const startsJob: JobHandler = async ({ tx }) => {
  const [under] = await tx<{ any: boolean; dead: boolean | null }[]>`
    select count(*) > 0 as any, bool_or(${ofTheDead(tx)}) as dead from leases where name like 'start:%' and expires_at > now()`;
  if (under?.dead) await retryDue(tx);
  else if (under?.any) await startsDue(tx);
};
