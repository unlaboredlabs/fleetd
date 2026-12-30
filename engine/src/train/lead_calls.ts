import { agentChange } from "./agent_change.ts";
// The train's lead calls (the hub's train/calls.ts): what the lead's channel (src/leads/) answers a node's
// `lead_call` with for these ops. Each opens its own transactions, and refuses with the hub's ToolErrors.
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { ReviewDecision } from "fleetd/hub/reviews/plan";
import { reviewPlan } from "./decision.ts";
import type { Service } from "../area.ts";
import { changeEnqueue, type EnqueueCall, type TrainDeps } from "./changes.ts";
import { TRAIN } from "./deps.ts";
import { reviewRead } from "./review_read.ts";
import { leadChoose } from "./council.ts";
import { councilGate, reviewVerdict } from "./reviews.ts";

type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** The ops with the area's deps; `LEAD_CALLS` is the service's own. */
export const leadCalls = (deps: TrainDeps): Record<string, LeadCallHandler> => ({
  // The node checked the call against the contract (LeadCall.json), as the hub's frame decoder does.
  pull_request: (service, team, caller, call) => agentChange(deps, service, team, caller, call),
  change_enqueue: (service, team, caller, call) => changeEnqueue(deps, service, team, caller.projectRef, call as unknown as EnqueueCall, caller),
  review_verdict: (service, team, caller, call) => reviewVerdict(deps, service, team, caller, call),
  review_plan: (service, team, caller, call) => reviewPlan(service, team, caller, call as unknown as ReviewDecision),
  review_read: (service, team, caller, call) => reviewRead(deps, service, team, caller, call),
  review_choose: (service, team, caller, call) => leadChoose(service, team, councilGate(deps, service, team), caller, call),
});

export const LEAD_CALLS = leadCalls(TRAIN);
