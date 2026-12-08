// The lead's `usage_resume`: the same resume as the MCP tool, on any machine of the workspace (its bot's own when it
// names none), at most once per LEAD_RESUME_EVERY_MS per machine, recorded as the lead's. A hub is one workspace,
// so a machine the hub doesn't know is another workspace's or none at all: both are "no machine" here.
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { leadCalls } from "../lead_calls/index.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { plural } from "./state.ts";
import { usage } from "./wire.ts";

export const OPS = ["usage_resume"] as const;
/** How often a lead may lift one machine's pause. */
export const LEAD_RESUME_EVERY_MS = 10 * 60_000;

export function registerLeadCalls(hub: Hub): void {
  for (const op of OPS) {
    leadCalls(hub).register(op, (caller, call) => {
      if (call.op !== "usage_resume") throw new ToolError("invalid", "The usage area handles only usage_resume.");
      return resume(hub, caller, typeof call.machineId === "string" ? call.machineId : undefined);
    });
  }
}

async function resume(hub: Hub, caller: LeadCaller, machine: string | undefined): Promise<Record<string, unknown>> {
  const m = machine ?? caller.projectRef.machineId;
  if (!store(hub).machineGet(m)) {
    // The machines themselves, not a tool to list them: a lead has none that does.
    const ids = store(hub)
      .machinesList()
      .map((x) => x.machineId);
    throw new ToolError(
      "not_found",
      `No machine ${m} in this workspace.`,
      ids.length === 0 ? "This workspace has no machines yet." : `This workspace's machines: ${ids.join(", ")}; a lead may lift the pause on any of them.`,
    );
  }
  const before = await usage(hub).status(m, { error: "" });
  const outcome = await usage(hub).resumeAsLead(m, caller.by, LEAD_RESUME_EVERY_MS);
  if ("refused" in outcome) {
    const [who, at] = outcome.refused;
    const whose = who === caller.by ? "You" : `The lead ${who}`;
    throw new ToolError(
      "invalid",
      `${whose} resumed ${m} at ${isoMs(at)}; the leads on a machine may once every ${LEAD_RESUME_EVERY_MS / 60_000} minutes between them.`,
      `If the login is still limited, the agents parked again with its reset: wait for it. To go on sooner, ask the human to press Resume at the end of the "Blocked: …" line above the message box in the chat of a bot paused on ${m}; you may again from ${isoMs(at + LEAD_RESUME_EVERY_MS)}.`,
    );
  }
  const open = before.breaker.state === "open";
  const next =
    !open && outcome.resumed === 0
      ? `Nothing was paused on ${m}.`
      : `Resumed ${m}: sent "continue" to ${plural(outcome.resumed, "parked agent")}. If its login is still limited, they park again on their next turn with the real reset.`;
  return { machineId: m, resumed: outcome.resumed, breakerCleared: open, next };
}
