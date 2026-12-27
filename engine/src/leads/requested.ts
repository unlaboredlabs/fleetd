// Timing and display only, never action authority (./requester.ts). When the human asked for an order its lead opens
// (the hub's hub/leads/requested.ts `runHuman`): the earliest human chat message the lead's running turn took in. The
// hub reads its event log and chat rows; so does this, the team's.
import type { PersonRef, ProjectRef } from "fleetd/contracts";
import type { Tx } from "../area.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";

/** The event log keeps 30 days: a run that ended before then left no event, and no message it took in is newer. */
const LOG_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The lead's run window at `nowMs` (the hub's `runWindow`): `since` when its last run ended, `floor` when the one before
 * it did, and whether the last was interrupted.
 */
export async function runWindow(tx: Tx, r: ProjectRef, thread: string, nowMs: number): Promise<{ floor: number; since: number; interrupted: boolean }> {
  // The lead's earlier threads count too: a fresh lead's first run follows the old one's last, and one that ran on
  // fleetd's computers while its bot's machine was down (`leads.thread_machine`) ended there. Each (machine, thread)
  // reads its own newest ends backward on `events_by_thread_id`, then the two newest of those win: one read across
  // the threads would sort every run end the lead ever had.
  const ends = await tx<{ created_ms: string; type: string }[]>`
    select e.created_ms, e.type from (
        select ${thread}::text as thread_id union
        select thread_id from events where type = 'lead.started' and machine_id = ${r.machineId} and project_id = ${r.projectId}) t
      cross join (select ${r.machineId}::text as machine_id union select ${RUNNER_ID}::text) m
      cross join lateral (
        select seq, created_ms, type from events
        where machine_id = m.machine_id and thread_id = t.thread_id and created_ms <= ${nowMs}
          and type in ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
        order by seq desc limit 2) e
    order by e.seq desc limit 2`;
  const floor = ends[1] ? Number(ends[1].created_ms) : nowMs - LOG_KEPT_MS;
  return { floor, since: ends[0] ? Number(ends[0].created_ms) : floor, interrupted: ends[0]?.type === "thread.interrupted" };
}

/**
 * The `created_ms` and person of the earliest human chat message the lead's running turn took in: one written since
 * the project's lead last ended a run, or the one sent with `now` that interrupted it. Undefined when there is none.
 */
export async function runHuman(tx: Tx, r: ProjectRef, thread: string, nowMs: number): Promise<{ atMs: number; person?: PersonRef } | undefined> {
  const { floor, since, interrupted } = await runWindow(tx, r, thread, nowMs);
  // Keep the time bounds inside the subquery so the planner can seek to the run on chat_usage_sender.
  // Otherwise it can walk the entire human-message index in sequence order for a run with no reply.
  const [found] = await tx<{ created_ms: string; person: PersonRef | null }[]>`
    select created_ms, data -> 'person' as person from (
      select seq, created_ms, data from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and created_ms > ${floor} and created_ms <= ${nowMs} and held = 0
      offset 0
    ) messages
    where data ->> 'author' = 'human' and data -> 'history' is null and data ->> 'delivery' is not null
      and (created_ms > ${since} or (${interrupted} and data ->> 'delivery' = 'now'))
    order by seq limit 1`;
  if (!found) return undefined;
  const person = found.person && typeof found.person === "object" ? found.person : undefined;
  return { atMs: Number(found.created_ms), ...(person ? { person } : {}) };
}
