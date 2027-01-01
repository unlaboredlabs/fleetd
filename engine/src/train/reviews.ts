// One gate per Change, serialized by gate:<change> in Postgres. Admission and the pass read GitHub
// outside transactions. A launch commits all reviewer tasks with their assignments; a verdict commits
// with its binding. The same check runs on the pass, alongside CI and just before a merge.
import type { Change, ChangeReview } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { carries, filesOf, type Rebased } from "fleetd/hub/reviews/carry";
import { findingsMessage } from "fleetd/hub/reviews/rules";
import { encode, prKey, readVerdict, refusePlaceholder, type ReviewVerdict } from "fleetd/hub/reviews/verdict_input";
import { companyOf } from "fleetd/shared/ai_models";
import { isOwn } from "fleetd/shared/git_host";
import { isoMs } from "fleetd/hub/store/time";
import { prLeft, prNote } from "fleetd/hub/train/events";
import { BLOCKED_WAKE_MS, REVIEW_WAIT_MS, RULES_HELD, timedOut } from "fleetd/hub/train/notes";
import { fixYourPr } from "fleetd/hub/train/prompts";
import { cachedServed, type ServedModels, servedModels } from "../projects/models.ts";
import { FRESH_MS } from "fleetd/hub/reviews/people_rules";
import { isDraft, WAIT_BLOCKED, WAIT_FIXING } from "fleetd/hub/train/states";
import { redact } from "fleetd/shared/redact";
import { ToolError } from "fleetd/shared/errors";
import { addJob, append, outsideJob, type Service, type Tx } from "../area.ts";
import { pullAt } from "../github/told.ts";
import { jobBackoffSeconds } from "../jobs.ts";
import { failure } from "../log.ts";
import { ADMIT_JOB, followQueued, scheduleAdmit, type TrainDeps, update } from "./changes.ts";
import { note as noteOn } from "./note.ts";
import { movedText, restack } from "./restack.ts";
import { type Admitted, BASE_IN, keepBaseIn, takeBaseIn } from "./base_in.ts";

export { ADMIT_JOB };
import { anyReverts } from "./any_host.ts";
import { take as takeLease } from "./lease.ts";
import { type Approved, classify } from "./carry.ts";
import { lock } from "./locks.ts";
import { type Gate as CouncilGate, taskMeta } from "./council.ts";
import { getCouncil, listRounds } from "./council_store.ts";
import { amendmentOf, heldReview, mandated, openFindings, runHeld, runOf, saveRun } from "./plan.ts";
import { answered, LIMIT_WAIT } from "./review_lead.ts";
import { wake } from "./wake.ts";
import { failedChecks, foundMerged, HEALED_DROP, healedDrop, isHeld, recheckCi, scheduleStep, settleMerged } from "./merge.ts";
import { proven } from "./landing.ts";
import { reviewPatchId } from "./patch_id.ts";
import { AlreadyOnBase, GithubUnavailable, type Pull } from "./host.ts";
import { landingHold } from "./how_lands.ts";
import * as own from "./own.ts";
import { ensurePeople, openOf, peopleHold, schedulePeople } from "./people.ts";
import { summaryText } from "./post.ts";
import * as panel from "./panel.ts";
import * as prompts from "./prompts.ts";
import * as records from "./records.ts";
import * as screens from "./screens.ts";
import * as stranded from "./stranded.ts";
import { UNSTARTED, unstarted } from "./unstarted.ts";
import { reviewWithoutCi } from "./no_ci.ts";
import { type RevertsGithub, undoesBase } from "./reverts.ts";
import { openBlocking } from "./review_read.ts";

/** How often a Change in review is looked at again: a reviewer that ended, a limit that reset. */
export const PASS_SECONDS = 15;
/** A Change's note when its findings' hand-off failed: what it waits for, the reviewer, the head, the author. */
const UNSENT_NOTE = /^(waiting for a new head: (T\d+) found \d+ blocking at ([0-9a-f]{7,40})); sending them to (T\d+) failed: /;
/** The waits between tries of a blocking finding's hand-off that failed: then the last, until it lands or review ends. */
export const UNSENT_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
/** How long after GitHub failed a queued Change's admit it is tried again. */
export const ADMIT_RETRY_SECONDS = 60;
export const PASS_JOB = "train.reviews";
export const KEY_PASS_JOB = "train.reviews_key";
export const FUNDING_PASS_JOB = "train.reviews_funded";
const PASS_WAIT = "review_pass";
export const SPAWN_JOB = "train.spawn";
export const RESTORED_SPAWN_JOB = "train.spawn_restored";
/**
 * The same launch, for a run with a required reviewer: a kind of its own, so a release before required reviewers never
 * runs it, as its jobs loop takes only its own kinds (../jobs.ts `claimJobs`).
 */
export const REQUIRED_SPAWN_JOB = "train.spawn_required";
const SPAWN_WAIT = "review_spawn";
const SHORT = (s: string) => s.slice(0, 12);

/** One look at the gate: in the team's transaction, with what the area was given. */
type At = panel.At;
type Gate = { ready: boolean; waitingForHead: boolean; why: string };
type Verdict = { kind: "ready"; reviews: ChangeReview[] } | { kind: "pending" } | { kind: "blocked" };

const nowMs = (at: At) => at.service.clock.now();
const note = (at: At, change: Change, text: string) => noteOn(at.tx, at.service.clock, change.changeId, text);

export async function putPatch(tx: Tx, changeId: string, sha: string, patchId: string, base: string): Promise<void> {
  await tx`insert into review_patch_ids (change_id, head_sha, patch_id, base_ref) values (${changeId}, ${sha}, ${patchId}, ${base})
    on conflict (team_id, change_id, head_sha) do update set patch_id = excluded.patch_id, base_ref = excluded.base_ref`;
}

/** The patch id of `sha` against the PR's base, from GitHub's diff. No transaction need be open. */
export async function readPatch(service: Service, team: string, deps: TrainDeps, change: Change, sha: string, base: string): Promise<string> {
  const diff = await deps.github.diff(service, team, change.repo, base, sha);
  // An empty response by itself can just mean the host hasn't produced the diff yet.
  if (!diff.trim() && !isOwn(change.prNumber)) {
    const onto = await deps.github.branchSha(service, team, change.repo, base);
    const { tree } = await deps.github.commit(service, team, change.repo, onto);
    if (tree && tree === (await deps.github.commit(service, team, change.repo, sha)).tree) throw new AlreadyOnBase(base, sha);
  }
  const id = reviewPatchId(diff);
  if (id === undefined) throw new Error(`the patch id of ${change.repo}@${SHORT(sha)}: the diff against its merge base is empty`);
  return id;
}

/** The Change's known patch ids go: its PR was pointed at another base, so each head's is read against that one. */
export async function forgetPatches(tx: Tx, changeId: string): Promise<void> {
  await tx`delete from review_patch_ids where change_id = ${changeId}`;
}

async function knownPatch(tx: Tx, changeId: string, sha: string) {
  const [row] = await tx<{ patch_id: string; base_ref: string | null }[]>`select patch_id, base_ref from review_patch_ids where change_id = ${changeId} and head_sha = ${sha}`;
  return row?.patch_id.length === 64 ? row : undefined;
}

export async function patchBase(tx: Tx, change: Pick<Change, "changeId" | "headSha" | "patchId">): Promise<string | undefined> {
  const patch = await knownPatch(tx, change.changeId, change.headSha);
  if (patch && patch.patch_id === change.patchId) return patch.base_ref ?? undefined;
  return undefined;
}

/**
 * The verdicts bound to `patchId`, as the gate and the Change take them (the hub's `gateFor`): the reviewer's, as
 * before, and the patch's panel when it has one: ready only once it settled with nothing that counts blocking; a
 * counting finding of the panel's holds the patch until a new head, as the reviewer's do.
 */
async function gateFor(tx: Tx, change: Change, patchId: string): Promise<[Gate, ChangeReview[]]> {
  // A limit holds the PR until review_choose; only a person can override it at this patch.
  const council = await getCouncil(tx, change.changeId);
  if (council?.needsYou !== undefined) return [{ ready: false, waitingForHead: true, why: council.needsYou.why }, []];
  // A run held as assigned (./plan.ts `runHeld`): never ready here, nor held for a new head.
  if (runHeld(await runOf(tx, change.changeId))) return [{ ready: false, waitingForHead: false, why: heldReview() }, []];
  const chosen = council?.choice?.patchId === patchId ? council.choice : undefined;
  if (chosen?.choice === "merge" && chosen.isPerson && chosen.headSha === change.headSha) {
    return [{ ready: true, waitingForHead: false, why: "approved via Merge as is by a person" }, [{ taskId: "merge-as-is", prHeadSha: change.headSha, patchId, blocking: 0, nonBlocking: 0 }]];
  }
  const state = await panel.state(tx, change, patchId);
  if (state) {
    if (!state.complete) return [{ ready: false, waitingForHead: false, why: "waiting for the assigned reviewers" }, []];
    const musts = state.merged.filter((m) => m.bucket === "must").length;
    if (musts) return [{ ready: false, waitingForHead: true, why: `${musts} must-fix findings holding patch ${SHORT(patchId)}` }, state.reviews];
    // A cached patch id alone never authorizes a different head. The admission or rebase
    // must have read its exact diff, even when the caller supplied a previous approval.
    if (state.reviews.some((r) => r.prHeadSha !== change.headSha)) {
      if (patchId.length !== 64 || (await knownPatch(tx, change.changeId, change.headSha))?.patch_id !== patchId) {
        return [{ ready: false, waitingForHead: false, why: "waiting for the current head" }, []];
      }
      return [{ ready: true, waitingForHead: false, why: "byte-identical diff" }, state.reviews.map((v) => ({ ...v, prHeadSha: change.headSha }))];
    }
    return [{ ready: true, waitingForHead: false, why: `review passed patch ${SHORT(patchId)}` }, state.reviews];
  }
  // An unchanged rebase is backed by the complete review, not just its first task.
  const [carried] = await tx<{ source: string }[]>`select t.patch_id as source from review_rebases r join review_tasks t on t.task_id = r.from_task
    where r.change_id = ${change.changeId} and r.patch_id = ${patchId} and r.head_sha = ${change.headSha} and r.outcome = 'unchanged' and t.change_id = r.change_id and r.from_head = t.head_sha`;
  if (carried) {
    const source = await panel.state(tx, change, carried.source);
    if (source?.complete && !source.merged.some((m) => m.bucket === "must")) {
      return [{ ready: true, waitingForHead: false, why: "unchanged rebase" }, source.reviews.map((v) => ({ ...v, prHeadSha: change.headSha, patchId }))];
    }
  }
  return [{ ready: false, waitingForHead: false, why: "awaiting review" }, []];
}

/**
 * Final pre-merge check: the Change's current patch still passes `gateFor` (no open blocking findings,
 * no unreported or still-running council lanes, and no pending proofs).
 */
export async function gateReady(tx: Tx, change: Change, base?: string): Promise<boolean> {
  if (change.patchId === undefined || (base !== undefined && await patchBase(tx, change) !== base)) return false;
  // A check on screens whose step failed twice holds it as blocking findings do (./screens.ts).
  if (await screens.failed(tx, change) || (await openOf(tx, change.prUrl))?.open.length) return false;
  return (await gateFor(tx, change, change.patchId))[0].ready;
}

/** What `review_choose` (./council.ts) does through the gate: a look now, a reviewer of the patch asked for. */
export const councilGate = (deps: TrainDeps, service: Service, team: string): CouncilGate => ({
  look: (tx, change, atMs) => schedulePass(tx, change, atMs, 0),
  ask: (tx, change, patchId) => requestReviewer({ tx, team, service, deps }, change, patchId),
  reviewing: async (tx, changeId, patchId) =>
    (await requested(tx, changeId, patchId)) || (await tx`select 1 from review_tasks where change_id = ${changeId} and patch_id = ${patchId} and role = 'reviewer' limit 1`).length > 0,
});

/** The request and job commit together. A delayed or replayed job must own this exact request. */
async function requestReviewer(at: At, change: Change, patchId: string): Promise<void> {
  if (await requested(at.tx, change.changeId, patchId)) return;
  // `why` is for the release before this one: on a rollback it reviews a Change with no plan as it
  // always did, and stands down for one with a plan.
  const run = await runOf(at.tx, change.changeId);
  const kind = run?.waitingForWorkspaceKey ? RESTORED_SPAWN_JOB : mandated(run?.slots) ? REQUIRED_SPAWN_JOB : SPAWN_JOB;
  const id = await addJob(at.tx, kind, { changeId: change.changeId, patchId, why: { kind: "first" }, keyWait: run?.waitingForWorkspaceKey });
  await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${change.changeId}, ${SPAWN_WAIT}, ${change.repo}, ${patchId}, ${nowMs(at)}, ${id})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
}

async function requested(tx: Tx, changeId: string, patchId: string, id?: string): Promise<boolean> {
  const [row] = await tx<{ state: string }[]>`select state from train_waits where change_id = ${changeId} and kind = ${SPAWN_WAIT} and head = ${patchId}`;
  // Old waiting/starting records have no assignment identity. The next pass replaces the
  // request rather than guessing which free-standing reviewer (or checker) it started.
  if (!row || row.state === "waiting" || row.state === "starting") return false;
  if (id !== undefined) return row.state === id;
  return (await tx`select 1 from jobs where job_id = ${row.state} and kind in (${SPAWN_JOB}, ${REQUIRED_SPAWN_JOB}, ${RESTORED_SPAWN_JOB})`).length > 0;
}

/** A clean rebase may carry a complete approval. Only the latest round can authorize that;
 * a partial or blocked round can never be skipped by reaching back to a clean one. */
async function approvedBefore(tx: Tx, change: Change, patchId: string): Promise<Approved | undefined> {
  const last = (await listRounds(tx, change.changeId)).at(-1);
  if (!last || last.patchId === patchId || last.headSha === change.headSha || last.findings.some((f) => f.bucket === "must")) return;
  const [gate, reviews] = await gateFor(tx, { ...change, headSha: last.headSha }, last.patchId);
  if (!gate.ready || !reviews[0] || reviews[0].taskId === "merge-as-is") return;
  return { taskId: reviews[0].taskId, head: last.headSha, patchId: last.patchId };
}

export const spawnJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { changeId, patchId, keyWait } = job.data as { changeId: string; patchId: string; keyWait?: string };
    const { db, clock } = service;
    const current = async (tx: Tx) => {
      await lock(tx, `gate:${changeId}`);
      if (!(await requested(tx, changeId, patchId, job.jobId))) return;
      const change = await records.get(tx, changeId, true);
      if (change?.patchId === patchId && ["reviewing", "rebasing", "ci", "merging"].includes(change.state)) return change;
      await tx`delete from train_waits where change_id = ${changeId} and kind = ${SPAWN_WAIT}`;
    };
    const asked = await db.transaction(team, async (tx) => {
      const change = await current(tx);
      if (!change) return;
      const lease = await takeLease(tx, service, team, `review.spawn:${changeId}`);
      if (!lease) throw new Error("Review launch already in progress.");
      return { change, lease, approved: await approvedBefore(tx, change, patchId) };
    });
    if (!asked) return;
    const { change, lease, approved } = asked;
    lease.start();
    try {
      const reading = deps.github.pull(service, team, change.repo, change.prNumber);
      // Start the optional read as soon as the PR arrives, beside the model and carry reads, outside the gate.
      const ci = reading.then((pull) => reviewWithoutCi(deps.github, service, team, change, pull)).catch(() => false);
      const [pull, served] = await Promise.all([reading, servedModels(service, team, { checked: true })]);
      let rebase: Rebased | undefined;
      if (approved) {
        try {
          rebase = await classify(deps, service, team, change, patchId, approved);
        } catch (error) {
          console.warn(`reviews: approval not carried to ${changeId}; reviewing: ${failure(error)}`);
        }
      }
      const noCi = await ci;
      const ids = await db.transaction(team, async (tx) => {
        const now = await current(tx);
        if (!now) return [];
        if (!(await lease.holds(tx))) throw new Error("Review launch lease expired.");
        await tx`delete from train_waits where change_id = ${changeId} and kind = ${SPAWN_WAIT}`;
        const at = { tx, team, service, deps };
        if (now.headSha !== change.headSha || pull.head.sha.toLowerCase() !== change.headSha || pull.draft || pull.state !== "open") return [];
        if (job.kind === RESTORED_SPAWN_JOB && (await runOf(tx, changeId))?.waitingForWorkspaceKey !== keyWait) return [];
        if ((await deps.host.workstream(tx, now.workstreamId))?.open === false) {
          await leave(at, now, "Its order closed. Enqueue it for an open order to land it.");
          return [];
        }
        const rr = rebase;
        if (rr && approved && (await approvedBefore(tx, now, patchId))?.taskId === approved.taskId) {
          await tx`insert into review_rebases (change_id, patch_id, head_sha, from_task, from_head, from_base, base, outcome, files)
            values (${changeId}, ${patchId}, ${change.headSha}, ${rr.fromTask}, ${rr.fromHead}, ${rr.fromBase}, ${rr.base}, ${rr.outcome.kind}, ${filesOf(rr.outcome)})
            on conflict (team_id, change_id, patch_id) do update set head_sha = excluded.head_sha, from_task = excluded.from_task, from_head = excluded.from_head,
              from_base = excluded.from_base, base = excluded.base, outcome = excluded.outcome, files = excluded.files`;
          if (carries(rr.outcome) && (await gateFor(tx, now, patchId))[0].ready) {
            await tx`insert into review_bindings (task_id, pr_head_sha, patch_id, blocking, non_blocking)
              select b.task_id, ${change.headSha}, ${patchId}, 0, b.non_blocking from review_bindings b join review_tasks t on t.task_id = b.task_id
              where t.change_id = ${changeId} and b.patch_id = ${approved.patchId} and t.role in ('reviewer','panel')
              on conflict (team_id, task_id, pr_head_sha) do nothing`;
            if (now.state === "reviewing") await look(at, now);
            return [];
          }
        }
        const tasks = await panel.start(at, now, patchId, pull, served, noCi);
        if (!tasks.length && !keyWait && (await runOf(tx, changeId))?.waitingForWorkspaceKey) await schedulePass(tx, now, service.clock.now());
        return tasks;
      });
      // A slow launch never holds a gate or delays the other reviewers. retryDue covers a crash here.
      await Promise.all(ids.map((id) => deps.reviewers.start(service, team, id)));
    } finally {
      await lease.release();
    }
  });

/** The Change is at `patchId` now: its reviewers of an older patch that gave no verdict are stopped. */
async function supersede(at: At, change: Change, patchId: string): Promise<void> {
  const stale = await at.tx<{ task_id: string }[]>`
    update review_tasks t set role = 'superseded' where change_id = ${change.changeId} and patch_id <> ${patchId} and role in ('reviewer', 'limited', 'panel', 'panel_limited')
      and not exists (select 1 from review_bindings b where b.task_id = t.task_id) returning task_id`;
  for (const { task_id: taskId } of stale) {
    if (!(await screens.live(at, taskId))) continue;
    const reason = `Superseded: ${change.repo}#${change.prNumber} has a new head ${SHORT(change.headSha)}; its reviewer reviews that.`;
    // Stopped by a job of its own: a stop waits on the reviewer's machine, which no transaction here may.
    await addJob(at.tx, CANCEL_JOB, { taskId, projectRef: change.projectRef, reason });
  }
}

export const CANCEL_JOB = "train.cancel";

/**
 * `train.cancel`: stops a superseded reviewer through the tasks area, with no transaction open. One its machine
 * couldn't stop is tried again on the frame's backoff; what it says later counts for nothing either way.
 */
export const cancelJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { taskId, projectRef, reason } = job.data as { taskId: string; projectRef: Change["projectRef"]; reason: string };
    try {
      await deps.reviewers.cancel(service, team, projectRef, taskId, reason);
    } catch (error) {
      // Not this project's any more (removed): nothing to stop.
      if (error instanceof ToolError && error.code === "not_found") return;
      throw error;
    }
  });

// A no-op handler for older `train.nudge` jobs: a reviewer restarts on its lead's decision.
export const NUDGE_JOB = "train.nudge";
export const nudgeJob = outsideJob(async () => {});

/** Re-enqueue can request a recheck, never clear a finding or waive a missing report. */
export async function resolve(tx: Tx, team: string, service: Service, deps: TrainDeps, change: Change): Promise<string | undefined> {
  const patchId = change.patchId;
  if (!patchId || (await getCouncil(tx, change.changeId))?.needsYou) return;
  if (!(await gateFor(tx, change, patchId))[0].waitingForHead) return;
  const at = { tx, team, service, deps };
  await clearBlocked(at, change, patchId);
  await requestReviewer(at, change, patchId);
  await schedulePass(tx, change, nowMs(at));
  return "Enqueued again: the reviewers will recheck the open findings.";
}

/** Marks prior review/panel tasks on `(changeId, patchId)` resolved so a fresh review can start for the current head. */
async function clearBlocked(at: At, change: Change, patchId: string): Promise<void> {
  const { tx } = at;
  const { changeId } = change;
  const run = await runOf(tx, changeId);
  const slots = run && !runHeld(run) ? panel.replacements(run) : undefined;
  await tx`update review_tasks set role = 'resolved' where change_id = ${changeId} and (
      (patch_id = ${patchId} and role in ('reviewer', 'tools_failed', 'limited'))
      or task_id in (select task_id from review_bindings where patch_id = ${patchId} and blocking > 0))`;
  await tx`delete from review_stalls where change_id = ${changeId} and patch_id = ${patchId}`;
  await tx`delete from review_blocked where change_id = ${changeId} and patch_id = ${patchId}`;
  // The panel starts afresh beside the new reviewer.
  if (run && slots) {
    await tx`update review_tasks set role = 'resolved' where change_id = ${changeId} and patch_id = ${patchId} and role = 'panel'`;
    await saveRun(tx, changeId, { ...amendmentOf(run), patchId, headSha: run.headSha, previous: run.headSha, writer: run.writer ?? change.taskId, slots, earlier: openFindings(run) }, nowMs(at));
  }
  await tx`delete from train_waits where change_id = ${changeId} and kind = ${WAIT_BLOCKED}`;
}

/** Whether every active bound verdict on `(changeId, patchId)` reviewed a different head than `headSha`. */
async function blockedOnOtherHead(tx: Tx, changeId: string, patchId: string, headSha: string): Promise<boolean> {
  const heads = await tx<{ pr_head_sha: string }[]>`
    select distinct b.pr_head_sha from review_bindings b join review_tasks t on t.task_id = b.task_id
    where t.change_id = ${changeId} and b.patch_id = ${patchId} and t.role not in ('resolved', 'superseded')`;
  return heads.length > 0 && heads.every((h) => h.pr_head_sha !== headSha);
}

/** Where the review of the Change's patch stands, starting what it lacks. Under the gate's lock. */
async function round(at: At, change: Change, patchId: string, served?: ServedModels): Promise<Verdict> {
  const s = served ?? cachedServed(at.service, at.team);
  // The check on screens of its patch starts, or takes in what its runs found, beside its review (./screens.ts).
  await screens.look(at, change, patchId);
  await supersede(at, change, patchId);
  await panel.settle(at, change, patchId);
  const held = (await getCouncil(at.tx, change.changeId))?.needsYou;
  if (held) {
    await panel.askLimit(at, change, held.why);
    return { kind: "blocked" };
  }
  const [before, reviews] = await gateFor(at.tx, change, patchId);
  if (before.ready || before.waitingForHead) {
    if (before.ready) return { kind: "ready", reviews };
    if (await blockedOnOtherHead(at.tx, change.changeId, patchId, change.headSha)) {
      await clearBlocked(at, change, patchId);
      await requestReviewer(at, change, patchId);
      return { kind: "pending" };
    }
    return { kind: "blocked" };
  }
  if (!(await requested(at.tx, change.changeId, patchId)) && (await panel.advance(at, change, patchId, s))) {
    await requestReviewer(at, change, patchId);
  }
  return { kind: "pending" };
}

/** The Change is ready for the train: its clean reviews added to it (the hub's `setReady`). */
export async function setReady(at: At, change: Change, reviews: ChangeReview[]): Promise<Change | undefined> {
  await answered(at.tx, change.changeId);
  const ready = await update(at.tx, at.service.clock, change.changeId, ["queued", "reviewing", "needs_rebase", "ci_failed"], (c) => {
    const { lastError: _, ...rest } = c;
    const list = [...rest.reviews];
    for (const r of reviews) if (!list.some((x) => x.taskId === r.taskId && x.prHeadSha === r.prHeadSha && x.patchId === r.patchId)) list.push(r);
    return { ...rest, state: "ready", reviews: list };
  });
  if (!ready) return undefined;
  // The repo's train takes it from here (the hub's kick).
  await scheduleStep(at.tx, ready.repo, nowMs(at));
  const r = ready.projectRef;
  await append(at.tx, at.service.clock, {
    at: isoMs(nowMs(at)),
    type: "change.ready",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `${ready.changeId} ready for the train: ${ready.repo}#${ready.prNumber}`,
    data: { changeId: ready.changeId, workstreamId: ready.workstreamId },
  });
  return ready;
}

/**
 * The Change's next pass is a new job; any older one ends when it finds it isn't the Change's. `unread` counts the
 * reads of its PR GitHub didn't answer in a row, which the next pass carries.
 */
export async function schedulePass(tx: Tx, change: Change, atMs: number, inSeconds = PASS_SECONDS, unread = 0, checkHead?: string): Promise<void> {
  const kind = (await runOf(tx, change.changeId))?.waitingForWorkspaceKey ? KEY_PASS_JOB : PASS_JOB;
  const jobId = await addJob(tx, kind, { changeId: change.changeId, ...(unread > 0 ? { unread } : {}), ...(checkHead ? { checkHead } : {}) }, inSeconds);
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${PASS_WAIT}, ${change.repo}, ${jobId}, ${atMs}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`;
}

/** After a read of people's reviews (./people.ts): a Change whose patch is reviewed clean gets the gate's look now. */
export async function lookAt(tx: Tx, team: string, service: Service, deps: TrainDeps, change: Change): Promise<void> {
  if (change.patchId === undefined || !(await gateFor(tx, change, change.patchId))[0].ready) return;
  await look({ tx, team, service, deps }, change, { keep: true });
}

/**
 * Whether the Change's pass is under way, or due within PASS_SECONDS: one put in its place would end it with nothing
 * kept of what it read, and the next say why the Change is held that much later.
 */
const passComing = async (tx: Tx, changeId: string) =>
  (await tx`select 1 from jobs j join train_waits w on w.head = j.job_id::text where w.change_id = ${changeId} and w.kind = ${PASS_WAIT}
    and (j.claim is not null or greatest(j.due_at, j.leased_until) <= now() + make_interval(secs => ${PASS_SECONDS}))`).length > 0;

/** The `train_waits` kind that keeps the patch whose re-review outlasted `REVIEW_WAIT_MS` once in the train. */
const OVERDUE_WAIT = "review_overdue";

/**
 * A Change in review, approved at an earlier patch, whose re-review is at work: it may go through the train meanwhile,
 * its re-review alongside its CI (the hub's train/batch.ts `rereviewing` and the gate's `rereview`). Not once that
 * re-review outlasted `REVIEW_WAIT_MS` in the train, nor while a person's review on GitHub or blocking findings hold it.
 */
export async function rereviewing(tx: Tx, team: string, service: Service, deps: TrainDeps, change: Change): Promise<boolean> {
  const patchId = change.patchId;
  if (change.state !== "reviewing" || patchId === undefined) return false;
  if (!change.reviews.some((r) => r.blocking === 0 && r.patchId !== patchId)) return false;
  if ((await tx`select 1 from train_waits where change_id = ${change.changeId} and kind = ${OVERDUE_WAIT} and head = ${patchId}`).length > 0) return false;
  if (((await openOf(tx, change.prUrl))?.open.length ?? 0) > 0) return false;
  if ((await gateFor(tx, change, patchId))[0].waitingForHead) return false;
  const at: At = { tx, team, service, deps };
  const tasks = await tx<{ task_id: string }[]>`select task_id from review_tasks t where change_id = ${change.changeId} and patch_id = ${patchId}
    and role in ('reviewer', 'panel') and not exists (select 1 from review_bindings b where b.task_id = t.task_id)`;
  for (const t of tasks) if (await screens.live(at, t.task_id)) return true;
  return false;
}

/**
 * The gate's look at a Change in the train whose patch isn't reviewed clean yet (the hub's `review` and `again` from
 * the train): ready once a clean verdict is bound to its patch and a fresh read shows no person's review open on its PR;
 * blocked by findings or by a person's review, which send it back to review; pending meanwhile. Starts what the review
 * lacks, as a pass does. Under the gate's lock, in the caller's transaction.
 */
export async function alongside(tx: Tx, team: string, service: Service, deps: TrainDeps, change: Change): Promise<Verdict> {
  if (change.patchId === undefined) return { kind: "pending" };
  await lock(tx, `gate:${change.changeId}`);
  const at: At = { tx, team, service, deps };
  await ensurePeople(tx, change.repo, nowMs(at));
  const v = await round(at, change, change.patchId);
  if (v.kind !== "ready") return v;
  const read = await openOf(tx, change.prUrl);
  if (!read || nowMs(at) - read.readMs >= FRESH_MS) {
    await schedulePeople(tx, change.repo, nowMs(at));
    return { kind: "pending" };
  }
  if (read.open.length > 0) return { kind: "blocked" };
  // In the train already, a check still at work holds nothing; one whose step failed twice sends it back (the hub's `unlessScreens`).
  return (await screens.hold(at, change)) === "blocked" ? { kind: "blocked" } : v;
}

/** The words of a re-review that didn't finish within `REVIEW_WAIT_MS` of green CI (the hub's train/service.ts `reviewOverdue`, not exported). */
const overdueText = (headSha: string) =>
  `CI passed on ${SHORT(headSha)}, but its re-review didn't finish within ${Math.floor(REVIEW_WAIT_MS / 60_000)} min; it waits in review, out of the line, and merges once the review is clean`;

/** The Change's re-review outlasted `REVIEW_WAIT_MS` after its CI passed: its patch rides the train no more. Why. */
export async function overdue(tx: Tx, change: Change, atMs: number): Promise<string> {
  if (change.patchId !== undefined) {
    await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${OVERDUE_WAIT}, ${change.repo}, ${change.patchId}, ${atMs}, 'told')
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`;
  }
  return overdueText(change.headSha);
}

/** The gate's look at a Change in review, under its lock: ready, or its next pass set (after `again`, when given; `keep`: only where none is coming). */
async function look(at: At, change: Change, again?: { inSeconds?: number; unread?: number; keep?: true }, served?: ServedModels): Promise<void> {
  if (change.patchId === undefined) return;
  // People's reviews on GitHub of the repo are read while a Change of it is in review.
  await ensurePeople(at.tx, change.repo, nowMs(at));
  const v = await round(at, change, change.patchId, served);
  // A clean patch is ready only once a fresh read shows no person's review open on its PR (the hub's `unlessHeld`), and
  // its check on screens lets it go (the hub's `unlessScreens`).
  if (v.kind === "ready" && !(await peopleHold(at, change)) && (await screens.hold(at, change)) === "go" && (await setReady(at, change, v.reviews))) {
    await at.tx`delete from train_waits where change_id = ${change.changeId} and kind = ${PASS_WAIT}`;
    return;
  }
  if (again?.keep && (await passComing(at.tx, change.changeId))) return;
  await schedulePass(at.tx, change, nowMs(at), again?.inSeconds, again?.unread);
}

async function reviewsForBase(tx: Tx, change: Change, headSha: string, patchId: string, base: string, now: number): Promise<ChangeReview[]> {
  const { changeId } = change;
  const run = await runOf(tx, changeId);
  if (!run || await patchBase(tx, { changeId, ...run }) === base) return change.reviews;
  if (!run.previous && run.patchId === patchId && run.settled && !openFindings(run).length) return change.reviews;
  const amendment = amendmentOf(run);
  const earlier = await panel.remaining(tx, change, run, amendment.retained);
  await panel.retire(tx, change, run.slots.flatMap((slot) => slot.taskId ? [slot.taskId] : []));
  await saveRun(tx, changeId, { ...amendment, patchId, headSha, writer: change.taskId, slots: panel.replacements(run), earlier }, now);
  return change.reviews.filter((review) => review.patchId !== patchId);
}

/**
 * `train.admit`: a queued Change's head, brought up to date with its base first (./base_in.ts), and its patch id are
 * read from GitHub, and it goes to review (the hub's `admit` and `toGate`). What GitHub didn't answer, or an empty diff, is noted on the Change as the hub notes it, and
 * the admit is tried again `ADMIT_RETRY_SECONDS` later, as the hub's next pass tries it: the Change never stays
 * queued with nothing left to take it on. A head that would undo work already on its base (./reverts.ts, read
 * through `undo`) goes back to its author instead, as the hub's `toGate` sends it back.
 */
export const admitJob = (deps: TrainDeps, undo: RevertsGithub = anyReverts()) =>
  outsideJob(async ({ team, service }, job) => {
    const { changeId, failures = 0 } = job.data as { changeId: string; failures?: number };
    const { db, clock } = service;
    const change = await db.transaction(team, (tx) => records.get(tx, changeId));
    if (!change || change.state !== "queued" || isDraft(change)) return;
    // GitHub first, with no transaction open: the head, and its patch id unless it is known.
    let headSha = change.headSha;
    let patchId: string;
    let base: string;
    let admitted: Admitted;
    let moved: SentBack | undefined;
    try {
      const pull = await deps.github.pull(service, team, change.repo, change.prNumber);
      headSha = pull.head.sha.toLowerCase();
      if (pull.merged) {
        const settled = await foundMerged(deps, service, team, (work) => db.transaction(team, (tx) => work({ tx, team, service, deps })), change, pull);
        if (!settled) await db.transaction(team, (tx) => scheduleAdmit(tx, change, ADMIT_RETRY_SECONDS));
        return;
      }
      // Closed or turned back into a draft since it was queued: no patch or reviewer needed.
      if (pull.state === "closed" || (pull.draft && pull.state === "open")) {
        await db.transaction(team, (tx) => followQueued(tx, clock, change, pull));
        return;
      }
      const hold = await landingHold(service, team, change, !change.lastError?.startsWith(RULES_HELD));
      if (hold) {
        await db.transaction(team, async (tx) => {
          const now = await records.get(tx, changeId, true);
          if (!now || now.state !== "queued" || isDraft(now)) return;
          if (now.lastError !== hold) await noteOn(tx, clock, changeId, hold);
          await scheduleAdmit(tx, now, ADMIT_RETRY_SECONDS);
        });
        return;
      }
      // Based on a branch that landed: pointed at where it went before it is reviewed, its patch read against that
      // base (./restack.ts). One held there is reviewed as it is; the step holds it out of CI and merging.
      const restacked = await restack(deps, service, team, change, pull);
      if (restacked.kind === "moved") {
        await db.transaction(team, (tx) => forgetPatches(tx, changeId));
        moved = { change, text: movedText(change, restacked) };
        // Retargeting invalidates the landing commit. Prepare it on the new base before waiting on its CI.
        if (isOwn(change.prNumber)) {
          await db.transaction(team, (tx) => scheduleAdmit(tx, change));
          if (change.taskId !== undefined) await tellBack(deps, service, team, moved);
          return;
        }
      } else if (restacked.kind === "held") await db.transaction(team, (tx) => update(tx, clock, changeId, ["queued"], (c) => ({ ...c, lastError: restacked.note })));
      base = restacked.kind === "moved" ? restacked.onto : pull.base.ref;
      const taken = restacked.kind === "live" ? await takeBaseIn(deps, service, team, change, pull) : { sha: pull.head.sha.toLowerCase() };
      // Pushed to meanwhile: that head is admitted instead.
      if (!taken) {
        await db.transaction(team, (tx) => scheduleAdmit(tx, change));
        return;
      }
      admitted = taken;
      headSha = admitted.sha;
      if (!admitted.conflict) {
        const cached = await db.transaction(team, (tx) => knownPatch(tx, changeId, headSha));
        patchId = cached?.base_ref === base ? cached.patch_id : await readPatch(service, team, deps, change, headSha, base);
      }
    } catch (error) {
      const back = await db.transaction(team, async (tx) => {
        // A sweep may have taken it off the train while GitHub was answering.
        await lock(tx, `gate:${changeId}`);
        const now = await records.get(tx, changeId, true);
        if (!now || now.state !== "queued" || isDraft(now)) return;
        let reason = (error as Error).message;
        if (error instanceof AlreadyOnBase) {
          const done = await finishEmpty(tx, service, now, error);
          if (done) return done;
          reason = "The change moved or its landing is still unconfirmed.";
        }
        const attempts = error instanceof GithubUnavailable ? failures : failures + 1;
        if (isOwn(now.prNumber) && attempts >= 3) {
          return await rebaseBack(tx, service, now, headSha, [`could not be prepared after three attempts: ${reason}`, ""]);
        }
        await note({ tx, team, service, deps }, now, `reviews: ${reason}`);
        await addJob(tx, ADMIT_JOB, { changeId, failures: attempts }, ADMIT_RETRY_SECONDS);
      });
      if (back) await tellBack(deps, service, team, back);
      return;
    }
    // Before the gate, with no transaction open: whether the head puts files back to older versions of its base's.
    const undoes = admitted.conflict ? undefined : await undoesBase(service, team, { changeId, repo: change.repo, prNumber: change.prNumber, headSha }, undo);
    const back = await db.transaction(team, async (tx) => {
      await lock(tx, `gate:${changeId}`);
      // Still queued, as it was read: whatever moved it meanwhile wins.
      const now = await records.get(tx, changeId, true);
      if (!now || now.state !== "queued" || isDraft(now)) return undefined;
      if (admitted.conflict) return await rebaseBack(tx, service, now, headSha, [`conflicts with ${base}`, ""]);
      if (undoes) return await rebaseBack(tx, service, now, headSha, undoes);
      const reviews = await reviewsForBase(tx, now, headSha, patchId, base, clock.now());
      await putPatch(tx, changeId, headSha, patchId, base);
      await keepBaseIn(tx, now, admitted);
      const reviewing = await update(tx, clock, changeId, ["queued"], (c) => {
        const { lastError: _, ...rest } = c;
        return { ...rest, headSha, patchId, reviews, state: "reviewing" };
      });
      if (reviewing) await look({ tx, team, service, deps }, reviewing);
      return undefined;
    });
    // Its author hears of it once the Change is parked, or its PR moved: the tasks area writes in transactions of its own.
    if (back) await tellBack(deps, service, team, back);
    if (moved && change.taskId !== undefined) await tellBack(deps, service, team, moved);
  });

/** A Change sent back before review, and the message for its author. */
type SentBack = { change: Change; text: string };

/** End this entry once. Only fleetd's own change closes: a GitHub close cannot be pinned to the head. */
async function finishEmpty(tx: Tx, service: Service, change: Change, result: AlreadyOnBase): Promise<SentBack | undefined> {
  const { repo, prNumber, changeId } = change;
  if (isOwn(prNumber)) {
    if (!(await own.canStop(tx, repo, prNumber))) return;
    const current = await own.get(tx, repo, prNumber);
    if (!current || current.closedMs !== undefined || current.tip !== result.tip || current.base !== result.base) return;
    await own.withdraw(tx, repo, prNumber, service.clock.now());
  }
  const done = await update(tx, service.clock, changeId, [change.state], (c) => ({ ...c, state: "abandoned", headSha: result.head, lastError: result.message }));
  if (!done) return;
  await clearReviewWaits(tx, changeId);
  const next = isOwn(prNumber) ? "The change is closed." : "The pull request is still open. Close it if there is no more work.";
  return { change: done, text: `${change.prUrl} left the merge train. ${result.message} ${next}` };
}

/**
 * Parks a queued Change whose head `headSha` conflicts with or would undo work on its base: it
 * needs a rebase, with no patch reviewed, its `change.needs_rebase` event, and the hub's `fixYourPr` message for its
 * author, in the team's own words for it, with the PR's open findings after the details.
 */
async function rebaseBack(tx: Tx, service: Service, now: Change, headSha: string, [why, details]: [string, string]): Promise<SentBack | undefined> {
  const parked = await update(tx, service.clock, now.changeId, ["queued"], (c) => {
    const { patchId: _, ...rest } = c;
    return { ...rest, headSha, state: "needs_rebase", lastError: records.errorText(why) };
  });
  if (!parked) return undefined;
  const r = parked.projectRef;
  await append(tx, service.clock, {
    at: isoMs(service.clock.now()),
    type: "change.needs_rebase",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `${parked.changeId} needs a rebase: ${why}`,
    data: { changeId: parked.changeId, workstreamId: parked.workstreamId },
  });
  const all = [details.trim(), await openBlocking(tx, parked.prUrl)].filter((d) => d !== "").join("\n\n");
  return { change: parked, text: fixYourPr(await prompts.forChange(tx, parked), parked, `it ${why}`, all) };
}

/** The message to the Change's author (the hub's `tellAuthorWith`); with no author, or one not reached, its lead hears it. */
async function tellBack(deps: TrainDeps, service: Service, team: string, { change, text }: SentBack): Promise<void> {
  if (change.taskId !== undefined) {
    try {
      const writer = await service.db.transaction(team, (tx) => records.currentWriter(tx, change));
      await deps.reviewers.message(service, team, change.projectRef, writer!, text);
      return;
    } catch (error) {
      console.warn(`train: author ${change.taskId} of ${change.changeId} not messaged: ${failure(error)}`);
    }
  }
  await service.db.transaction(team, (tx) => wake(tx, service.clock, change.projectRef, prNote(change.changeId, change.prUrl, text), change));
}

/**
 * A Change parked out of the line until its author pushes: sent back for a rebase, or failed on CI or a refused merge.
 * One whose CI timed out is the train step's to watch (./merge.ts `watchTimedOut`).
 */
export const parked = (change: Change) => change.state === "needs_rebase" || (change.state === "ci_failed" && !timedOut(change));
/** The Changes whose PR the pass reads: in review, or parked. */
const passed = (change: Change | undefined): change is Change => change !== undefined && (change.state === "reviewing" || parked(change));

/** The words the lead hears when findings held a head `BLOCKED_WAKE_MS` (the hub's train/service.ts `stillBlocked`, not exported). */
const stillBlockedText = (head: string) =>
  `its review's blocking findings have held it at ${SHORT(head)} for ${BLOCKED_WAKE_MS / 60_000} min with no new push. ` +
  "Check on the writer and read the open evidence with review_read. Re-enqueue only for an independent recheck; it cannot clear a defect.";

/**
 * Blocking findings holding the Change in review at its head (the hub's `stillBlocked`): once they have held that one
 * head `BLOCKED_WAKE_MS` with no new push, the lead hears, once per head. Its wait (`train_waits` kind `blocked`) ends
 * when they no longer hold it.
 */
export async function currentBlocker(tx: Tx, change: Change) {
  if (change.state !== "reviewing" || !change.patchId) return stranded.blocker(change);
  if ((await getCouncil(tx, change.changeId))?.needsYou) return;
  const run = await runOf(tx, change.changeId);
  if (runHeld(run)) return;
  if ((await gateFor(tx, change, change.patchId))[0].waitingForHead) {
    const findings = run && openFindings(run).map(({ id, path, claim }) => [id, path, claim]);
    return stranded.blocker(change, { key: JSON.stringify(findings), why: stillBlockedText(change.headSha), findings: true });
  }
  return stranded.blocker(change, await screens.screenBlocker(tx, change));
}

async function stillBlocked(at: At, now: Change, read: Pull | undefined, green?: boolean): Promise<void> {
  const changeId = now.changeId;
  const problem = await currentBlocker(at.tx, now);
  const idle = await unstarted(at.tx, now, nowMs(at), read, problem !== undefined);
  if (idle) await wake(at.tx, at.service.clock, now.projectRef, idle, now);
  const due = await stranded.track(at.tx, now, nowMs(at), read, problem, green);
  if (!problem?.findings) {
    if (now.state === "reviewing") await at.tx`delete from train_waits where change_id = ${changeId} and kind = ${WAIT_BLOCKED}`;
    return;
  }
  const t = nowMs(at);
  await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${changeId}, ${WAIT_BLOCKED}, ${now.repo}, ${now.headSha}, ${t}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state where train_waits.head <> excluded.head`;
  if (!due) return;
  const text = await stranded.current(at.tx, now, problem, t);
  if (!text) return;
  const told = await at.tx`update train_waits set state = 'told' where change_id = ${changeId} and kind = ${WAIT_BLOCKED} and state = 'waiting' and since_ms <= ${t - BLOCKED_WAKE_MS} returning head`;
  if (told.length === 1) await wake(at.tx, at.service.clock, now.projectRef, text, { ...now, fold: stranded.fold(changeId, problem.key) });
}

/** A Change that left the train no longer waits for review or a push. */
export async function clearReviewWaits(tx: Tx, changeId: string): Promise<void> {
  await answered(tx, changeId);
  await tx`delete from train_waits where change_id = ${changeId} and kind in (${PASS_WAIT}, ${WAIT_BLOCKED}, ${WAIT_FIXING}, ${SPAWN_WAIT}, ${stranded.STRANDED}, ${UNSTARTED}, ${LIMIT_WAIT}, ${HEALED_DROP}, ${BASE_IN})`;
}

/** The Change in review leaves the train (the hub's `abandon`): its PR was closed. */
async function leave(at: At, change: Change, why: string): Promise<void> {
  await clearReviewWaits(at.tx, change.changeId);
  const done = await update(at.tx, at.service.clock, change.changeId, [change.state], (c) => ({ ...c, state: "abandoned", lastError: why }));
  if (done) await wake(at.tx, at.service.clock, done.projectRef, prLeft(done.changeId, done.prUrl, why), done);
}

/**
 * `train.reviews`: the Change's pass, when this job is still its own. Its PR is read first, with no transaction open,
 * as the hub's refresh reads every Change in review or parked: one merged or closed leaves the train, and a push goes
 * back to admit, which reads its patch (the same patch keeps its review, a new one is reviewed). Then, in review, the
 * gate's look, and the lead hears of findings that have held its head too long; parked, it waits for the next pass. A
 * read GitHub didn't answer, or refused, leaves the look to go on with what is known, and the next pass waits the jobs'
 * backoff, doubling with each such read in a row.
 */
export const passJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { changeId, unread = 0, checkHead } = job.data as { changeId: string; unread?: number; checkHead?: string };
    const { db, clock } = service;
    const mine = (tx: Tx) => tx`select 1 from train_waits where change_id = ${changeId} and kind = ${PASS_WAIT} and head = ${job.jobId}`;
    const seen = await db.transaction(team, async (tx) => {
      await lock(tx, `gate:${changeId}`);
      if ((await mine(tx)).length === 0) return undefined;
      const change = await records.get(tx, changeId, true);
      if (!passed(change)) {
        await tx`delete from train_waits where change_id = ${changeId} and kind = ${PASS_WAIT}`;
        return undefined;
      }
      // A delivery requests one fresh read. The existing stranded check covers a lost delivery.
      return { change, check: failedChecks(change) && (checkHead === change.headSha || await stranded.dueCi(tx, change, clock.now())) };
    });
    if (!seen) return;
    let pull: Pull | undefined;
    try {
      pull = await pullAt(deps.github, service, team, seen.change.repo, seen.change.prNumber, { head: seen.change.headSha, fresh: seen.check });
    } catch (error) {
      console.warn(`reviews: the PR of ${changeId} not read: ${failure(error)}`);
    }
    // Merged: by the train itself, or by someone else.
    const landed = pull?.merged ? await proven(deps.github, service, team, seen.change) : undefined;
    let green: boolean | undefined;
    let unreadCi = false;
    if (seen.check && pull?.state === "open" && !pull.merged && !pull.draft && !isHeld(pull) && pull.head.sha.toLowerCase() === seen.change.headSha) {
      const checks = await recheckCi(deps, service, team, seen.change, pull).catch(() => undefined);
      unreadCi = !checks;
      green = checks?.kind === "green";
    }
    const served = await servedModels(service, team);
    await db.transaction(team, async (tx) => {
      const at: At = { tx, team, service, deps };
      await lock(tx, `gate:${changeId}`);
      if ((await mine(tx)).length === 0) return;
      const change = await records.get(tx, changeId, true);
      if (!passed(change)) {
        await tx`delete from train_waits where change_id = ${changeId} and kind = ${PASS_WAIT}`;
        return;
      }
      // What was read is about the head the pass saw; a head that moved meanwhile is the next pass's to read.
      const read = change.headSha === seen.change.headSha ? pull : undefined;
      if (read?.merged) {
        // Not known yet whether it landed as checked, or its lead has to look first: read again at the next pass.
        if (landed!.kind === "unread") return await schedulePass(tx, change, clock.now(), PASS_SECONDS);
        await clearReviewWaits(tx, changeId);
        return void (await settleMerged(at, change, read, landed!));
      }
      if (read && read.state !== "open") return await leave(at, change, (await healedDrop(at.tx, change)) ?? "was closed");
      const retargeted = read && change.state === "reviewing" && read.base.ref === read.base.repo?.default_branch &&
        (await patchBase(tx, change)) !== read.base.ref;
      if (read && (read.head.sha.toLowerCase() !== change.headSha || retargeted)) {
        await answered(tx, changeId);
        await tx`delete from train_waits where change_id = ${changeId} and kind = ${PASS_WAIT}`;
        await tx`delete from train_waits where change_id = ${changeId} and kind in (${WAIT_BLOCKED}, ${stranded.STRANDED}, ${UNSTARTED})`;
        const queued = await update(tx, clock, changeId, [change.state], (c) => ({ ...c, state: "queued", headSha: read.head.sha.toLowerCase() }));
        if (queued) await scheduleAdmit(tx, queued);
        return;
      }
      const failed = pull === undefined || unreadCi ? unread + 1 : 0;
      const inSeconds = failed > 0 ? Math.max(PASS_SECONDS, jobBackoffSeconds(failed)) : PASS_SECONDS;
      if (change.state !== "reviewing") {
        if (read && green && change.lastError === seen.change.lastError && failedChecks(change)) {
          await tx`delete from train_waits where change_id = ${changeId} and kind = ${PASS_WAIT}`;
          await setReady(at, change, []);
          return;
        }
        await stillBlocked(at, change, read, read && change.lastError === seen.change.lastError ? green : undefined);
        return await schedulePass(tx, change, clock.now(), inSeconds, failed, failed && seen.check ? seen.change.headSha : undefined);
      }
      const checkedWriter = read && !read.draft && read.number === change.prNumber && read.head.ref === change.branch &&
        read.head.repo?.full_name.toLowerCase() === change.repo && !isHeld(read) ? seen.change.taskId : undefined;
      await look({ ...at, checkedWriter }, change, { inSeconds, unread: failed }, served);
      const current = await records.get(tx, changeId);
      if (current) await stillBlocked(at, current, read);
    });
    // A hand-off of its findings that failed is tried again, outside the gate's transaction.
    await retryUnsent(deps, service, team, changeId);
  });

/**
 * A Change's findings whose hand-off to its author failed, sent again once due: gone once it lands (the note says so)
 * or the Change is no longer held in review for them; tried again on UNSENT_BACKOFF_MS otherwise.
 */
async function retryUnsent(deps: TrainDeps, service: Service, team: string, changeId: string): Promise<void> {
  const { db, clock } = service;
  const due = await db.transaction(team, async (tx) => {
    await lock(tx, `gate:${changeId}`);
    let [row] = await tx<{ author: string; waiting: string; text: string; tries: number; next_ms: string }[]>`
      select author, waiting, text, tries, next_ms from train_findings_unsent where change_id = ${changeId}`;
    const change = await records.get(tx, changeId);
    // One whose hand-off failed before these rows were kept: its note says so, and its review is on the Change. Its
    // message is made again as the verdict made it, and goes now.
    const before = !row && change && passed(change) ? UNSENT_NOTE.exec(change.lastError ?? "") : null;
    const [review] =
      before && change
        ? await tx<{ taskId: string; prHeadSha: string; blocking: number; nonBlocking: number }[]>`
            select task_id as "taskId", sha as "prHeadSha", blocking, coalesce((data ->> 'nonBlocking')::int, 0) as "nonBlocking" from review_verdicts
            where pr_key = ${prKey(change.prUrl)} and task_id = ${before[2]!} and starts_with(sha, ${before[3]!}) and blocking > 0 order by n desc limit 1`
        : [];
    if (before && review && change?.taskId !== undefined && change.patchId !== undefined) {
      const findings = await findingsOn(tx, change, change.patchId, review.taskId, review.prHeadSha);
      const summary = `${findings}\n\n\`review_read\` reads these findings again, whole.`;
      const text = findingsMessage(await prompts.forTask(tx, change.projectRef, change.taskId), change, { taskId: review.taskId, prHeadSha: review.prHeadSha, blocking: review.blocking, nonBlocking: review.nonBlocking, summary });
      row = { author: change.taskId, waiting: before[1]!, text, tries: 0, next_ms: String(clock.now()) };
      await tx`insert into train_findings_unsent (change_id, author, waiting, text, tries, next_ms) values (${changeId}, ${row.author}, ${row.waiting}, ${row.text}, 0, ${clock.now()})
        on conflict (team_id, change_id) do nothing`;
    }
    if (!row || Number(row.next_ms) > clock.now()) return undefined;
    // Held for them: in review, or in CI beside the re-review that found them (it goes back to review once CI ends).
    if (!change || !(change.state === "ci" || passed(change)) || !(change.lastError ?? "").startsWith(row.waiting)) {
      await tx`delete from train_findings_unsent where change_id = ${changeId}`;
      return undefined;
    }
    // Claim this handoff before leaving the transaction. Concurrent reports and passes cannot send it twice.
    const until = clock.now() + UNSENT_BACKOFF_MS[0]!;
    await tx`update train_findings_unsent set next_ms = ${until} where change_id = ${changeId}`;
    return { change, ...row, author: await records.currentWriter(tx, change) ?? row.author, until };
  });
  if (!due) return;
  try {
    await deps.reviewers.message(service, team, due.change.projectRef, due.author, due.text);
    await db.transaction(team, async (tx) => {
      await lock(tx, `gate:${changeId}`);
      const sent = await tx`delete from train_findings_unsent where change_id = ${changeId} and next_ms = ${due.until} and waiting = ${due.waiting} returning author`;
      if (sent.length && (await records.get(tx, changeId))?.lastError?.startsWith(due.waiting)) await noteOn(tx, clock, changeId, `${due.waiting}; sent to ${due.author}`);
    });
  } catch (error) {
    const wait = UNSENT_BACKOFF_MS[Math.min(due.tries, UNSENT_BACKOFF_MS.length - 1)]!;
    console.warn(`reviews: findings of ${changeId} not sent to ${due.author} yet (try ${due.tries + 1}): ${failure(error)}`);
    await db.transaction(team, async (tx) => {
      await lock(tx, `gate:${changeId}`);
      const retrying = await tx`update train_findings_unsent set tries = ${due.tries + 1}, next_ms = ${clock.now() + wait}
        where change_id = ${changeId} and next_ms = ${due.until} and waiting = ${due.waiting} returning author`;
      if (!retrying.length || !(error instanceof ToolError) || !["invalid", "not_found", "forbidden"].includes(error.code)) return;
      const current = await records.get(tx, changeId, true);
      if (current?.headSha === due.change.headSha && await panel.handoffFailed({ tx, team, service, deps }, current, redact(error.message).slice(0, 300))) {
        await tx`delete from train_findings_unsent where change_id = ${changeId}`;
      }
    });
  }
}

/** What `taskId` recorded at `sha` on the PR `pr`, whole, its findings listed first (the hub's `summaryOf`). */
async function summaryOf(tx: Tx, pr: string, taskId: string, sha: string): Promise<string> {
  const [row] = await tx<{ data: { summary?: unknown; findings?: unknown } }[]>`
    select data from review_verdicts where pr_key = ${prKey(pr)} and task_id = ${taskId} and sha = ${sha} order by n desc limit 1`;
  return summaryText(row?.data ?? {});
}

/** Every finding on the patch, `taskId`'s at `sha` first, then each other review bound to it (the hub's `findingsOn`). */
async function findingsOn(tx: Tx, change: Change, patchId: string, taskId: string, sha: string): Promise<string> {
  const [, reviews] = await gateFor(tx, change, patchId);
  const parts = [await summaryOf(tx, change.prUrl, taskId, sha)];
  for (const r of reviews.filter((r) => r.taskId !== taskId)) {
    parts.push(`${r.taskId} (${r.blocking} blocking, ${r.nonBlocking} non-blocking):\n${await summaryOf(tx, change.prUrl, r.taskId, r.prHeadSha)}`);
  }
  return parts.join("\n\n");
}

/** The roles of a review task that may still report. */
const ACTIVE_ROLES = ["reviewer", "panel", "limited", "tools_failed", "panel_limited"];

/** What the reviewer's lead call answers: the verdict as recorded, and how it ends (the hub's `leadReviewVerdict`). */
export type VerdictOut = { verdict: ReviewVerdict; next: string };

/**
 * The lead call `review_verdict` (the reviewer's `report` tool): the verdict is recorded against its task and head
 * with its `review.verdict` event, then bound to the patch of that head, and the Change it reviews is ready, held by
 * blocking findings (sent to its author), or left as it is when the reviewer was superseded.
 */
export async function reviewVerdict(deps: TrainDeps, service: Service, team: string, caller: LeadCaller, raw: Record<string, unknown>): Promise<VerdictOut> {
  const { taskId: named, ...rest } = readVerdict(raw);
  const { db, clock } = service;
  const self = caller.agent.kind === "task" ? caller.agent.taskId : undefined;
  let taskId: string;
  if (self !== undefined && named !== undefined && self !== named) {
    throw new ToolError("invalid", `You are ${self}, so you record only your own verdict, not ${named}'s.`, "Leave out taskId.");
  } else if (self !== undefined) taskId = self;
  else if (named !== undefined) taskId = named;
  else throw new ToolError("invalid", "Name the review task whose verdict this is.", "Pass taskId.");
  const pair = self && rest.blocking && rest.findings ? await panel.prior(deps, service, team, caller.projectRef, self, rest.findings) : undefined;
  // Gate before row before events: a verdict and its binding cannot straddle a restart.
  const recorded = await db.transaction(team, async (tx) => {
    const [owned] = await tx<{ change_id: string }[]>`select change_id from review_tasks where task_id = ${taskId}`;
    if (owned) await lock(tx, `gate:${owned.change_id}`);
    const task = await deps.host.task(tx, taskId);
    const r = caller.projectRef;
    if (!task || task.projectRef.machineId !== r.machineId || task.projectRef.projectId !== r.projectId) {
      throw new ToolError("not_found", `No task ${taskId} in this bot.`, "Pass taskId with a review task of your bot.");
    }
    if (task.kind !== "review") throw new ToolError("invalid", `${task.taskId} is a ${task.kind} task; only review tasks record verdicts.`);
    if (self !== taskId) throw new ToolError("forbidden", "Only the reviewer can record its verdict.");
    const verdict: ReviewVerdict = { taskId, ...rest };
    if (!verdict.summary.trim()) throw new ToolError("invalid", "Report what you checked and found.");
    const [assignment] = await tx<{ role: string; patch_id: string; head_sha: string | null; lane: string | null }[]>`
      select role, patch_id, head_sha, lane from review_tasks where task_id = ${taskId}`;
    const change = owned && !task.screens ? await records.get(tx, owned.change_id, true) : undefined;
    const run = change ? await runOf(tx, change.changeId) : undefined;
    const slot = run?.slots.find((s) => s.taskId === taskId);
    if (assignment && change) {
      if (assignment.lane !== "check" && change.patchId === assignment.patch_id && assignment.head_sha && assignment.head_sha !== change.headSha) {
        throw new ToolError("invalid", "This review's head has changed.");
      }
      if (assignment.head_sha && verdict.prHeadSha && assignment.head_sha !== verdict.prHeadSha) {
        throw new ToolError("invalid", "That is not the head assigned to this reviewer.");
      }
      if (assignment.lane !== "check" && verdict.checks !== undefined) throw new ToolError("invalid", "Report this review's findings, not checker answers.");
      if (task.state === "failed" || task.state === "cancelled") throw new ToolError("invalid", "This review stopped without a verdict.");
    }
    // Stamped with the company and model it ran on, as the workspace stamps it, for the council's lanes.
    if (run?.amended && assignment?.role === "superseded") throw new ToolError("invalid", "This review is no longer assigned.");
    if (slot) {
      if (run?.writer && run.writer !== change?.taskId) throw new ToolError("invalid", "This review's writer has changed.");
      refusePlaceholder(verdict);
      if (slot.failure || task.state === "done" || task.parked || !verdict.findings) {
        throw new ToolError("invalid", "Only a current reviewer can report. Send findings (an empty list if clean).");
      }
    }
    // The directory also knows past attempts. A stale reporter must not sign a replacement's
    // review. Verify the runner's identity, never a caller-supplied model or an edited profile.
    if (slot) await deps.host.verifySession(tx, task, caller, slot);
    const meta = await taskMeta(tx, taskId);
    if (meta.model !== undefined) verdict.model = meta.model;
    if (meta.company !== undefined) verdict.company = meta.company;
    if (verdict.company === undefined && verdict.model !== undefined) verdict.company = companyOf(verdict.model);
    if (verdict.prHeadSha === undefined) {
      if (assignment?.head_sha) verdict.prHeadSha = assignment.head_sha;
      else if (change && change.patchId === assignment?.patch_id) verdict.prHeadSha = change.headSha;
    }
    const sha = verdict.prHeadSha ?? "";
    if (assignment && !task.screens) {
      const [last] = await tx<{ data: ReviewVerdict }[]>`select data from review_verdicts where pr_key = ${prKey(task.pr ?? "")} and task_id = ${taskId} order by n desc limit 1`;
      // A retry can never replace an earlier blocker with a clean verdict. A late blocker, on the
      // other hand, must pull an unmerged PR back through the gate, including after a carry.
      if (last && (last.data.blocking > 0 || !verdict.blocking)) return { verdict: last.data };
      if (!change || !sha || !ACTIVE_ROLES.includes(assignment.role)) {
        throw new ToolError("invalid", "This review is no longer active.");
      }
      if (slot && run) await panel.scope({ tx, team, service, deps }, change, run, verdict, pair);
      if (last && !verdict.blocking) return { verdict: last.data };
    }
    // A check on screens' verdict is its own (./screens.ts): out of the PR's reviews, as the hub keeps it (verdicts.ts).
    const checks = task.screens ? await screens.owner(tx, taskId) : undefined;
    // A later round replaces the active plan. Keep this slot's verified effort with the verdict too.
    const stored = { ...JSON.parse(encode(verdict)), ...(slot ? { effort: slot.effort } : {}) };
    const [report] = await tx<{ n: string }[]>`insert into review_verdicts (task_id, pr_key, sha, blocking, at_ms, data)
      values (${taskId}, ${task.pr === undefined || task.screens ? null : prKey(task.pr)}, ${sha}, ${verdict.blocking}, ${clock.now()}, ${stored}::jsonb) returning n`;
    const data: Record<string, unknown> = { taskId, workstreamId: task.workstreamId, prHeadSha: verdict.prHeadSha ?? null, blocking: verdict.blocking, nonBlocking: verdict.nonBlocking };
    if (verdict.company !== undefined) data.company = verdict.company;
    if (verdict.model !== undefined) data.model = verdict.model;
    if (slot) data.effort = slot.effort;
    if (task.pr !== undefined) data.pr = task.pr;
    const suffix = sha.length >= 12 ? ` at ${SHORT(sha)}` : "";
    await append(tx, clock, {
      at: isoMs(clock.now()),
      type: "review.verdict",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: `${taskId} review verdict${suffix}: ${verdict.blocking} blocking, ${verdict.nonBlocking} non-blocking`,
      data,
    });
    if (!assignment || !change || task.screens || assignment.lane === "check") return { verdict, checks };
    if (run && slot) {
      slot.reportId = Number(report!.n);
      if ((run.settled || run.fixIncomplete) && verdict.blocking) {
        delete run.fixIncomplete;
        delete run.settled;
        delete run.sent;
        delete run.pending;
      }
      await saveRun(tx, change.changeId, run, clock.now());
    }
    const patch = assignment.patch_id;
    await tx`insert into review_bindings (task_id, pr_head_sha, patch_id, blocking, non_blocking)
      values (${taskId}, ${sha}, ${patch}, ${verdict.blocking}, ${verdict.nonBlocking})
      on conflict (team_id, task_id, pr_head_sha) do update set blocking = excluded.blocking, non_blocking = excluded.non_blocking`;
    const now = change.patchId;
    if (now === undefined) return { verdict };
    const carried = now !== patch && (await tx`select 1 from review_bindings where task_id = ${taskId} and patch_id = ${now}`).length > 0;
    const at = { tx, team, service, deps };
    if (now !== patch && !carried) {
      if (slot && verdict.blocking && change.state === "reviewing") await panel.settle(at, change, now);
      return { verdict };
    }
    let current = change;
    if (slot && verdict.blocking && !(await gateFor(tx, change, now))[0].ready) {
      const pullable = ["ready", "rebasing", "ci", "merging"].includes(change.state) || (change.state === "ci_failed" && timedOut(change));
      if (pullable) {
        current = (await update(tx, clock, change.changeId, [change.state], (c) => ({
          ...c, state: "reviewing", reviews: c.reviews.filter((r) => r.patchId !== now),
        }))) ?? change;
      }
    }
    if (current.state === "reviewing") await look(at, current);
    else if (!records.TERMINAL_STATES.includes(current.state)) await panel.settle(at, current, now);
    return { verdict, changeId: change.changeId };
  });
  const { verdict } = recorded;
  if (recorded.checks !== undefined) await db.transaction(team, (tx) => screens.verdict({ tx, team, service, deps }, recorded.checks!));
  const due = recorded.checks ?? recorded.changeId;
  if (due) await retryUnsent(deps, service, team, due);
  const next = verdict.blocking === 0
    ? "end with your one-paragraph result and stop; this commit will not be reviewed again."
    : "end with your one-paragraph result listing each blocking finding, then stop; the lead gets it.";
  return { verdict, next };
}
