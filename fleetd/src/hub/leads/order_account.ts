// An order's account is bound once, when it is approved: a personal order to its starter's account (bound from the
// starter's own message, the only way a personal order opens: workstreams.ts), a shared order to the workspace's
// shared accounts. Inside that order nothing checks what woke the lead: messaging, answering or resuming its agents,
// spawning its writers, the train's reviewers and their retries all run on the bound account (whoseForTask picks it at
// each launch). Stop/cancel/close still end it. Still refused: opening a new order on another person's personal account.
import type { Change, ProjectRef, ThreadRef, Workstream } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { getOn } from "../people/store.ts";
import { TaskRecords } from "../tasks/records.ts";
import { readWorkstream } from "./records.ts";

/** Work inside order `order` of bot `r` may go on: it is this bot's, and a personal one's starter is still here. */
export function requireOrderAccount(hub: Hub, r: ProjectRef, order: string, direct?: Caller): Workstream {
  const w = readWorkstream(hub.db.conn, order);
  if (!w || w.workstreamId !== order || w.projectRef.machineId !== r.machineId || w.projectRef.projectId !== r.projectId) {
    throw new ToolError("not_found", `No workstream ${order} in this bot.`, "Use a workstream id from your digest.");
  }
  if (!w.startedBy) return w;
  if (direct && (!isHuman(direct) || direct.person?.personId !== w.startedBy.personId)) {
    throw new ToolError("forbidden", "Only the starter can give this order's agents work directly.", "Send a separate request in chat for your own order.");
  }
  const starter = getOn(hub.db.conn, w.startedBy.personId);
  if (!starter || starter.removedAt) {
    throw new ToolError("forbidden", "This order's starter is no longer on this workspace, so nothing runs on their account.",
      "Tell an admin it waits; never move it to another account.");
  }
  return w;
}

export function requireTaskThread(hub: Hub, target: ThreadRef, direct?: Caller): void {
  const task = TaskRecords.byThread(hub.db.conn, target)?.task;
  if (!task) return;
  const order = requireOrderAccount(hub, task.projectRef, task.workstreamId, direct);
  if (task.state === "cancelled" || order.state !== "open" || task.threadRef?.threadId !== target.threadId || task.threadRef.machineId !== target.machineId) {
    throw new ToolError("invalid", "This agent's thread is no longer active.");
  }
}

export function currentTaskThread(hub: Hub, target: ThreadRef): boolean {
  try {
    requireTaskThread(hub, target);
    return true;
  } catch (error) {
    if (error instanceof ToolError) return false;
    throw error;
  }
}

/** The train's work on `change` of bot `r` (its reviewers, their retries, a writer's follow-ups) is inside its order
 * and its writer's: checked under the train's lock, on the stored Change, never on the turn that asked. */
export function requireChangeOrders(hub: Hub, r: ProjectRef, change: Change, direct?: Caller): void {
  requireOrderAccount(hub, r, change.workstreamId, direct);
  const writer = change.taskId && TaskRecords.get(hub.db.conn, change.taskId)?.task;
  if (writer && writer.workstreamId !== change.workstreamId) requireOrderAccount(hub, r, writer.workstreamId, direct);
}
