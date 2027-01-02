// An ended task whose agent still runs: done or failed, kept up by a Monitor it armed that may still fire
// (its thread's `watchingUntil`, as its node or fleetd's computers last said it), or by its session's box on fleetd's
// computers, still up (a live hosted session with a box). Its task's end didn't stop it, so its computer stays in use.
// A done one with a wait_ci still open (`ci_waits`) is woken by it, and a done one of an open order with an
// `ask_lead` question no message has answered yet (`task_questions`, its row's `asked_ms`) by the answer, so for the
// person each is still at work too (the hub's hub/tasks/still_waits.ts).
//
// For the person such an agent is still at work: the agents list and the orders board show its lane idle with what it
// waits on (`idleSeen`, `upReason`), not done, so it can be seen and stopped; and a stop of it (./cancel.ts) ends its
// Monitor and its box. Idle, never `waiting`: that lane status is the apps' "needs you", which the order's phase and
// the needs-you counts take as an ask of the person, and nothing is asked of them; an idle lane is their wait for
// something of its own (a running task between turns).
import type { AgentLane, Task, ThreadRef } from "fleetd/contracts";
import { stillWaitingReason } from "fleetd/hub/orders/cards";
import { isoMs } from "fleetd/hub/store/time";
import { waitLabel } from "fleetd/hub/tasks/ci_rules";
import { together, type Tx } from "../area.ts";
import { computerBoxes, computerSessions } from "../plugs.ts";

/** What keeps an ended task's agent up: a Monitor (what each watches, as it described it), whether a box runs it, its
 * open wait_ci waits (each a URL, "(until it merges)" for a merge), when a done task has any, with how far each one's
 * checks have got by its label ("7 of 12 checks done") once read, and its lead's answer to a question (`asked`). */
export type Up = { watching: string[] | undefined; box: boolean; ci?: string[]; checks?: Record<string, string>; asked?: true };

const ENDED = new Set<string>(["done", "failed"]);

/**
 * Of `tasks`, the ended ones whose agent still runs or waits, by task id: what keeps each up. Four statements for all, sent together.
 * Only what the asker sees: the agents handed in are the asker's.
 */
export async function stillUp(tx: Tx, tasks: readonly Task[], nowMs: number | "anyDeadline"): Promise<Map<string, Up>> {
  const out = new Map<string, Up>();
  const doneIds = tasks.flatMap((t) => (t.state === "done" ? [t.taskId] : []));
  const ran = tasks.flatMap((t) => (ENDED.has(t.state) && t.threadRef ? [{ id: t.taskId, thread: t.threadRef }] : []));
  // The few threads a Monitor may wake and the few boxes still up are read, not each task's own: a board can name very many.
  const [{ open: ci, checks }, asked, monitors, boxes] = await together(
    ciWaits(tx, doneIds),
    askedOf(tx, doneIds),
    ran.length === 0
      ? Promise.resolve([])
      : tx<{ machine_id: string; thread_id: string; named: unknown }[]>`
          select machine_id, thread_id, data -> 'watching' as named from threads
          where data ->> 'watchingUntil' is not null and data ->> 'watchingUntil' > ${nowMs === "anyDeadline" ? "" : isoMs(nowMs)}`,
    ran.length === 0
      ? Promise.resolve([])
      : tx<{ session_id: string }[]>`
          select s.session_id from ${computerSessions(tx)} s join ${computerBoxes(tx)} b on b.team_id = s.team_id and b.session_id = s.session_id where s.state = 'live'`,
  );
  const named = new Map(monitors.map((r) => [`${r.machine_id}\u0000${r.thread_id}`, r.named]));
  const boxed = new Set(boxes.map((r) => r.session_id));
  for (const { id, thread } of ran) {
    const key = `${thread.machineId}\u0000${thread.threadId}`;
    const box = boxed.has(thread.threadId);
    if (!named.has(key) && !box) continue;
    const what = named.get(key);
    const watching = !named.has(key) ? undefined : Array.isArray(what) ? what.filter((w): w is string => typeof w === "string") : [];
    out.set(id, { watching, box, ...waitsOf(id) });
  }
  for (const id of [...ci.keys(), ...asked]) if (!out.has(id)) out.set(id, { watching: undefined, box: false, ...waitsOf(id) });
  return out;

  function waitsOf(id: string): Pick<Up, "ci" | "checks" | "asked"> {
    const waits = ci.get(id);
    const got = checks.get(id);
    return { ...(waits ? { ci: waits } : {}), ...(got ? { checks: got } : {}), ...(asked.has(id) ? { asked: true as const } : {}) };
  }
}

/**
 * Each of `taskIds`' open wait_ci waits, by task id, oldest first, as the hub labels them (`waitLabel`), and how far
 * each CI wait's checks have got, by its label, once a pass read them running.
 */
async function ciWaits(tx: Tx, taskIds: readonly string[]): Promise<{ open: Map<string, string[]>; checks: Map<string, Record<string, string>> }> {
  const open = new Map<string, string[]>();
  const checks = new Map<string, Record<string, string>>();
  if (taskIds.length === 0) return { open, checks };
  const rows = await tx<{ task_id: string; url: string; merged: string | null; progress: string | null }[]>`
    select task_id, url, merged, progress from ci_waits where task_id = any (string_to_array(${taskIds.join(",")}, ',')) order by created_ms, task_id, url`;
  for (const w of rows) {
    const label = waitLabel(w.url, w.merged !== null);
    open.set(w.task_id, [...(open.get(w.task_id) ?? []), label]);
    const got = w.merged === null ? /^(\d+)\/(\d+)$/u.exec(w.progress ?? "") : null;
    if (got) checks.set(w.task_id, { ...checks.get(w.task_id), [label]: `${got[1]} of ${got[2]} checks done` });
  }
  return { open, checks };
}

/** A queued reply covers older questions too. Keep the wait if any newest ask still lacks a reply. */
async function askedOf(tx: Tx, taskIds: readonly string[]): Promise<Set<string>> {
  if (taskIds.length === 0) return new Set();
  const ns = taskIds.flatMap((id) => (/^T\d{1,18}$/u.test(id) ? [id.slice(1)] : []));
  if (ns.length === 0) return new Set();
  const rows = await tx<{ id: string }[]>`
    select 'T' || t.n as id from tasks t join workstreams w on 'W' || w.n = t.workstream_id
    left join task_questions q on q.task_id = 'T' || t.n and q.asked_ms = t.asked_ms
    where t.n = any (string_to_array(${ns.join(",")}, ',')::bigint[]) and t.state = 'done' and t.asked_ms is not null and w.state = 'open'
      and not exists (
        select 1 from steers s where s.workstream_id = t.workstream_id and s.task_id = 'T' || t.n
          and (s.stage in ('queued', 'delivered') or (s.stage = 'unacknowledged' and s.delivered_ms is not null))
          and (s.by = 'lead' or s.by like 'key:%')
          and (s.answer_to = q.question_id or (s.answer_to is null and extract(epoch from (s.data->>'queuedAt')::timestamptz) * 1000 > t.asked_ms))
      )`;
  return new Set(rows.map((r) => r.id));
}

/**
 * The project's ended tasks whose agent may still run, newest first, at most `limit` (all projects' without
 * `project`): those the agents list shows beside its live ones, once `stillUp` confirms each. Read from the few threads
 * that may keep one up (a Monitor before its deadline, a live session's box), by the tasks' thread index, and from the
 * team's open wait_ci waits and unanswered questions, never by a look at every ended task.
 * Only what the asker sees: the list of agents is of the bots of whoever asks.
 */
export async function upTasks(tx: Tx, project: { machineId: string; projectId: string } | undefined, limit: number, nowMs: number): Promise<Task[]> {
  const rows = await tx<{ data: Task }[]>`
    with watching as materialized (
      select th.thread_id from threads th where th.data->>'watchingUntil' > ${isoMs(nowMs)}
      union select s.session_id from ${computerSessions(tx)} s join ${computerBoxes(tx)} b on b.team_id = s.team_id and b.session_id = s.session_id where s.state = 'live'
    ), waits as materialized (
      select distinct substr(task_id, 2)::bigint as n from ci_waits where task_id ~ '^T[0-9]{1,18}$'
      union select distinct substr(task_id, 2)::bigint from task_questions where task_id ~ '^T[0-9]{1,18}$'
    ), candidates as (
      select found.n, found.machine_id, found.project_id, found.data from watching w cross join lateral (
        select n, machine_id, project_id, data from tasks where thread_id = w.thread_id and state in ('done', 'failed') offset 0
      ) found
      union all
      select found.n, found.machine_id, found.project_id, found.data from waits w cross join lateral (
        select n, machine_id, project_id, data from tasks where n = w.n and state = 'done' offset 0
      ) found
    )
    select distinct on (n) data from candidates
    where ${project?.machineId ?? null}::text is null or (machine_id = ${project?.machineId ?? null} and project_id = ${project?.projectId ?? null})
    order by n desc limit ${limit}`;
  return rows.map((row) => row.data);
}

/** The task as the hub's lane reads it while its agent still runs: at work, its thread idle (with `idleSeen`). */
export const asLive = (task: Task): Task => ({ ...task, state: "running" });

/**
 * Its thread as a lane reads it meanwhile: idle between its Monitor's wakes, whatever its stream last said, so its lane
 * is `idle` (the hub's taskLaneStatus), never `waiting` on the person.
 */
export const idleSeen = <S extends { status?: string }>(seen: S | undefined): S & { status: string } => ({ ...(seen as S), status: "idle" });

/** What its lane says it waits on: its lead's answer first, as nothing else of its goes on without it, then a Monitor
 * or its box, else its wait_ci's, each with its checks' progress, in the hub's words (`stillWaitingReason`: too many
 * to list are counted by kind). */
export function upReason(up: Up): string {
  if (up.asked) return stillWaitingReason({ ci: [], asked: true });
  const named = up.watching?.map((w) => `"${w}"`).join(", ");
  if (up.watching) return `waiting on its Monitor${named ? ` ${named}` : ""}${up.box ? " in its box" : ""}`;
  if (up.box) return "its box is still up";
  return stillWaitingReason({ ci: (up.ci ?? []).map((label) => (up.checks?.[label] ? `${label} (${up.checks[label]})` : label)) });
}

/** Its lane, with what it waits on. */
export const upLane = (lane: AgentLane, up: Up): AgentLane => ({ ...lane, statusReason: upReason(up) });

/** Clears what its thread's row says of its Monitors, once its stop ended them: no lane shows it waiting after. */
export async function quieted(tx: Tx, thread: ThreadRef): Promise<void> {
  await tx`update threads set data = data - 'watchingUntil' - 'watching' where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}`;
}

/** What a stop of it says, once its Monitor and box are stopped (`stopped`) or as it couldn't (`why`). */
export function stopWords(task: Task, up: Up, why?: string): string {
  const ci = up.ci?.length ? ` Its wait_ci waits (${up.ci.join(", ")}) are dropped.` : "";
  const what = up.watching && up.box ? "its Monitor and its box" : up.box ? "its box" : "its Monitor";
  const still = up.box ? "its box on fleetd's computers still ran" : "its agent still waited on a Monitor";
  const named = up.watching?.length ? ` (${up.watching.map((w) => `"${w}"`).join(", ")})` : "";
  return why === undefined
    ? `${task.taskId} had already ended (${task.state}), but ${still}${named}: ${what} ${what.includes(" and ") ? "are" : "is"} stopped now. The task stays ${task.state}.${ci}`
    : `${task.taskId} had already ended (${task.state}), but ${still}${named}, and ${what} could not be stopped (${why}): ${what.includes(" and ") ? "they keep" : "it keeps"} running.${ci}`;
}
