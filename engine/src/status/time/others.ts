// What the status area reads of other areas' rows directly, all here: tasks, leads, threads, profiles, requests,
// workstreams, changes and the event log, each table in the hub's own shape, read
// inside the caller's team transaction and never written. The hub reads the same columns straight from its one
// database; an area that comes to keep one of them elsewhere changes the function here, and nothing else of status.
import type { HumanRequest, ProjectRef } from "fleetd/contracts";
import type { Tx } from "../../area.ts";
import { num } from "./store.ts";

/** The number of an id with this letter (T12, Q3), -1 for anything else: matches no row. */
const n = (letter: string, id: string) => (id[0] === letter && /^[0-9]{1,15}$/.test(id.slice(1)) ? Number(id.slice(1)) : -1);

export type TaskRow = { n: number; machineId: string; projectId: string; workstreamId: string; threadId?: string; data: Record<string, unknown> };

const taskRow = (r: { n: string; machine_id: string; project_id: string; workstream_id: string; thread_id: string | null; data: Record<string, unknown> }): TaskRow => ({
  n: Number(r.n),
  machineId: r.machine_id,
  projectId: r.project_id,
  workstreamId: r.workstream_id,
  ...(r.thread_id === null ? {} : { threadId: r.thread_id }),
  data: r.data ?? {},
});

export async function taskById(tx: Tx, taskId: string): Promise<TaskRow | undefined> {
  const [r] = await tx<Parameters<typeof taskRow>[0][]>`select n, machine_id, project_id, workstream_id, thread_id, data from tasks where n = ${n("T", taskId)}`;
  return r ? taskRow(r) : undefined;
}

/** A task's current state, thread, and lifecycle timestamps, for closing orphaned usage-park spans. */
export async function taskState(tx: Tx, taskId: string): Promise<{ state: string; threadId?: string; endedAt?: string; startedAt?: string } | undefined> {
  const [r] = await tx<{ state: string; thread_id: string | null; ended_at: string | null; started_at: string | null }[]>`
    select state, thread_id, coalesce(ended_at, data ->> 'endedAt') as ended_at, data ->> 'startedAt' as started_at
    from tasks where n = ${n("T", taskId)}`;
  if (!r) return undefined;
  return {
    state: r.state,
    ...(r.thread_id === null ? {} : { threadId: r.thread_id }),
    ...(r.ended_at === null ? {} : { endedAt: r.ended_at }),
    ...(r.started_at === null ? {} : { startedAt: r.started_at }),
  };
}

/** All current lead rows for `projectId` (disambiguated by caller when multiple machines share a `project_id`). */
export async function leadThreads(tx: Tx, projectId: string): Promise<{ machineId: string; threadMachine?: string; threadId: string; startedAt: string }[]> {
  const rows = await tx<{ machine_id: string; thread_machine: string | null; thread_id: string; started_at: string }[]>`
    select machine_id, thread_machine, thread_id, started_at from leads where project_id = ${projectId}`;
  return rows.map((r) => ({
    machineId: r.machine_id,
    ...(r.thread_machine === null ? {} : { threadMachine: r.thread_machine }),
    threadId: r.thread_id,
    startedAt: r.started_at,
  }));
}

/** The bot `(homeMachine, projectId)` that started `threadId` as a lead, from `lead.started` events. */
export async function leadStartedOrigin(tx: Tx, projectId: string | null, threadId: string): Promise<{ machineId: string; projectId: string } | undefined> {
  const [r] =
    projectId !== null
      ? await tx<{ machine_id: string; project_id: string }[]>`
          select e.machine_id, e.project_id
          from projects p
          join events e on e.type = 'lead.started' and e.machine_id = p.machine_id and e.thread_id = ${threadId}
          where p.project_id = ${projectId} and e.project_id = p.project_id
          order by e.seq desc limit 1`
      : await tx<{ machine_id: string; project_id: string }[]>`
          select machine_id, project_id from events
          where type = 'lead.started' and thread_id = ${threadId} and machine_id is not null and project_id is not null
          order by seq desc limit 1`;
  return r ? { machineId: r.machine_id, projectId: r.project_id } : undefined;
}

/** Earliest projected closing event for an open `park.usage` span strictly after `afterSeq` up to `maxSeq`. */
export async function nextParkEndEventMs(
  tx: Tx,
  span: {
    machineId: string | null;
    threadId: string | null;
    taskId: string | null;
    workstreamId: string | null;
    leadOrigin?: { machineId: string; projectId: string };
  },
  afterSeq: number,
  maxSeq: number,
): Promise<number | undefined> {
  const hits: number[] = [];
  const push = (r?: { created_ms: string }) => {
    const ms = r ? num(r.created_ms) : undefined;
    if (ms !== undefined) hits.push(ms);
  };
  if (span.machineId !== null && span.threadId !== null) {
    const [r] = await tx<{ created_ms: string }[]>`
      select created_ms from events
      where machine_id = ${span.machineId} and thread_id = ${span.threadId}
        and seq > ${afterSeq} and seq <= ${maxSeq}
        and type in ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
      order by seq limit 1`;
    push(r);
  }
  if (span.taskId !== null) {
    const [r] = await tx<{ created_ms: string }[]>`
      select created_ms from events
      where type in ('task.started', 'task.completed', 'task.failed', 'task.cancelled')
        and seq > ${afterSeq} and seq <= ${maxSeq}
        and data #>> '{data,taskId}' = ${span.taskId}
      order by seq limit 1`;
    push(r);
  }
  if (span.workstreamId !== null) {
    const [r] = await tx<{ created_ms: string }[]>`
      select created_ms from events
      where type = 'workstream.done'
        and seq > ${afterSeq} and seq <= ${maxSeq}
        and data #>> '{data,workstreamId}' = ${span.workstreamId}
      order by seq limit 1`;
    push(r);
  }
  if (span.leadOrigin !== undefined) {
    const [r] = await tx<{ created_ms: string }[]>`
      select created_ms from events
      where type = 'lead.started'
        and machine_id = ${span.leadOrigin.machineId} and project_id = ${span.leadOrigin.projectId}
        and seq > ${afterSeq} and seq <= ${maxSeq}
        and thread_id is distinct from ${span.threadId}
      order by seq limit 1`;
    push(r);
  }
  return hits.length > 0 ? Math.min(...hits) : undefined;
}

/** The sessions of an order's tasks, or of one task: coverage looks for those that sent no node spans. */
export async function taskSessions(tx: Tx, scope: { workstreamId: string } | { taskId: string }): Promise<{ machineId: string; threadId: string }[]> {
  const rows =
    "workstreamId" in scope
      ? await tx<{ machine_id: string; thread_id: string }[]>`select machine_id, thread_id from tasks where workstream_id = ${scope.workstreamId} and thread_id is not null limit 200`
      : await tx<{ machine_id: string; thread_id: string }[]>`select machine_id, thread_id from tasks where n = ${n("T", scope.taskId)} and thread_id is not null`;
  return rows.map((r) => ({ machineId: r.machine_id, threadId: r.thread_id }));
}

export async function taskTitle(tx: Tx, taskId: string): Promise<string | undefined> {
  const [r] = await tx<{ t: string | null }[]>`select data ->> 'title' as t from tasks where n = ${n("T", taskId)}`;
  return r?.t ?? undefined;
}

/** Titles for many task ids in one statement, by `taskId` (`T<n>`). */
export async function taskTitles(tx: Tx, taskIds: readonly string[]): Promise<Map<string, string>> {
  const ns = [...new Set(taskIds.map((id) => n("T", id)).filter((v) => v > 0))];
  if (ns.length === 0) return new Map();
  const rows = await tx<{ n: string; t: string | null }[]>`select n, data ->> 'title' as t from tasks where n = any(${tx.array(ns, "int8")})`;
  const out = new Map<string, string>();
  for (const r of rows) if (r.t !== null) out.set(`T${r.n}`, r.t);
  return out;
}

export async function workstreamMachine(tx: Tx, workstreamId: string): Promise<string | undefined> {
  const [r] = await tx<{ machine_id: string }[]>`select machine_id from workstreams where n = ${n("W", workstreamId)}`;
  return r?.machine_id;
}

/** A wake explains a lead run that started at most this long after it. */
export const WAKE_SLACK_MS = 120_000;

/** What a node session may be: the newest task that ran in it, the lead it is, and its thread's project. */
export type Session = { task?: TaskRow; lead?: { machineId: string; projectId: string; profile?: string }; project?: string; model?: string };

/**
 * For each of these sessions of a machine, in one statement: the newest task that ran in it, the lead it is (its
 * project, and the profile it started on: the default profile when none was recorded), and its
 * thread's project. A task's row keeps its bot's machine, while its session may run on another one
 * (`data.threadRef`), and its spans then come from that machine: found by either.
 */
export async function sessions(tx: Tx, machineId: string, threadIds: string[]): Promise<Map<string, Session>> {
  if (threadIds.length === 0) return new Map();
  const rows = await tx<
    {
      thread: string;
      n: string | null;
      machine_id: string;
      project_id: string;
      workstream_id: string;
      thread_id: string | null;
      data: Record<string, unknown>;
      lead_machine: string;
      lead_project: string | null;
      lead_profile: string | null;
      thread_project: string | null;
      model: string | null;
    }[]
  >`
    select u.thread, t.n, t.machine_id, t.project_id, t.workstream_id, t.thread_id, t.data,
      coalesce(l.machine_id, le.machine_id) as lead_machine,
      coalesce(l.project_id, le.project_id) as lead_project,
      coalesce(l.profile, le.profile) as lead_profile,
      th.project_id as thread_project, coalesce(nullif(th.data ->> 'model', ''), rt.model) as model
    from unnest(${tx.array(threadIds, "text")}) as u(thread)
    -- A fresh restart replaces tasks.thread_id. Older turns still belong to the same task.
    left join lateral (
      select n, machine_id, project_id, workstream_id, thread_id, data from tasks
      where n = coalesce(
        (select n from tasks where thread_id = u.thread
          and (machine_id = ${machineId} or data -> 'threadRef' ->> 'machineId' = ${machineId}) order by n desc limit 1),
        (select n from task_threads where machine_id = ${machineId} and thread_id = u.thread)
      ) offset 0
    ) t on true
    left join review_tasks rt on t.n is not null and rt.task_id = 'T' || t.n
    left join lateral (select machine_id, project_id, coalesce(profile, (select name from profiles where is_default = 1)) as profile from leads
      where (machine_id = ${machineId} or thread_machine = ${machineId}) and thread_id = u.thread limit 1) l on true
    left join lateral (select project_id, data from threads where machine_id = ${machineId} and thread_id = u.thread) th on true
    -- Moving a lead or restarting it replaces leads.thread_id before async time projection sees the old thread's events.
    left join lateral (
      select e.machine_id, e.project_id,
        coalesce(nullif(e.data #>> '{data,profile}', ''), (select name from profiles where is_default = 1)) as profile
      from projects p
      join events e on e.type = 'lead.started' and e.machine_id = p.machine_id and e.thread_id = u.thread
      where t.n is null and l.project_id is null and th.project_id is not null
        and p.project_id = th.project_id and e.project_id = p.project_id
      order by e.seq desc limit 1
    ) le on true`;
  return new Map(
    rows.map((r) => [
      r.thread,
      {
        ...(r.n === null ? {} : { task: taskRow({ ...r, n: r.n }) }),
        ...(r.lead_project === null ? {} : { lead: { machineId: r.lead_machine, projectId: r.lead_project, ...(r.lead_profile ? { profile: r.lead_profile } : {}) } }),
        ...(r.thread_project === null ? {} : { project: r.thread_project }),
        ...(r.model ? { model: r.model } : {}),
      },
    ]),
  );
}

export async function request(tx: Tx, requestId: string): Promise<HumanRequest | undefined> {
  const [r] = await tx<{ data: HumanRequest }[]>`select data from requests where n = ${n("Q", requestId)}`;
  return r?.data;
}

/** The change each review task reviewed. */
export async function reviewedChanges(tx: Tx, taskIds: readonly string[]): Promise<Map<string, { repo: string; prNumber: number }>> {
  if (taskIds.length === 0) return new Map();
  const rows = await tx<{ task_id: string; repo: string; pr_number: string }[]>`
    select rt.task_id, ch.repo, ch.pr_number from review_tasks rt
    join changes ch on ch.team_id = rt.team_id and ch.n = substring(rt.change_id from 2)::bigint
    where rt.task_id = any(${tx.array([...taskIds], "text")}) and rt.change_id ~ '^X[0-9]{1,15}$'`;
  return new Map(rows.map((r) => [r.task_id, { repo: r.repo, prNumber: Number(r.pr_number) }]));
}

/** The task whose PR a Change is, when a task's result put it on the train. */
export async function changeTask(tx: Tx, changeId: string): Promise<string | undefined> {
  const [r] = await tx<{ t: string | null }[]>`select data ->> 'taskId' as t from changes where n = ${n("X", changeId)}`;
  return r?.t ?? undefined;
}

/** The blocking findings of each review verdict recorded on a PR (its `prKey`), oldest first. */
export async function verdictsOf(tx: Tx, prKey: string): Promise<number[]> {
  const rows = await tx<{ blocking: string }[]>`select blocking from review_verdicts where pr_key = ${prKey} order by n`;
  return rows.map((r) => Number(r.blocking));
}

/** The thread's `thread.*` events between `from` and `to` (by when they were written), oldest first. */
export async function threadEvents(tx: Tx, machineId: string, threadId: string, from: number, to: number): Promise<{ at: number; type: string }[]> {
  const rows = await tx<{ created_ms: string; type: string }[]>`
    select created_ms, type from events
    where created_ms >= ${from} and created_ms <= ${to} and machine_id = ${machineId}
      and type in ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
      and thread_id = ${threadId}
    order by seq`;
  return rows.map((r) => ({ at: num(r.created_ms) ?? 0, type: r.type }));
}

export async function workstreamTitle(tx: Tx, workstreamId: string): Promise<string | undefined> {
  const [r] = await tx<{ t: string | null }[]>`select data ->> 'title' as t from workstreams where n = ${n("W", workstreamId)}`;
  return r?.t ?? undefined;
}

/**
 * The project's orders still open, by id. `state = 'open'` (an order is open, done or stopped) is read by
 * `workstreams_by_state`: the team's few open orders, never every order the project ever had.
 */
export async function openOrders(tx: Tx, r: ProjectRef): Promise<Set<string>> {
  const rows = await tx<{ n: string }[]>`
    select n from workstreams where state = 'open' and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return new Set(rows.map((row) => `W${row.n}`));
}
