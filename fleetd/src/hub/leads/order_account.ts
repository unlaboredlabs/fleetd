// An order's agents keep the starter's accounts and memory, even when the caller can operate the bot.
// Check the source of a new instruction before handing off to the scheduler or writing a pending steer.
import type { ProjectRef, Task } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import type { CallerAgent } from "../lead_calls/types.ts";
import { getOn } from "../people/store.ts";
import { leadOrigin } from "./inputs.ts";
import { readWorkstream } from "./records.ts";

type Source = CallerAgent | { kind: "human"; caller: Caller } | { kind: "agent"; from: Task };

export function requireOrderAccount(hub: Hub, r: ProjectRef, order: string, source: Source): void {
  const w = readWorkstream(hub.db.conn, order);
  if (!w || w.workstreamId !== order || w.projectRef.machineId !== r.machineId || w.projectRef.projectId !== r.projectId) {
    throw new ToolError("not_found", `No workstream ${order} in this bot.`, "Use a workstream id from your digest.");
  }
  // Shared work has no personal allocation. Routine continuations of a personal order are scoped to that order.
  if (!w.startedBy) return;
  const starter = w.startedBy.personId;
  if (source.kind === "lead") {
    const origin = leadOrigin(hub, r);
    if (origin.kind === "order" && origin.workstreamId === order) return;
    if ("person" in origin && origin.person.personId === starter) return;
  } else if (source.kind === "human" && isHuman(source.caller) && source.caller.person?.personId === starter) {
    const person = getOn(hub.db.conn, starter);
    if (person && !person.removedAt) return;
  } else if (source.kind === "agent") {
    const from = readWorkstream(hub.db.conn, source.from.workstreamId);
    if (from?.projectRef.machineId === r.machineId && from.projectRef.projectId === r.projectId && from.startedBy?.personId === starter) return;
  }
  throw new ToolError(
    "forbidden",
    "This order's agents run on the account of the person who started it.",
    "Ask the starter to continue it, or send a separate request in chat for a new order under your own account.",
  );
}
