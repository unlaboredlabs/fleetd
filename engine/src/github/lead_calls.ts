// `github_token_renew` (as the hub's hub/github_app/sessions.ts has it): the node's call for an agent's `git` or `gh`
// that found its order's `GH_TOKEN` a placeholder GitHub refuses (`fleetd github-token renew`, run by the node's
// wrappers, node/order_token.ts). The order's token on the task's machine is handed again now (./sessions.ts
// `renewNow`), so the agent's push goes out at once rather than after the next sweep. Only a task's session asks, and
// only for its own order on its own machine. The leads area answers the machine link's `lead_call` by op and hands this
// its call, decoded.
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import type { Service } from "../area.ts";
import { taskRow } from "../tasks/calls/ask.ts";
import { DEPS } from "./deps.ts";
import { type Deps } from "./app.ts";
import { renewNow } from "./sessions.ts";

export async function renewCall(service: Service, team: string, caller: LeadCaller, _call: Record<string, unknown>, deps: Deps = DEPS): Promise<Record<string, unknown>> {
  const agent = caller.agent;
  if (agent.kind !== "task") {
    throw new ToolError("forbidden", "github_token_renew is a task's agent's call: only a task's session holds its order's GitHub token.", "Push from a task's session, or from your own shell.");
  }
  const task = await service.db.transaction(team, (tx) => taskRow(tx, agent.taskId));
  const machine = task?.threadRef?.machineId ?? caller.projectRef.machineId;
  if (!task) throw new ToolError("not_found", `No running task ${agent.taskId}.`, "Push from a task's session.");
  return await renewNow(deps, service, team, task.workstreamId, machine);
}

export const LEAD_CALLS = { github_token_renew: (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => renewCall(service, team, caller, call) } as const;
