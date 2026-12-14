// An order's account is bound once, when it is approved: a personal order to its starter's account (bound from the
// starter's own message, the only way a personal order opens: workstreams.ts), a shared order to the workspace's
// shared accounts. Inside that order nothing checks what woke the lead: messaging, answering or resuming its agents,
// spawning its writers, the train's reviewers and their retries all run on the bound account (whoseForTask picks it at
// each launch). Stop/cancel/close still end it. Still refused: opening a new order on another person's personal account.
import type { Change, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { getOn } from "../people/store.ts";
import { TaskRecords } from "../tasks/records.ts";
import { readWorkstream } from "./records.ts";

/** Work inside order `order` of bot `r` may go on: it is this bot's, and a personal one's starter is still here. */
export function requireOrderAccount(hub: Hub, r: ProjectRef, order: string): void {
  const w = readWorkstream(hub.db.conn, order);
  if (!w || w.workstreamId !== order || w.projectRef.machineId !== r.machineId || w.projectRef.projectId !== r.projectId) {
    throw new ToolError("not_found", `No workstream ${order} in this bot.`, "Use a workstream id from your digest.");
  }
  if (!w.startedBy) return;
  const starter = getOn(hub.db.conn, w.startedBy.personId);
  if (!starter || starter.removedAt) {
    throw new ToolError("forbidden", "This order's starter is no longer on this workspace, so nothing runs on their account.",
      "Tell an admin it waits; never move it to another account.");
  }
}

/** The train's work on `change` of bot `r` (its reviewers, their retries, a writer's follow-ups) is inside its order
 * and its writer's: checked under the train's lock, on the stored Change, never on the turn that asked. */
export function requireChangeOrders(hub: Hub, r: ProjectRef, change: Change): void {
  requireOrderAccount(hub, r, change.workstreamId);
  const writer = change.taskId && TaskRecords.get(hub.db.conn, change.taskId)?.task;
  if (writer && writer.workstreamId !== change.workstreamId) requireOrderAccount(hub, r, writer.workstreamId);
}
