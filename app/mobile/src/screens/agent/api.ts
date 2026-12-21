// The workspace calls behind an agent's page on the phone, as the desktop makes them: its row (agents_list), its record
// once it ended (task_get), its steps a page at a time (agent_work), its screens (browser_sessions), and Stop
// (task_stop) and Steer (steer_send), with the phone's paired key, which the workspace takes as the person's.
import type { AgentRow, BrowserSession, HubError, ProjectRef, Task, ThreadRef, WorkStep } from "../../desktop";
import type { Hub, Result } from "../manage/api";
import { endedLine } from "./model";

/** Steps a page reads; earlier ones a page at a time. */
export const STEP_PAGE = 40;

const ref = (p: ProjectRef): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });

export interface AgentBundle {
  readonly row: AgentRow | undefined;
  readonly task: Task | undefined;
  readonly screens: BrowserSession[];
  readonly steps: { readonly list: WorkStep[]; readonly before?: string | undefined };
  readonly stepsError?: HubError | undefined;
}

/** Ended agents' records and initial step pages are immutable; keep them across focus returns and reopens. */
const endedCache = new WeakMap<Hub, Map<string, AgentBundle>>();
const bundleKey = (p: ProjectRef, laneId: string, taskIdHint?: string): string => `${p.machineId}/${p.projectId}:${laneId}:${taskIdHint ?? ""}`;

export const peekEndedAgent = (hub: Hub, p: ProjectRef, laneId: string, taskIdHint?: string): AgentBundle | undefined =>
  endedCache.get(hub)?.get(bundleKey(p, laneId, taskIdHint));

export const invalidateAgentCache = (hub: Hub, p: ProjectRef, laneId: string, taskIdHint?: string): void => {
  endedCache.get(hub)?.delete(bundleKey(p, laneId, taskIdHint));
};

export const readRow = async (hub: Hub, p: ProjectRef, laneId: string): Promise<Result<AgentRow | undefined>> => {
  const r = await hub.call("agents_list", { projectRef: ref(p) });
  return r.ok ? { ok: true, value: r.output.agents.find((a) => a.laneId === laneId) } : r;
};

export const readTask = async (hub: Hub, taskId: string): Promise<Result<Task>> => {
  const r = await hub.call("task_get", { taskId });
  return r.ok ? { ok: true, value: r.output.task } : r;
};

/** A page of its steps, oldest first, and the cursor for the page before it. */
export const readSteps = async (hub: Hub, thread: ThreadRef, before?: string): Promise<Result<{ steps: WorkStep[]; before?: string | undefined }>> => {
  const r = await hub.call("agent_work", { machineId: thread.machineId, threadId: thread.threadId, limit: STEP_PAGE, ...(before === undefined ? {} : { before }) });
  return r.ok ? { ok: true, value: { steps: r.output.steps, before: r.output.before } } : r;
};

/** Its screens, newest first. */
export const readScreens = async (hub: Hub, p: ProjectRef, taskId: string): Promise<Result<BrowserSession[]>> => {
  const r = await hub.call("browser_sessions", { projectRef: ref(p) });
  return r.ok ? { ok: true, value: r.output.sessions.filter((s) => s.taskId === taskId) } : r;
};

/**
 * Reads an agent's row, task, screens and newest steps in at most 2 RTT waves (1 when cached for an ended agent):
 * when `taskIdHint` is known, agents_list, task_get and browser_sessions fire in parallel on wave 1, and agent_work
 * fires immediately once task_get (or agents_list) provides threadRef.
 */
export const readAgentBundle = async (
  hub: Hub,
  p: ProjectRef,
  laneId: string,
  taskIdHint?: string,
  force = false,
): Promise<Result<AgentBundle>> => {
  if (!force) {
    const cached = peekEndedAgent(hub, p, laneId, taskIdHint);
    if (cached !== undefined) return { ok: true, value: cached };
  }
  let rowRes: Result<AgentRow | undefined>;
  let taskRes: Result<Task> | undefined;
  let screensRes: Result<BrowserSession[]> | undefined;
  let stepsPromise: Promise<Result<{ steps: WorkStep[]; before?: string | undefined }>> | undefined;

  if (taskIdHint !== undefined) {
    const rowP = readRow(hub, p, laneId);
    const screensP = readScreens(hub, p, taskIdHint);
    const taskP = readTask(hub, taskIdHint).then((tr) => {
      if (tr.ok && tr.value.threadRef !== undefined && stepsPromise === undefined) {
        stepsPromise = readSteps(hub, tr.value.threadRef);
      }
      return tr;
    });
    [rowRes, taskRes, screensRes] = await Promise.all([rowP, taskP, screensP]);
    if (!rowRes.ok) return rowRes;
    const actualTaskId = rowRes.value?.taskId ?? taskIdHint;
    if (actualTaskId !== taskIdHint) {
      [taskRes, screensRes] = await Promise.all([readTask(hub, actualTaskId), readScreens(hub, p, actualTaskId)]);
      stepsPromise = undefined;
    }
  } else {
    rowRes = await readRow(hub, p, laneId);
    if (!rowRes.ok) return rowRes;
    const id = rowRes.value?.taskId;
    if (id !== undefined) {
      const screensP = readScreens(hub, p, id);
      const taskP = readTask(hub, id).then((tr) => {
        if (tr.ok && tr.value.threadRef !== undefined) stepsPromise = readSteps(hub, tr.value.threadRef);
        return tr;
      });
      [taskRes, screensRes] = await Promise.all([taskP, screensP]);
    }
  }

  const task = taskRes?.ok === true ? taskRes.value : undefined;
  const screens = screensRes?.ok === true ? screensRes.value : [];
  const thread = task?.threadRef ?? rowRes.value?.threadRef;
  let steps: { readonly list: WorkStep[]; readonly before?: string | undefined } = { list: [] };
  let stepsError: HubError | undefined;
  if (thread !== undefined) {
    const w = await (stepsPromise ?? readSteps(hub, thread));
    if (w.ok) steps = { list: w.value.steps, before: w.value.before };
    else stepsError = w.error;
  }

  const bundle: AgentBundle = { row: rowRes.value, task, screens, steps, ...(stepsError === undefined ? {} : { stepsError }) };
  if (stepsError === undefined && task !== undefined && endedLine(task) !== undefined && !screens.some((s) => s.state === "live")) {
    let map = endedCache.get(hub);
    if (map === undefined) {
      map = new Map();
      endedCache.set(hub, map);
    }
    map.set(bundleKey(p, laneId, taskIdHint), bundle);
  }
  return { ok: true, value: bundle };
};

export const stopAgent = async (hub: Hub, taskId: string): Promise<Result<Task>> => {
  const r = await hub.call("task_stop", { taskId });
  return r.ok ? { ok: true, value: r.output.task } : r;
};

/** A steer it reads at its next step. */
export const steerAgent = async (hub: Hub, taskId: string, text: string, clientRequestId: string): Promise<Result<true>> => {
  const r = await hub.call("steer_send", { target: { taskId }, text, mode: "queue", clientRequestId });
  return r.ok ? { ok: true, value: true } : r;
};
