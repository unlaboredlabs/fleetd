// Review verdicts (checks/tools.rs): `fleetd review verdict` (the lead
// call `review_verdict`) records one per review task and head SHA, keyed by its PR too. The train's review gate reads
// them by task and head, the PR view by PR.
import type { AiCompany, Task } from "../../shared/contracts.ts";
import { companyOf } from "../../shared/ai_models.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { runOf } from "./run.ts";
import { evaluateRound } from "./plan.ts";
import { candidateFindingError } from "./candidate.ts";
import { profiles } from "../projects/profiles.ts";
import { CAP_EXACT_REVIEW } from "../../shared/node_link.ts";
import { link } from "../link/index.ts";
import { store } from "../store/hub_store.ts";
import { ChangeRecords } from "../train/records.ts";
import { offlineBench } from "../train/bench.ts";
import { emit, task as readTask } from "../train/seams.ts";
import { encode, prKey, readVerdict, refusePlaceholder, type ReviewVerdict, type VerdictCaller } from "./verdict_input.ts";

export { type CheckVerdict, type MustFixAnswer, prKey, readVerdict, type ReviewFinding, type ReviewVerdict, type VerdictCaller } from "./verdict_input.ts";

/** The head a review task reviewed when it didn't say (checks/hub_ports.rs `reviewed_head`). */
export type ReviewedHead = (task: Task) => Promise<string | undefined>;

/** Set by the reviews area: its round's head, else the PR's head now. */
export const reviewedHeads = (hub: Hub) => hub.area<{ of?: ReviewedHead }>("reviewed_head", () => ({}));

/** Stores the verdict against its task and head and emits `review.verdict`; a placeholder is refused, never stored. */
export async function record(hub: Hub, caller: VerdictCaller, input: ReviewVerdict): Promise<ReviewVerdict> {
  refusePlaceholder(input);
  const verdict = { ...input };
  const named = verdict.taskId;
  delete verdict.taskId;
  let taskId: string;
  if (caller.task !== undefined && named !== undefined && caller.task !== named) {
    throw new ToolError("invalid", `You are ${caller.task}, so you record only your own verdict, not ${named}'s.`, "Leave out taskId.");
  } else if (caller.task !== undefined) {
    taskId = caller.task;
  } else if (named !== undefined) {
    taskId = named;
  } else {
    throw new ToolError("invalid", "Name the review task whose verdict this is.", "Pass taskId.");
  }
  const task = readTask(hub.db.conn, taskId);
  if (!task || task.projectRef.machineId !== caller.projectRef.machineId || task.projectRef.projectId !== caller.projectRef.projectId) {
    throw new ToolError("not_found", `No task ${taskId} in this bot.`, "Pass taskId with a review task of your bot.");
  }
  const recorded: ReviewVerdict = { taskId, ...verdict };
  if (task.kind !== "review") throw new ToolError("invalid", `${task.taskId} is a ${task.kind} task; only review tasks record verdicts.`);
  // Stamp company and model from the review task record (or its resolved profile) when omitted.
  const meta = taskMeta(hub, task);
  if (recorded.model === undefined && meta.model !== undefined) recorded.model = meta.model;
  if (recorded.company === undefined && meta.company !== undefined) recorded.company = meta.company;
  if (recorded.company === undefined && recorded.model !== undefined) recorded.company = companyOf(recorded.model);
  if (recorded.prHeadSha === undefined) {
    const head = await reviewedHeads(hub).of?.(task);
    if (head !== undefined) recorded.prHeadSha = head;
  }
  const sha = recorded.prHeadSha ?? "";
  // Only the assigned task can report for a slot. Recheck after the asynchronous head lookup;
  // never bind a superseded task, a fabricated model, or a second answer replacing a blocker.
  const bound = hub.db.conn.query<{change_id:string; role:string},[string]>("SELECT change_id, role FROM review_tasks WHERE task_id = ?").get(taskId);
  if (bound) {
    const run = runOf(hub.db.conn, bound.change_id);
    if (run) {
      const slot = run.slots.find(s => s.taskId === taskId);
      const current = new ChangeRecords(hub.db).get(bound.change_id);
      const reviewer = readTask(hub.db.conn, taskId);
      if (!slot || slot.failure || caller.task !== taskId || bound.role !== "reviewer" || sha !== run.headSha || run.settled ||
          !current || current.headSha !== sha || current.patchId !== run.patchId || !reviewer ||
          reviewer.state === "failed" || reviewer.state === "cancelled" || hub.db.conn.query("SELECT 1 FROM review_verdicts WHERE task_id = ?").get(taskId)) {
        throw new ToolError("forbidden", "Only the current reviewer may report once on its assigned head.");
      }
      // Old threads are still attributed to the same task after recovery. They cannot answer for its replacement.
      const ref = reviewer.threadRef;
      if (!ref || ref.threadId !== caller.threadId || ref.machineId !== caller.via || !link(hub).can(ref.machineId, CAP_EXACT_REVIEW)) {
        throw new ToolError("forbidden", "Only the current review session on an updated node may report.");
      }
      const thread = store(hub).threadGet(ref)?.thread;
      if (!thread || thread.model !== slot.model || thread.effort !== slot.effort) {
        throw new ToolError("invalid", "The running reviewer does not confirm the assigned model and effort.");
      }
      recorded.model = slot.model;
      recorded.company = companyOf(slot.model);
      if (recorded.checks || !recorded.findings || evaluateRound([{ taskId, lane: "reviewer", findings: recorded.findings, resolved: recorded.resolved }], run.earlier).incomplete.length) {
        throw new ToolError("invalid", "List findings (empty when clean) and answer every earlier id exactly once in resolved.");
      }
      const missing = run.candidate && candidateFindingError(recorded.findings);
      if (missing) throw new ToolError("invalid", missing);
    }
  }
  const now = hub.clock.now();
  // A check on screens's verdict is its own (reviews/screens.ts): the PR's reviews and their counts leave it out.
  const key = task.pr === undefined || task.screens !== undefined ? null : prKey(task.pr);
  const retained = encode(recorded);
  const inserted = hub.db.conn
    .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, ?, ?, ?, ?, ?)")
    .run(task.taskId, key, sha, recorded.blocking, now, retained);
  offlineBench(hub)?.submitted(Number(inserted.lastInsertRowid), caller.benchReport, caller.threadId, task, sha, retained);
  const data: Record<string, unknown> = {
    taskId: task.taskId,
    workstreamId: task.workstreamId,
    prHeadSha: recorded.prHeadSha ?? null,
    blocking: recorded.blocking,
    nonBlocking: recorded.nonBlocking,
    ...(recorded.company !== undefined ? { company: recorded.company } : {}),
    ...(recorded.model !== undefined ? { model: recorded.model } : {}),
  };
  if (task.pr !== undefined) data.pr = task.pr;
  const at = sha.length >= 12 ? ` at ${sha.slice(0, 12)}` : "";
  emit(
    hub,
    task.projectRef,
    "review.verdict",
    `${task.taskId} review verdict${at}: ${recorded.blocking} blocking, ${recorded.nonBlocking} non-blocking`,
    data,
    task.threadRef?.threadId,
  );
  return recorded;
}

/** Lead call `review_verdict`: records it and says how the reviewer ends. */
export async function leadReviewVerdict(hub: Hub, caller: VerdictCaller, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
  const verdict = await record(hub, caller, readVerdict(raw));
  const stillOpen = verdict.resolved?.some((r) => r.status === "open") ?? false;
  const next =
    verdict.blocking === 0 && !stillOpen
      ? "end with your one-paragraph result and stop; this commit will not be reviewed again."
      : "end with your one-paragraph result listing each blocking finding, then stop; the lead gets it.";
  return { verdict, next };
}

/** The company and model a review task ran on, from `review_tasks` or its profile. */
function taskMeta(hub: Hub, task: Task): { company?: AiCompany; model?: string } {
  let company: AiCompany | undefined;
  let model: string | undefined;
  try {
    const row = hub.db.conn
      .query<{ company: string | null; model: string | null; lane: string | null }, [string]>(
        "SELECT company, model, lane FROM review_tasks WHERE task_id = ?1",
      )
      .get(task.taskId);
    if (row?.company === "claude" || row?.company === "google" || row?.company === "openai" || row?.company === "xai") company = row.company;
    else if (row?.lane === "claude" || row?.lane === "google" || row?.lane === "openai" || row?.lane === "xai") company = row.lane;
    if (row?.model) model = row.model;
  } catch {}
  if (model === undefined && task.profile !== undefined) {
    try {
      model = profiles(hub).byName(task.profile)?.model;
    } catch {}
  }
  if (company === undefined && model !== undefined) company = companyOf(model);
  return { ...(company !== undefined ? { company } : {}), ...(model !== undefined ? { model } : {}) };
}
