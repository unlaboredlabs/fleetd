// The lead's `change_enqueue`, and the review calls `review_verdict` and
// `review_read` (serve/wire.rs `CheckCalls`), registered in the lead-call registry.
import { githubPrExample, parsePrUrl } from "../../shared/git_host.ts";
import { ToolError } from "../../shared/errors.ts";
import { unambiguousChips } from "../../shared/model_chips.ts";
import type { Hub } from "../api/hub.ts";
import { leadCalls } from "../lead_calls/index.ts";
import type { LeadCall, LeadCaller } from "../lead_calls/index.ts";
import type { ReviewDecision } from "../reviews/plan.ts";
import { requireChangeOrders, requireOrderAccount } from "../leads/order_account.ts";
import { bindReviewers, orderChips, reviewChips } from "../leads/chips.ts";
import { askedBy } from "../leads/requested_by.ts";
import { TaskRecords } from "../tasks/records.ts";
import { leadReviewChoose } from "../reviews/choose.ts";
import { reviewRead } from "../reviews/read.ts";
import { leadReviewVerdict } from "../reviews/verdicts.ts";
import { trainArea } from "./index.ts";
import { changeNext, holdAsked, holdNext, RELEASE_FIX } from "./notes.ts";
import type { EnqueueCall } from "./service.ts";

export { changeNext } from "./notes.ts";
import { toolError, type TrainError } from "./tools.ts";


const isTrainError = (e: unknown): e is TrainError => typeof e === "object" && e !== null && "code" in e && "message" in e && !(e instanceof Error);

/** `change_enqueue`'s input, as the contracts check it. */
function enqueueCall(call: LeadCall): EnqueueCall {
  const prUrl = call.prUrl;
  if (typeof prUrl !== "string" || !parsePrUrl(prUrl)) throw new ToolError("invalid", `prUrl: expected a PR URL ${githubPrExample}`);
  const out: EnqueueCall = { prUrl };
  if (call.taskId != null) {
    if (typeof call.taskId !== "string" || !/^T[1-9]\d*$/.test(call.taskId)) throw new ToolError("invalid", "taskId: expected T<n>");
    out.taskId = call.taskId;
  }
  if (call.workstreamId != null) {
    if (typeof call.workstreamId !== "string" || !/^W[1-9]\d*$/.test(call.workstreamId)) throw new ToolError("invalid", "workstreamId: expected W<n>");
    out.workstreamId = call.workstreamId;
  }
  if (call.after != null) {
    if (!Array.isArray(call.after) || !call.after.every((u) => typeof u === "string" && parsePrUrl(u))) {
      throw new ToolError("invalid", `after: expected PR URLs ${githubPrExample}`);
    }
    out.after = call.after as string[];
  }
  return out;
}

/** `change_enqueue`: the Change and what the lead does next. With `hold` it puts the PR's `hold` label on or off instead. */
export async function changeEnqueue(hub: Hub, caller: LeadCaller, call: LeadCall): Promise<Record<string, unknown>> {
  try {
    const train = trainArea(hub).train;
    const input = enqueueCall(call);
    const asked = holdAsked(call);
    if (asked && "wrong" in asked) throw new ToolError("invalid", asked.wrong, asked.fix);
    if (asked) {
      if (!asked.hold) askedBy(hub, caller.projectRef, asked.requestedBy!, RELEASE_FIX);
      const change = await train.setHold(caller.projectRef, input.prUrl, asked.hold);
      return { held: asked.hold, ...(change ? { change } : {}), next: holdNext(asked.hold, change, change && train.peopleMerge(change)) };
    }
    // A lead can nominate an order for new reviewers and a writer for follow-ups. The train's own
    // continuation of an already authorized task goes straight to enqueueFrom, not through this call.
    const writer = input.taskId && TaskRecords.get(hub.db.conn, input.taskId)?.task;
    if (writer) requireOrderAccount(hub, caller.projectRef, writer.workstreamId);
    if (input.workstreamId) requireOrderAccount(hub, caller.projectRef, input.workstreamId);
    input.authorizeExisting = change => requireChangeOrders(hub, caller.projectRef, change);
    const change = await train.enqueue(caller.projectRef, input);
    return { change, next: changeNext(change, train.peopleMerge(change)) };
  } catch (error) {
    if (isTrainError(error)) throw toolError(error);
    throw error;
  }
}

/** Registers the train's and the reviews' lead calls. */
export function registerLeadCalls(hub: Hub): void {
  const calls = leadCalls(hub);
  calls.register("change_enqueue", (caller, call) => changeEnqueue(hub, caller, call));
  calls.register("review_verdict", (caller, call) =>
    leadReviewVerdict(hub, { projectRef: caller.projectRef, by: caller.by, threadId: caller.threadId, via: caller.via,
      ...(caller.agent.kind === "task" ? { task: caller.agent.taskId } : {}) }, call),
  );
  calls.register("review_read", (caller, call) => reviewRead(hub, caller, call));
  calls.register("review_plan", (caller, call) => {
    if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only the bot's lead can answer a review request.");
    const decision = call as unknown as ReviewDecision;
    return trainArea(hub).reviews.decide(caller.projectRef, decision, (change, run) => {
      requireChangeOrders(hub, caller.projectRef, change);
      const first = decision.action === "plan" && !run.slots.length;
      if (decision.requestedBy && !first) throw new ToolError("invalid", "Only the first review plan can name requestedBy.");
      if (!decision.reviewers) return;
      const chips = run.chips ?? reviewChips(hub, change);
      if (first && decision.requestedBy && decision.requestedBy !== "writer") {
        const request = askedBy(hub, change.projectRef, decision.requestedBy).message;
        if (!request.chips?.length) throw new ToolError("invalid", "Cite the message with the review chips or use requestedBy: writer.");
        run.chips = request.chips;
      } else if (first && !decision.requestedBy && !unambiguousChips([chips, orderChips(hub, change.workstreamId)])) {
        throw new ToolError("invalid", "The order's model chips changed. Give requestedBy: the review message id, or 'writer' for the original assignment.");
      }
      decision.reviewers = bindReviewers(run.chips ?? chips, decision.reviewers);
    });
  });
  calls.register("review_choose", (caller, call) => leadReviewChoose(hub, caller, call));
}
