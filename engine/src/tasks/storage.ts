import { randomUUID } from "node:crypto";
import { isoMs } from "fleetd/hub/store/time";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { failure, type NodeHandler, perInstance, type Service, type Tx } from "../area.ts";
import { checkoutRequests, recordRemoval, stopThread, whileEnded } from "./follow.ts";
import { HELPER_ANSWER } from "./helper_answer.ts";
import { FOUND_JOB } from "./pr.ts";
import { KEEP, stopLease, storageHolder } from "./tasks.ts";

const PAGE = 32;
const MAX_PENDING = 8 * PAGE;
type Queue = { link: number; owners: Set<string> };
const queues = perInstance(() => new Map<string, Queue>());

export const storageReported: NodeHandler = ({ team, machine, link }, frame, service) => {
  if (machine === RUNNER_ID || link === undefined || !Array.isArray(frame.storage) || !frame.storage.length) return;
  const key = `${team}:${machine}`;
  const running = queues(service).get(key);
  const queue = running ?? { link, owners: new Set<string>() };
  if (queue.link !== link) {
    queue.link = link;
    queue.owners.clear();
  }
  for (const id of frame.storage.slice(0, PAGE)) {
    if (queue.owners.size >= MAX_PENDING) break;
    if (typeof id === "string" && id.length > 0 && id.length <= 256 && !id.includes("\0") && id.isWellFormed()) queue.owners.add(id);
  }
  if (running || !queue.owners.size) return;
  queues(service).set(key, queue);
  setImmediate(() => void drain(service, team, machine, key, queue).catch(error => console.warn(`storage report: ${failure(error)}`)));
};

type Owner = { thread_id: string; n: string; version: string; previous: boolean };

async function endedOwners(tx: Tx, machine: string, page: string[]): Promise<Owner[]> {
  return tx<Owner[]>`
    with reported as (select value as id, ordinality from jsonb_array_elements_text(${page}::jsonb) with ordinality)
    select r.id as thread_id, t.n, t.xmin::text as version, owner.previous
    from reported r cross join lateral (
      select n, false as previous from tasks where thread_id = r.id and data #>> '{threadRef,machineId}' = ${machine}
      union all
      select n, true from task_threads where machine_id = ${machine} and thread_id = r.id
      order by previous, n desc limit 1
    ) owner join tasks t on t.n = owner.n
    where t.state in ('done', 'failed', 'cancelled') and t.ended_at is not null and t.thread_id is not null
      and ((not owner.previous and t.data #>> '{threadRef,threadId}' = r.id)
        or (owner.previous and t.data -> 'previousThreads' @> jsonb_build_array(jsonb_build_object('machineId', ${machine}::text, 'threadId', r.id))))
    order by r.ordinality`;
}

/**
 * Whether nothing waits on the ended task `owner` any more, so its thread's storage can go. A machine reports each of its
 * ended agents again and again, so this runs very often. The helpers whose answer is still on its way are found from
 * those few jobs, as an array: joined on what a job's data says, one such job would make every check read every task of
 * the team, since row security keeps that expression from choosing the index.
 */
export async function releasable(tx: Tx, owner: Pick<Owner, "n" | "version">, now: string, report?: { machine: string; link: number }): Promise<boolean> {
  const taskId = `T${owner.n}`;
  const noWait = tx`
      t.wake_due_ms is null and t.pending_message is null and t.monitor_wakes = '[]' and t.asked_ms is null and not t.asking
      and not exists (${checkoutRequests(tx, taskId)})
      and not exists (select 1 from task_questions where task_id = ${taskId})
      and not exists (select 1 from ci_waits where task_id = ${taskId})
      and not exists (select 1 from wakes where state = 'active' and machine_id = t.data #>> '{threadRef,machineId}' and thread_id = t.thread_id)
      and not exists (select 1 from requests where state = 'open' and data #>> '{permission,threadId}' = t.thread_id)
      and not exists (select 1 from threads where machine_id = t.data #>> '{threadRef,machineId}' and thread_id = t.thread_id
        and (data ->> 'watchingUntil' > ${now} or data ->> 'backgroundUntil' > ${now} or data ->> 'status' in ('running', 'waiting')))
      and not exists (select 1 from queued_writes where machine_id = t.data #>> '{threadRef,machineId}' and thread_id = t.thread_id)
      and not exists (select 1 from steers where task_id = ${taskId} and (stage in ('queued', 'delivered') or pending_ack is not null))
      and not exists (select 1 from tasks where state in ('queued', 'running', 'idle') and data ->> 'helperOf' = ${taskId})
      and not exists (select 1 from tasks h where h.n = any(array(
          select substring(data ->> 'task' from '^T([0-9]+)$')::bigint from jobs where kind = ${HELPER_ANSWER}))
        and h.data ->> 'helperOf' = ${taskId}
        and exists (select 1 from jobs where kind = ${HELPER_ANSWER} and data ->> 'task' = 'T' || h.n and data ->> 'at' = h.ended_at))
      and not exists (select 1 from jobs where kind = ${KEEP} and data ->> 'task' = ${taskId} and not (data ? 'done'))
      and t.pr_lookup = 0 and not exists (select 1 from jobs where kind = ${FOUND_JOB} and data ->> 'taskId' = ${taskId})
      and not exists (select 1 from changes where state not in ('merged', 'refused', 'abandoned') and (data ->> 'taskId' = ${taskId}
        or (t.data ->> 'kind' = 'write' and data ->> 'prUrl' in (t.data ->> 'pr', t.data #>> '{result,prUrl}'))))`;
  // A report must still be from the live link. The nightly sweep has no link and can ignore stale waits
  // on a cancelled task or a closed order, which can never wake again.
  const allowed = report
    ? tx`exists (select 1 from machine_links join node_keys using (team_id, machine_id) where machine_id = ${report.machine}
        and link_id = ${report.link} and live_link = link_id and connection_id is not null and caught_up is not null) and (${noWait})`
    : tx`t.state = 'cancelled' or exists (select 1 from workstreams w where w.n = substring(t.workstream_id from '^W([0-9]+)$')::bigint and w.state <> 'open') or (${noWait})`;
  const [ready] = await tx`
    select 1 from tasks t where t.n = ${owner.n} and t.xmin::text = ${owner.version} and (${allowed})
      and not exists (select 1 from leases where (name = ${`start:${taskId}`} or name like ${stopLease(taskId, "%")}) and expires_at >= now())`;
  return !!ready;
}

async function drain(service: Service, team: string, machine: string, key: string, queue: Queue): Promise<void> {
  try {
    while (queue.owners.size) {
      const link = queue.link;
      const page = [...queue.owners].slice(0, PAGE);
      const owners = await service.db.transaction(team, tx => endedOwners(tx, machine, page));
      for (const owner of owners) {
        if (queue.link !== link) break;
        const taskId = `T${owner.n}`;
        const thread = { machineId: machine, threadId: owner.thread_id };
        try {
          await whileEnded(service, team, taskId, storageHolder(randomUUID()), async () => {
            await stopThread(service, team, thread, owner.previous ? "previous" : true);
            if (!owner.previous) await recordRemoval(service, team, taskId, thread);
          }, true, tx => releasable(tx, owner, isoMs(service.clock.now()), { machine, link }));
        } catch (error) {
          console.info(`storage kept (${taskId}): ${failure(error)}`);
        }
      }
      if (queue.link === link) for (const id of page) queue.owners.delete(id);
    }
  } finally {
    queues(service).delete(key);
  }
}
