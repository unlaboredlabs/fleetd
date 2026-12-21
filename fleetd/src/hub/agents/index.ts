// The agents view: every agent of the projects a key may read (`agents_list`).
// Reads the task, lead and train stores and the executor's sessions; owns no table.
import type { AgentRow, Change, ProjectRef, Task, TaskState } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { leadLane, lookups, prRef, projectChanges, stillWaitingNow, taskLane } from "../orders/index.ts";
import { leadGet, leadsList } from "../orders/sources.ts";
import { store } from "../store/hub_store.ts";
import { TaskRecords } from "../tasks/records.ts";
import { ENDED_SCAN, row, sortRows, TASK_SCAN } from "./sort.ts";

export { AGENTS_MAX, sortRows } from "./sort.ts";

const keyOf = (r: ProjectRef) => `${r.machineId}\u0000${r.projectId}`;

/** The projects the key may read, with their titles, optionally one of them. */
export function readableProjects(hub: Hub, caller: Caller, only: ProjectRef | undefined): Map<string, { r: ProjectRef; title: string }> {
  const out = new Map<string, { r: ProjectRef; title: string }>();
  const projects = store(hub);
  for (const p of only ? [projects.projectGet(only)] : projects.projectsList()) {
    if (!p || !allows(caller, "read", p.machineId)) continue;
    const r = { machineId: p.machineId, projectId: p.projectId };
    out.set(keyOf(r), { r, title: p.title });
  }
  return out;
}

const tasksIn = (hub: Hub, project: ProjectRef | undefined, state: TaskState, limit: number, endedSince?: string) =>
  TaskRecords.list(hub.db.conn, { ...(project ? { projectRef: project } : {}), state, ...(endedSince !== undefined ? { endedSince } : {}), limit });

/** Whether the key may read `task`: a grant on its machine. */
const taskReadable = (caller: Caller, task: Task) => allows(caller, "read", task.projectRef.machineId);

/** Every queued, running or idle task the key may read. */
export function liveTasks(hub: Hub, caller: Caller, project: ProjectRef | undefined): Task[] {
  return (["running", "queued", "idle"] as const).flatMap((s) => tasksIn(hub, project, s, TASK_SCAN)).filter((t) => taskReadable(caller, t));
}

/** Tasks that ended at or after `since`, newest first per end state, that the key may read. */
export function endedTasks(hub: Hub, caller: Caller, project: ProjectRef | undefined, since: string, scan: number): Task[] {
  return (["done", "failed", "cancelled"] as const)
    .flatMap((s) => tasksIn(hub, project, s, scan, since))
    .filter((t) => t.endedAt !== undefined && t.endedAt >= since && taskReadable(caller, t));
}

/** The readable projects that have a lead. */
export const leadProjects = (hub: Hub, readable: Map<string, { r: ProjectRef }>) =>
  leadsList(hub)
    .map((l) => l.projectRef)
    .filter((r) => readable.has(keyOf(r)));

/** Every agent in scope as a row, sorted, and whether the list was cut to `max`. */
export function rows(hub: Hub, caller: Caller, project: ProjectRef | undefined, endedSince: string | undefined, max: number): [AgentRow[], boolean] {
  const projects = readableProjects(hub, caller, project);
  let tasks = liveTasks(hub, caller, project);
  if (endedSince !== undefined) tasks.push(...endedTasks(hub, caller, project, endedSince, ENDED_SCAN));
  // A done agent that still waits on a job of its own (its checks, its PR's merge) is listed as at work, however long ago
  // its turn ended.
  const still = stillWaitingNow(hub);
  const listed = new Set(tasks.map((t) => t.taskId));
  for (const { task } of still.values()) if (!listed.has(task.taskId) && taskReadable(caller, task)) tasks.push(task);
  tasks = tasks.filter((t) => projects.has(keyOf(t.projectRef)));
  const prsByProject = new Map<string, [Change, ReturnType<typeof prRef>][]>();
  const look = lookups(hub, still);
  const out: AgentRow[] = [];
  for (const task of tasks) {
    const k = keyOf(task.projectRef);
    let prs = prsByProject.get(k);
    if (!prs) {
      prs = projectChanges(hub, task.projectRef).map((c): [Change, ReturnType<typeof prRef>] => [c, prRef(c)]);
      prsByProject.set(k, prs);
    }
    out.push(row(taskLane(task, prs, look), task.projectRef, projects.get(k)?.title ?? "", task));
  }
  for (const lead of project ? [leadGet(hub, project)] : leadsList(hub)) {
    if (!lead) continue;
    const r = lead.projectRef;
    const project = projects.get(keyOf(r));
    if (!project) continue;
    out.push(row(leadLane(lead, project.title, look), r, project.title, undefined));
  }
  sortRows(out);
  return [out.slice(0, max), out.length > max];
}
