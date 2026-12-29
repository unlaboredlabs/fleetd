// The hub's review assignment and run, on Postgres. Each writer owns one assignment; a Change
// copies it once. Two PRs from one writer never share a decision, a retry, or a verdict.
import { randomUUID } from "node:crypto";
import type { Change, ModelChip, Task, ThreadRef } from "fleetd/contracts";
import { chipMismatch } from "fleetd/shared/model_chips";
import { speedHere, speedOf } from "fleetd/shared/ai_models";
import { ToolError } from "fleetd/shared/errors";
import type { StoredFinding } from "fleetd/hub/reviews/council_view";
import { reviewerError, roster, type Reviewer, type Run as HubRun, type Slot as HubSlot } from "fleetd/hub/reviews/plan";
import { CAP_EXACT_REVIEW } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { computerSessions } from "../plugs.ts";
import { servicePossessive } from "../plugs/words.ts";
import { lacking } from "../machines/node_requires.ts";
import { thread } from "../tasks/executor/store.ts";
import { machineLink } from "../link/rows.ts";
import { StartError } from "fleetd/hub/tasks/launch";
import { Waits } from "../tasks/tasks.ts";
import type { Tx } from "../area.ts";
import { profiles } from "../projects/profiles.ts";
import type { ServedModels } from "../projects/models.ts";
import { reviewModels } from "./picked.ts";
import { lockNow } from "./locks.ts";
import * as records from "./records.ts";

export { openFindings, type Pending, roster } from "fleetd/hub/reviews/plan";
export type Slot = HubSlot;
export type Run = Omit<HubRun, "slots"> & { slots: Slot[]; writer?: string; fixIncomplete?: true; waitingForWorkspaceKey?: string; deliveryFailure?: HubRun["pending"]; generation?: string; amended?: true; retained?: StoredFinding[] };

export const decisionOf = (run: Run) => run.pending ?? (!run.settled ? run.deliveryFailure : undefined);

export const amendmentOf = (run?: Run) => ({
  ...(run?.chips ? { chips: run.chips } : {}),
  ...(run?.amended === true ? { amended: true as const, retained: [...(run.retained ?? [])] } : {}),
});

/** Whether an amended run is held as it is (`heldReview`): it lost the required reviewers it was amended with. */
export const runHeld = (run?: Run): boolean => run?.amended === true && !run.slots.some((slot) => slot.mandate === "exact");

/** Whether the review gate started `taskId` (the hub's `isReviewer`): any reviewer, superseded or resolved ones too. */
export async function isReviewer(tx: Tx, taskId: string): Promise<boolean> {
  return (await tx`select 1 from review_tasks where task_id = ${taskId} limit 1`).length > 0;
}

export function currentChange(change: Change | undefined, run: Run): boolean {
  return !!change && !records.TERMINAL_STATES.includes(change.state) && run.headSha === change.headSha &&
    run.patchId === change.patchId && (!run.writer || run.writer === change.taskId);
}

export async function currentReviewer(tx: Tx, taskId: string, now: number): Promise<boolean> {
  const [owner] = await tx<{ change_id: string }[]>`select change_id from review_tasks where task_id = ${taskId}`;
  if (!owner) return true;
  await lockNow(tx, `gate:${owner.change_id}`, now);
  const change = await records.get(tx, owner.change_id);
  const run = await runOf(tx, owner.change_id);
  if (!change || !run || run.settled || !currentChange(change, run)) return false;
  const slot = run.slots.find((slot) => slot.taskId === taskId);
  if (!slot || slot.reportId || slot.failure) return false;
  return (await tx`select 1 from review_tasks where task_id = ${taskId} and change_id = ${change.changeId} and role in ('reviewer','panel')
    and head_sha = ${run.headSha} and patch_id = ${run.patchId} and model = ${slot.model} and lane is distinct from 'check'`).length > 0;
}

export async function resumeRefused(tx: Tx, taskId: string, now: number): Promise<void> {
  const [owner] = await tx<{ change_id: string }[]>`select change_id from review_tasks where task_id = ${taskId}`;
  if (!owner) return;
  const run = await runOf(tx, owner.change_id);
  const slot = run?.slots.find((slot) => slot.taskId === taskId);
  if (!run || !slot || slot.reportId) return;
  slot.failure = "Could not resume the assigned review after its usage reset: the continuation was not queued.";
  await saveRun(tx, owner.change_id, run, now);
}

/** Whether reviewers carry a `mandate`: a person's requirement, which a lead's replan keeps (fleetd's `replanError`). */
export const mandated = (reviewers: readonly object[] | undefined): boolean => reviewers?.some((r) => Object.hasOwn(r, "mandate")) === true;

/** What a Change held for its required reviewers says, and a refused call. */
export const heldReview = () =>
  `its reviewers include required ones, which an instance of ${servicePossessive()} still updating can't enforce; it waits, as assigned, until every instance does`;

export function chipReviewers(chips: ModelChip[], reviewers: Reviewer[]): Reviewer[] {
  if (!chips.length) return reviewers;
  return reviewers.map((reviewer) => {
    const why = chipMismatch(chips, reviewer);
    if (why) throw new ToolError("invalid", `Reviewer not assigned: ${why}`);
    return { ...reviewer, mandate: "exact" };
  });
}

export async function saveWriterPlan(tx: Tx, writer: string | Task, reviewers: Reviewer[]): Promise<void> {
  const slots = roster(reviewers);
  const author = typeof writer === "string" ? writer : writer.taskId;
  await tx`update tasks set reviewers = ${JSON.stringify(slots)} where n = ${Number(author.slice(1))} and data ->> 'kind' = 'write'`;
}

export async function writerPlan(tx: Tx, c: Change): Promise<Slot[]> {
  if (!c.taskId) return [];
  const [row] = await tx<{ reviewers: string | null }[]>`select reviewers from tasks where n = ${Number(c.taskId.slice(1))}
    and machine_id = ${c.projectRef.machineId} and project_id = ${c.projectRef.projectId} and workstream_id = ${c.workstreamId} and data ->> 'kind' = 'write'`;
  return row?.reviewers ? JSON.parse(row.reviewers) : [];
}

/**
 * A reviewer's task paused on a sign-in or usage limit (the hub's `Slot.waiting`): still the assigned reviewer, which
 * starts, goes on and reports as one, unless the lead replaces it meanwhile. `failure` is for one that can no longer
 * report. The release before saved this wait as that `failure`, in these words, which this release reads as the wait.
 */
export const WAITING = "Review waiting on a sign-in or usage limit.";
export const waiting = (slot: Slot): boolean => (slot as { waiting?: string }).waiting !== undefined;
export const wait = (slot: Slot): void => void ((slot as { waiting?: string }).waiting = WAITING);
export const goneOn = (slot: Slot): void => void delete (slot as { waiting?: string }).waiting;

function parsed(plan: string): Run {
  const run: Run = JSON.parse(plan);
  for (const slot of run.slots) {
    if (slot.failure !== WAITING || slot.reportId !== undefined) continue;
    delete slot.failure;
    wait(slot);
  }
  return run;
}

type StoredRun = Run & { keyHold?: true };

export function dispatchPlan(run: StoredRun): Run {
  if (!run.keyHold || !run.amended) return run;
  delete run.amended;
  delete run.keyHold;
  for (const slot of run.slots as (Slot & { keyExact?: true })[]) {
    if (!slot.keyExact) continue;
    slot.mandate = "exact";
    delete slot.keyExact;
  }
  return run;
}

export async function runOf(tx: Tx, changeId: string): Promise<Run | undefined> {
  const [row] = await tx<{ plan: string | null }[]>`select plan from review_councils where change_id = ${changeId}`;
  return row?.plan ? dispatchPlan(parsed(row.plan)) : undefined;
}

/** Only under gate:<change>; all tasks and the decision they answer commit with this write. */
export async function saveRun(tx: Tx, changeId: string, run: Run, now: number): Promise<void> {
  await tx`insert into review_councils (change_id, plan, updated_ms) values (${changeId}, ${JSON.stringify({ ...run, generation: randomUUID() })}, ${now})
    on conflict (team_id, change_id) do update set plan = excluded.plan, updated_ms = excluded.updated_ms`;
}

/** Load the immutable assignment at actual launch, not just at creation. Use the same durable plan
 * for a local task and one imported with a workspace; profiles are editable, so not an authority. */
export async function assignment(tx: Tx, task: Task, machine: string, served: ServedModels) {
  const taskId = task.taskId;
  const [row] = await tx<{ change_id: string; model: string; head_sha: string; patch_id: string; role: string; plan: string | null }[]>`
    select t.change_id, t.model, t.head_sha, t.patch_id, t.role, c.plan from review_tasks t
    left join review_councils c on c.change_id = t.change_id where t.task_id = ${taskId}`;
  if (!row) return; // a standalone review requested by the lead
  const run: Run | undefined = row.plan ? dispatchPlan(parsed(row.plan)) : undefined;
  const slot = run?.slots.find((s) => s.taskId === taskId);
  if (runHeld(run)) throw new Waits(`This review is held: ${heldReview()}.`);
  const change = await records.get(tx, row.change_id);
  if (!run || !slot || slot.failure || slot.reportId || run.settled || slot.model !== row.model || run.patchId !== row.patch_id || run.headSha !== row.head_sha || !["reviewer", "panel"].includes(row.role) || !currentChange(change, run)) {
    throw new StartError(false, "This review is no longer assigned.");
  }
  const profile = task.profile && await profiles.byName(tx, task.profile);
  const speed = speedHere(slot.model, slot.speed, true);
  if (!profile || profile.model !== slot.model || profile.effort !== slot.effort || speedOf(profile) !== speed || profile.refused !== undefined) {
    throw new StartError(false, "The assigned review profile is no longer available.");
  }
  const why = reviewerError([slot], await reviewModels(tx, task, served, machine));
  if (why) throw new StartError(false, why);
  return { model: slot.model, effort: slot.effort, speed, headSha: run.headSha };
}

/** Both a hosted machine and a linked one must enforce the tuple for every turn, not just launch. */
export const exactNode = async (tx: Tx, machine: string) => {
  const link = await machineLink(tx, machine);
  return link !== undefined && lacking(CAP_EXACT_REVIEW, link) === undefined;
};

/**
 * The model and effort a session runs on. One on fleetd's computers by the plug's own row of it (`computerSessions`),
 * there before its launch is answered: `threads` is a copy that can lack it or call it stale for a while, and a review
 * done by then would have its verdict refused as another model's. One on a machine by that copy, all there is:
 * undefined while it isn't there, or its machine doesn't name the session.
 */
export async function runsOn(tx: Tx, ref: ThreadRef): Promise<{ model?: string; effort?: string } | undefined> {
  if (ref.machineId === RUNNER_ID) {
    const [row] = await tx<{ summary: { model?: string; effort?: string } | null }[]>`
      select summary from ${computerSessions(tx)} where session_id = ${ref.threadId}`;
    return row?.summary ?? undefined;
  }
  const found = (await thread(tx, ref))?.thread;
  return found && !found.stale ? found : undefined;
}
