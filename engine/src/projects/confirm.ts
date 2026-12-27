// A project's `confirm_step` (the hub's hub/project_lead/confirm.ts): its lead calls it right before the final
// Confirm or Submit click on a site that doesn't pay or order. The node always asks before the call runs, so the step
// is a tool prompt (`mcp__fleetd__confirm_step`) that chat's prompt relay decides by the project's approval mode like a
// send: the hub's own permissions.ts with its project-lead rules (confirm_rules.ts `refused` denies a payment, an
// order or a trade in every mode; `preview` is its card). That is src/chat/prompts.ts, nothing of this file's. Once let
// through, the call runs, and this answer only says "click it now".
//
// Nothing is kept: the call reads whether the project is here and not archived, in one short transaction.
import { decodeCall } from "fleetd/hub/project_lead/confirm_rules";
import type { LeadCall, LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { projectExists, type Service, type Tx } from "../area.ts";
import { kept } from "./store.ts";

/**
 * The hub's project_lead/bridge.ts `mayUse`: an archived project's lead, or one of a project the team doesn't have,
 * works with no project. Copied: the package's needs the hub's database.
 */
async function mayUse(tx: Tx, caller: LeadCaller): Promise<void> {
  const r = caller.projectRef;
  if ((await projectExists(tx, r)) && (await kept(tx, r))?.archivedAt === undefined) return;
  throw new ToolError("forbidden", "This bot is archived, or the workspace doesn't have it: its lead works with no other bot.", "Bring it back from the app first.");
}

/**
 * The call ran: it was let through (by the checker, the person or YOLO), so the project clicks. The hub's confirm.ts
 * `answer`, its checks in its order and its words; copied, as the package's takes the hub.
 */
export async function confirmStep(service: Service, team: string, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  await service.db.transaction(team, (tx) => mayUse(tx, caller));
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only a bot confirms a step on a site.");
  if (call.op !== "confirm_step") throw new ToolError("invalid", `${call.op} is not a confirm step call.`);
  const step = decodeCall(call);
  if (!step) throw new ToolError("invalid", "This confirm_step can't be read. Give site, button and does.");
  return {
    next: `Let through: click "${step.button}" now, once, on ${step.site}. Then say in the chat what the page answered.`,
    button: step.button,
  };
}

/** The lead call this file answers, for the leads area's dispatch (src/leads/calls.ts `OPS`). */
export const CONFIRM_CALLS = { confirm_step: confirmStep };
