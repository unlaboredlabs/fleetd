// The agents view: every agent of the projects a key may read (`agents_list`).
// Reads the task, lead and train stores and the executor's sessions; owns no table.
import type { AgentRow, ProjectRef, Task, TaskState, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { executors } from "../executor/index.ts";
import { leads } from "../leads/index.ts";
import { threadOf } from "../leads/stored.ts";
import {
  callerReadKey,
  leadLane,
  liveReadStamp,
  lookups,
  minWatchingUntil,
  ordersChangesVersion,
  type PrIndex,
  projectChangesIndexed,
  stillWaitingNow,
  taskLane,
} from "../orders/index.ts";
import { leadsList } from "../orders/sources.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { TaskRecords } from "../tasks/records.ts";
import { ENDED_SCAN, row, sortRows, TASK_SCAN } from "./sort.ts";

export { AGENTS_MAX, sortRows } from "./sort.ts";

type AgentsCacheEntry = {
  builtAt: string;
  expiresAt: string | undefined;
  result: [AgentRow[], boolean];
};
const agentsCache = new WeakMap<Hub, { stamp: string; entries: Map<string, AgentsCacheEntry> }>();
const AGENTS_CACHE_MAX = 16;

const keyOf = (r: ProjectRef) => `${r.machineId}\u0000${r.projectId}`;

/** The projects the key may read, with their titles, optionally one of them. */
export function readableProjects(hub: Hub, caller: Caller, only: ProjectRef | undefined): Map<string, { r: ProjectRef; title: string }> {
  const out = new Map<string, { r: ProjectRef; title: string }>();
  for (const [k, entry] of store(hub).projectTitles(only)) {
    if (!allows(caller, "read", entry.r.machineId)) continue;
    out.set(k, entry);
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
  const nowIso = isoMs(hub.clock.now());
  const stamp = liveReadStamp(hub);
  const cacheKey =
    stamp !== undefined
      ? `${callerReadKey(caller)}\u0001${project ? `${project.machineId}\u0000${project.projectId}` : ""}\u0001${endedSince ?? ""}\u0001${max}`
      : undefined;
  if (stamp !== undefined && cacheKey !== undefined) {
    const cached = agentsCache.get(hub);
    if (cached?.stamp === stamp) {
      const hit = cached.entries.get(cacheKey);
      if (hit && nowIso >= hit.builtAt && (hit.expiresAt === undefined || nowIso < hit.expiresAt)) {
        return hit.result;
      }
    }
  }
  const projects = readableProjects(hub, caller, project);
  let tasks = liveTasks(hub, caller, project);
  if (endedSince !== undefined) tasks.push(...endedTasks(hub, caller, project, endedSince, ENDED_SCAN));
  // A done agent that still waits on a job of its own (its checks, its PR's merge) is listed as at work, however long ago
  // its turn ended.
  const still = stillWaitingNow(hub);
  const listed = new Set(tasks.map((t) => t.taskId));
  for (const { task } of still.values()) if (!listed.has(task.taskId) && taskReadable(caller, task)) tasks.push(task);
  tasks = tasks.filter((t) => projects.has(keyOf(t.projectRef)));

  // Batch-read leads, lead profiles, and all non-live threads (tasks + leads) in one pass.
  const leadsArea = leads(hub);
  const storedLeads = (project ? [leadsArea.records.leadGet(project)].filter((l) => l !== undefined) : leadsArea.records.leadsList()).filter((l) =>
    projects.has(keyOf(l.projectRef)),
  );
  const exec = executors(hub);
  const leadThreadMap = new Map<string, ThreadRef>();
  const threadRefs: ThreadRef[] = [];
  for (const task of tasks) if (task.threadRef && !exec.tracked(task.threadRef)?.summary) threadRefs.push(task.threadRef);
  for (const l of storedLeads) {
    const ref = threadOf(l);
    leadThreadMap.set(keyOf(l.projectRef), ref);
    threadRefs.push(ref);
  }
  const threads = store(hub).threadsGetMany(threadRefs);

  const leadProfiles = new Map<string, string | undefined>();
  if (storedLeads.length > 0) {
    const profileRows = project
      ? hub.db.conn
          .query<{ m: string; p: string; prof: string | null }, [string, string]>(
            "SELECT machine_id AS m, project_id AS p, profile AS prof FROM leads WHERE machine_id = ? AND project_id = ?",
          )
          .all(project.machineId, project.projectId)
      : hub.db.conn.query<{ m: string; p: string; prof: string | null }, []>("SELECT machine_id AS m, project_id AS p, profile AS prof FROM leads").all();
    for (const r of profileRows) leadProfiles.set(`${r.m}\u0000${r.p}`, r.prof ?? undefined);
  }

  const version = ordersChangesVersion(hub);
  const prsByProject = new Map<string, PrIndex>();
  const look = lookups(hub, still, { threads, leadProfiles, leadThreads: leadThreadMap });
  const out: AgentRow[] = [];
  for (const task of tasks) {
    const k = keyOf(task.projectRef);
    let prs = prsByProject.get(k);
    if (!prs) {
      prs = projectChangesIndexed(hub, task.projectRef, version).prIndex;
      prsByProject.set(k, prs);
    }
    out.push(row(taskLane(task, prs, look), task.projectRef, projects.get(k)?.title ?? "", task));
  }
  for (const storedLead of storedLeads) {
    const r = storedLead.projectRef;
    const k = keyOf(r);
    const proj = projects.get(k);
    if (!proj) continue;
    const ref = leadThreadMap.get(k)!;
    const thread = threads.get(`${ref.machineId}\u0000${ref.threadId}`)?.thread ?? null;
    const lead = leadsArea.withState(storedLead, { thread, exists: true });
    out.push(row(leadLane(lead, proj.title, look), r, proj.title, undefined));
  }
  sortRows(out);
  const result: [AgentRow[], boolean] = [out.slice(0, max), out.length > max];
  if (stamp !== undefined && cacheKey !== undefined) {
    let cached = agentsCache.get(hub);
    if (cached?.stamp !== stamp) {
      cached = { stamp, entries: new Map() };
      agentsCache.set(hub, cached);
    }
    if (cached.entries.size >= AGENTS_CACHE_MAX) cached.entries.clear();
    cached.entries.set(cacheKey, {
      builtAt: nowIso,
      expiresAt: minWatchingUntil(hub, nowIso),
      result,
    });
  }
  return result;
}
