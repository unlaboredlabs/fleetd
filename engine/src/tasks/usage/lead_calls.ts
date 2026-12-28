// The lead call this area answers (the hub's hub/usage/calls.ts): `usage_resume`, the same resume as the tool, on
// any machine of the lead's own team (the hosted machine too; its bot's own when it names none; another team's is
// not there to find) and at most once per LEAD_RESUME_EVERY_MS per machine between
// every lead there, recorded as the lead's. The hub checks that bound and resumes under its one op lock; here both
// happen in one op on the team's usage row (./usage.ts `resumeAsLead`), so two leads on two instances can't both
// get through. The leads area's dispatcher has decoded the call and found the caller's project.
import { isoMs } from "fleetd/hub/store/time";
import { plural } from "fleetd/hub/usage/state";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import type { Service } from "../../area.ts";
import { machine, machineIds } from "../../link/rows.ts";
import { resumeAsLead } from "./usage.ts";

export type LeadCall = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** How often a lead may lift one machine's pause. */
export const LEAD_RESUME_EVERY_MS = 10 * 60_000;

const usageResume: LeadCall = async (service, team, caller, call) => {
  const m = typeof call.machineId === "string" ? call.machineId : caller.projectRef.machineId;
  const outcome = await service.db.transaction(team, async (tx) => {
    if (!(await machine(tx, m))) {
      const ids = await machineIds(tx);
      const fix = ids.length === 0 ? "This workspace has no machines yet." : `This workspace's machines: ${ids.join(", ")}; a lead may lift the pause on any of them.`;
      throw new ToolError("not_found", `No machine ${m} in this workspace.`, fix);
    }
    return resumeAsLead({ tx, team, clock: service.clock, service }, m, caller.by, LEAD_RESUME_EVERY_MS);
  });
  if ("refused" in outcome) {
    const [who, at] = outcome.refused;
    const whose = who === caller.by ? "You" : `The lead ${who}`;
    throw new ToolError(
      "invalid",
      `${whose} resumed ${m} at ${isoMs(at)}; the leads on a machine may once every ${LEAD_RESUME_EVERY_MS / 60_000} minutes between them.`,
      `If the login is still limited, the agents parked again with its reset: wait for it. To go on sooner, ask the human to press Resume at the end of the "Blocked: …" line above the message box in the chat of a bot paused on ${m}; you may again from ${isoMs(at + LEAD_RESUME_EVERY_MS)}.`,
    );
  }
  const next =
    !outcome.open && outcome.resumed === 0
      ? `Nothing was paused on ${m}.`
      : `Resumed ${m}: sent "continue" to ${plural(outcome.resumed, "parked agent")}. If its login is still limited, they park again on their next turn with the real reset.`;
  return { machineId: m, resumed: outcome.resumed, breakerCleared: outcome.open, next };
};

export const LEAD_CALLS: Readonly<Record<string, LeadCall>> = { usage_resume: usageResume };
