// review_plan answers an outstanding request or rechecks a settled must-fix for this bot.
// No choice accepts a defect or returns a PR to the merge queue directly.
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { groupError, replanError, type ReviewDecision, reviewerError, reviewRequestKind } from "fleetd/hub/reviews/plan";
import { ToolError } from "fleetd/shared/errors";
import { unambiguousChips } from "fleetd/shared/model_chips";
import { redact } from "fleetd/shared/redact";
import type { Service } from "../area.ts";
import { servedModels } from "../projects/models.ts";
import { lock } from "./locks.ts";
import { orderSender } from "../leads/requester.ts";
import { citedRequest } from "../orders/cited.ts";
import { requireReviewOrders } from "./order_account.ts";
import { inherit, remaining, replacements, retire, state } from "./panel.ts";
import { reviewModels } from "./picked.ts";
import { servicePossessive } from "../plugs/words.ts";
import { amendmentOf, chipReviewers, decisionOf, heldReview, openFindings, type Run, runHeld, runOf, saveRun, waiting } from "./plan.ts";
import { note } from "./note.ts";
import * as records from "./records.ts";
import { answered, currentDecision } from "./review_lead.ts";
import { schedulePass } from "./reviews.ts";

const stale = () => new ToolError("invalid", "This review decision is no longer pending on this head.", "Use review_read for the current request.");
const accepted = { next: "The review decision is recorded. The train continues when the assigned reviews are complete." };
const retryRecorded = { next: "The review decision is recorded. This does not confirm a launch. Check review_read for any new failure." };

export async function reviewPlan(service: Service, team: string, caller: LeadCaller, call: ReviewDecision) {
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only the bot's lead can decide its review plan.");
  const served = call.action === "plan" || call.action === "retry" ? await servedModels(service, team, { checked: true }) : undefined;
  return service.db.transaction(team, async (tx) => {
    const found = await records.openFor(tx, call.repo, call.number);
    if (!found || found.projectRef.machineId !== caller.projectRef.machineId || found.projectRef.projectId !== caller.projectRef.projectId) {
      throw new ToolError("forbidden", "Choose a PR in this bot's queue.");
    }
    const id = found.changeId;
    await lock(tx, `gate:${id}`);
    const change = await records.get(tx, id, true);
    const run = await runOf(tx, id);
    if (!change || change.headSha !== call.headSha || !run || run.headSha !== call.headSha || run.patchId !== change.patchId) throw stale();
    const recorded = call.action === "retry" ? retryRecorded : accepted;
    const pending = decisionOf(run);
    if (!pending && run.answered === call.request) return recorded;
    // A plan still pending on a reopened PR takes in the required reviewers of its earlier writer.
    if (await inherit(tx, service.clock.now(), change, run)) {
      await schedulePass(tx, change, service.clock.now(), 0);
      return { next: "This PR keeps its earlier writer's required reviewers, as the person assigned them; no plan is needed. The train continues when they report." };
    }
    // A run held as assigned (./plan.ts `runHeld`): no decision changes it.
    if (runHeld(run)) throw new ToolError("failed", `This PR's review is held: ${heldReview()}.`, `Leave it as assigned; it goes on once ${servicePossessive()} is updated.`);
    const kind = reviewRequestKind(run, call, pending);
    if (!kind || !await currentDecision(tx, change, run, service)) throw stale();
    const { assigned, order } = await requireReviewOrders(tx, caller.projectRef, change, await orderSender(tx, caller));
    const reason = call.reason?.trim();
    const amendment = amendmentOf(run);
    if (call.requestedBy !== undefined && (call.action !== "plan" || run.slots.length)) throw new ToolError("invalid", "Only a first review plan can cite a new request.");
    let next: Run;
    if (call.action === "plan" && kind !== "dispute") {
      if (run.slots.length && !reason) throw new ToolError("invalid", "Explain any change to an assigned plan. Never drop a required reviewer.");
      const why = reviewerError(call.reviewers, await reviewModels(tx, change, served));
      if (why || !call.reviewers) throw new ToolError("invalid", why ?? "Name the assigned reviewers.");
      if (call.requestedBy !== undefined && call.requestedBy !== "writer") {
        const request = await citedRequest(tx, caller, call.requestedBy);
        if (!request.chips?.length) throw new ToolError("invalid", "Cite the person's review request with model chips.");
        amendment.chips = request.chips;
      } else if (!run.slots.length && !call.requestedBy && !unambiguousChips([assigned, order])) {
        throw new ToolError("invalid", "The order's model chips differ from the writer's. Give requestedBy: the review message id, or 'writer' for the original assignment.");
      }
      // A lead replaces reviewers but never a person's required one (fleetd's `replanError`).
      const chips = amendment.chips ?? assigned;
      const reviewers = chipReviewers(chips, call.reviewers);
      const prohibited = replanError(run.slots, reviewers);
      if (prohibited) throw new ToolError("forbidden", prohibited);
      const earlier = await remaining(tx, change, run, amendment.retained);
      const slots = replacements(run, reviewers);
      await retire(tx, change, run.slots.flatMap((s) => s.taskId ? [s.taskId] : []));
      next = { patchId: run.patchId, headSha: run.headSha, previous: run.previous, slots, earlier };
    } else if (call.action === "retry" && kind !== "dispute") {
      const failed = run.slots.filter((s) => s.failure || waiting(s) || !s.taskId);
      const why = reviewerError(failed, await reviewModels(tx, change, served));
      if (why) throw new ToolError("invalid", why);
      if (!failed.length) throw stale();
      // An incomplete report may still contain new defects. The original slot cannot simply be
      // replaced then: all reviewers must see and answer those additional claims too.
      const earlier = await remaining(tx, change, run, amendment.retained);
      const slots = replacements(run);
      const restart = failed.some((s) => s.reportId !== undefined) && earlier.length > run.earlier.length;
      next = restart ? { patchId: run.patchId, headSha: run.headSha, previous: run.previous, slots, earlier }
        : { ...run, slots: run.slots.map((slot, index) => failed.includes(slot) ? slots[index]! : slot) };
      await retire(tx, change, (restart ? run.slots : failed).flatMap((s) => s.taskId ? [s.taskId] : []));
    } else if (kind === "dispute" && call.action === "fix" && !run.settled && run.deliveryFailure && run.writer && !call.groups) {
      const author = await records.currentWriter(tx, change);
      await tx`update train_waits set state = (state::jsonb - 'failure')::text
        where change_id = ${id} and kind = 'review_partial' and head = ${run.headSha} and state::jsonb ->> 'author' = ${author ?? run.writer} and state::jsonb ->> 'patchId' = ${run.patchId}`;
      next = { ...run };
    } else if (call.action === "fix") {
      if (kind === "dispute" ? !run.settled : !(await state(tx, change, run.patchId))?.omissions) throw stale();
      const open = await remaining(tx, change, run);
      if (!open.length) throw stale();
      const why = groupError(call.groups, open);
      if (why) throw new ToolError("invalid", why);
      next = { ...run, ...(call.groups ? { groups: call.groups } : {}) };
      if (!run.settled) next.fixIncomplete = true;
    } else if (kind === "dispute" && call.action === "recheck" && run.settled) {
      if (!reason) throw new ToolError("invalid", "Give the evidence or reason to reassess these findings.");
      const slots = replacements(run);
      await retire(tx, change, run.slots.flatMap((s) => s.taskId ? [s.taskId] : []));
      next = { patchId: run.patchId, headSha: run.headSha, previous: run.headSha, slots, earlier: openFindings(run), reason: redact(reason) };
      if (call.request !== pending?.request) next.recheckId = call.request;
    } else throw stale();
    if (call.action === "fix") delete next.deliveryFailure;
    delete next.pending;
    delete next.waitingForWorkspaceKey;
    next.answered = pending?.request;
    await saveRun(tx, id, { ...amendment, ...next, writer: run.writer ?? change.taskId }, service.clock.now());
    await answered(tx, id);
    await note(tx, service.clock, id, `Lead chose ${call.action}.${reason ? ` ${redact(reason).slice(0, 300)}` : ""}`);
    await schedulePass(tx, change, service.clock.now(), 0);
    return call.action === "fix" && !change.taskId ? { next: "Arrange a fix for all open findings. The train will review the new head." } : recorded;
  });
}
