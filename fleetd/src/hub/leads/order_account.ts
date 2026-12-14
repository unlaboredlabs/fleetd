// An order's account is bound once, when it is approved: a personal order to its starter's account (bound from the
// starter's own message, the only way a personal order opens: workstreams.ts), a shared order to the workspace's
// shared accounts. Inside that order nothing checks what woke the lead: messaging, answering or resuming its agents,
// spawning its writers, the train's reviewers and their retries all run on the bound account (whoseForTask picks it at
// each launch). Stop/cancel/close still end it. Still refused: opening a new order on another person's personal account.
import type { Change, ProjectRef, Task, ThreadRef, Workstream } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { administers } from "../people/roles.ts";
import { getOn } from "../people/store.ts";
import { TaskRecords } from "../tasks/records.ts";
import { readWorkstream } from "./records.ts";

export function starterPresent(hub: Hub, personId: string): boolean {
  const starter = getOn(hub.db.conn, personId);
  return !!starter && !starter.removedAt;
}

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
  if (!starterPresent(hub, w.startedBy.personId)) {
    throw new ToolError("forbidden", "This order's starter is no longer on this workspace, so nothing runs on their account.",
      "Tell an admin it waits; never move it to another account.");
  }
  return w;
}

export function requireTaskAccount(hub: Hub, task: Task, direct?: Caller): Workstream {
  const order = requireOrderAccount(hub, task.projectRef, task.workstreamId, direct);
  if (!direct || order.startedBy || !task.threadRef) return order;
  const accounts = new ClaudeAccountStore(hub.db);
  const key = accounts.threadAccountKey(task.threadRef.machineId, task.threadRef.threadId);
  if (key === undefined) return order;
  const payer = key.slice(key.indexOf(":") + 1);
  const person = isHuman(direct) && direct.person && getOn(hub.db.conn, direct.person.personId);
  if (!person || person.removedAt || (payer === "hub" ? !administers(person.role) && !accounts.settings().membersUseHubApi : payer !== person.personId)) {
    throw new ToolError("forbidden", "You can't give work directly to an agent on this account.", "Send a separate request in chat for your own order.");
  }
  return order;
}

export function requireTaskThread(hub: Hub, target: ThreadRef, direct?: Caller): void {
  const task = TaskRecords.byThread(hub.db.conn, target)?.task;
  if (!task) return;
  const order = requireTaskAccount(hub, task, direct);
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
