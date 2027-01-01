// One durable run per Change. A slot identifies an independent task, not a company. All changes to
// the run happen under gate:<change>; GitHub reads and actual launches happen outside the transaction.
import { createHash, randomUUID } from "node:crypto";
import type { Brief, Change, ChangeReview, Decision } from "fleetd/contracts";
import { visibleSteps } from "fleetd/hub/leads/steps_text";
import { followupTitle, type StoredFinding, toStoredFinding } from "fleetd/hub/reviews/council_view";
import { findingText, where } from "fleetd/hub/reviews/finding_text";
import { findingFingerprint, type LaneVerdict, MAX_ROUNDS } from "fleetd/hub/reviews/panel_rules";
import { asFinding, evaluateRound, replanError, type Reviewer, reviewerError, scopedVerdict, unchangedFindings } from "fleetd/hub/reviews/plan";
import { oneLine, type RevertOf, reviewPrompt, reviewTitle } from "fleetd/hub/reviews/rules";
import { countsOf, prKey, type ReviewFinding, type ReviewVerdict } from "fleetd/hub/reviews/verdict_input";
import { prNote } from "fleetd/hub/train/events";
import { BLOCKED_PREFIX, NEEDS_YOU_PREFIX, ROUND_LIMIT_PREFIX } from "fleetd/hub/train/notes";
import { GhError } from "fleetd/hub/train/host_types";
import { fixYourPr, type PromptSetLike } from "fleetd/hub/train/prompts";
import { companyOf, pinned, speedFlags, testRefusalOf } from "fleetd/shared/ai_models";
import { ToolError } from "fleetd/shared/errors";
import { redact } from "fleetd/shared/redact";
import { reviewContinues } from "../tasks/message_wake.ts";
import { WriteError } from "../tasks/queue/index.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { LABEL_DONE_WHEN } from "fleetd/hub/train/label";
import { addJob, numberOf, type Service, together, type Tx } from "../area.ts";
import { activeOrderDecisions } from "../decisions/decisions.ts";
import { GithubError } from "../github/index.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import type { ServedModels } from "../projects/models.ts";
import { offered, profileFor, refusedModels } from "../projects/picks.ts";
import { type TrainDeps, update } from "./changes.ts";
import { note } from "./note.ts";
import { type Lane, refresh } from "./council.ts";
import { type Delivery, delivery, sentEarly } from "./delivery.ts";
import { getCouncil, listRounds, putRound, recordFollowup, setNeedsYou, withReservedIds } from "./council_store.ts";
import { type Pull, queueMessage } from "./host.ts";
import { isLabelBrief } from "./label.ts";
import { lockNow } from "./locks.ts";
import { reviewPlacement } from "./order_account.ts";
import { fallback, reviewModels } from "./picked.ts";
import { amendmentOf, goneOn, heldReview, mandated, openFindings, type Pending, roster, type Run, runHeld, runOf, saveRun, type Slot, wait, waiting, writerPlan } from "./plan.ts";
import { schedulePanelPost } from "./post.ts";
import * as prompts from "./prompts.ts";
import * as records from "./records.ts";
import { activeLimitWriter, answerable, answered, askReviewLead, notifiedLimit, panelKey } from "./review_lead.ts";
import { wake } from "./wake.ts";

export type At = { tx: Tx; team: string; service: Service; deps: TrainDeps; checkedWriter?: string };
const save = (at: At, change: Change, run: Run) => saveRun(at.tx, change.changeId, run, at.service.clock.now());
const display = (f: StoredFinding) => `${f.id ?? "Note"}: ${findingText(asFinding(f), undefined, f.by)}`;

export async function memberParts(tx: Tx, change: Change) {
  const [r] = await tx<{ brief: Brief | null }[]>`select data -> 'brief' as brief from workstreams where n = ${Number(change.workstreamId.slice(1))}`;
  const goal = r?.brief?.goal?.trim();
  const decisions = await activeOrderDecisions(tx, change.projectRef, change.workstreamId);
  return { ...(goal ? { goal } : {}), steps: visibleSteps(r?.brief), decisions };
}

export function memberPrompt(set: PromptSetLike, change: Change, o: {
  reviewed?: string; body?: string | null; revert?: RevertOf; goal?: string; steps?: readonly string[]; decisions?: readonly Decision[]; earlier?: StoredFinding[]; reason?: string; noCi?: boolean;
}): string {
  const opts = { ...o, earlierMustFixes: o.earlier?.map(display).join("\n") ?? "" };
  const prompt = reviewPrompt(set, change, o.reviewed, o.body, o.revert, opts);
  return o.reason ? `${prompt}\n\nRecheck this evidence independently. Do not waive a defect:\n${o.reason}` : prompt;
}

type Report = { task_id: string; n: string; data: ReviewVerdict; model: string; head_sha: string };

export async function prior(deps: TrainDeps, service: Service, team: string, project: Change["projectRef"], taskId: string, findings: ReviewFinding[]) {
  const pair = await service.db.transaction(team, async (tx) => {
    const [owner] = await tx<{ change_id: string }[]>`select change_id from review_tasks where task_id = ${taskId} and role in ('reviewer','panel')`;
    if (!owner) return;
    const run = await runOf(tx, owner.change_id);
    if (!run?.previous || !run.slots.some((slot) => slot.taskId === taskId)) return;
    const change = await records.get(tx, owner.change_id);
    if (!change || change.projectRef.machineId !== project.machineId || change.projectRef.projectId !== project.projectId) return;
    return { previous: run.previous, head: run.headSha, repo: change.repo };
  });
  if (!pair) return;
  const commits = new Map<string, boolean>();
  const unverified = new Set<string>();
  const notes = await unchangedFindings(findings, pair.previous, pair.head, async (path, sha) => {
    // A host other than GitHub says of the file itself that it has no such commit.
    const file = await deps.github.file(service, team, pair.repo, path, sha, 1024 * 1024).catch((error: unknown) => {
      if (noCommit(error)) return null;
      throw error;
    });
    if (file === null) return null;
    if (file && "refused" in file) {
      unverified.add(path);
      return null;
    }
    if (file) return file.text;
    if (!commits.has(sha)) {
      try {
        await deps.github.commit(service, team, pair.repo, sha);
        commits.set(sha, true);
      } catch (error) {
        if (!noCommit(error)) throw error;
        commits.set(sha, false);
      }
    }
    return commits.get(sha) ? undefined : null;
  });
  return { ...pair, notes: notes.filter((index) => {
    const { path, line } = findings[index]!;
    return !line || !path || !unverified.has(path.replace(/^\.\//, ""));
  }) };
}

/** The host has no such commit: a force push left it behind. */
const noCommit = (error: unknown) =>
  error instanceof GithubError ? error.status === 404 || error.status === 422 : error instanceof GhError && error.kind === "missing";

export async function scope(at: At, change: Change, run: Run, verdict: ReviewVerdict, pair?: Awaited<ReturnType<typeof prior>>) {
  if (!run.previous || !verdict.blocking || !verdict.findings) return;
  if (!pair || pair.previous !== run.previous || pair.head !== run.headSha || pair.repo !== change.repo) {
    throw new ToolError("invalid", "This review's comparison changed. Retry the report.");
  }
  const fresh: string[] = [];
  for (const index of pair.notes) {
    const finding = verdict.findings[index]!;
    finding.severity = "nonBlocking";
    if (await recordFollowup(at.tx, change.changeId, findingFingerprint(finding), followupTitle(finding.claim), at.service.clock.now())) {
      fresh.push(`- ${where(finding) ?? "No location"}: ${oneLine(finding.claim, 300)}`);
    }
  }
  Object.assign(verdict, countsOf(verdict.findings));
  if (fresh.length) await wake(at.tx, at.service.clock, change.projectRef,
    prNote(change.changeId, change.prUrl, `Review follow-ups on unchanged code, not blockers for this PR:\n${redact(fresh.join("\n"))}`), change);
}

/** Read only verdicts bound to the exact assignment. An unbound report or a stale, replaced, cancelled
 * or checker task cannot fill a slot. The result order is the plan order even across concurrent reports. */
async function reports(tx: Tx, change: Change, run: Run) {
  const ids = run.slots.flatMap((s) => s.taskId ? [s.taskId] : []);
  const rows = ids.length ? await tx<Report[]>`select distinct on (t.task_id) t.task_id, t.model, t.head_sha, v.n, v.data
    from review_tasks t join review_bindings b on b.task_id = t.task_id and b.patch_id = t.patch_id and b.pr_head_sha = t.head_sha
    join review_verdicts v on v.task_id = t.task_id and v.sha = t.head_sha and v.pr_key = ${prKey(change.prUrl)}
    where t.change_id = ${change.changeId} and t.patch_id = ${run.patchId} and t.head_sha = ${run.headSha}
      and t.task_id = any(${tx.array(ids, "text")}) and t.role in ('reviewer','panel') and t.lane is distinct from 'check'
    order by t.task_id, v.n desc` : [];
  const byId = new Map(rows.map((r) => [r.task_id, r]));
  const verdicts: LaneVerdict[] = [];
  const reviews: ChangeReview[] = [];
  const lanes: Lane[] = [];
  for (const slot of run.slots) {
    const { taskId, model } = slot;
    const company = companyOf(model);
    const r = taskId && byId.get(taskId);
    const lane: Lane = { model, company, verdict: "reviewing" };
    lanes.push(lane);
    if (!r || slot.reportId !== Number(r.n) || r.model !== model || !r.data.summary?.trim() ||
        r.data.model !== model || r.data.prHeadSha !== run.headSha || r.data.taskId !== taskId || r.data.checks !== undefined ||
        !Array.isArray(r.data.findings) || r.data.blocking !== r.data.findings.filter((f) => f.severity === "blocking").length) continue;
    byId.delete(r.task_id);
    const v = scopedVerdict(r.data, Number(r.n), slot);
    const findings = v.findings!.map((finding) => finding.outOfScope ? { ...finding, severity: "nonBlocking" as const } : finding);
    verdicts.push({ taskId: r.task_id, slotId: slot.slotId, lane: "reviewer", model, company, findings, ...(v.resolved ? { resolved: v.resolved } : {}) });
    lane.verdict = findings.some((f) => f.severity === "blocking") || v.resolved?.some((a) => a.status === "open") ? "blocked" : "approved";
    reviews.push({ taskId: r.task_id, prHeadSha: run.headSha, patchId: run.patchId, blocking: lane.verdict === "blocked" ? Math.max(v.blocking, 1) : 0, nonBlocking: v.nonBlocking });
  }
  const evaluated = evaluateRound(verdicts, run.earlier, lanes.every((lane) => lane.verdict === "approved") ? run : undefined);
  const reported = run.slots.length > 0 && reviews.length === run.slots.length;
  const omissions = reported && evaluated.incomplete.length > 0;
  return { ...evaluated, reviews, lanes, all: reported && !omissions, omissions, verdicts };
}

/** The next round's slots: `reviewers`, else `run`'s again. Each runs on its order's bound account, as every review does
 * (src/leads/requester.ts `requireOrderAccount`). */
export function replacements(run: Run, reviewers?: Reviewer[]): Slot[] {
  return roster(reviewers ?? run.slots).map((slot, index) => {
    const prior = reviewers ? undefined : run.slots[index];
    return { ...slot, model: prior?.substitutedFor ?? slot.model, slotId: prior?.slotId ?? prior?.taskId };
  });
}

export async function state(tx: Tx, change: Change, patchId: string) {
  const run = await runOf(tx, change.changeId);
  if (run?.patchId !== patchId) return;
  const result = await reports(tx, change, run);
  const complete = result.all && !!run.settled && !run.pending && !run.slots.some((s) => s.failure || waiting(s));
  // A roster without its earlier writer's required reviewers never passes (`inherit` replaces it).
  return { ...result, complete: complete && !(await unkept(tx, change, run)).length };
}

/** A push during review must carry claims already reported, even if a different slot never answered.
 * No partial round has authority to mark a prior finding fixed. */
export async function remaining(tx: Tx, change: Change, old?: Run, retain?: StoredFinding[]): Promise<StoredFinding[]> {
  if (old?.settled) return openFindings(old);
  const rounds = await listRounds(tx, change.changeId);
  const earlier = old?.earlier ?? rounds.at(-1)?.findings.filter((f) => f.bucket === "must") ?? [];
  let verdicts: LaneVerdict[];
  if (old) verdicts = (await reports(tx, change, old)).verdicts;
  else {
    // A Change reviewed before it had a run: keep its old reports, not a guess at what a missing answer means.
    const last = rounds.at(-1);
    const rows = await tx<{ task_id: string; data: ReviewVerdict }[]>`select distinct on (t.task_id) t.task_id, v.data from review_tasks t
      join review_verdicts v on v.task_id = t.task_id and v.pr_key = ${prKey(change.prUrl)}
      where t.change_id = ${change.changeId} and t.role not in ('resolved','superseded')
        and (t.head_sha is null or t.head_sha = v.sha)
        and not exists (select 1 from review_rounds r where r.change_id = t.change_id and r.head_sha = v.sha and r.at_ms >= v.at_ms)
        and v.at_ms >= ${last?.atMs ?? 0}
        and t.lane is distinct from 'check' and v.blocking > 0 order by t.task_id, v.n desc`;
    verdicts = rows.map(({ task_id, data }) => ({ taskId: task_id, lane: "reviewer", findings: data.findings?.length ? data.findings : [{ severity: "blocking", claim: data.summary }] }));
  }
  const findings = evaluateRound(verdicts, []).merged.map(toStoredFinding);
  const open = withReservedIds([...earlier, ...findings.filter((finding) => finding.bucket === "must")], rounds, old?.retained);
  if (retain) {
    const known = new Set([...rounds.flatMap((round) => round.findings), ...retain].map((finding) => finding.id));
    retain.push(...open.filter((finding) => !known.has(finding.id)), ...findings.filter((finding) => finding.bucket === "note"));
  }
  return open;
}

/** A reopened PR has a new Change. Carry open claims, history and the backstop only, never
 * approval, an override or active reviewer sessions. A different bot cannot inherit them. */
async function priorChange(tx: Tx, change: Change): Promise<Change | undefined> {
  const [prior] = await tx<{ data: Change }[]>`select c.data from changes c
    where c.repo = ${change.repo} and c.pr_number = ${change.prNumber} and c.n < ${Number(change.changeId.slice(1))}
      and c.machine_id = ${change.projectRef.machineId} and c.project_id = ${change.projectRef.projectId}
      and not exists (select 1 from review_tasks where change_id = ${change.changeId})
      and not exists (select 1 from review_rounds where change_id = ${change.changeId})
      and (exists (select 1 from review_councils where change_id = 'X' || c.n and plan is not null)
        or exists (select 1 from review_rounds where change_id = 'X' || c.n)
        or exists (select 1 from review_tasks where change_id = 'X' || c.n))
    order by c.n desc limit 1`;
  return prior?.data;
}

/** The plan of this PR's last earlier writer in the project, past Changes enqueued without one, when it has a required
 * reviewer. */
async function earlierWriterPlan(tx: Tx, change: Change): Promise<Slot[]> {
  const [earlier] = await tx<{ data: Change }[]>`select c.data from changes c
    where c.repo = ${change.repo} and c.pr_number = ${change.prNumber} and c.n < ${Number(change.changeId.slice(1))}
      and c.machine_id = ${change.projectRef.machineId} and c.project_id = ${change.projectRef.projectId}
      and c.data ->> 'taskId' is not null
    order by c.n desc limit 1`;
  const plan = earlier ? await writerPlan(tx, earlier.data) : [];
  return mandated(plan) ? plan : [];
}

/**
 * The earlier writer's required reviewers that the run of a PR reopened without that writer lacks. Empty when the run
 * keeps them, by fleetd's `replanError`, or no requirement binds it.
 */
async function unkept(tx: Tx, change: Change, run: Run): Promise<Slot[]> {
  if (change.taskId || (run.amended === true && run.slots.some((slot) => slot.mandate === "exact"))) return [];
  const required = await earlierWriterPlan(tx, change);
  return mandated(required) && replanError(required, run.slots) ? required : [];
}

/**
 * A run of a PR reopened without its writer whose roster drops that writer's required reviewers (`unkept`) takes them,
 * before it is answered, started, settled or passed. Reviewers it started stop; their reported claims carry, for the
 * required reviewers to answer, and its pending plan drops. The run is saved and the PR's review shown as it now
 * stands, before any hold. True when the run changed.
 */
export async function inherit(tx: Tx, nowMs: number, change: Change, run: Run): Promise<boolean> {
  const required = await unkept(tx, change, run);
  if (!required.length) return false;
  const earlier = await remaining(tx, change, run);
  const slots = replacements(run, required);
  await retire(tx, change, run.slots.flatMap((s) => s.taskId ? [s.taskId] : []));
  const { patchId, headSha, previous } = run;
  for (const key of Object.keys(run)) delete (run as Record<string, unknown>)[key];
  Object.assign(run, { patchId, headSha, slots, earlier, ...(previous ? { previous } : {}) });
  await saveRun(tx, change.changeId, run, nowMs);
  await answered(tx, change.changeId);
  // Not the superseded reviewers' approval, nor a decision no longer asked.
  await refresh(tx, nowMs, change, false, (await reports(tx, change, run)).lanes, run.earlier);
  return true;
}

export async function retire(tx: Tx, change: Change, taskIds: string[]): Promise<void> {
  if (!taskIds.length) return;
  const stopped = await tx<{ task_id: string }[]>`update review_tasks t set role = 'superseded'
    where change_id = ${change.changeId} and task_id = any(${tx.array(taskIds, "text")}) and role not in ('resolved','superseded')
    returning task_id`;
  for (const { task_id: taskId } of stopped) {
    if ((await tx`select 1 from review_bindings where task_id = ${taskId}`).length) continue;
    await addJob(tx, "train.cancel", { taskId, projectRef: change.projectRef, reason: "This review assignment was replaced." });
  }
}

async function ask(at: At, change: Change, run: Run, kind: Pending["kind"], why: string) {
  if (run.pending?.kind !== kind || run.pending.why !== why) {
    run.pending = { kind, why, request: randomUUID() };
    await save(at, change, run);
    await note(at.tx, at.service.clock, change.changeId, `${NEEDS_YOU_PREFIX}${why}`);
    await refresh(at.tx, at.service.clock.now(), change, false, (await reports(at.tx, change, run)).lanes, run.settled ?? run.earlier);
  }
  return askDecision(at, change, run, `Read review_read for ${change.prUrl}, then answer its decision with review_plan. Follow the person's review rules in memory. ${why}`);
}

async function askDecision(at: At, change: Change, run: Run, text: string): Promise<false> {
  if (await answerable(at.tx, change, run, at.service)) await askReviewLead(at, change, text);
  else await answered(at.tx, change.changeId);
  return false;
}

/** The Change waits, its review untouched, saying why once. */
async function hold(at: At, change: Change, why: string): Promise<false> {
  if (change.lastError !== why) await note(at.tx, at.service.clock, change.changeId, why);
  return false;
}

const KEY_WAIT = "The assigned review is waiting for the workspace key. Reconnect it in Settings › AI & models; the review will start automatically.";

async function checkedPlacement(at: At, change: Change, run: Run, served?: ServedModels): Promise<{ hosted?: Set<string> } | undefined> {
  const held = run.waitingForWorkspaceKey !== undefined;
  if (held && (run.writer && run.writer !== change.taskId || !await writerAvailable(at.tx, change))) return;
  let state;
  try {
    state = await reviewPlacement(at.tx, change, run.slots.filter(slot => !slot.taskId));
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    await ask(at, change, run, "failure", error.message);
    return;
  }
  if (state.missing) {
    const unavailable = reviewerError(roster(run.slots), await offered(at.tx, served));
    if (unavailable) {
      delete run.waitingForWorkspaceKey;
      await ask(at, change, run, "plan", unavailable);
      return;
    }
    if (!held) {
      run.waitingForWorkspaceKey = run.headSha;
      await save(at, change, run);
    }
    await hold(at, change, state.missing.startsWith("Waiting for ") ? state.missing : KEY_WAIT);
    return;
  }
  return { hosted: state.hosted };
}

export async function previousPin(tx: Tx, change: Pick<Change, "repo" | "projectRef" | "branch" | "changeId">) {
  const [last] = await tx<{ id: string }[]>`
    select c.id from (
      select n, data ->> 'changeId' as id, 'X' || n as council, substring(data ->> 'workstreamId' from 2)::bigint as order_n from changes
      where repo = ${change.repo} and machine_id = ${change.projectRef.machineId} and project_id = ${change.projectRef.projectId}
        and n < ${Number(change.changeId.slice(1))} and data ->> 'branch' = ${change.branch} and data ->> 'taskId' is null
      order by n desc offset 0
    ) c
    where (select w.data #> '{brief,doneWhen}' from workstreams w where w.n = c.order_n) = ${[LABEL_DONE_WHEN]}::jsonb
      and (select r.plan::jsonb -> 'slots' -> 0 is not null and r.plan::jsonb ->> 'amended' is null and r.plan::jsonb ->> 'writer' is null
           from review_councils r where r.change_id = c.council)
    order by c.n desc limit 1`;
  return last?.id;
}

async function pinReviewers(tx: Tx, change: Change, served?: ServedModels): Promise<Slot[]> {
  if (change.branch !== "fleetd/pin-bump" || !isLabelBrief((await workstreamGet(tx, change.workstreamId))?.brief)) return [];
  const last = await previousPin(tx, change);
  const previous = last && await runOf(tx, last);
  if (!previous) return [];
  const slots = replacements(previous);
  return reviewerError(slots, await reviewModels(tx, change, served)) ? [] : slots;
}

async function nextPlan(tx: Tx, change: Change, old: Run | undefined, prior: Change | undefined, served?: ServedModels) {
  const source = prior ?? change;
  const priorRun = prior ? await runOf(tx, prior.changeId) : old;
  const proposed = old ? old.slots : change.taskId ? await writerPlan(tx, change) : await pinReviewers(tx, change, served);
  const required = old || mandated(priorRun?.slots) ? [] : await earlierWriterPlan(tx, change);
  const rostered = mandated(required) && !mandated(proposed) ? required : proposed;
  const slots = priorRun && (old || mandated(priorRun.slots)) ? replacements(priorRun) : rostered;
  return { source, priorRun, slots };
}

const ACCOUNT_REFUSAL = "This request can't use the account that runs this shared work.";

async function retryAccountRefusal(tx: Tx, change: Change, run: Run) {
  if (run.pending?.kind !== "failure" || run.pending.why !== ACCOUNT_REFUSAL || run.settled || run.waitingForWorkspaceKey !== undefined ||
      change.state !== "reviewing" || run.headSha !== change.headSha || run.patchId !== change.patchId || (run.writer && run.writer !== change.taskId)) return false;
  const missing = run.slots.filter((slot) => !slot.taskId);
  if (!missing.length || missing.some((slot) => slot.reportId !== undefined || slot.failure !== ACCOUNT_REFUSAL)) return false;
  if (run.slots.some((slot) => waiting(slot) || (slot.taskId && slot.failure))) return false;
  return writerAvailable(tx, change);
}

async function writerAvailable(tx: Tx, change: Change) {
  if (!change.taskId) return true;
  return (await tx`select 1 from tasks where n = ${numberOf("T", change.taskId) ?? null} and state <> 'cancelled' and cancelling is null`).length > 0;
}

const fullReviewPending = (run?: Run) => run && !run.settled && !run.previous;

/** Return true only if there are assigned slots to launch. */
export async function advance(at: At, change: Change, patchId: string, served?: ServedModels): Promise<boolean> {
  const { tx } = at;
  const old = await runOf(tx, change.changeId);
  if (old) await inherit(tx, at.service.clock.now(), change, old);
  // A run held as assigned (./plan.ts `runHeld`): nothing starts, changes or settles here.
  if (runHeld(old)) return await hold(at, change, heldReview());
  if (!old || old.patchId !== patchId || old.headSha !== change.headSha) {
    if (old?.settled && !old.pending && !openFindings(old).length) return true; // classify the rebase first
    const prior = old ? undefined : await priorChange(tx, change);
    // A report to the closed Change commits before its claims are read here, or reads its reviewer retired below: a
    // report holds the closed Change's gate from before it reads its role to its commit (./reviews.ts reviewVerdict).
    if (prior) await lockNow(tx, `gate:${prior.changeId}`, at.service.clock.now());
    const { source, priorRun, slots } = await nextPlan(tx, change, old, prior, served);
    if (runHeld(priorRun)) return await hold(at, change, heldReview());
    const amendment = amendmentOf(priorRun);
    const earlier = await remaining(tx, source, priorRun, amendment.retained);
    const last = !fullReviewPending(priorRun) && (!prior || earlier.length) ? (await listRounds(tx, source.changeId)).at(-1) : undefined;
    const previous = last?.headSha === change.headSha && last.patchId !== patchId ? undefined : last?.headSha;
    const run: Run = { ...amendment, patchId, headSha: change.headSha, writer: change.taskId, slots, earlier, previous };
    if (old) await retire(tx, change, old.slots.flatMap((s) => s.taskId ? [s.taskId] : []));
    else {
      const legacy = await tx<{ task_id: string }[]>`select task_id from review_tasks where change_id = ${change.changeId} and patch_id = ${patchId} and role in ('reviewer','panel','limited','panel_limited','tools_failed')`;
      await retire(tx, change, legacy.map((r) => r.task_id));
      // The closed Change's reviewers stop, a reported one too: no later report of theirs counts. Their claims carry above.
      if (prior) {
        const open = await tx<{ task_id: string }[]>`select task_id from review_tasks where change_id = ${prior.changeId}
          and role in ('reviewer','panel','limited','panel_limited','tools_failed')`;
        await retire(tx, prior, open.map((r) => r.task_id));
      }
    }
    await save(at, change, run);
    if (prior && earlier.length) {
      await tx`insert into review_rounds (change_id, round, patch_id, head_sha, diff_size, findings, at_ms)
        select ${change.changeId}, round, patch_id, head_sha, diff_size, findings, at_ms from review_rounds where change_id = ${prior.changeId}`;
      await tx`update review_councils c set round = p.round, extra_rounds = p.extra_rounds, needs_you = p.needs_you
        from review_councils p where c.change_id = ${change.changeId} and p.change_id = ${prior.changeId}`;
      const hold = (await getCouncil(tx, change.changeId))?.needsYou;
      if (hold) {
        await refresh(tx, at.service.clock.now(), change, false, [], earlier);
        await askReviewLead(at, change, limitMessage(change, hold.why));
        return false;
      }
    }
    if (old?.waitingForWorkspaceKey !== undefined) {
      return await ask(at, change, run, "plan", "The PR changed while its review waited for the workspace key. Confirm the reviewers for this head.");
    }
    if (!slots.length) return await ask(at, change, run, "plan", "Choose the reviewers and effort for this PR.");
    return true;
  }
  const run = old;
  if (run.pending && await retryAccountRefusal(tx, change, run)) return true;
  const reconsider = run.pending && run.pending.kind !== "dispute" && run.slots.some(waiting) && run.slots.every((slot) => slot.taskId);
  if (run.pending && !reconsider) return await ask(at, change, run, run.pending.kind, run.pending.why);
  if (!run.slots.length) return await ask(at, change, run, "plan", "Choose the reviewers and effort for this PR.");
  if (run.settled && run.sent) {
    const current = await reports(tx, change, run);
    if (current.all) return false;
    delete run.settled;
    delete run.sent;
  }
  if (run.waitingForWorkspaceKey !== undefined) return !!(await checkedPlacement(at, change, run, served));
  if (run.slots.some((s) => !s.taskId && !s.failure)) return true;
  const result = await reports(tx, change, run);
  if ((result.all || (run.fixIncomplete && result.omissions)) && !reconsider) return false;
  const before = reconsider && JSON.stringify(run.slots);
  const limited: Slot[] = [];
  for (const slot of run.slots) if (slot.taskId) await standing(at, slot, result, limited);
  const automatic = limited.length > 0;
  if (automatic && await substitute(at, change, run, limited, served)) return true;
  if (before && before !== JSON.stringify(run.slots)) {
    delete run.pending;
    await save(at, change, run);
    await answered(tx, change.changeId);
    if (change.lastError?.startsWith(NEEDS_YOU_PREFIX)) await note(tx, at.service.clock, change.changeId, automatic ? "Waiting for the reviewer's usage limit to reset automatically." : "The paused reviewer went on; no decision is needed.");
    await refresh(tx, at.service.clock.now(), change, false, result.lanes, run.earlier);
  }
  if (run.slots.some((s) => s.failure || waiting(s))) return await stalled(at, change, run, served);
  if (run.deliveryFailure && !run.settled) return await askDelivery(at, change, run, run.deliveryFailure.why);
  const rec = await getCouncil(tx, change.changeId);
  if (automatic && at.checkedWriter && at.checkedWriter === change.taskId && (!run.writer || run.writer === change.taskId) && result.reviews.length && !result.disputed &&
      !result.lanes.some((lane) => lane.verdict === "approved") && !rec?.needsYou) {
    const atLimit = (rec?.round ?? 0) + 1 >= MAX_ROUNDS + (rec?.extraRounds ?? 0);
    await sendEarly(at, change, run, (await records.currentWriter(tx, change))!, result, atLimit);
    if (run.deliveryFailure) return false;
  }
  if (JSON.stringify(rec?.snapshot?.lanes?.map((l) => l.verdict)) !== JSON.stringify(result.lanes.map((l) => l.verdict))) {
    await refresh(tx, at.service.clock.now(), change, false, result.lanes, run.earlier);
  }
  return false;
}

const WAITED = "Review waiting on a sign-in; it goes on by itself once that clears.";

/** Asks the lead about the reviewers that failed or wait, for why each does now. */
async function stalled(at: At, change: Change, run: Run, served?: ServedModels): Promise<boolean> {
  const failures = run.slots.filter((s) => s.failure || waiting(s));
  const unavailable = reviewerError(roster(failures), await reviewModels(at.tx, change, served));
  return await ask(at, change, run, unavailable ? "plan" : "failure", unavailable ?? failures.map((s) => `${s.model} (${s.effort}): ${s.failure ?? WAITED}`).join(" "));
}

async function substitute(at: At, change: Change, run: Run, limited: Slot[], served?: ServedModels) {
  const unavailable = new Set([...(run.exhausted ?? []), ...limited.map((slot) => slot.model)]);
  const retired: string[] = [];
  let changed = false;
  for (const slot of limited) {
    const model = await fallback(at.tx, at.service.clock, change, slot, run.slots, unavailable, served);
    if (!model) continue;
    if (slot.taskId) retired.push(slot.taskId);
    changed = true;
    run.slots[run.slots.indexOf(slot)] = { model, effort: slot.effort, slotId: slot.slotId, substitutedFor: slot.substitutedFor ?? slot.model };
  }
  if (!changed) return false;
  await retire(at.tx, change, retired);
  run.exhausted = [...unavailable];
  delete run.pending;
  await answered(at.tx, change.changeId);
  await save(at, change, run);
  await note(at.tx, at.service.clock, change.changeId, "A reviewer hit a usage or credit limit. Starting a replacement at the same effort.");
  return true;
}

async function standing(at: At, slot: Slot, result: Awaited<ReturnType<typeof reports>>, limited: Slot[]) {
  const taskId = slot.taskId!;
  goneOn(slot);
  if (result.incomplete.includes(taskId)) slot.failure = "The reviewer did not answer every open finding.";
  if (result.reviews.some((r) => r.taskId === taskId)) return;
  let task = await at.deps.host.task(at.tx, taskId, at.service);
  if (task?.state === "done" && slot.reportId === undefined) {
    if (await reviewContinues(at.tx, at.service.clock, task)) return;
    task = await at.deps.host.task(at.tx, taskId, at.service);
  }
  if (slot.reportId !== undefined) slot.failure = "The report no longer matches the review assignment.";
  else if (task?.creditLimited) {
    limited.push(slot);
    slot.failure = "The reviewer's credit balance is too low.";
  } else if (!task || ["done", "failed", "cancelled"].includes(task.state)) slot.failure = `Review ${task?.state ?? "missing"} without a verdict.`;
  else if (task.resumeFailed) slot.failure = "Could not resume the assigned review after its usage reset: the continuation was not delivered.";
  else if (task.signedOut) wait(slot);
  else if (task.parked || task.usagePaused) limited.push(slot);
}

/** Create and bind all requested slots before starting any. A refused start rolls the whole group back. */
export async function start(at: At, change: Change, patchId: string, pull: Pull, served?: ServedModels, noCi = false): Promise<string[]> {
  const { tx, service } = at;
  const old = await runOf(tx, change.changeId);
  if (!old || (old.waitingForWorkspaceKey !== undefined && (old.headSha !== change.headSha || old.patchId !== patchId))) return [];
  if (old.pending && (pull.labels?.some((label) => label.name.toLowerCase() === "hold") || !await retryAccountRefusal(tx, change, old))) return [];
  // The earlier writer's required reviewers are in the roster before a run starts its own.
  await inherit(tx, service.clock.now(), change, old);
  if (runHeld(old)) return [];
  const amendment = amendmentOf(old);
  const run: Run = old.patchId === patchId && old.headSha === change.headSha ? old : {
    ...amendment, patchId, headSha: change.headSha, writer: change.taskId, slots: replacements(old), earlier: await remaining(tx, change, old, amendment.retained),
    previous: fullReviewPending(old) || old.headSha === change.headSha ? undefined : old.headSha,
  };
  let launch = run.slots.filter((s) => !s.taskId);
  if (!launch.length || run.settled) return [];
  if (run.pending) {
    delete run.pending;
    for (const slot of launch) delete slot.failure;
    await answered(tx, change.changeId);
    if (change.lastError === `${NEEDS_YOU_PREFIX}${ACCOUNT_REFUSAL}`) await note(tx, service.clock, change.changeId, "Retrying the assigned review on the order's account.");
  }
  const placement = await checkedPlacement(at, change, run, served);
  if (!placement) return [];
  const restored = run.waitingForWorkspaceKey !== undefined;
  if (!restored) {
    const refused = await refusedModels(tx);
    const limited = launch.filter((slot) => testRefusalOf(refused.get(slot.model) ?? "") === "billing");
    if (limited.length && await substitute(at, change, run, limited, served)) launch = run.slots.filter((slot) => !slot.taskId);
  }
  if (restored) {
    delete run.waitingForWorkspaceKey;
    for (const slot of launch) {
      delete slot.failure;
    }
  }
  for (const [machine, slots] of Map.groupBy(launch, (slot) => placement.hosted?.has(slot.model) ? RUNNER_ID : undefined)) {
    const why = reviewerError(roster(slots), await reviewModels(tx, change, served, machine));
    if (why) {
      await ask(at, change, run, "plan", why);
      return [];
    }
  }
  const [set, parts, revert] = await together(prompts.current(tx, change.projectRef), memberParts(tx, change), records.revertIn(tx, change.repo, change.prNumber));
  const prompt = memberPrompt(set, change, { ...parts, noCi, reviewed: run.previous, body: pull.body, revert, earlier: run.earlier, reason: run.reason });
  await tx`savepoint review_start`;
  try {
    for (const slot of launch) {
      const model = slot.model;
      const profile = await profileFor(tx, service.clock, pinned({ model, reasoning: slot.effort, ...speedFlags(slot.speed) }, true));
      const task = await at.deps.reviewers.create(tx, service.clock, { projectRef: change.projectRef, workstreamId: change.workstreamId, taskId: change.taskId, chips: run.chips,
        title: reviewTitle(pull.title, change.prNumber), prompt, pr: change.prUrl, profile, chip: { model, effort: slot.effort, speed: slot.speed } });
      const first = slot === run.slots[0];
      await tx`insert into review_tasks (task_id, change_id, role, patch_id, head_sha, model, company, lane)
        values (${task.taskId}, ${change.changeId}, ${first ? "reviewer" : "panel"}, ${patchId}, ${run.headSha}, ${model}, ${companyOf(model)}, ${first ? null : companyOf(model)})`;
      slot.taskId = task.taskId;
    }
    await tx`release savepoint review_start`;
  } catch (error) {
    if (!(error instanceof ToolError)) throw error; // transient database errors retry the durable job
    await tx`rollback to savepoint review_start`;
    for (const s of launch) { delete s.taskId; s.failure = error.message; }
    await ask(at, change, run, "failure", error.message);
    return [];
  }
  await save(at, change, run);
  if (restored && (change.lastError === KEY_WAIT || change.lastError === heldReview())) await note(tx, service.clock, change.changeId, "The workspace key is available. The assigned review is queued.");
  await refresh(tx, service.clock.now(), change, false, (await reports(tx, change, run)).lanes, run.earlier);
  return launch.map((s) => s.taskId!);
}

function limitMessage(change: Change, why: string) {
  return `${why} Step in with the writer or grant one more round with review_choose (${change.repo}#${change.prNumber}, choice: round).`;
}

export async function askLimit(at: At, change: Change, reason: string | StoredFinding[], current?: Run) {
  const previous = await notifiedLimit(at.tx, change);
  const run = current ?? (previous && await runOf(at.tx, change.changeId));
  const panel = run && panelKey(change, run);
  const prior = previous?.panel === panel ? previous?.keys : undefined;
  const partial = Array.isArray(reason);
  if (!partial && !prior) return askReviewLead(at, change, limitMessage(change, reason));
  if (!run || !panel) return;
  const keys = new Set(prior);
  const fresh = (partial ? reason : openFindings(run)).filter((finding) => {
    const key = findingKey(finding);
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
  if (!fresh.length) {
    if (!partial) await askReviewLead(at, change, limitMessage(change, reason));
    return;
  }
  const message = partial ? "A reviewer is paused on usage at the round limit. No writer handoff. Wait for the full review before using review_choose to grant another round." : limitMessage(change, reason);
  const claims = fresh.map((finding) => oneLine(redact(finding.claim), Math.max(40, Math.floor(300 / fresh.length)))).join("; ");
  const text = `${message} Read review_read for ${change.repo}#${change.prNumber} at ${change.headSha.slice(0, 12)}. New blockers: ${claims}`;
  return askReviewLead(at, change, text, partial ? { panel, keys: [...keys] } : undefined);
}

export async function bindWriter(at: At, change: Change, current?: Run) {
  const { tx } = at;
  const run = current ?? await runOf(tx, change.changeId);
  if (!run) return;
  run.writer = change.taskId;
  delete run.sent;
  if (run.deliveryFailure || run.pending?.why.startsWith("Could not send blockers to the writer:")) {
    delete run.deliveryFailure;
    delete run.pending;
    await answered(tx, change.changeId);
  }
  await tx`delete from train_findings_unsent where change_id = ${change.changeId}`;
  await save(at, change, run);
}

export async function settle(at: At, change: Change, patchId: string): Promise<void> {
  const { tx, service } = at;
  const run = await runOf(tx, change.changeId);
  if (!run) return;
  const writer = await records.currentWriter(tx, change);
  if (writer && writer !== change.taskId && (await at.deps.host.task(tx, change.taskId!))?.state === "cancelled") {
    // No lead named it: a later push still takes the PR over, whichever agent was started first.
    const binding = { taskId: writer, writerAfter: 0 };
    await update(tx, service.clock, change.changeId, undefined, (row) => ({ ...row, ...binding }));
    Object.assign(change, binding);
    await bindWriter(at, change, run);
  }
  if (run.pending || run.sent) return;
  const moved = run.patchId !== patchId || run.headSha !== change.headSha;
  const held = (await getCouncil(tx, change.changeId))?.needsYou;
  if (moved && !held) return;
  if (held && (held.limit !== "rounds" || held.patchId !== run.patchId || held.headSha !== run.headSha ||
      run.settled || !run.slots.length || run.slots.some((slot) => !slot.reportId))) return;
  if (runHeld(run)) return;
  // Nor does a roster without the earlier writer's required reviewers: it takes them, and the train starts them.
  if (!moved && await inherit(tx, service.clock.now(), change, run)) return;
  const result = await reports(tx, change, run);
  const fixing = run.fixIncomplete && result.omissions;
  if (moved || (!result.all && !fixing)) {
    if (held) await refresh(tx, service.clock.now(), change, false, result.lanes, await remaining(tx, change, run));
    return;
  }
  const recipient = writer ? { ...change, taskId: writer } : change;
  const partial = await delivery(tx, recipient);
  if (partial?.queued) return;
  const clock = service.clock;
  if (run.deliveryFailure) {
    delete run.deliveryFailure;
    await answered(tx, change.changeId);
  }
  // The lead can send every claim for fixes, but only a complete review can settle a round.
  if (fixing) {
    const open = await remaining(tx, change, run);
    await sendFindings(at, recipient, run, new Set(partial?.keys), open);
    run.sent = true;
    await save(at, change, run);
    await refresh(tx, clock.now(), change, false, result.lanes, open);
    return;
  }
  const decided = !!run.settled;
  if (!run.settled) {
    const round = await putRound(tx, change.changeId, patchId, run.headSha, undefined, result.merged.map(toStoredFinding), clock.now(), !held, run.retained);
    run.settled = round.findings;
  }
  const must = openFindings(run);
  const rec = await getCouncil(tx, change.changeId);
  const limit = MAX_ROUNDS + (rec?.extraRounds ?? 0);
  const atCap = !decided && must.length > 0 && (rec?.round ?? 0) >= limit;
  const previous = atCap ? (await listRounds(tx, change.changeId)).at(-2) : undefined;
  const progress = must.length < (previous?.findings.filter((finding) => finding.bucket === "must").length ?? 0);
  if (progress) await tx`update review_councils set extra_rounds = extra_rounds + 1 where change_id = ${change.changeId}`;
  if (atCap && !progress) {
    const why = `${must.length} must-fix findings still open after ${limit} rounds.`;
    await setNeedsYou(tx, change.changeId, { limit: "rounds", why, patchId, headSha: run.headSha, atMs: held?.atMs ?? clock.now(), leadAsked: true }, clock.now());
    await note(tx, clock, change.changeId, `${ROUND_LIMIT_PREFIX}${why}`);
    await askLimit(at, change, why, run);
  } else if (must.length && !decided && !change.taskId) {
    await ask(at, change, run, "dispute", "No writer for this PR. Choose fix and arrange a fix for all open claims or request an evidence-based recheck.");
    return;
  } else if (must.length && !decided && (partial?.failure || result.disputed || result.lanes.some((l) => l.verdict === "approved"))) {
    await ask(at, change, run, "dispute", `${partial?.failure ? `${partial.failure} ` : ""}Read the open findings and evidence. Group duplicates for the writer, send all for fixes, or request an independent recheck with a reason.`);
    return;
  } else if (must.length) {
    await sendFindings(at, recipient, run, new Set(partial?.keys));
  }
  run.sent = true;
  await save(at, change, run);
  await schedulePanelPost(tx, change.changeId, patchId, run.headSha);
  await refresh(tx, clock.now(), change, true, result.lanes);
}

function findingKey({ path, line, endLine, claim, evidence, repro }: StoredFinding): string {
  return createHash("sha256").update(JSON.stringify([path, line, endLine, claim, evidence, repro?.command, repro?.output, repro?.test])).digest("hex");
}

async function askDelivery(at: At, change: Change, run: Run, why: string): Promise<false> {
  if (!run.deliveryFailure) {
    run.writer = change.taskId;
    run.deliveryFailure = { kind: "dispute", request: randomUUID(), why: `${why} Choose fix to retry delivery. Independent review is still in progress.` };
    await save(at, change, run);
    await note(at.tx, at.service.clock, change.changeId, `${NEEDS_YOU_PREFIX}${run.deliveryFailure.why}`);
  }
  return askDecision(at, change, run, `Read review_read for ${change.prUrl}. If it offers a delivery decision, answer it with review_plan. ${run.deliveryFailure.why}`);
}

async function sendEarly(at: At, change: Change, run: Run, author: string, result: Awaited<ReturnType<typeof reports>>, atLimit: boolean) {
  const { tx, service } = at;
  if (!change.patchId) return;
  const receipt: Delivery = await delivery(tx, { ...change, taskId: author }) ?? { author, patchId: change.patchId, keys: [] };
  if (receipt.queued || (atLimit && receipt.failure)) return;
  if (receipt.failure) return await askDelivery(at, change, run, receipt.failure);
  const keys = new Set(receipt.keys);
  const findings: StoredFinding[] = [];
  for (const merged of result.merged) {
    if (merged.bucket !== "must") continue;
    const finding = toStoredFinding(merged);
    if (!finding.evidence?.trim() && !finding.repro) continue;
    const key = findingKey(finding);
    if (keys.has(key)) continue;
    keys.add(key);
    findings.push(finding);
  }
  if (!findings.length) return;
  if (atLimit) {
    if (!await activeLimitWriter(tx, change, at.deps.host)) return;
    return await askLimit(at, change, findings, run);
  }
  const details = findings.map((finding) => findingText(asFinding(finding), undefined, finding.by));
  const text = fixYourPr(await prompts.forTask(tx, change.projectRef, author), change,
    `review at ${change.headSha.slice(0, 12)} found ${details.length} must-fix so far; independent review is still in progress`,
    [...details, "Read these findings again with review_read."].join("\n"));
  await tx`savepoint review_partial`;
  try {
    const { request } = await queueMessage(tx, service.clock, change.projectRef, author, text, change);
    if (request) receipt.queued = { request, keys: [...keys].slice(receipt.keys.length) };
    else receipt.keys = [...keys];
    await tx`release savepoint review_partial`;
  } catch (error) {
    if (!(error instanceof ToolError || error instanceof WriteError)) throw error;
    await tx`rollback to savepoint review_partial`;
    receipt.failure = `Could not send blockers to the writer: ${redact(error.message).slice(0, 300)}.`;
    await askDelivery(at, change, run, receipt.failure);
  }
  // The writer has it from here, though another reviewer is still to report. One queued says so once it is delivered.
  if (!receipt.failure && !receipt.queued) await note(tx, service.clock, change.changeId, sentEarly(change, receipt));
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${change.changeId}, 'review_partial', ${change.repo}, ${change.headSha}, ${service.clock.now()}, ${JSON.stringify(receipt)})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
}

async function sendFindings(at: At, change: Change, run: Run, sent: Set<string>, must = openFindings(run)) {
  const { tx, service } = at;
  const author = change.taskId;
  const waiting = `${BLOCKED_PREFIX}review found ${must.length} must-fix at ${change.headSha.slice(0, 12)}`;
  if (!author) {
    await note(tx, service.clock, change.changeId, `${waiting}; the lead is arranging a fix`);
    return;
  }
  const unsent = sent.size ? must.filter((finding) => !sent.has(findingKey(finding))) : must;
  if (!unsent.length) {
    await note(tx, service.clock, change.changeId, `${waiting}; sent to ${author}`);
    return;
  }
  const groups = run.groups?.map(({ ids }) => `Same issue: ${ids.join(", ")}.`) ?? [];
  const details = [...groups, ...unsent.map(display), "Read these findings again with review_read."].join("\n");
  const text = fixYourPr(await prompts.forTask(tx, change.projectRef, author), change, `review at ${change.headSha.slice(0, 12)} found ${unsent.length} must-fix`, details);
  await note(tx, service.clock, change.changeId, `${waiting}; sending them to ${author}`);
  await tx`insert into train_findings_unsent (change_id, author, waiting, text, tries, next_ms) values (${change.changeId}, ${author}, ${waiting}, ${text}, 0, ${service.clock.now()})
    on conflict (team_id, change_id) do update set author = excluded.author, waiting = excluded.waiting, text = excluded.text, tries = 0, next_ms = excluded.next_ms`;
}

/** A permanent refusal needs a decision. A network failure stays in the transport outbox. */
export async function handoffFailed(at: At, change: Change, why: string) {
  const run = await runOf(at.tx, change.changeId);
  if (!run || run.headSha !== change.headSha || run.patchId !== change.patchId) return false;
  if (run.fixIncomplete) {
    delete run.sent;
    delete run.fixIncomplete;
    await ask(at, change, run, "failure", `Could not send blockers to the writer: ${why}. Choose fix to retry delivery or retry the incomplete review.`);
    return true;
  }
  if (!run.settled || !openFindings(run).length) return false;
  delete run.sent;
  await ask(at, change, run, "dispute", `Could not send blockers to the writer: ${why}. Arrange a fix or request a recheck.`);
  return true;
}

/** Old post jobs cannot post a newer head's verdict or turn an incomplete run into a clean comment. */
export async function verdict(tx: Tx, change: Change, patchId: string, sha: string) {
  const run = await runOf(tx, change.changeId);
  if (run?.patchId !== patchId || run.headSha !== sha || !run.sent || !run.settled) return;
  const must = openFindings(run);
  const notes = run.settled.filter((f) => f.bucket !== "must");
  const parts: string[] = [];
  for (const slot of run.slots) if (slot.substitutedFor) {
    parts.push(`Reviewer ${slot.model} replaced ${slot.substitutedFor} at ${slot.effort} effort after a usage or credit limit.`);
  }
  if (!must.length && !notes.length) parts.push("No blocking findings.");
  if (must.length) parts.push(`Must fix:\n${must.map(display).join("\n")}`);
  if (notes.length) parts.push(`Notes:\n${notes.map(display).join("\n")}`);
  return { text: parts.join("\n\n"), blocking: must.length, nonBlocking: notes.length };
}
