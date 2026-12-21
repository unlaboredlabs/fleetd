// Display and notification routing only, never authority (leads/inputs.ts).
// Which order a chat message is about and which person it is for, set by the hub from what the lead already does,
// never from a judgement of the lead per message (artifact threads-design). A lead turn that touched exactly one
// order is about it: a call it made for that order (`touched`), or a wake all about it. Its messages are for the
// order's starter, else the person whose message the turn answered. A request (a card) is about its order.
import type { HumanRequest, PersonRef, ProjectRef, WorkstreamId } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { readWorkstream } from "../leads/records.ts";
import { getOn } from "../people/store.ts";
import { type RunWindow, runHuman, runWindow } from "../leads/requested.ts";
import { nowMs } from "../store/time.ts";

/** The lead calls that act on one order: what the turn did for it. Reading (brief_read, task_list) touches nothing. */
export const TOUCHING_OPS: readonly string[] = ["brief_create", "close", "task_spawn", "task_message", "task_cancel", "request_secret", "gated_run", "gated_task_run"];

/** How long a touch is kept: far longer than any turn. */
const TOUCH_KEPT_MS = 24 * 60 * 60_000;

type Touch = { workstreamId: WorkstreamId; atMs: number };

const keyOf = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/**
 * The orders each project's lead acted on, as its calls came: kept in memory, so a hub restart mid-turn forgets the
 * turn's touches and its messages fall back to the person the turn answered.
 */
const touchesState = (hub: Hub) =>
  hub.area("chat_about_touches_state", () => ({ map: new Map<string, Touch[]>(), version: 0 }));

/** Monotonic version incremented whenever `touched()` records a lead action in memory. */
export const touchesVersion = (hub: Hub): number => touchesState(hub).version;

/** The orders `r`'s lead acted on in memory, for batched `requests_list` attribution. */
export const touchesOf = (hub: Hub, r: ProjectRef): readonly Touch[] => touchesState(hub).map.get(keyOf(r)) ?? [];

/** The lead of `r` acted on `workstreamId` (one of TOUCHING_OPS). */
export function touched(hub: Hub, r: ProjectRef, workstreamId: WorkstreamId, atMs = nowMs(hub.clock)): void {
  const state = touchesState(hub);
  const key = keyOf(r);
  const kept = (state.map.get(key) ?? []).filter((t) => atMs - t.atMs < TOUCH_KEPT_MS);
  kept.push({ workstreamId, atMs });
  state.map.set(key, kept);
  state.version += 1;
}

/** The order a lead call names: its result's or its own `workstreamId`, an `order:` sink's, or its task's. */
export function callOrder(hub: Hub, call: Record<string, unknown>, result: Record<string, unknown> | undefined): WorkstreamId | undefined {
  const named = [result?.workstreamId, call.workstreamId].find((w): w is string => typeof w === "string" && /^W[1-9][0-9]*$/.test(w));
  if (named) return named;
  const sink = typeof call.sink === "string" ? /^order:(W[1-9][0-9]*)\b/.exec(call.sink)?.[1] : undefined;
  if (sink) return sink;
  return typeof call.taskId === "string" ? taskOrder(hub, call.taskId) : undefined;
}

/** The order task `taskId` (`T<n>`) works for. */
export function taskOrder(hub: Hub, taskId: string): WorkstreamId | undefined {
  const n = Number(taskId.slice(1));
  if (!/^T[1-9][0-9]*$/.test(taskId)) return undefined;
  return hub.db.all<{ w: string }>("SELECT workstream_id AS w FROM tasks WHERE n = ?1", [n])[0]?.w;
}

/** The order of the task running in session `threadId` on `machineId`. */
export function threadOrder(hub: Hub, machineId: string, threadId: string): WorkstreamId | undefined {
  return hub.db.all<{ w: string }>("SELECT workstream_id AS w FROM tasks WHERE machine_id = ?1 AND thread_id = ?2 ORDER BY n DESC LIMIT 1", [
    machineId,
    threadId,
  ])[0]?.w;
}

/** The order a request (a secret or approval card) is about: its own, else (a task's tool prompt) its task's. */
export function requestOrder(hub: Hub, request: HumanRequest): WorkstreamId | undefined {
  if (request.workstreamId !== undefined) return request.workstreamId;
  const thread = request.permission?.threadId;
  return thread === undefined ? undefined : threadOrder(hub, request.projectRef.machineId, thread);
}

/**
 * Who started the order: its `startedBy`, while they're on the workspace. Undefined for one no person started (an
 * automation's, the train's) or whose starter was removed: its work goes on as if no person started it.
 */
export function orderFor(hub: Hub, workstreamId: WorkstreamId): PersonRef | undefined {
  const starter = readWorkstream(hub.db.conn, workstreamId)?.startedBy;
  return starter !== undefined && getOn(hub.db.conn, starter.personId)?.removedAt !== undefined ? undefined : starter;
}

/** The lead's thread of `r` and the machine it currently runs on. */
function leadThread(hub: Hub, r: ProjectRef): { machineId: string; threadId: string } | undefined {
  const row = hub.db.all<{ thread_id: string; run_machine: string }>(
    "SELECT thread_id, coalesce(thread_machine, machine_id) AS run_machine FROM leads WHERE machine_id = ?1 AND project_id = ?2",
    [r.machineId, r.projectId],
  )[0];
  return row ? { machineId: row.run_machine, threadId: row.thread_id } : undefined;
}

function runEnd(hub: Hub, thread: { machineId: string; threadId: string }, atMs: number): number {
  const end = hub.db.all<{ created_ms: number }>(
    `SELECT created_ms FROM events
     WHERE type IN ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
       AND machine_id = ?1 AND created_ms > ?2 AND json_extract(data, '$.threadId') = ?3
     ORDER BY seq LIMIT 1`,
    [thread.machineId, atMs, thread.threadId],
  )[0];
  return end?.created_ms ?? Math.max(nowMs(hub.clock), atMs);
}

/** The orders the lead's run holding `atMs` touched: its calls' orders, and each wake of it all about one order. */
export function turnOrders(
  hub: Hub,
  r: ProjectRef,
  atMs: number,
  knownThread?: { machineId: string; threadId: string } | null,
  window?: RunWindow,
): WorkstreamId[] {
  const thread = knownThread === undefined ? leadThread(hub, r) : (knownThread ?? undefined);
  if (thread === undefined) return [];
  const { since: fromMs } = window ?? runWindow(hub.db, r, thread.threadId, atMs);
  const calls = touchesState(hub).map.get(keyOf(r)) ?? [];
  if (!calls.some((touch) => touch.atMs > fromMs)) {
    const wake = hub.db.all(
      `SELECT 1 FROM events INDEXED BY events_lead_woken_order
       WHERE type = 'lead.woken' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2
         AND created_ms > ?3 AND json_array_length(data, '$.data.workstreamIds') = 1 LIMIT 1`,
      [r.machineId, r.projectId, fromMs],
    );
    if (wake.length === 0) return [];
  }
  const toMs = runEnd(hub, thread, atMs);
  const out = new Set<WorkstreamId>();
  for (const t of calls) if (t.atMs > fromMs && t.atMs <= toMs) out.add(t.workstreamId);
  const wakes = hub.db.all<{ id: unknown }>(
    `SELECT json_extract(data, '$.data.workstreamIds[0]') AS id FROM events INDEXED BY events_lead_woken_order
     WHERE type = 'lead.woken' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2
       AND created_ms > ?3 AND created_ms <= ?4 AND json_array_length(data, '$.data.workstreamIds') = 1`,
    [r.machineId, r.projectId, fromMs, toMs],
  );
  for (const wake of wakes) if (typeof wake.id === "string") out.add(wake.id);
  if (out.size === 0) return [];
  const nums: number[] = [];
  for (const id of out) if (/^W\d+$/.test(id)) nums.push(Number(id.slice(1)));
  if (nums.length === 0) return [];
  const local = new Set(
    hub.db
      .all<{ id: string }>(
        `SELECT json_extract(data, '$.workstreamId') AS id FROM workstreams
         WHERE n IN (SELECT value FROM json_each(?1)) AND machine_id = ?2 AND project_id = ?3`,
        [JSON.stringify(nums), r.machineId, r.projectId],
      )
      .map((row) => row.id),
  );
  return [...out].filter((id) => local.has(id));
}

/** The one order the lead's run holding `atMs` touched; none or several: undefined. */
export function turnOrder(
  hub: Hub,
  r: ProjectRef,
  atMs: number,
  knownThread?: { machineId: string; threadId: string } | null,
  window?: RunWindow,
): WorkstreamId | undefined {
  const orders = turnOrders(hub, r, atMs, knownThread, window);
  return orders.length === 1 ? orders[0] : undefined;
}

/**
 * What a lead message said at `atMs` is about and whom it is for: the one order its turn touched, and that order's
 * starter, else the person whose message the turn answered.
 */
export function aboutFor(hub: Hub, r: ProjectRef, atMs: number): { workstreamId?: WorkstreamId; for?: PersonRef } {
  const thread = leadThread(hub, r);
  if (thread === undefined) return {};
  const window = runWindow(hub.db, r, thread.threadId, atMs);
  const workstreamId = turnOrder(hub, r, atMs, thread, window);
  const starter = workstreamId === undefined ? undefined : orderFor(hub, workstreamId);
  const person = starter ?? runHuman(hub.db, r, thread.threadId, atMs, window)?.person;
  return { ...(workstreamId !== undefined ? { workstreamId } : {}), ...(person !== undefined ? { for: person } : {}) };
}
