// The train's merge (the hub's hub/train/service.ts `take`, `ciAndMerge`, `mergeAlone`, `finishMerged`, and batch.ts):
// per repo, two or more ready Changes green on their own heads go as one batch (its scratch branch at the base with
// each head merged in, one PR, one CI run, one squash of all, each member's PR closed with a link), else the oldest
// alone: GitHub rebases its branch onto the base, CI runs on that exact head, the train posts `fleetd/train=success`
// and merges pinned to the head by the method the repo allows. A conflict and red CI go back to the task that wrote
// the code; a red batch sends each member alone. A rebase that changed the patch, and a Change pushed to after its
// approval whose re-review is at work (./reviews.ts `rereviewing`), go through CI alone with that re-review alongside:
// green CI waits for it, `REVIEW_WAIT_MS` at most, and a held Change's re-review never rides the train.
//
// What guards it on the hub, and what does here:
// - One loop per repo, and its step lock. Here a job per repo (`train.step`) under the row `step:<repo>` of
//   train_locks; one job per repo, as the review pass: a `train_waits` row (kind `train_step`, keyed `repo:<repo>`)
//   names the job that is the repo's, and any other ends at once. A step that waits on CI adds the next one
//   `STEP_SECONDS` later, where the hub's loop sleeps.
// - Its kicks (a Change ready, a merge done). Here whoever makes a Change ready, and a step that moved on, add the
//   repo's step now.
// A check's re-runs are ./reruns.ts: a cancelled one runs again and is never red, a failed one gets one more try on a
// PR alone (flaky, told once green), and one GitHub left pending under a finished run gets that run re-run.
// `fleetd:next` goes on the batch PR or the PR taken alone, off every other: a repo whose runners are scarce runs its
// expensive jobs on labelled PRs only, and a PR merged alone never merges on a skipped check its label runs.
// A check the repo's workflows skip on the batch PR (`!endsWith(github.head_ref, 'train/batch')`) must pass on each
// member's own head first, and a PR alone waits for it.
// While a batch or a PR alone is in CI, ready PRs green on their own heads go in a second batch built on its head (the
// hub's pipeline, depth 2): passing within as long as the one ahead took, one squash lands both; red, its PRs go alone;
// late, they form again on the base.
// The watch after a merge and its fix orders are ./watch.ts's, recorded here (`watchMerged`); merges outside the train
// are ./outside.ts's.
// A bot whose PRs merge, then verify (its How it merges, ./lanes.ts) forms no batch: each ready PR goes alone into a free
// place, up to `ciAtOnce` in CI at once, and each merges on its own green CI (`lanes`); a merge GitHub refuses as behind
// its base goes back in line, never a failed try. A red base after it is ./verify.ts's.
import { hostOf, isOwn, parsePrUrl, repoKeyOf } from "fleetd/shared/git_host";
import type { Change, ChangeReview } from "fleetd/contracts";
import { noteFirst } from "../plugs.ts";
import { isoMs } from "fleetd/hub/store/time";
import type { CheckRun } from "fleetd/hub/train/checks";
import { allCancelled, awaitsChecks, CANCELLED_RERUNS, cancelledRequired, type Checks, checks, failedJobs, failureEvidence, sameJob, mustReport, oneLine, requiredChecks, ruleRefusal, type Stall } from "fleetd/hub/train/rules";
import { fixYourPr } from "fleetd/hub/train/prompts";
import { train } from "fleetd/hub/status/sources";
import { noCiMerged, prGaveUp, prLeft, prMerged, prNote } from "fleetd/hub/train/events";
import { DEFAULT_BRANCH_PREFIX } from "fleetd/hub/tasks/render";
import type { Clock } from "fleetd/shared/clock";
import { awaitsHostChecks, holdsForApproval, holdsForRules, mergeRefused, noBatches, parentFirst, provesApproval, readsMergeBack, rebasesWithGit, UNEXPECTED_LANDING } from "fleetd/hub/train/host_rules";
import type { CheckedBase } from "fleetd/hub/train/host_types";
import { approvalNote, askedToMerge, BASE_MOVED, CHECKS_START_WAIT_MS, CI_FINISHED_LATE, CI_SUPERSEDED, CI_TIMED_OUT, CI_WATCHED, HELD, heldFor, LEFT_OUT, LINE_STOPPED, NEVER_RAN_WAIT_MS, NO_CI_REQUEUED, onHost, peopleNote, PUSH_AGAIN, REVIEW_WAIT_MS, RULES_HELD, timedOut } from "fleetd/hub/train/notes";
import {
  asksGitHub,
  type BatchSkip,
  batchSkipped,
  gatedName,
  type Gate,
  jobChecks,
  jobFiles,
  LABEL_ABOUT,
  LABEL_COLOR,
  LABEL_HOLD_MS,
  labelGated,
  type Labelled,
  type Lone,
  loneSince,
  provenRuns,
  queued,
  RUNNER_WAIT_MS,
  type UpstreamPull,
  unprovenSkips,
  upstreamOf,
  USES_TTL_MS,
  WAITING_FOR_RUNNERS,
  WAITING_ON,
  type Workflows,
} from "fleetd/hub/train/next_rules";
import { goneText } from "fleetd/hub/train/other_ci";
import { HEAD_STATES, isDraft, READY_TO_MERGE, WAIT_FIXING, WAIT_HOLD, WAIT_LANDING, WAIT_MERGE, WAIT_PERSON, WAIT_RULES, WAIT_UNSTARTED } from "fleetd/hub/train/states";
import { NEXT_LABEL, TRAIN_CONTEXT } from "fleetd/hub/train/text";
import { ToolError } from "fleetd/shared/errors";
import { addJob, append, outsideJob, perInstance, type Service, type Tx } from "../area.ts";
import { eventLine } from "../audit/events.ts";
import { GithubError } from "../github/index.ts";
import { fixesOf as issueFixes, landed as issueLanded } from "../github/issue_rows.ts";
import { forget, pullAt, pullNow } from "../github/told.ts";
import { supported } from "../github/unsupported.ts";
import { fail, touch } from "../status/fresh.ts";
import { MERGED } from "../tasks/worktrees.ts";
import { WriteError } from "../tasks/queue/index.ts";
import { ADMIT_JOB, backToDraft, followQueued, type TrainDeps, update } from "./changes.ts";
import { AlreadyOnBase, type BaseRules, type BranchUpdate, GithubRateLimited, GithubSignedOut, GithubUnavailable, MergeRefused, type Pull, queueMessage, requiredOf } from "./host.ts";
import * as landing from "./landing.ts";
import { type Held, LeaseLost, take as takeLease } from "./lease.ts";
import { BATCH_BRANCH, BATCH_MAX, batchBody, batchTitle, type Member, MEMBER_LEFT, memberLines, MERGED_ABOUT, MERGED_COLOR, MERGED_LABEL, named, NOT_CLOSED, ownWhy, withTrailers } from "./batch_text.ts";
import { batchMade, LEAD_RAN_OUT_WAIT, stopRuns } from "./batch_runs.ts";
import { saveHead, evidence, landingEvidence, remember, startMerge } from "./history.ts";
import { lock, stopping } from "./locks.ts";
import { DraftReview, reviewed, savePeople, schedulePeople } from "./people.ts";
import { sayHeld } from "./note.ts";
import { sayReady } from "./person_chat.ts";
import { readyPass } from "./ready.ts";
import * as prompts from "./prompts.ts";
import { wake } from "./wake.ts";
import { chainAlive, ensureWatch, landedUntested, watchMerged } from "./watched.ts";
import { repos } from "../projects/store.ts";
import { baseOf } from "./main_ci.ts";
import { directCi, NO_CI_WAIT } from "./own_checks.ts";
import { landingHold } from "./how_lands.ts";
import { earlierHeads, goneChecks, lastCheck, neverStarts, withoutCi } from "./no_ci.ts";
import * as records from "./records.ts";
import { wontRerun } from "./rerun.ts";
import * as reruns from "./reruns.ts";
import { ruledRuns } from "./ruled.ts";
import { checkSpans } from "./spans.ts";
import { conflicted, earlyMigration, REGENERATING } from "./regen.ts";
import { BASE_HELD, baseHold, movedText, restack } from "./restack.ts";
import { BASE_IN, BASE_IN_MS, baseIn, keepBaseIn, labelFirst } from "./base_in.ts";
import { alongside, clearReviewWaits, forgetPatches, gateReady, overdue, patchBase, putPatch, readPatch, rereviewing, schedulePass } from "./reviews.ts";
import { fastOf, judge, type Judged, settingsOf } from "./settings.ts";
import { notRun, stalled, stallWhy, stillNeeds } from "./stall.ts";
import { ciAtOnce } from "fleetd/hub/train/settings";
import { BEHIND, FULL, lanesFull, lineOrder, verifying } from "./lanes.ts";
import { fixesFirst, fixesRed, RED_FIX_ALONE, readFixes } from "./red_fix.ts";
import { healedLine, seenOf } from "./verify.ts";
import { behind } from "./up_to_date.ts";
import { undefinedAt } from "./tree.ts";
import { warnHourly as warnRepeats } from "./warn.ts";
import { filesOf, mergeDecision, noteDecision, type Read } from "./who_merges.ts";
import { checkHeldWaits } from "./held.ts";

export const STEP_JOB = "train.step";
/** How often a head in CI is looked at again. */
const STEP_SECONDS = 15;
/** How often a repo with no ready Change to take, or whose ready Changes are all held, is looked at again. */
const HELD_SECONDS = 60;
const STEP_WAIT = "train_step";
/** The label a person puts on a PR to keep it from merging. */
const HOLD_LABEL = "hold";
/** Why a change without a pull request is in no batch: a batch is one. */
const OWN_ALONE = "a change without a pull request lands on its own";
/** The `train_waits` kind that keeps when a Change's head entered CI. */
const CI_WAIT = "ci";
/** The `train_waits` kind that keeps when a head's other checks all finished without those its repo's file added. */
const NEVER_RAN_WAIT = "never_ran";
const SHORT = (s: string) => s.slice(0, 12);
const stepKey = (repo: string) => `repo:${repo.toLowerCase()}`;

type At = { readonly tx: Tx; readonly team: string; readonly service: Service; readonly deps: TrainDeps };

/** The repo's next step is a new job; any older one ends when it finds it isn't the repo's. */
export async function scheduleStep(tx: Tx, repo: string, atMs: number, inSeconds = 0): Promise<void> {
  const jobId = await addJob(tx, STEP_JOB, { repo: repo.toLowerCase() }, inSeconds);
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${stepKey(repo)}, ${STEP_WAIT}, ${repo.toLowerCase()}, ${jobId}, ${atMs}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`;
}

async function emit(at: At, change: Change, type: string, summary: string, data: Record<string, unknown>): Promise<void> {
  const r = change.projectRef;
  const event = { at: isoMs(at.service.clock.now()), type, machineId: r.machineId, projectId: r.projectId, summary, data };
  await append(at.tx, at.service.clock, event);
  // A merge is a line of the audit log.
  await eventLine(at.tx, at.service.clock, event);
}

/** The message that sends the PR back to its author, after the step's transaction; a failure to send is noted. */
type ToAuthor = { change: Change; text: string };
const sendBack = async (tx: Tx, change: Change, problem: string): Promise<ToAuthor | undefined> =>
  change.taskId === undefined ? undefined : { change, text: fixYourPr(await prompts.forTask(tx, change.projectRef, change.taskId), change, problem, "") };

/** The `train_waits` kind that keeps which upstream's failure the lead heard of, so it hears once. */
const UPSTREAM_WAIT = "upstream";
/** The `train_waits` kind that counts the merges GitHub refused a Change in a row (in `head`). */
const REFUSED_WAIT = "merge_refused";
/** How many refusals in a row before the train gives up on a merge (the hub's `mergeAttempts`). */
const MERGE_ATTEMPTS = 3;
/**
 * How the note of a Change ends whose merge GitHub refused by a rule the train can't satisfy: an enqueue tries it again.
 * Copied from the hub's train/service.ts `RULE_HELD`, which the package doesn't export.
 */
export const RULE_HELD = "; fleetd can't satisfy this rule, and never goes around one";
/** How the note of a Change ends whose merge its host refused until the PR it is stacked on has merged (the hub's). */
export const PARENT_HELD = "; it goes again once its parent has merged and it is enqueued again";
/** Failed checks are stored as job names. Other ci_failed notes are merge refusals or an unexpected landing. */
export function failedChecks(change: Change): boolean {
  const why = change.lastError ?? "";
  return change.state === "ci_failed" && !timedOut(change) && !why.endsWith(RULE_HELD) && !why.endsWith(PARENT_HELD)
    && !why.endsWith(`; gave up after ${MERGE_ATTEMPTS} tries`) && !why.includes(" unexpected landing:");
}

/** The `train_waits` kind that keeps when a held PR was last brought up to date with its base. */
const HELD_UPDATE_WAIT = "held_update";
/** How often a PR a person merges is brought up to date with its base, at most (the hub's `HELD_UPDATE_EVERY_MS`). */
const HELD_UPDATE_MS = 60 * 60_000;
/** The `train_waits` kind that names a batch member's batch (`<pr>@<head>`), and whether its PR is still to close. */
export const BATCH_WAIT = "batch";
/** The `train_waits` kind of a Change a failed batch handed back to go alone, at the head it had then. */
export const ALONE_WAIT = "alone";
/**
 * The `train_waits` kind of a head whose merge GitHub refused until its required checks report: when the train tries
 * again (`since_ms`), how long it waited last (`head`), and when GitHub first said a check was missing
 * (`state`, or "waiting" while a check is queued or running).
 */
const MERGE_RETRY_WAIT = "merge_retry";
/** The hub's waits between merges GitHub refuses until checks report (its `MERGE_RETRY_FIRST_MS`, `_MAX_MS`). */
const MERGE_RETRY_FIRST_MS = 15_000;
const MERGE_RETRY_MAX_MS = 5 * 60_000;
/**
 * The `train_waits` kind of a ready Change whose branch update GitHub gave no answer for: since when (`since_ms`), at
 * which head (`head`). Asked again each step, it goes back to its author once `UPDATE_UNKNOWN_MS` passed, never left
 * ready for ever.
 */
const UPDATE_WAIT = "update_unknown";
export const UPDATE_UNKNOWN_MS = 15 * 60_000;
/** The note of a ready Change whose branch update GitHub hasn't answered yet: GitHub's words follow. */
export const UPDATING = "waiting for GitHub to bring it up to date with its base: ";
/** The same where git rebases it on its bot's machine, as the host can't: git's or the machine's words follow. */
const REBASING = "waiting to be rebased: ";
/** How long a base's rules are kept once read (the hub's `CI_CONFIG_TTL_MS`). */
const RULES_TTL_MS = 10 * 60_000;

/** GitHub's answer on the Change's reviews; one it can't give lets the PR go on, and GitHub refuses its merge if it must. On a host that never says, or whose approvals the train has to prove, the PR waits for a review: nothing else proves one. */
async function decisionOf(deps: TrainDeps, service: Service, team: string, change: Change): Promise<string | undefined> {
  try {
    const decision = await deps.github.reviewDecision(service, team, change.repo, change.prNumber);
    return typeof decision === "object" ? "REVIEW_REQUIRED" : decision;
  } catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    const proves = provesApproval(change.repo);
    warnHourly(service, `reviews of ${change.changeId}`, `train: reviews of ${change.changeId} not read, so it ${proves ? "waits" : "goes as if approved"}: ${(error as Error).message}`);
    return proves ? "REVIEW_REQUIRED" : undefined;
  }
}

/** The base's rules, or none where GitHub refused to say (`unread`): what the train did before it read them stands in. On a host that leaves them to the train, unread ones hold the PR (`ruled`). */
export async function rulesOf(deps: TrainDeps, service: Service, team: string, repo: string, base: string): Promise<BaseRules & { unread?: true }> {
  const key = `${team}\u0000${repo}\u0000${base}`;
  const now = service.clock.now();
  const kept = rulesRead(service).get(key);
  if (kept && now - kept[0] < RULES_TTL_MS) return kept[1];
  try {
    const rules = await deps.github.rules(service, team, repo, base);
    for (const [k, [at]] of rulesRead(service)) if (now - at >= RULES_TTL_MS) rulesRead(service).delete(k);
    rulesRead(service).set(key, [now, rules]);
    return rules;
  } catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    warnHourly(service, `rules of ${repo}`, `train: the rules of ${repo}@${base} not read: ${(error as Error).message}`);
    const unmet = provesApproval(repo) ? { unmet: [oneLine((error as Error).message)] } : {};
    return { approval: false, dismissStale: false, method: "squash", unread: true, ...unmet };
  }
}

/** Each base's rules this instance read, with when: read again `RULES_TTL_MS` on, or once a merge was refused. */
const rulesRead = perInstance(() => new Map<string, [number, BaseRules]>());
export const forgetRules = (service: Service, team: string, repo: string, base: string) => void rulesRead(service).delete(`${team}\u0000${repo}\u0000${base}`);
/** `forgetRules`, and the checks the base requires, kept for every instance (./github.ts `required`). */
export async function rulesAgain(service: Service, team: string, repo: string, base: string): Promise<void> {
  forgetRules(service, team, repo, base);
  await service.db.transaction(team, (tx) => forget(tx, repo, requiredOf(base)));
}

/** GitHub's own words in a refusal, without the client's `GitHub refused (<status>): `. */
const saidOf = (error: Error) => error.message.replace(/^GitHub refused \(\d+\): /, "");

/**
 * Whether a ready Change waits for a person's approval (the hub's `awaitsApproval`): GitHub's answer on its reviews is
 * asked only when its base requires one, or it waits for one already, so a repo with no such rule costs no read.
 */
async function awaitsApproval(deps: TrainDeps, service: Service, team: string, change: Change, rules: BaseRules): Promise<boolean> {
  // Where only a proven approval counts, the base's rules are read in full or hold the PR, and say it themselves.
  if (!rules.approval && (provesApproval(change.repo) || change.lastError !== approvalNote(change.repo))) return false;
  return holdsForApproval(change.repo, await decisionOf(deps, service, team, change));
}

/**
 * What holds a ready Change by its base, as its note says it (the hub's train/person.ts `ruled`): its repo's line
 * stopped, a rule it can't meet, or its approval. Asked for its place in line and, where the host leaves that to the
 * train, right before its merge.
 */
async function ruled(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, rules: BaseRules): Promise<string | undefined> {
  const { repo } = change;
  if (readsMergeBack(repo) || provesApproval(repo)) {
    const held = await write(async ({ tx }) => {
      const stopped = await landing.lineStopped(tx, repo);
      if (stopped !== undefined) return stopped;
      const rule = holdsForRules(repo, rules.unmet ?? []);
      if (rule !== undefined) return RULES_HELD + rule;
      await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${WAIT_RULES}`;
      return undefined;
    });
    if (held !== undefined) return records.errorText(held);
  }
  return (await awaitsApproval(deps, service, team, change, rules)) ? approvalNote(repo) : undefined;
}

/** A Change held by a rule of its base (`note`) for a while: the lead hears which, once per head (the hub's `ruleWaits`). */
async function ruleWaits(at: At, change: Change, note: string): Promise<void> {
  const { tx, service } = at;
  const now = service.clock.now();
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${WAIT_RULES}, ${change.repo}, ${change.headSha}, ${now}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state where train_waits.head <> excluded.head`;
  // A read that failed once is no news.
  const due = await tx`update train_waits set state = 'told'
    where change_id = ${change.changeId} and kind = ${WAIT_RULES} and state = 'waiting' and since_ms <= ${now - CHECKS_START_WAIT_MS} returning 1`;
  if (due.length === 0) return;
  await wake(tx, service.clock, change.projectRef, prNote(change.changeId, change.prUrl, `${note}. It merges by itself once a repo admin changes that rule; fleetd never goes around one. Tell the human, this once`), change);
}

/** One warning a key, whatever its error: logged at most hourly while it repeats. */
const warnHourly = (service: Service, key: string, line: string) => warnRepeats(service, key, key, line);

/**
 * The Change's gate lock, taken before its row in a write that may look at its review (`alongside`): the order every
 * other look at the gate takes them in (a verdict, a pass, an admit), so two never wait on each other (./locks.ts).
 */
const gateFirst = (tx: Tx, change: Change) => lock(tx, `gate:${change.changeId}`);

/** The `train_waits` kind that keeps when a head's CI passed while its re-review still ran. */
const REVIEW_WAIT = "review_wait";
/** The note on a Change whose rebase changed its patch (the hub's train/service.ts `takeInner`, not exported). */
const patchMoved = (base: string) => `the rebase onto ${base} changed the patch id; its re-review runs alongside CI`;

/** The clean `reviews` the gate bound to the Change's patch, added to it (the hub's `addReviews`). */
async function addReviews(at: At, change: Change, reviews: ChangeReview[]): Promise<Change | undefined> {
  return await update(at.tx, at.service.clock, change.changeId, undefined, (c) => {
    const list = [...c.reviews];
    for (const r of reviews) if (!list.some((x) => x.taskId === r.taskId && x.prHeadSha === r.prHeadSha && x.patchId === r.patchId)) list.push(r);
    return { ...c, reviews: list };
  });
}

/** Out of the train and back to review, its place in line kept (the hub's `toReview`), its pass under way again. */
async function toReview(at: At, change: Change, why?: string): Promise<void> {
  const back = await update(at.tx, at.service.clock, change.changeId, ["ready", "rebasing", "ci", "merging"], (c) => ({ ...c, state: "reviewing", ...(why !== undefined ? { lastError: records.errorText(why) } : {}) }));
  if (back) await schedulePass(at.tx, back, at.service.clock.now(), 0);
}

/**
 * A head entering CI whose patch isn't reviewed clean (the hub's `review(inCi)`): the gate looks now, its re-review
 * runs alongside CI; reviewed clean already, its reviews are added; blocked, it goes back to review.
 */
async function reviewInCi(at: At, change: Change): Promise<void> {
  if (reviewed(change)) return;
  const v = await alongside(at.tx, at.team, at.service, at.deps, change);
  if (v.kind === "ready") await addReviews(at, change, v.reviews);
  else if (v.kind === "blocked") await toReview(at, change);
}

/**
 * A PR read back as merged. Only a matching receipt ties it to a train request.
 * Otherwise its record and metrics name the merger reported by the host.
 */
export async function mergedOnGitHub(at: At, change: Change, pull: Pull): Promise<void> {
  await finishMerged(at, change, pull.merge_commit_sha ?? change.headSha, pull, undefined, pull);
}

function outsideMerge(pull: Pull) {
  const hand: Record<string, unknown> = { byHand: true, base: pull.base.ref, head: pull.head.ref };
  if (pull.merged_at) hand.mergedAt = pull.merged_at;
  if (pull.merged_by) Object.assign(hand, { mergedBy: pull.merged_by.login, mergedByKind: pull.merged_by.type === "Bot" ? "bot" : "human" });
  return hand;
}

/**
 * The Change's PR reads merged on its host: it counts as the merge `was` says it is, asked of the host before this
 * write (./landing.ts `proven`). False while that can't be told, or its lead has to look at it first: it stays as it
 * is. The caller holds the Change's gate and has read it in this state.
 */
export async function settleMerged(at: At, change: Change, pull: Pull, was: landing.Proven): Promise<boolean> {
  if (was.kind === "unread") return false;
  if (was.kind === "none") await mergedOnGitHub(at, change, pull);
  else if (was.kind === "landed") await finishMerged(at, change, was.sha, pull);
  else await landing.stray(at, change, was.message);
  return true;
}

/** `settleMerged` for a Change the step read merged in its state: false while it stays as it is. */
export async function foundMerged(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, pull: Pull): Promise<boolean> {
  const was = await landing.proven(deps.github, service, team, change);
  return await write(async (at) => {
    await gateFirst(at.tx, change);
    const now = await still(at.tx, change, change.state);
    return now ? await settleMerged(at, now, pull, was) : true;
  });
}

// A cut-short HTTP 200 confirms the pinned request. Only an unanswered request
// can later be confirmed from the App's identity and GitHub's merge time.
async function mergeError(reply: (result: string) => Promise<void>, error: unknown) {
  if (error instanceof GithubUnavailable && !(error instanceof GithubRateLimited || error instanceof GithubSignedOut)) return;
  await reply(error instanceof GithubError && error.status === 200 && !error.code ? "accepted" : "refused");
}

async function recordLanding(at: At, change: Change, sha: string, head: string, mergedAt?: string | null, batchPr?: number, observed?: Pull) {
  const saved = await landingEvidence(at.tx, change, sha.toLowerCase(), head, batchPr, observed);
  const hand = observed && !saved?.allowedBy ? outsideMerge(observed) : undefined;
  const login = hand && observed?.merged_by?.login;
  const text = hand ? `Merged on ${hostOf(change.repo).name} as ${sha.slice(0, 7)}${login ? "" : " · merger unknown"}` : `Merged as ${sha.slice(0, 7)}`;
  await remember(at.tx, change.repo, change.prNumber, {
    what: "landed", at: mergedAt ?? isoMs(at.service.clock.now()), sha, text, ...saved,
    ...(batchPr !== undefined && { head }), ...(login && { who: { login } }),
  });
  return { saved, hand };
}

/**
 * The Change merged as `sha` (the hub's `finishMerged`), alone or in the batch PR `batchPr`. `observed` is the PR
 * found merged on the host; `untested`, that the merge landed a tree no CI ran on (`landedUntested`).
 */
async function finishMerged(at: At, change: Change, sha: string, pull: Pick<Pull, "head" | "merged_at">, batchPr?: number, observed?: Pull, untested = false): Promise<void> {
  const { saved, hand } = await recordLanding(at, change, sha, pull.head.sha, pull.merged_at, batchPr, observed);
  const merged = await update(at.tx, at.service.clock, change.changeId, undefined, (c) => {
    const { lastError: _, ...rest } = c;
    return { ...rest, state: "merged", mergedSha: sha.toLowerCase(), ...(hand !== undefined ? { byHand: true } : {}) };
  });
  if (!merged) return;
  await at.tx`delete from train_waits where change_id = ${merged.changeId} and kind in (${REFUSED_WAIT}, ${ALONE_WAIT}, ${MERGE_RETRY_WAIT}, ${LABEL_TOLD_WAIT}, ${RUNNERS_WAIT}, ${WAIT_MERGE}, ${WAIT_LANDING}, ${WAIT_RULES}, ${WAIT_HOLD}, ${WAIT_FIXING}, ${BASE_IN})`;
  const noCi = await at.tx<{ state: string }[]>`delete from train_waits where change_id = ${merged.changeId} and kind = ${NO_CI_WAIT} returning state`;
  await reruns.forget(at.tx, merged.changeId);
  const data: Record<string, unknown> = { changeId: merged.changeId, workstreamId: merged.workstreamId, repo: merged.repo, prNumber: merged.prNumber, mergedSha: merged.mergedSha };
  if (merged.taskId !== undefined) data.taskId = merged.taskId;
  data.mergedAt = isoMs(at.service.clock.now());
  if (batchPr !== undefined) data.batchPr = batchPr;
  if (hand) Object.assign(data, hand);
  // Merged for the person who pressed Merge: History and the audit log name them.
  else if (saved?.allowedBy?.person) data.askedBy = saved.allowedBy.person;
  const note = batchPr !== undefined ? ` in batch #${batchPr}` : "";
  await emit(at, merged, "pr.merged", `${merged.changeId} merged: ${merged.repo}#${merged.prNumber} as ${SHORT(sha)}${note}`, data);
  await noteFirst(at.tx, at.service, "merged_change", { atMs: at.service.clock.now() });
  // A PR of a GitHub issue's order: the issue's comment that it landed (src/github/issues.ts).
  await issueLanded(at.tx, { workstreamId: merged.workstreamId, repo: merged.repo, prNumber: merged.prNumber, mergedSha: merged.mergedSha ?? sha, ...(batchPr !== undefined ? { batchPr } : {}) });
  // Its writer's worktree goes, unless the writer goes on in it (src/tasks/worktrees.ts).
  if (merged.taskId !== undefined) await addJob(at.tx, MERGED, { taskId: merged.taskId });
  await wake(at.tx, at.service.clock, merged.projectRef, prMerged(merged.changeId, merged.prUrl, ` as ${SHORT(sha)}`, merged.taskId), merged);
  if (noCi.length > 0 && batchPr === undefined && !hand) await wake(at.tx, at.service.clock, merged.projectRef, prNote(merged.changeId, merged.prUrl, noCiMerged(merged.prUrl, merged.repo, goneOf(noCi))), merged);
  // The PRs held for this one may go now, in whichever repo they are (the hub's kick of `afterRepos`).
  const waiting = await at.tx<{ repo: string }[]>`
    select distinct repo from changes where state not in ('merged', 'refused', 'abandoned') and data -> 'after' ? ${merged.prUrl}`;
  for (const { repo } of waiting) if (repo !== merged.repo) await ensureStep(at.tx, repo, at.service.clock.now());
  // The merged commit's checks are watched on its base from now on (./watch.ts).
  await watchMerged(at.tx, at.service.clock, merged, sha, untested);
}

/**
 * Adds the repo's step unless it has one alive: for a repo whose ready Changes nothing else would take on, and one
 * whose steps stopped (`chainAlive`), which the watch's every pass and each enqueue revive.
 */
export async function ensureStep(tx: Tx, repo: string, atMs: number): Promise<void> {
  if (!(await chainAlive(tx, stepKey(repo), STEP_WAIT))) await scheduleStep(tx, repo, atMs);
}

/** A step's short write: in the team's transaction under the repo's step lock. */
type Write = <T>(work: (at: At) => Promise<T>) => Promise<T>;
/** The step's writes as plain transactions, for ./who_merges.ts. */
const readOf = (write: Write): Read => (work) => write((at) => work(at.tx));
/**
 * Who merges the Change (./who_merges.ts), its words kept on it for the PR panel: true when a person must, and the
 * train merges nothing of it.
 */
async function personMerges(deps: TrainDeps, service: Service, team: string, write: Write, change: Change): Promise<boolean> {
  const decided = await mergeDecision(deps, service, team, readOf(write), change);
  await write((at) => noteDecision(at.tx, service, change, decided));
  return decided.by === "person";
}
type Did = "wait" | "moved" | "held" | "idle";

/**
 * Steps that moved in a row run back to back up to this many, then `STEP_SECONDS` apart: a step that "moves" again and
 * again without the line changing (a refusal it keeps meeting) would otherwise read GitHub without a pause.
 */
const MOVED_IN_A_ROW = 3;
/** Each repo's steps that moved in a row on this instance, by `team\0repo`. */
const movedInARow = perInstance(() => new Map<string, number>());

/**
 * When the step after one that puts Changes back in line runs, in seconds: that step moved, so by the same count as
 * `nextStepIn`, which counts it once it ends. It is added with the release, so a step that stops there loses nothing.
 */
const afterRelease = (service: Service, team: string, repo: string): number =>
  (movedInARow(service).get(`${team}\u0000${repo.toLowerCase()}`) ?? 0) < MOVED_IN_A_ROW ? 0 : STEP_SECONDS;

/** When the step after one that did `did` runs, in seconds. */
function nextStepIn(service: Service, team: string, repo: string, did: Did): number {
  const key = `${team}\u0000${repo}`;
  const row = did === "moved" ? (movedInARow(service).get(key) ?? 0) + 1 : 0;
  if (row === 0) movedInARow(service).delete(key);
  else movedInARow(service).set(key, row);
  if (did === "moved") return row <= MOVED_IN_A_ROW ? 0 : STEP_SECONDS;
  return did === "wait" ? STEP_SECONDS : HELD_SECONDS;
}

/** The Change as it is now, if it is still `state` at `headSha`: what a step read of GitHub was about. */
async function still(tx: Tx, change: Change, state: Change["state"]): Promise<Change | undefined> {
  const now = await records.get(tx, change.changeId, true);
  return now && now.state === state && now.headSha === change.headSha ? now : undefined;
}

/**
 * A merge GitHub refused, not for an approval (the hub's): a rule no retry satisfies is said once, in GitHub's words,
 * and left until the lead enqueues it again; anything else (usually the base moved between CI and the merge) goes back
 * to its place in line to be rebased again, up to `MERGE_ATTEMPTS` refusals, counted in a row.
 */
async function refused(at: At, head: Change, why: string, rule: boolean, parent = false): Promise<void> {
  const { clock } = at.service;
  if (rule) {
    await at.tx`delete from train_waits where change_id = ${head.changeId} and kind = ${REFUSED_WAIT}`;
    // The note keeps its end however long GitHub's words are: an enqueue reads it.
    const note = `${[...why].slice(0, 1800).join("")}${parent ? PARENT_HELD : RULE_HELD}`;
    const done = await update(at.tx, clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ci_failed", lastError: records.errorText(note) }));
    if (done) await wake(at.tx, clock, done.projectRef, prNote(done.changeId, done.prUrl, `not merged: ${note}. The train won't try again by itself; once ${parent ? "its parent has merged" : "the rule or the PR has changed"}, call \`change_enqueue\` for it again`), done);
    return;
  }
  const [row] = await at.tx<{ head: string }[]>`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${head.changeId}, ${REFUSED_WAIT}, ${head.repo}, '1', ${clock.now()}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = (train_waits.head::int + 1)::text, since_ms = excluded.since_ms returning head`;
  const tries = Number(row!.head);
  if (tries < MERGE_ATTEMPTS) {
    await update(at.tx, clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: records.errorText(why) }));
    return;
  }
  await at.tx`delete from train_waits where change_id = ${head.changeId} and kind = ${REFUSED_WAIT}`;
  const done = await update(at.tx, clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ci_failed", lastError: records.errorText(`${why}; gave up after ${tries} tries`) }));
  if (done) await wake(at.tx, clock, done.projectRef, prGaveUp(done.changeId, done.prUrl, why, tries), done);
}

/** When the Change's head entered CI, kept per head so a step on any instance counts its time from there. */
async function ciSinceOf(tx: Tx, change: Change, nowMs: number): Promise<number> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${CI_WAIT}, ${change.repo}, ${change.headSha}, ${nowMs}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state where train_waits.head <> excluded.head`;
  const [row] = await tx<{ since_ms: string }[]>`select since_ms from train_waits where change_id = ${change.changeId} and kind = ${CI_WAIT}`;
  return Number(row?.since_ms ?? nowMs);
}

/** The Change's head enters CI now: its clock starts here, whichever head it had in CI before. */
async function ciFrom(tx: Tx, change: Change, atMs: number, since?: number): Promise<void> {
  // Only the update made before review expires. Its replacement goes through ordinary CI once, however long it takes.
  await keepBaseIn(tx, change, { sha: change.headSha, since }, "used");
  // A refusal can send the same green head back through ready. Keep its retry so it won't post green again.
  await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${MERGE_RETRY_WAIT}
    and not exists (select 1 from train_waits where change_id = ${change.changeId} and kind = ${CI_WAIT} and head = ${change.headSha})`;
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${CI_WAIT}, ${change.repo}, ${change.headSha}, ${atMs}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
}

/**
 * A head's checks as the train judges them: by its fast set, the base's required checks and the repo's own
 * `.fleetd/train.json` (./settings.ts); every check while those can't be read. `skips`: the checks the batch PR skips,
 * decided on a PR's own head.
 */
async function ciOf(deps: TrainDeps, service: Service, team: string, change: Change, base: string, skips: BatchSkip[] = []): Promise<Judged> {
  if (isOwn(change.prNumber)) {
    return directCi(deps.github, service, team, change.repo, base, change.headSha, await workflowsOf(deps, service, team, change.repo, base), change.changeId);
  }
  const { runs, statuses } = await deps.github.checks(service, team, change.repo, change.headSha, base);
  const { fast, required, settings } = await fastOf(deps.github, service, team, change.repo, base);
  let read = judge(runs, statuses, fast, required, settings, [], skips);
  if (read.unreported.length > 0) {
    // Checks it waits for that the head's own tree no longer defines (./tree.ts, the hub's `undefinedAt`).
    const gone = await undefinedAt(deps.github, service, team, change.repo, (await workflowsOf(deps, service, team, change.repo, base))?.jobs, change.headSha, read.unreported);
    if (gone.length > 0) read = judge(runs, statuses, fast, required, settings, gone, skips);
  }
  if (read.read.kind !== "green") return read;
  // With incomplete requirements an unrelated green status can arrive before the first workflow.
  // Wait for a check run unless a known requirement names a status or the base has no workflows.
  if (!required.complete && !runs.some((r) => r.name !== TRAIN_CONTEXT) &&
      !mustReport(fast, required.names, settings)?.some((name) => name !== TRAIN_CONTEXT) &&
      (await workflowsOf(deps, service, team, change.repo, base))?.files.length !== 0) {
    return { ...read, read: { kind: "pending" } };
  }
  // What the base's rules wait for without naming a check: green only once that passed too.
  const ruled = await ruledRuns(deps.github, service, team, change.repo, base, change.headSha, read.own);
  if (ruled.read.kind === "red") return { ...read, read: ruled.read };
  return ruled.missing.length > 0 ? { ...read, read: { kind: "pending" }, unreported: [...read.unreported, ...ruled.missing] } : read;
}

/** On a change without a PR, show what the train actually saw on this head,
 * including failures and checks still missing at the time a person decides. */
async function observeCi(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, base: string, skips: BatchSkip[] = []) {
  const ci = await ciOf(deps, service, team, change, base, skips);
  if (isOwn(change.prNumber)) await write(({ tx }) => saveHead(tx, change, base, { checks: evidence(ci, change.headSha) }));
  return ci;
}

/** The same CI and no-CI decisions as a late result after timeout, on the exact parked head. */
export async function recheckCi(deps: TrainDeps, service: Service, team: string, change: Change, pull: Pull): Promise<Checks> {
  const { read, own, reported } = await ciOf(deps, service, team, change, pull.base.ref);
  if (own.some(r => r.head_sha && r.head_sha.toLowerCase() !== change.headSha)) return { kind: "pending" };
  if (read.kind === "green") {
    if (own.some(r => r.status !== "completed")) return { kind: "pending" };
    const [wait] = await service.db.transaction(team, tx => tx<{ state: string }[]>`select state from train_waits
      where change_id = ${change.changeId} and kind = ${CI_WAIT} and head = ${change.headSha}`);
    for (const job of failedJobs(wait?.state, change.lastError ?? "", reported)) {
      if (checks(reported.filter(r => sameJob(job, r))).kind !== "green") return { kind: "pending" };
    }
  }
  if (read.kind === "none" && await withoutCi(deps.github, service, team, change.repo, pull, earlierHeads(change))) return { kind: "green" };
  return read;
}

/**
 * A head whose CI timed out, watched as the hub's train watches it: once its checks finish green it goes back in the
 * queue (CI_FINISHED_LATE), with no push needed; red, it goes back to its author.
 */
async function watchTimedOut(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, out: ToAuthor[]): Promise<void> {
  const pull = await pullAt(deps.github, service, team, change.repo, change.prNumber, { head: change.headSha });
  // A push since it timed out: the new head is admitted and reviewed again, as a push during CI is.
  if (pull.head.sha.toLowerCase() !== change.headSha) {
    await write(async (at) => {
      const now = await records.get(at.tx, change.changeId, true);
      if (!now || now.headSha !== change.headSha || !timedOut(now)) return;
      await update(at.tx, service.clock, change.changeId, ["ci_failed"], (c) => ({ ...c, state: "queued", headSha: pull.head.sha.toLowerCase(), lastError: CI_SUPERSEDED }));
      await addJob(at.tx, ADMIT_JOB, { changeId: change.changeId });
    });
    return;
  }
  let { read } = await observeCi(deps, service, team, write, change, pull.base.ref);
  // Nothing reports because no CI runs on it (it timed out before the train knew):
  // back in the queue, where it merges on its review alone.
  const noCi = read.kind === "none" && (await withoutCi(deps.github, service, team, change.repo, pull, earlierHeads(change)));
  if (noCi) read = { kind: "green" };
  if (read.kind !== "green" && read.kind !== "red") return;
  await write(async (at) => {
    const now = await records.get(at.tx, change.changeId, true);
    if (!now || now.headSha !== change.headSha || !timedOut(now)) return;
    if (read.kind === "green") {
      const note = noCi ? NO_CI_REQUEUED : CI_FINISHED_LATE;
      const ready = await update(at.tx, service.clock, change.changeId, ["ci_failed"], (c) => ({ ...c, state: "ready", lastError: note }));
      if (!ready) return;
      await emit(at, ready, "change.ready", `${ready.changeId} ready for the train: ${ready.repo}#${ready.prNumber}`, { changeId: ready.changeId, workstreamId: ready.workstreamId });
      await wake(at.tx, service.clock, ready.projectRef, prNote(ready.changeId, ready.prUrl, note), ready);
      // The repo's train takes it now, not at its next look.
      await scheduleStep(at.tx, ready.repo, service.clock.now());
      return;
    }
    const names = read.runs.map((r) => `${r.name} (${r.conclusion ?? r.status})`).join(", ");
    const why = `CI failed on ${SHORT(change.headSha)}: ${names}`;
    const done = await update(at.tx, service.clock, change.changeId, ["ci_failed"], (c) => ({ ...c, lastError: records.errorText(why) }));
    if (done) {
      await at.tx`update train_waits set state = ${failureEvidence(read.runs)} where change_id = ${done.changeId} and kind = ${CI_WAIT} and head = ${done.headSha}`;
      await emit(at, done, "change.ci_failed", `${done.changeId} ${why}`, { changeId: done.changeId, workstreamId: done.workstreamId, checks: read.runs.map((r) => r.name) });
      const back = await sendBack(at.tx, done, `its CI is red at ${SHORT(change.headSha)}: ${names}`);
      if (back) out.push(back);
    }
  });
}

/** Each timed-out head's CI read again (`watchTimedOut`): one GitHub can't answer for leaves the others, and the line, to go on. */
async function watchLate(deps: TrainDeps, service: Service, team: string, write: Write, late: Change[], out: ToAuthor[]): Promise<void> {
  for (const c of late) {
    try {
      await watchTimedOut(deps, service, team, write, c, out);
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      console.warn(`train: the timed-out CI of ${c.changeId} not read: ${(error as Error).message}`);
    }
  }
}

/** When the head in CI was first found with checks the repo added that never ran (`train_waits` kind `never_ran`). */
async function neverRanSince(tx: Tx, change: Change, atMs: number): Promise<number> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${NEVER_RAN_WAIT}, ${change.repo}, ${change.headSha}, ${atMs}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms where train_waits.head <> excluded.head`;
  const [row] = await tx<{ since_ms: string }[]>`select since_ms from train_waits where change_id = ${change.changeId} and kind = ${NEVER_RAN_WAIT}`;
  return Number(row?.since_ms ?? atMs);
}

/** The head in CI: green merges, red goes back to its author, anything else waits. GitHub is read with no transaction open. */
/** The batch built on the stage in CI, and the ready line one may be built from. */
type Chain = { follower: Batch | undefined; candidates: Candidate[] };

/** A rule that stops direct landings gives the lane back to PRs while the change waits. */
async function releaseForRule(service: Service, team: string, write: Write, head: Change, fresh = false): Promise<boolean> {
  const hold = await landingHold(service, team, head, fresh);
  if (!hold) return false;
  await write((at) => release(at, [head], hold));
  return true;
}

async function inCi(deps: TrainDeps, service: Service, team: string, write: Write, head: Change, sinceMs: number, chain: Chain, out: ToAuthor[]): Promise<Did> {
  const pull = await pullAt(deps.github, service, team, head.repo, head.prNumber, { head: head.headSha });
  // Merged or closed on GitHub while its CI runs (or never starts): it leaves the lane now, as it does from the ready
  // line (`gather`), never held there until CI's timeout with every PR behind it.
  if (pull.merged) return (await foundMerged(deps, service, team, write, head, pull)) ? "moved" : "wait";
  if (pull.state !== "open") {
    const why = `its PR was ${pull.state}`;
    await mover(write, service.clock, head)((c) => ({ ...c, state: "abandoned", lastError: why }), (at, c) => wake(at.tx, service.clock, c.projectRef, prLeft(c.changeId, c.prUrl, why), c));
    return "moved";
  }
  // A push while CI runs, or before it starts (an empty commit to kick CI, say): the new head is admitted and
  // reviewed again, the hub's CI_SUPERSEDED put-back, before the old head's checks count for anything or time out.
  if (pull.head.sha.toLowerCase() !== head.headSha) {
    await write(async (at) => {
      if (!(await still(at.tx, head, "ci"))) return;
      await update(at.tx, service.clock, head.changeId, ["ci"], (c) => ({ ...c, state: "queued", headSha: pull.head.sha.toLowerCase(), lastError: CI_SUPERSEDED }));
      await addJob(at.tx, ADMIT_JOB, { changeId: head.changeId });
    });
    return "moved";
  }
  const held = baseHold(pull, hostOf(head.repo).name);
  if (held) {
    await write((at) => release(at, [head], held));
    return "moved";
  }
  // Given the `hold` label while in CI: its place goes to the next PR at once, and it waits in line, held.
  if (isHeld(pull)) {
    await write((at) => release(at, [head], HELD));
    return "moved";
  }
  if (await releaseForRule(service, team, write, head)) return "moved";
  // A new hold during priority CI gives the line back at once rather than waiting until CI times out.
  if (head.urgent) {
    if (pull.draft) {
      await write((at) => backToDraft(at.tx, service.clock, head, pull.head.sha, ["ci"]));
      return "moved";
    }
    const candidate = await write(({ tx }) => candidateOf(tx, head));
    const rules = await rulesOf(deps, service, team, head.repo, pull.base.ref);
    const { hold } = await holds(deps, service, team, write, candidate, pull, rules);
    if (hold !== undefined) {
      await write((at) => release(at, [head], hold));
      return "moved";
    }
  }
  // A PR's own head, not a batch's: it merges alone, so the checks a batch skips are decided here.
  const skips = await skipsOf(deps, service, team, head.repo, pull.base.ref);
  const ci = await observeCi(deps, service, team, write, head, pull.base.ref, skips);
  const { own, neverRan, removed } = ci;
  const rerun = await rerunsOf(deps, service, team, write, head, head.headSha, pull.base.ref, ci, true);
  let read = rerun.read;
  if (rerun.restarted) {
    sinceMs = service.clock.now();
    await write(({ tx }) => tx`update train_waits set since_ms = ${sinceMs} where change_id = ${head.changeId} and kind = ${CI_WAIT}`);
  }
  // Green, but a check its label runs shows skipped: it waits for the run the label starts.
  if (read.kind === "green" && (await holdsForLabel(deps, service, team, write, head, pull, own, sinceMs))) read = { kind: "pending" };
  // A PR no CI runs on (./no_ci.ts): nothing will ever report on it, so a reviewed head goes on to merge, never a wait
  // with no end. A reviewed head that should have checks still waits and hears after CHECKS_START_WAIT_MS.
  const gone = read.kind === "none" ? await goneChecks(deps.github, service, team, head.repo, pull, earlierHeads(head), true) : undefined;
  const noCi = gone !== undefined;
  if (noCi) {
    read = { kind: "green" };
    // Told when it merges (`finishMerged`), with the checks it no longer waits for.
    await write(({ tx }) => tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${head.changeId}, ${NO_CI_WAIT}, ${head.repo}, ${head.headSha}, ${service.clock.now()}, ${gone.length > 0 ? goneText(gone) : NONE_GONE})
      on conflict (team_id, change_id, kind) do update set head = excluded.head, state = excluded.state`);
  }
  const lead: Lead = { name: `#${head.prNumber}`, sha: head.headSha, sinceMs, members: [head] };
  if (read.kind === "none" || read.kind === "pending") {
    await write(async (at) => {
      const now = await still(at.tx, head, "ci");
      if (now) await runnerNote(at, now, own);
    });
    if (read.kind === "none" && reviewed(head) && !pull.draft) await unstartedChecks(deps, service, team, write, head, pull, out, sinceMs);
    // Checks the repo's file added that never ran once every other finished: named after NEVER_RAN_WAIT_MS (the hub's
    // `finishedWithout`), counted from the first read that found them so on this head.
    const without = neverRan.length > 0 ? await write((at) => neverRanSince(at.tx, head, service.clock.now())) : undefined;
    // A check the base requires that its tree no longer defines, once every other finished: it can't run, and GitHub
    // won't merge without it, so the train says so at once (the hub's `removed`) rather than wait out CI's timeout.
    const stall: Stall | undefined =
      removed.length > 0
        ? { kind: "removed", names: removed }
        : without !== undefined && service.clock.now() - without >= NEVER_RAN_WAIT_MS
          ? { kind: "never_ran", names: neverRan }
          : stalled(ci, sinceMs, service.clock.now());
    // Out of time alone, and the batch built on it can still pass: that batch has its PR in it, and lands both.
    if (stall && stall.kind !== "removed" && stall.kind !== "never_ran" && chain.follower) {
      const gate = await labelGate(deps, service, team, head.repo, pull.base.ref);
      const lone: Lone = { label: await write(({ tx }) => labelledOf(tx, head.repo, head.prNumber, hasLabel(pull))), gate };
      const ranOut = { why: stallWhy(stall), needs: stillNeeds(ci, skips, lone) };
      const behind = await beforeLanding(deps, service, team, write, head.repo, lead, chain.follower, out, ranOut);
      if (behind !== "go") return behind === "wait" ? "wait" : "moved";
    }
    if (!stall) {
      // While its CI runs, ready PRs green on their own heads go in a batch built on its head.
      // None behind a PR with a person's priority: it goes alone, as the hub's does (`stacker`).
      if (!chain.follower && !head.urgent) await buildFollower(deps, service, team, write, head.repo, pull.base.ref, lead, chain.candidates, out);
      // A re-review at work alongside CI: the gate looks at it as a pass would, starting what it lacks.
      if (!reviewed(head)) {
        const back = await write(async (at) => {
          await gateFirst(at.tx, head);
          const now = await still(at.tx, head, "ci");
          if (!now) return false;
          const v = await alongside(at.tx, team, service, deps, now);
          if (v.kind === "ready") await addReviews(at, now, v.reviews);
          // Nothing is stacked behind an urgent head: a must-fix or a person's decision gives the line back now.
          if (v.kind !== "blocked" || !now.urgent) return false;
          await toReview(at, now);
          return true;
        });
        if (back) return "moved";
      }
      return "wait";
    }
    // Out of time: no push would help, so the lead hears of it, and the train keeps watching its checks.
    const last = stall.kind !== "no_checks" ? "" : `. ${await lastCheck(deps.github, service, team, head.repo, pull, earlierHeads(head)).then((l) => l.text, () => "Its earlier checks couldn't be read")}`;
    await write(async (at) => {
      if (!(await still(at.tx, head, "ci"))) return;
      const why = `${CI_TIMED_OUT} on ${SHORT(head.headSha)}: ${stallWhy(stall)}${last}`;
      const done = await update(at.tx, service.clock, head.changeId, ["ci"], (c) => ({ ...c, state: "ci_failed", lastError: records.errorText(why) }));
      if (!done) return;
      await emit(at, done, "change.ci_failed", `${done.changeId} ${why}`, { changeId: done.changeId, workstreamId: done.workstreamId, checks: own.map((r) => r.name) });
      await wake(at.tx, service.clock, done.projectRef, prNote(done.changeId, done.prUrl, `${why}; ${CI_WATCHED}`), done);
    });
    return "moved";
  }
  // An earlier look found no CI to wait for, and this one does.
  let restate = false;
  /** To merging, once its wait on a merge GitHub refused is over (written under its gate). */
  const toMerging = async (at: At, now: Change): Promise<"merge" | Did> => {
    // GitHub refused its merge until its checks report: merged again once the wait is over.
    const [retry] = await at.tx<{ since_ms: string }[]>`select since_ms from train_waits where change_id = ${head.changeId} and kind = ${MERGE_RETRY_WAIT}`;
    if (retry && service.clock.now() < Number(retry.since_ms)) return "wait";
    if (await stopping(at.tx, now.repo, now.prNumber)) return "wait";
    const merging = await update(at.tx, service.clock, now.changeId, ["ci"], (c) => ({ ...c, state: "merging" }));
    if (!merging) return "moved";
    await saveHead(at.tx, merging, pull.base.ref, { checks: evidence(ci, head.headSha) });
    // Its CI passed: what an earlier look with none to wait for left is no longer so.
    if (!noCi) restate = (await at.tx`delete from train_waits where change_id = ${head.changeId} and kind = ${NO_CI_WAIT} returning 1`).length > 0;
    // Green after a re-run: its author and the lead hear in one line that a check was flaky (the hub's `flakyNote`).
    if (rerun.flaky.length > 0) await flakyNote(at, merging, rerun.flaky, out);
    return "merge";
  };
  const next = await write(async (at): Promise<"merge" | "chain" | Did> => {
    await gateFirst(at.tx, head);
    const now = await still(at.tx, head, "ci");
    if (!now) return "moved";
    if (read.kind === "red") {
      const wont = rerun.wont.length > 0 ? `; ${hostOf(head.repo).name} won't run ${rerun.wont.join(", ")} again, so ${PUSH_AGAIN}` : "";
      const names = `${read.runs.map((r) => r.name).join(", ")}${wont}`;
      const done = await update(at.tx, service.clock, head.changeId, ["ci"], (c) => ({ ...c, state: "ci_failed", lastError: records.errorText(names) }));
      if (done) {
        await at.tx`update train_waits set state = ${failureEvidence(read.runs)} where change_id = ${done.changeId} and kind = ${CI_WAIT} and head = ${done.headSha}`;
        await emit(at, done, "change.ci_failed", `${done.changeId} CI failed: ${done.repo}#${done.prNumber} (${names})`, { changeId: done.changeId, workstreamId: done.workstreamId, checks: names });
        const back = await sendBack(at.tx, done, `its CI is red at ${SHORT(head.headSha)}: ${names}`);
        if (back) out.push(back);
      }
      return "moved";
    }
    // CI passed: the merge also waits for a re-review still at work, `REVIEW_WAIT_MS` at most (the hub's `awaitReviews`).
    if (!reviewed(now)) {
      const v = await alongside(at.tx, team, service, deps, now);
      if (v.kind === "blocked") {
        await toReview(at, now);
        return "moved";
      }
      if (v.kind === "pending") {
        const t = service.clock.now();
        await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${now.changeId}, ${REVIEW_WAIT}, ${now.repo}, ${now.headSha}, ${t}, 'waiting')
          on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms where train_waits.head <> excluded.head`;
        const [since] = await at.tx<{ since_ms: string }[]>`select since_ms from train_waits where change_id = ${now.changeId} and kind = ${REVIEW_WAIT}`;
        if (t - Number(since?.since_ms ?? t) < REVIEW_WAIT_MS) return "wait";
        await toReview(at, now, await overdue(at.tx, now, t));
        return "moved";
      }
      await addReviews(at, now, v.reviews);
    }
    // Reviewed at its patch, it may land with the batch built on it: that batch decides first (the hub's `landChain`,
    // whose `land` waits for every member's review, this one's included).
    if (chain.follower) return "chain";
    return await toMerging(at, now);
  });
  let go = next;
  if (next === "chain") {
    const ahead = await beforeLanding(deps, service, team, write, head.repo, lead, chain.follower, out);
    if (ahead !== "go") return ahead === "wait" ? "wait" : "moved";
    go = await write(async (at) => {
      await gateFirst(at.tx, head);
      const now = await still(at.tx, head, "ci");
      return now ? await toMerging(at, now) : "moved";
    });
  }
  return go === "merge" ? await merging(deps, service, team, write, { ...head, state: "merging" }, out, { restate }) : (go as Did);
}

/**
 * What re-runs make of a head's checks (./reruns.ts): a cancelled check runs again, on its own, and is no failure;
 * with `alone`, a failed one runs again once before it counts red; a check left pending under a finished run gets
 * that run re-run. `restarted`: a re-run went now, and CI's time starts again. `wont`: the cancelled checks its host
 * won't run again (./rerun.ts), which count as failed at once. Kept per Change at `sha`.
 */
async function rerunsOf(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, sha: string, base: string, ci: { read: Checks; own: CheckRun[] }, alone: boolean): Promise<{ read: Checks; restarted: boolean; flaky: reruns.Flaky[]; wont: string[] }> {
  const warn = (key: string, line: string) => warnHourly(service, key, line);
  const { own } = ci;
  let read = ci.read;
  const state = await write(({ tx }) => reruns.load(tx, change.changeId, sha));
  const before = JSON.stringify(state);
  let restarted = false;
  const cancelled = async (jobs: CheckRun[]) => {
    const r = await reruns.rerunJobs(deps.github, service, team, change.repo, jobs, own, state, CANCELLED_RERUNS, warn);
    return !r.unknown && !r.spent && !r.gaveUp && r.now;
  };
  let wont: CheckRun[] = [];
  const refusing = async (jobs: CheckRun[]) => {
    if (hostOf(change.repo).can.rerun !== "job") wont = await write(({ tx }) => wontRerun(tx, change.repo, jobs));
    return wont.length > 0;
  };
  if (read.kind === "red" && allCancelled(read.runs) && (await refusing(read.runs))) read = { kind: "red", runs: wont };
  else if (read.kind === "red" && allCancelled(read.runs)) {
    // A cancelled check is never a failure: it runs again, or CI's time decides.
    restarted = await cancelled(read.runs);
    read = { kind: "pending" };
  } else if (read.kind === "red" && alone && !read.runs.some((r) => r.conclusion === "skipped")) {
    const now = await reruns.rerunFailed(deps.github, service, team, change.repo, read.runs, own, state, warn);
    if (now !== undefined) {
      restarted = now;
      read = { kind: "pending" };
    }
  } else if (read.kind === "green" && own.some((r) => r.conclusion === "cancelled")) {
    const required = await deps.github.required(service, team, change.repo, base);
    const jobs = cancelledRequired(own, required.complete ? required.names : undefined);
    if (jobs.length > 0 && (await refusing(jobs))) read = { kind: "red", runs: wont };
    else if (jobs.length > 0) {
      restarted = await cancelled(jobs);
      read = { kind: "pending" };
    }
  } else if (read.kind === "pending") {
    restarted = (await reruns.rerunStale(deps.github, service, team, change.repo, sha, own, state, warn))?.now ?? false;
  }
  if (JSON.stringify(state) !== before) await write(({ tx }) => reruns.save(tx, change.changeId, sha, state));
  // Decided: the runs it was decided on are the change's `ci.check` spans (the hub's `checkSpans`). Figures only: one
  // not written never holds the train up.
  if (read.kind === "green" || read.kind === "red") {
    await write(({ tx }) => checkSpans(tx, change, sha, own, service.clock.now(), state.flaky)).catch((error: unknown) => {
      if (error instanceof LeaseLost) throw error;
      console.warn(`train: ${change.changeId}: check spans not written: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return { read, restarted, flaky: state.flaky, wont: wont.map((r) => r.name) };
}

/** The author and the lead hear that `flaky` failed and passed on the train's re-run (the hub's `flakyNote`), once. */
async function flakyNote(at: At, change: Change, flaky: reruns.Flaky[], out: ToAuthor[]): Promise<void> {
  const text = reruns.flakyText(change.headSha, flaky);
  console.info(`train: ${change.changeId}: ${text}`);
  if (change.taskId !== undefined) out.push({ change, text: `Your PR ${change.prUrl} (${change.changeId}): ${text}.` });
  await wake(at.tx, at.service.clock, change.projectRef, prNote(change.changeId, change.prUrl, text), change);
  await reruns.save(at.tx, change.changeId, change.headSha, { ...(await reruns.load(at.tx, change.changeId, change.headSha)), flaky: [] });
}

async function mergeBaseHold(deps: TrainDeps, service: Service, team: string, repo: string, base: string, numbers: number[]): Promise<string | undefined> {
  for (const number of numbers) {
    const pull = await pullNow(deps.github, service, team, repo, number);
    const hold = baseHold(pull, hostOf(repo).name);
    if (hold) return hold;
    if (pull.base.ref !== base) return `${BASE_MOVED}${pull.base.ref}`;
  }
  return undefined;
}

/**
 * The head being merged: posts `fleetd/train` and merges pinned to its head, with no transaction open, then records
 * what came of it. A head found here after a crash is finished from what GitHub says of its PR. `look`: of the look at
 * its CI just before, with none where an earlier step took it here; `restate`, that its status on GitHub is out of date.
 */
async function merging(deps: TrainDeps, service: Service, team: string, write: Write, head: Change, out: ToAuthor[], look?: { restate: boolean }): Promise<Did> {
  const other = readsMergeBack(head.repo);
  const readAt = service.clock.now();
  const pull = await pullNow(deps.github, service, team, head.repo, head.prNumber);
  if (pull.merged && other) return (await foundMerged(deps, service, team, write, head, pull)) ? "moved" : "wait";
  // Asked for already, by a step that stopped or got no clear answer: never again before its PR has read open for a while.
  if (other && !(await write(({ tx }) => landing.stillOpen(tx, head, readAt)))) return "wait";
  if (pull.merged) {
    await write(async (at) => {
      if (await still(at.tx, head, "merging")) await mergedOnGitHub(at, head, pull);
    });
    return "moved";
  }
  // Turned back into a draft while in CI: never merged, it waits as a draft until it is marked ready.
  if (draftOpen(pull)) {
    await write((at) => backToDraft(at.tx, service.clock, head, pull.head.sha, ["merging"]));
    return "moved";
  }
  // Read again right before the merge, as `land` reads each batch member: a PR given the `hold` label, closed or pushed
  // to since the train took it isn't what was cleared to merge. It goes back in line, where the step says it is held,
  // or moves it on (closed: it leaves the train; pushed to: its new head is admitted).
  const changed =
    isHeld(pull) ? HELD
    : pull.state !== "open" || pull.head.sha.toLowerCase() !== head.headSha ? `#${head.prNumber} was pushed to or closed while in CI`
    : baseHold(pull, hostOf(head.repo).name);
  if (changed !== undefined) {
    await write((at) => release(at, [head], changed));
    return "moved";
  }
  // An earlier step found that no CI runs on it, and GitHub didn't answer since, say: its checks are looked at again first.
  if (!look && (await write(async ({ tx }) => {
    if ((await tx`select 1 from train_waits where change_id = ${head.changeId} and kind = ${NO_CI_WAIT}`).length === 0) return false;
    return (await update(tx, service.clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ci" }))) !== undefined;
  }))) return "moved";
  // Asked again right before the merge: its bot may have come to people merging, or its rules changed, while it was
  // in CI. Then it waits in line for a person, as any such PR does.
  if (await personMerges(deps, service, team, write, head)) {
    await write(async (at) => {
      if (await still(at.tx, head, "merging")) await update(at.tx, service.clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: peopleNote(c.repo) }));
    });
    return "moved";
  }
  const base = pull.base.ref;
  // A base that moved since its CI passed (a person's merge, a push) sends it back to be rebased and tested again.
  const checked = await baseMoved(deps, service, team, write, head.repo, base, head.headSha, head.changeId, head.changeId);
  if (checked === MOVED) {
    await write(async (at) => {
      if (await still(at.tx, head, "merging")) await update(at.tx, service.clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: records.errorText(`${BASE_MOVED}${base}`) }));
    });
    return "moved";
  }
  // Final pre-merge guard: re-check all review council lanes on the head before posting fleetd/train or merging.
  const stillReady = await write(async (at) => {
    await gateFirst(at.tx, head);
    const now = await still(at.tx, head, "merging");
    if (!now) return false;
    if (await gateReady(at.tx, now, base)) {
      const waits = await at.tx<{ kind: string; state: string; since_ms: string }[]>`select kind, state, since_ms from train_waits where change_id = ${head.changeId} and kind in (${MERGE_RETRY_WAIT}, ${NO_CI_WAIT}, ${BASE_IN})`;
      const taken = waits.find((w) => w.kind === BASE_IN);
      const expires = checked === NOT_CHECKED && taken ? Number(taken.since_ms) + BASE_IN_MS : Infinity;
      const noCi = waits.filter((w) => w.kind === NO_CI_WAIT);
      if (waits.some((w) => w.kind === MERGE_RETRY_WAIT) && noCi.length === 0 && !look?.restate) return { expires, post: undefined };
      return { expires, post: noCi.length > 0 ? `reviewed; ${goneOf(noCi) ?? "no CI runs on it"}` : "CI green on this head; the train merges it" };
    }
    await update(at.tx, service.clock, now.changeId, ["merging"], (c) => ({
      ...c,
      state: "reviewing",
      reviews: c.reviews.filter((r) => r.patchId !== now.patchId),
    }));
    await schedulePass(at.tx, now, service.clock.now(), 0);
    return false;
  });
  if (!stillReady) return "moved";
  if (await releaseForRule(service, team, write, head, true)) return "moved";
  // By the method the repo's rules allow (the hub's `rules(...).method`).
  const rules = await rulesOf(deps, service, team, head.repo, base);
  const { method } = rules;
  if (stillReady.post !== undefined) await deps.github.status(service, team, head.repo, head.headSha, "success", stillReady.post);
  let on: CheckedBase | undefined;
  if (other) {
    const look = await lastLook(deps, service, team, write, head, base, checked, rules);
    if (typeof look === "string") return look;
    on = look;
  } else {
    const hold = await mergeBaseHold(deps, service, team, head.repo, base, [head.prNumber]);
    if (hold) {
      await write((at) => release(at, [head], hold));
      return "moved";
    }
  }
  // Even the last host calls and a refused merge's retries count against the same deadline.
  if (service.clock.now() >= stillReady.expires) {
    const tip = on?.sha ?? await deps.github.branchSha(service, team, head.repo, base);
    if (!(await deps.github.contains(service, team, head.repo, tip, head.headSha))) {
      await write(async (at) => {
        if (on) await landing.answered(at.tx, head);
        await release(at, [head], `${BASE_MOVED}${base}`);
      });
      return "moved";
    }
  }
  const reply = await startMerge(readOf(write), [head], isoMs(service.clock.now()));
  let sha: string;
  try {
    sha = on
      ? await deps.github.merge(service, team, head.repo, head.prNumber, head.headSha, method, undefined, on)
      : await deps.github.merge(service, team, head.repo, head.prNumber, head.headSha, method);
  } catch (error) {
    // GitHub not answering is tried again. A refusal is judged only once GitHub says the PR isn't merged: a merge
    // another call made meanwhile is recorded as the merge it is.
    if (error instanceof DraftReview) {
      await write(async (at) => {
        if (!(await still(at.tx, head, "merging"))) return;
        await savePeople(at.tx, head.prUrl, service.clock.now(), error.findings);
        await update(at.tx, service.clock, head.changeId, ["merging"], (c) => ({ ...c, state: "reviewing", lastError: error.message }));
        await schedulePeople(at.tx, head.repo, service.clock.now());
      });
      return "moved";
    }
    if (!on && !isOwn(head.prNumber)) await mergeError(reply, error);
    if (error instanceof GithubUnavailable) throw error;
    const refusal = error instanceof MergeRefused ? error : undefined;
    const message = refusal?.said ?? saidOf(error as Error);
    if (on) {
      const did = await write((at) => heard(at, head, refusal));
      if (did !== undefined) return did;
    }
    const after = await pullNow(deps.github, service, team, head.repo, head.prNumber);
    if (on && !parentFirst(message)) {
      // Refused as something moved: a new head, a closed PR or another's merge goes its own way, and a new base is read anew.
      if (after.merged || after.state !== "open" || after.draft || isHeld(after) || after.head.sha.toLowerCase() !== head.headSha) return "moved";
      if (after.base.ref !== on.ref || (await deps.github.branchSha(service, team, head.repo, on.ref)) !== on.sha) {
        await write((at) => release(at, [head], `${BASE_MOVED}${after.base.ref}`));
        return "moved";
      }
    }
    // The rules may have changed since they were read: the next try reads them again, and so does the approval of one
    // where the base's rules are the train's to keep.
    await rulesAgain(service, team, head.repo, base);
    if (!after.merged && after.state === "open" && await releaseForRule(service, team, write, head, true)) return "moved";
    // Refused for an approval it doesn't have, by GitHub's own answer: it waits in line for one.
    const awaits = !after.merged && (provesApproval(head.repo)
      ? await awaitsApproval(deps, service, team, head, await rulesOf(deps, service, team, head.repo, base))
      : holdsForApproval(head.repo, await decisionOf(deps, service, team, head)));
    const status = refusal?.status ?? (error instanceof GithubError ? error.status : undefined);
    const why = status === undefined ? `${hostOf(head.repo).name} refused the merge: ${oneLine(message)}` : mergeRefused(head.repo, status, oneLine(message));
    const waitsThere = awaitsHostChecks(head.repo, message);
    const waiting = !awaits && (awaitsChecks(message.replace(/required workflow/gi, "required status check")) || waitsThere);
    const expected = waiting && (waitsThere || /\b(?:is|are) expected\b/i.test(message)) && !after.merged && after.state === "open" &&
      after.head.sha.toLowerCase() === head.headSha && !after.draft && !isHeld(after) &&
      await deps.github.headRuns(service, team, head.repo, head.headSha).then((runs) => runs.every((r) => r.status === "completed"), () => false);
    const checks = waiting && !after.merged ? await ciOf(deps, service, team, head, base).catch(() => undefined) : undefined;
    await write(async (at) => {
      if (!(await still(at.tx, head, "merging"))) return;
      if (after.merged) return await mergedOnGitHub(at, head, after);
      // GitHub still waits on a required check or workflow for this head: the train waits too, and merges again, until CI's time
      // is up (the hub's `awaitsChecks` retry, its wait doubling). That is no refusal.
      if (waiting && await checksWait(at, head, why, expected, checks)) return;
      if (!awaits && behind(message) && (await verifying(at.tx, deps.host, head.repo))) {
        // Its base requires it up to date, and another PR merged during its CI: rebased and tested again, no failed try.
        console.info(`train: merge of ${head.changeId} refused, its branch behind ${base}; rebasing it again`);
        await update(at.tx, service.clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: records.errorText(`${BEHIND}${base}`) }));
        return;
      }
      if (awaits) {
        await at.tx`delete from train_waits where change_id = ${head.changeId} and kind = ${REFUSED_WAIT}`;
        await update(at.tx, service.clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: approvalNote(c.repo) }));
        // The lead hears of it again, as it waits again.
        await at.tx`delete from train_waits where change_id = ${head.changeId} and kind = ${WAIT_PERSON}`;
        return;
      }
      const parent = other && parentFirst(message);
      await refused(at, head, why, parent || ruleRefusal(message), parent);
    });
    return "moved";
  }
  await reply(sha.toLowerCase());
  // A person's merge to the base after the check above lands it on that merge all the same: a tree no CI ran on.
  const untested = checked !== NOT_CHECKED && (await landedUntested((c) => deps.github.commit(service, team, head.repo, c), head.repo, sha, checked, head.headSha));
  await write(async (at) => {
    if (await still(at.tx, head, "merging")) await finishMerged(at, head, sha, pull, undefined, undefined, untested);
  });
  return "moved";
}

/**
 * Right before a merge where its host leaves the base to the train (the hub's `mergeInTurn`): the line not stopped, the
 * base's rules met, its tip still the one CI ran on (`checked`), its PR as it was cleared and its review still clean.
 * Then the merge is kept as asked for, and it goes on the base returned; else what the step did instead.
 */
async function lastLook(deps: TrainDeps, service: Service, team: string, write: Write, head: Change, base: string, checked: string, rules: BaseRules): Promise<CheckedBase | Did> {
  const { repo } = head;
  const back = async (why: string): Promise<Did> => {
    await write((at) => release(at, [head], why));
    return "moved";
  };
  const hold = await ruled(deps, service, team, write, head, rules);
  if (hold !== undefined) return await back(hold);
  // One that landed without a check on its base names where it stands now.
  const tip = await deps.github.branchSha(service, team, repo, base);
  if (checked !== NOT_CHECKED && tip !== checked) return await back(`${BASE_MOVED}${base}`);
  const pull = await pullNow(deps.github, service, team, repo, head.prNumber);
  if (pull.base.ref !== base) return await back(`${BASE_MOVED}${pull.base.ref}`);
  // A `hold` label, a close, a push or a merge since the step read it: the next step moves it on.
  if (pull.merged || pull.state !== "open" || pull.draft || isHeld(pull) || pull.head.sha.toLowerCase() !== head.headSha || baseHold(pull)) return "moved";
  return await write(async (at) => {
    await gateFirst(at.tx, head);
    const now = await still(at.tx, head, "merging");
    if (!now || !(await gateReady(at.tx, now, base))) return "moved";
    // Another's merge has to be known first: one at a time.
    if ((await landing.lineStopped(at.tx, repo, true)) !== undefined) return "wait";
    const on = { ref: base, sha: tip };
    await landing.asking(at.tx, now, on, service.clock.now());
    return on;
  });
}

/**
 * What a merge its host didn't confirm leaves to do: it may still have gone through, so nothing is tried before its PR
 * is read anew; or it landed not as checked, and the line stops. Undefined for a plain refusal, or where the host was
 * never asked: nothing landed.
 */
async function heard(at: At, head: Change, refusal: MergeRefused | undefined): Promise<Did | undefined> {
  if (refusal?.unclear) {
    await update(at.tx, at.service.clock, head.changeId, ["merging"], (c) => ({ ...c, lastError: records.errorText(`${refusal.message}; the train reads its PR again before anything else merges`) }));
    return "wait";
  }
  if (refusal?.status === UNEXPECTED_LANDING) {
    await landing.stray(at, head, refusal.said);
    return "moved";
  }
  await landing.answered(at.tx, head);
  return undefined;
}

/** What `baseMoved` answers for a base that moved past the head since its CI, and for one it doesn't check ("Merge,
 * then verify", or a merge with no CI): never a sha (the hub's service.ts). */
const MOVED = "moved";
const NOT_CHECKED = "";

/**
 * In "Test, then merge": where `base` is, read right before the merge of `sha`, the head CI passed on (the hub's
 * `baseSinceCi`); MOVED when it moved past that head since its CI ran: then what would land is a tree no CI ran on.
 * GitHub refuses such a merge only where the base requires branches up to date; elsewhere it would squash the head
 * onto the new base. So it goes back in line, its place kept, to be rebased and tested again, as no failed try. "Merge,
 * then verify" lands it as it is (NOT_CHECKED), and its base's own CI finds what the two break together, and a Change
 * `alone` that merges with no CI to run (`NO_CI_WAIT`) has nothing to test again. Thrown when GitHub doesn't answer: no
 * merge unread.
 */
async function baseMoved(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, base: string, sha: string, what: string, alone?: string): Promise<string> {
  const skip = await write(async ({ tx }) => {
    if (await verifying(tx, deps.host, repo)) return true;
    if (alone === undefined) return false;
    return (await tx`select 1 from train_waits where change_id = ${alone} and kind = ${NO_CI_WAIT}`).length > 0;
  });
  if (skip) return NOT_CHECKED;
  const baseSha = await deps.github.branchSha(service, team, repo, base);
  if (await deps.github.contains(service, team, repo, baseSha, sha)) return baseSha;
  console.info(`train: ${base} of ${repo} moved to ${SHORT(baseSha)} after ${what}'s CI passed; rebasing it again`);
  return MOVED;
}

/**
 * The head goes back to CI to merge again later, GitHub waiting on its required checks: true unless its CI's time is
 * up (`stalled`, on its `checks` as they are now), which makes it a refusal like any other.
 */
async function checksWait(at: At, head: Change, why: string, expected: boolean, checks: Judged | undefined): Promise<boolean> {
  const { clock } = at.service;
  const now = clock.now();
  const [last] = await at.tx<{ head: string; state: string }[]>`select head, state from train_waits where change_id = ${head.changeId} and kind = ${MERGE_RETRY_WAIT}`;
  // A green workflow_dispatch run may never satisfy the required PR check. Time the refusal itself,
  // independently of the time the green run took. Queued and running checks break the streak.
  const since = expected ? (last && last.state !== "waiting" ? Number(last.state) : now) : undefined;
  const remaining = since === undefined ? 0 : since + CHECKS_START_WAIT_MS - now;
  if (since !== undefined && remaining <= 0) await missingChecks(at, head, `For ${CHECKS_START_WAIT_MS / 60_000} minutes on ${SHORT(head.headSha)}, ${why.slice(0, 250)}`);
  const [ci] = await at.tx<{ since_ms: string }[]>`select since_ms from train_waits where change_id = ${head.changeId} and kind = ${CI_WAIT}`;
  if (ci && checks && stalled(checks, Number(ci.since_ms), now) && remaining <= 0) return false;
  const waitMs = last ? Math.min(Number(last.head) * 2, MERGE_RETRY_MAX_MS) : MERGE_RETRY_FIRST_MS;
  const next = now + (remaining > 0 ? Math.min(waitMs, remaining) : waitMs);
  await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${head.changeId}, ${MERGE_RETRY_WAIT}, ${head.repo}, ${String(waitMs)}, ${next}, ${since === undefined ? "waiting" : String(since)})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
  await update(at.tx, clock, head.changeId, ["merging"], (c) => ({ ...c, state: "ci", lastError: records.errorText(`${why}; the train waits for those checks`) }));
  return true;
}

/** A ready Change with the PRs it waits on (`after`), each with its newest Change on the train, read in the step's first look. */
type Candidate = { change: Change; patchBase?: string; upstreams: { repo: string; number: number; latest: Change | undefined }[] };

async function candidateOf(tx: Tx, change: Change): Promise<Candidate> {
  const upstreams: Candidate["upstreams"] = [];
  for (const url of change.after ?? []) {
    const p = parsePrUrl(url);
    if (p) upstreams.push({ repo: p.repo.toLowerCase(), number: p.number, latest: await records.latestFor(tx, p.repo, p.number) });
  }
  return { change, upstreams, patchBase: await patchBase(tx, change) };
}

/**
 * The first PR the Change waits on that hasn't merged (the hub's `upstreamOf`, imported): from its newest Change on the
 * train, and GitHub's read of the PR only where that can't tell (`asksGitHub`), read here with no transaction open.
 */
async function waitingOn(deps: TrainDeps, service: Service, team: string, c: Candidate) {
  for (const u of c.upstreams) {
    let read: UpstreamPull | undefined;
    if (asksGitHub(u.latest)) {
      try {
        const pull = await pullNow(deps.github, service, team, u.repo, u.number);
        read = pull.merged ? { kind: "merged" } : pull.state === "open" ? { kind: "open" } : { kind: "closed" };
      } catch (error) {
        read = { kind: "unread", message: (error as Error).message };
      }
    }
    const waiting = upstreamOf(u.repo, u.number, u.latest, read);
    if (waiting) return { ...waiting, upstream: `${u.repo}#${u.number}` };
  }
  return undefined;
}

/** Holds apply both before a take and when a priority PR would keep the line waiting in CI. */
async function holds(deps: TrainDeps, service: Service, team: string, write: Write, candidate: Candidate, pull: Pull, rules: BaseRules, restackHold?: string) {
  const { change } = candidate;
  if (restackHold) return { hold: restackHold, tell: { key: restackHold, text: `${restackHold}.` } };
  let hold = baseHold(pull, hostOf(change.repo).name);
  if (hold) return { hold };
  let tell: { key: string; text: string } | undefined;
  // Asked first, for its words; the label comes before a person's merge, which never goes around it.
  const person = await personMerges(deps, service, team, write, change);
  if (isHeld(pull)) hold = HELD;
  else if (person) hold = peopleNote(change.repo);
  else {
    const waiting = await waitingOn(deps, service, team, candidate);
    if (waiting) {
      hold = waiting.note;
      // The hub's words to the lead (next.ts `afterPass`): the hold, and what to do about it.
      const why = waiting.note.startsWith("held: ") ? waiting.note.slice(6) : waiting.note;
      const text = `held, ${why}. It merges only after that PR does: get it fixed and back on the train, or close this one.`;
      if (waiting.failed) tell = { key: waiting.note, text };
    } else hold = await ruled(deps, service, team, write, change, rules);
  }
  return { hold, tell };
}

/** A ready Change's hold, in its note (the hub's): written when it changed, and each failure of an upstream told to the lead once. */
async function holdNote(at: At, change: Change, note: string, tell?: { key: string; text: string }): Promise<void> {
  const now = await still(at.tx, change, "ready");
  if (!now) return;
  if (now.lastError !== note) await update(at.tx, at.service.clock, change.changeId, ["ready"], (c) => ({ ...c, lastError: note }));
  if (!tell) return;
  const first = await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${UPSTREAM_WAIT}, ${change.repo}, ${tell.key}, ${at.service.clock.now()}, 'told')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms where train_waits.head <> excluded.head returning head`;
  if (first.length === 1) await wake(at.tx, at.service.clock, now.projectRef, prNote(now.changeId, now.prUrl, tell.text), now);
}

/** Red CI on a ready Change's own head reaches its author, once per head (the hub's `tellOwnRed`): `what` comes of it. */
async function tellOwnRed(at: At, change: Change, red: CheckRun[], what: string, out: ToAuthor[]): Promise<void> {
  const now = await still(at.tx, change, "ready");
  if (!now) return;
  const first = await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${records.PERSON_RED_WAIT}, ${change.repo}, ${now.headSha}, ${at.service.clock.now()}, 'told')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms where train_waits.head <> excluded.head returning head`;
  if (first.length === 0) return;
  // Red now: no longer theirs to merge.
  if (heldFor(now) === "person") await sayHeld(at.tx, at.service.clock, now, "person");
  const url = red.find((r) => r.html_url)?.html_url;
  const back = await sendBack(at.tx, now, `${what}: its own head's ${named(red.map((r) => r.name))} failed on ${SHORT(now.headSha)}${url ? ` (log: ${url})` : ""}`);
  if (back) out.push(back);
}

/**
 * A ready Change that waits on a person, for the reason in `note` (`peopleNote`, `HELD` or `approvalNote`; the hub's `waits`):
 * its author hears of red CI on its own head, once per head, and once per patch that it is reviewed and green: the
 * person in the chat where it is theirs to merge (./person_chat.ts), and the lead. A PR no CI runs on is ready on its
 * review alone. One a person merges is first brought up to date with its base (`keepCurrent`); one held by its label is
 * left at its head, as each update runs all its checks: the train updates it, and tests it, once the label is off.
 */
async function waits(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, pull: Pull, note: string, rules: BaseRules & { unread?: true }, out: ToAuthor[]): Promise<void> {
  const { clock } = service;
  if (change.patchId === undefined) return;
  const own = (await observeCi(deps, service, team, write, change, pull.base.ref, await skipsOf(deps, service, team, change.repo, pull.base.ref))).read;
  if (own.kind === "red") {
    const red = own.runs;
    await write((at) => tellOwnRed(at, change, red, "it waits for a person, and no one merges it red", out));
    return;
  }
  if (own.kind !== "green" && own.kind !== "none") return;
  const as = note === peopleNote(change.repo) ? READY_TO_MERGE : note === HELD ? "hold" : "approval";
  const unchecked = own.kind === "none";
  // Told at this patch, it was found to run no CI then: not read from GitHub again at every step.
  const toldAs = unchecked ? await write(async ({ tx }) => (await tx<{ state: string }[]>`select state from train_waits where change_id = ${change.changeId} and kind = ${WAIT_PERSON} and head = ${change.patchId!}`)[0]?.state) : undefined;
  if (unchecked && toldAs !== as && !(await withoutCi(deps.github, service, team, change.repo, pull, earlierHeads(change)))) return;
  if (as === READY_TO_MERGE && (await keepCurrent(deps, service, team, write, change, pull, rules))) return;
  await write(async (at) => {
    const now = await still(at.tx, change, "ready");
    if (now?.patchId === undefined) return;
    // Its checks are red no longer, as after a re-run on the same head: it can be merged again, and red again is told again.
    const wasRed = (await at.tx`delete from train_waits where change_id = ${change.changeId} and kind = ${records.PERSON_RED_WAIT} returning head`).length > 0;
    const [was] = await at.tx<{ head: string; state: string }[]>`select head, state from train_waits where change_id = ${change.changeId} and kind = ${WAIT_PERSON}`;
    // Told already: that it is theirs to merge says it all, unless they pressed Merge and its base wants an approval too.
    if (was?.head === now.patchId && (was.state === as || (was.state === READY_TO_MERGE && !askedToMerge(now)))) {
      if (wasRed && as === READY_TO_MERGE) await sayHeld(at.tx, clock, now, "person");
      return;
    }
    await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${WAIT_PERSON}, ${change.repo}, ${now.patchId}, ${clock.now()}, ${as})
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
    const reviewedAt = unchecked ? `reviewed at ${SHORT(now.headSha)} (no checks run on it: never say its tests or checks passed)` : `reviewed and green at ${SHORT(now.headSha)}`;
    let text: string;
    if (as === READY_TO_MERGE) {
      // From now it can be merged in the app: a PR page already open reads it again on this.
      await sayHeld(at.tx, clock, now, "person");
      await sayReady(at.tx, service, now, pull.title ?? "", !unchecked);
      text = `${reviewedAt}, and the human's to merge. fleetd told them in the chat, with a button that merges it there: don't repeat it. Take back anything you said that no longer holds ("not yet", "hold off") in one line, else say nothing`;
    } else if (as === "hold") text = `${reviewedAt}, and held by its \`hold\` label. If a person merges it, tell them it is ready, this once`;
    else text = `${reviewedAt}, and waiting for a person's approval on ${hostOf(change.repo).name}, which its base requires: tell them, this once. The train merges it by itself once it is approved`;
    await wake(at.tx, clock, now.projectRef, prNote(now.changeId, now.prUrl, text), now);
  });
}

/**
 * Brings a PR a person merges up to date with its base, at most every `HELD_UPDATE_MS` (the hub's `keepCurrent`): true
 * when it pushed. Never at the cost of an approval: where the base drops approvals on new commits, an approved PR is
 * left as it is, and any other gets the base merged into it, which rewrites none of its commits. Not while the rules
 * can't be read. When it last tried is a row, so a step on any instance keeps to the hour.
 */
async function keepCurrent(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, pull: Pull, rules: BaseRules & { unread?: true }): Promise<boolean> {
  const { clock } = service;
  const base = pull.base.ref;
  const due = await write(async ({ tx }) => {
    const [last] = await tx<{ since_ms: string }[]>`select since_ms from train_waits where change_id = ${change.changeId} and kind = ${HELD_UPDATE_WAIT}`;
    return last === undefined || clock.now() - Number(last.since_ms) >= HELD_UPDATE_MS;
  });
  if (!due || rules.unread) return false;
  let fragile: boolean;
  try {
    const baseSha = await deps.github.branchSha(service, team, change.repo, base);
    const range = await deps.github.range(service, team, change.repo, baseSha, change.headSha);
    if (!range || range.base === baseSha) return false;
    fragile = rules.approval && rules.dismissStale;
    // Git only rebases, which a base that drops approvals on a push would answer by dropping one.
    if (fragile && (rebasesWithGit(change.repo) || !holdsForApproval(change.repo, await decisionOf(deps, service, team, change)))) return false;
  } catch (error) {
    warnHourly(service, `${change.changeId} not brought up to date`, `train: ${change.changeId}, which a person merges, not brought up to date with ${base}: ${(error as Error).message}`);
    return false;
  }
  await write(({ tx }) => tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${HELD_UPDATE_WAIT}, ${change.repo}, ${change.headSha}, ${clock.now()}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`);
  try {
    const update = supported(await deps.github.rebase(service, team, change.repo, pull, fragile), "bring a branch up to date");
    if (update.kind === "unknown" && update.why !== undefined) throw new Error(update.why);
    if (update.kind !== "rebased") return false;
    // Its new head comes back to the step as a push, and is admitted and reviewed again as any push is.
    console.info(`train: ${change.changeId}, which a person merges, brought up to date with ${base}`);
    return true;
  } catch (error) {
    if (error instanceof AlreadyOnBase) {
      await checkEmpty(write, clock, change);
      return true;
    }
    warnHourly(service, `${change.changeId} not brought up to date`, `train: ${change.changeId}, which a person merges, not brought up to date with ${base}: ${(error as Error).message}`);
    return false;
  }
}

/** The holds a step writes on a ready Change, which go once it moves on. */
const ownHold = (note: string | undefined, repo: string) =>
  note === approvalNote(repo) || note === HELD || note === peopleNote(repo) || (note?.startsWith(RULES_HELD) ?? false) || (note?.startsWith(LINE_STOPPED) ?? false) || (note?.startsWith(REBASING) ?? false) || (note?.startsWith(WAITING_ON) ?? false) || (note?.startsWith(BASE_HELD) ?? false) || (note?.startsWith(LEFT_OUT) ?? false) || (note?.startsWith(FULL) ?? false) || (note?.startsWith(UPDATING) ?? false);

/** A ready Change that may go now, with its PR and its base's rules as this step read them. */
type Goer = Member & { rules: BaseRules & { unread?: true } };

/**
 * Moves the Change on from the state it was read in (`ready`, or `reviewing` for a re-review riding along), if it is
 * still there: its own hold's note goes, as it waits for nothing any more (the hub clears its own), and `then` runs in
 * the same write, the Change's gate lock taken first (`gateFirst`).
 */
const mover =
  (write: Write, clock: Clock, change: Change) =>
  async (next: (c: Change) => Change, then?: (at: At, c: Change) => Promise<void>): Promise<boolean> =>
    await write(async (at) => {
      await gateFirst(at.tx, change);
      if (!(await still(at.tx, change, change.state))) return false;
      const moved = (c: Change) => {
        const n = next(c);
        if (!ownHold(n.lastError, change.repo)) return n;
        const { lastError: _, ...rest } = n;
        return rest;
      };
      const done = await update(at.tx, clock, change.changeId, [change.state], moved);
      if (done && then) await then(at, done);
      return done !== undefined;
    });

/**
 * The repo's Changes that may go (the hub's `candidates`: ready ones, and ones in review whose re-review rides along,
 * awaited after CI), then a batch of two or more of them green on their own heads into one base, or the first alone (the
 * hub's `next`). A PR the step finds merged, closed or pushed to
 * moves on first; a held one says why.
 */
async function take(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, candidates: Candidate[], out: ToAuthor[]): Promise<Did> {
  const ordered = candidates.length > 1 ? await write(({ tx }) => fixesFirst(tx, deps.host, repo, candidates)) : candidates;
  const gathered = await gather(deps, service, team, write, ordered, out);
  if (gathered === "moved") return "moved";
  const { goers, held } = gathered;
  const head = goers[0];
  if (!head) {
    await relabel(deps, service, team, write, repo, [], []);
    return held ? "held" : "idle";
  }
  return await choose(deps, service, team, write, goers, out);
}

/**
 * The ready Changes that may go now, in line order, with their PRs (the hub's `candidates`): "moved" when one of them
 * the step found merged, closed or pushed to moved on. A held one says why.
 */
async function gather(deps: TrainDeps, service: Service, team: string, write: Write, candidates: Candidate[], out: ToAuthor[]): Promise<{ goers: Goer[]; held: boolean } | "moved"> {
  const { clock } = service;
  let held = false;
  const goers: Goer[] = [];
  for (const candidate of candidates) {
    const change = candidate.change;
    const pull = await pullNow(deps.github, service, team, change.repo, change.prNumber);
    const moveTo = mover(write, clock, change);
    // What happened to the PR itself comes first, held or not.
    if (pull.merged) {
      if (await foundMerged(deps, service, team, write, change, pull)) return "moved";
      held = true;
      continue;
    }
    if (pull.state !== "open") {
      await moveTo((c) => ({ ...c, state: "abandoned", lastError: `its PR was ${pull.state}` }), (at, c) => wake(at.tx, clock, c.projectRef, prLeft(c.changeId, c.prUrl, `its PR was ${pull.state}`), c));
      return "moved";
    }
    // Turned back into a draft since it was enqueued, reviewed or not: read right before it goes into a batch or alone,
    // it goes back to wait as a draft, and the others go on without it.
    if (pull.draft) {
      await write((at) => backToDraft(at.tx, clock, change, pull.head.sha, ["ready", "reviewing"]));
      continue;
    }
    // A re-review whose head moved is the review pass's to send back to admit (./reviews.ts).
    if (change.state === "reviewing" && pull.head.sha.toLowerCase() !== change.headSha) continue;
    // A push since its review: the new head is admitted and reviewed again.
    if (pull.head.sha.toLowerCase() !== change.headSha) {
      await moveTo((c) => ({ ...c, state: "queued", headSha: pull.head.sha.toLowerCase() }), async (at, c) => void (await addJob(at.tx, ADMIT_JOB, { changeId: c.changeId })));
      return "moved";
    }
    // Based on a branch that landed (a stacked PR whose PR under it merged): pointed at where that branch went, and
    // admitted and reviewed again there, as a push is (./restack.ts). One it can't point there is held below.
    const restacked = await restack(deps, service, team, change, pull);
    if (restacked.kind === "moved" || (!baseHold(pull) && candidate.patchBase !== pull.base.ref)) {
      const why = restacked.kind === "moved" ? `${restacked.why}, so the train pointed it at ${restacked.onto}` : `checking the patch against ${pull.base.ref}`;
      const moved = await moveTo(
        (c) => ({ ...c, state: "queued", lastError: records.errorText(why) }),
        async (at, c) => {
          await forgetPatches(at.tx, c.changeId);
          await addJob(at.tx, ADMIT_JOB, { changeId: c.changeId });
        },
      );
      if (moved && change.taskId !== undefined && restacked.kind === "moved") out.push({ change, text: movedText(change, restacked) });
      return "moved";
    }
    // Ready with no clean review of its patch (CI that finished late, say): it is reviewed first (the hub's).
    const cleared = change.state !== "ready" || (reviewed(change) && (!change.urgent || await write(({ tx }) => gateReady(tx, change))));
    if (!cleared) {
      await moveTo((c) => ({ ...c, state: "reviewing" }), (at, c) => schedulePass(at.tx, c, clock.now(), 0));
      return "moved";
    }
    const restriction = await landingHold(service, team, change);
    if (restriction) {
      held = true;
      await write((at) => holdNote(at, change, restriction));
      continue;
    }
    // Its holds, in the hub's order: the `hold` label, a person merging it (its bot's Who merges and risk rules), a PR
    // of `after` that hasn't merged (a failed one the lead hears of), and a person's approval its base requires that
    // GitHub says it hasn't got. The train never approves, and never goes around a rule.
    const rules = await rulesOf(deps, service, team, change.repo, pull.base.ref);
    const { hold, tell } = await holds(deps, service, team, write, candidate, pull, rules, restacked.kind === "held" ? restacked.note : undefined);
    if (hold !== undefined) {
      held = true;
      const note = hold;
      await write((at) => holdNote(at, change, note, tell));
      if (note.startsWith(RULES_HELD)) await write((at) => ruleWaits(at, change, note));
      if (note === peopleNote(change.repo) || note === HELD || note === approvalNote(change.repo)) await waits(deps, service, team, write, change, pull, note, rules, out);
      continue;
    }
    // Regenerated first (./regen.ts), or still being regenerated: it keeps its place, and its new head comes as a push.
    const migration = await earlyMigration(deps, service, team, change, pull);
    if (migration) {
      if (typeof migration === "string") await write((at) => needsRebase(at, change, migration, out));
      held = true;
      continue;
    }
    goers.push({ change, pull, rules });
  }
  return { goers, held };
}

/** Of `goers`, a batch of two or more green on their own heads into one base, or the first alone (the hub's `next`). */
async function choose(deps: TrainDeps, service: Service, team: string, write: Write, goers: Goer[], out: ToAuthor[]): Promise<Did> {
  const head = goers[0]!;
  // A person's priority takes the first eligible PR alone, ahead of a new batch or a failed batch's retries.
  const alone = await write(({ tx }) => alones(tx, goers));
  const first = head.change.urgent ? undefined : goers.find((g) => alone.has(g.change.changeId));
  if (first) {
    await relabel(deps, service, team, write, first.change.repo, [[first.change.prNumber, hasLabel(first.pull)]], []);
    return await takeAlone(deps, service, team, write, first, out);
  }
  const base = head.pull.base.ref;
  const members: Goer[] = [];
  const left = new Map<string, string>();
  // No batch where the head fixes the red base, where each PR needs a person's approval, or where the repo allows no
  // squash: each merges as itself.
  const oneByOne = noBatches(head.change.repo);
  const single = head.change.urgent
    ? "it has priority"
    : oneByOne !== undefined
    ? oneByOne
    : (await write(({ tx }) => fixesRed(tx, deps.host, head.change)))
      ? RED_FIX_ALONE
      : head.rules.approval
        ? `PRs into ${base} merge one at a time, as it requires a person's approval of each`
        : head.rules.method !== "squash"
          ? `PRs into ${base} merge one at a time, as the repo allows no squash merge`
          : isOwn(head.change.prNumber)
            ? OWN_ALONE
            : undefined;
  if (single !== undefined) {
    for (const g of goers.slice(1)) left.set(g.change.changeId, `${head.change.changeId} goes first: ${single}`);
  } else if (goers.length >= 2) {
    for (const g of goers) {
      let why: string | undefined;
      if (members.length === BATCH_MAX) why = `the batch is full (${BATCH_MAX} PRs)`;
      else if (g.pull.base.ref !== base) why = `it merges into ${g.pull.base.ref}, and this batch into ${base}`;
      else if (isOwn(g.change.prNumber)) why = OWN_ALONE;
      else {
        const own = await ownCi(deps, service, team, write, g.change, base);
        why = own.why;
        // Red on its own head: its author hears of it, once per head.
        if (own.red.length > 0) await write((at) => tellOwnRed(at, g.change, own.red, "the merge train leaves it out of every batch", out));
      }
      if (why === undefined) members.push(g);
      else left.set(g.change.changeId, why);
    }
  }
  // Its branch is named by the train's checkout's policy file: while that can't be read, the head goes alone, which
  // needs no branch of the train's.
  const names = members.length >= 2 ? await scratch(deps, service, team, write, head.change.repo) : undefined;
  if (members.length >= 2 && !names) {
    for (const m of members) left.set(m.change.changeId, "the batch's branch name could not be read");
    members.length = 0;
  }
  if (members.length < 2) {
    // Alone: the head goes, and every other PR waits for it.
    const own = left.get(head.change.changeId);
    const why = own !== undefined ? `${head.change.changeId} goes alone first, as ${own}` : `${head.change.changeId} goes alone first: no other ready PR could join it`;
    for (const m of members) if (m !== head) left.set(m.change.changeId, why);
  }
  const taken = members.length >= 2 ? members : [head];
  await write(async (at) => {
    for (const g of goers) await leftOut(at, g.change, taken.includes(g) ? undefined : left.get(g.change.changeId));
  });
  // `fleetd:next` on the PR it takes alone, before GitHub rebases it, so that push's CI run already sees the label, and
  // off every other; none on a PR its own CI already tested on the base as it is now (the hub's `next`).
  const tested = members.length < 2 && (await testedAlone(deps, service, team, write, head, await labelGate(deps, service, team, head.change.repo, base)));
  const wanted: [number, boolean][] = members.length >= 2 || tested ? [] : [[head.change.prNumber, hasLabel(head.pull)]];
  const kept = members.map((m) => m.change.prNumber);
  if (tested) kept.push(head.change.prNumber);
  await relabel(deps, service, team, write, head.change.repo, wanted, kept);
  return members.length >= 2 && names ? await takeBatch(deps, service, team, write, base, names, members, out) : await takeAlone(deps, service, team, write, head, out);
}

/** Which of `goers` a failed batch handed back to go alone, at the heads they had then. */
async function alones(tx: Tx, goers: Goer[]): Promise<Set<string>> {
  const rows = await tx<{ change_id: string; head: string }[]>`
    select change_id, head from train_waits where kind = ${ALONE_WAIT} and change_id in (select jsonb_array_elements_text(${JSON.stringify(goers.map((g) => g.change.changeId))}::text::jsonb))`;
  return new Set(rows.filter((r) => goers.some((g) => g.change.changeId === r.change_id && g.change.headSha === r.head)).map((r) => r.change_id));
}

/** Why the step left a ready Change out of the batch (`LEFT_OUT`), written when it changed; undefined clears it. */
async function leftOut(at: At, change: Change, why: string | undefined): Promise<void> {
  const now = await still(at.tx, change, "ready");
  if (!now) return;
  const shown = now.lastError;
  const note = why !== undefined ? records.errorText(`${LEFT_OUT}${why}`) : undefined;
  if (note === shown || (note === undefined && !(shown?.startsWith(LEFT_OUT) ?? false))) return;
  await update(at.tx, at.service.clock, change.changeId, ["ready"], (c) => {
    const { lastError: _, ...rest } = c;
    return note === undefined ? rest : { ...rest, lastError: note };
  });
}

/**
 * When this head took in its base before review, if it can use the checks that ran alongside. A strict base,
 * conflict or label-gated check still needs the ordinary update before CI.
 */
async function admittedSince(deps: TrainDeps, service: Service, team: string, write: Write, { change, pull }: Goer): Promise<number | undefined> {
  if (pull.mergeable_state === "behind" || conflicts(pull)) return undefined;
  const since = await write(({ tx }) => baseIn(tx, change, service.clock.now()));
  if (since === undefined) return undefined;
  return (await labelFirst(deps, service, team, change, pull.base.ref)) ? undefined : since;
}

/** The base caught up during review. Confirm the empty change and tell its author through admission. */
async function checkEmpty(write: Write, clock: Clock, change: Change): Promise<void> {
  await mover(write, clock, change)(
    (c) => ({ ...c, state: "queued" }),
    async ({ tx }) => {
      await forgetPatches(tx, change.changeId);
      await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${BASE_IN}`;
      await addJob(tx, ADMIT_JOB, { changeId: change.changeId });
    },
  );
}

/** The Change goes alone: its branch brought up to date with its base, unless it goes `asItIs`, it is the head in CI. */
async function takeAlone(deps: TrainDeps, service: Service, team: string, write: Write, goer: Goer, out: ToAuthor[], asItIs?: number): Promise<Did> {
  const { clock } = service;
  const { change, pull, rules } = goer;
  const moveTo = mover(write, clock, change);
  // Where a push drops the approval GitHub's rules ask for, the base is merged into it: a rebase would drop it.
  let rebased: BranchUpdate;
  let why = `${hostOf(change.repo).name} hasn't said whether it merges into its base`;
  try {
    rebased = asItIs !== undefined
      ? { kind: pull.mergeable_state === "unknown" ? "unknown" : "current" }
      : supported(await deps.github.rebase(service, team, change.repo, pull, rules.approval && rules.dismissStale), "bring a branch up to date");
  } catch (error) {
    if (error instanceof AlreadyOnBase) {
      await checkEmpty(write, clock, change);
      return "moved";
    }
    if (error instanceof LeaseLost || error instanceof GithubUnavailable) throw error;
    // GitHub refused the update: asked again next step, as an answer it didn't give, up to the limit.
    rebased = { kind: "unknown" };
    why = (error as Error).message.replace(/^GitHub refused(?: \(\d+\))?: /, "");
  }
  if (rebased.kind === "unknown") return await updateUnknown(service, write, change, pull, rebased.why ?? why, out);
  await write(({ tx }) => tx`delete from train_waits where change_id = ${change.changeId} and kind = ${UPDATE_WAIT}`);
  // Regenerated on its checkout's machine where its repo says how, keeping its place meanwhile, and the line goes on
  // at once (the hub releases it): the next take passes over it while it regenerates. Else sent back.
  if (rebased.kind === "conflict" && (await conflicted(deps, service, team, change, pull, `conflicts with ${pull.base.ref}`)) === "regenerating") return "moved";
  if (rebased.kind === "conflict") {
    await moveTo(
      (c) => ({ ...c, state: "needs_rebase", lastError: "it conflicts with its base" }),
      async (at, c) => {
        await emit(at, c, "change.needs_rebase", `${c.changeId} needs a rebase: ${c.repo}#${c.prNumber}`, { changeId: c.changeId, workstreamId: c.workstreamId });
        const back = await sendBack(at.tx, c, "the merge train could not rebase it: it conflicts with its base");
        if (back) out.push(back);
      },
    );
    return "moved";
  }
  if (rebased.kind === "rebased") {
    let patchId: string;
    try {
      patchId = await readPatch(service, team, deps, change, rebased.sha, pull.base.ref);
    } catch (error) {
      if (!(error instanceof AlreadyOnBase)) throw error;
      await checkEmpty(write, clock, change);
      return "moved";
    }
    // Reviews are bound to the patch id: a rebase that changed it is reviewed again, alongside its CI (the hub's).
    const changed = patchId !== change.patchId;
    const went = await moveTo(
      (c) => ({ ...c, state: "ci", headSha: rebased.sha, ...(changed ? { patchId, lastError: patchMoved(pull.base.ref) } : {}) }),
      async (at, c) => {
        await putPatch(at.tx, c.changeId, rebased.sha, patchId, pull.base.ref);
        await ciFrom(at.tx, c, clock.now());
        await reviewInCi(at, c);
      },
    );
    return went ? "wait" : "moved";
  }
  const went = await moveTo((c) => ({ ...c, state: "ci" }), async (at, c) => {
    await ciFrom(at.tx, c, clock.now(), asItIs);
    await reviewInCi(at, c);
  });
  return went ? "wait" : "moved";
}

/**
 * A ready Change whose branch update GitHub gave no answer for, or refused (`why`): it waits, saying so, and is asked
 * again each step; once `UPDATE_UNKNOWN_MS` passed at the same head it goes back to its author to bring it up to date
 * themselves, never left ready with nothing moving.
 */
async function updateUnknown(service: Service, write: Write, change: Change, pull: Pull, why: string, out: ToAuthor[]): Promise<Did> {
  const { clock } = service;
  const now = clock.now();
  const base = pull.base.ref;
  const since = await write(async (at) => {
    const [row] = await at.tx<{ head: string; since_ms: string }[]>`select head, since_ms from train_waits where change_id = ${change.changeId} and kind = ${UPDATE_WAIT}`;
    if (row && row.head === change.headSha) return Number(row.since_ms);
    await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${UPDATE_WAIT}, ${change.repo}, ${change.headSha}, ${now}, 'waiting')
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`;
    const shown = (await still(at.tx, change, "ready"))?.lastError;
    if (shown === undefined || ownHold(shown, change.repo)) {
      const note = records.errorText(`${rebasesWithGit(change.repo) ? REBASING : UPDATING}${why}`);
      if (note !== shown) await update(at.tx, clock, change.changeId, ["ready"], (c) => ({ ...c, lastError: note }));
    }
    return now;
  });
  if (now - since < UPDATE_UNKNOWN_MS) {
    warnHourly(service, `${change.changeId} not brought up to date`, `train: ${change.changeId} not brought up to date with ${base}, asked again: ${why}`);
    return "wait";
  }
  const problem = `the merge train could not bring it up to date with ${base} for ${Math.round((now - since) / 60_000)} minutes (${why}); rebase it onto ${base}, or merge ${base} into it, and push`;
  await mover(write, clock, change)(
    (c) => ({ ...c, state: "needs_rebase", lastError: records.errorText(rebasesWithGit(change.repo) ? `is behind its base, and git couldn't rebase it for ${Math.round((now - since) / 60_000)} min: ${why}` : `GitHub didn't bring it up to date with ${base}: ${why}`) }),
    async (at, c) => {
      await at.tx`delete from train_waits where change_id = ${c.changeId} and kind = ${UPDATE_WAIT}`;
      await emit(at, c, "change.needs_rebase", `${c.changeId} needs a rebase: ${c.repo}#${c.prNumber}`, { changeId: c.changeId, workstreamId: c.workstreamId });
      const back = await sendBack(at.tx, c, problem);
      if (back) out.push(back);
    },
  );
  return "moved";
}

/**
 * "Merge, then verify"'s step (the hub's lanes.ts `laneNext`, and its places): each Change in CI or merging is looked
 * at as a head alone, none waiting on another, then ready ones go alone into the free places, reverts first, up to the
 * repo's `ciAtOnce`; the others wait, saying why. One that GitHub can't answer for leaves the others to go on. A red
 * base's fix goes next, and past the limit while no other fix is in CI (./red_fix.ts).
 */
async function lanes(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, inFlight: Change[], candidates: Candidate[], out: ToAuthor[]): Promise<Did> {
  const did: Did[] = [];
  for (const change of inFlight) {
    try {
      if (change.state === "ci") {
        const since = await write(({ tx }) => ciSinceOf(tx, change, service.clock.now()));
        did.push(await inCi(deps, service, team, write, change, since, { follower: undefined, candidates: [] }, out));
      } else if (change.state === "merging") did.push(await merging(deps, service, team, write, change, out));
    } catch (error) {
      if (error instanceof LeaseLost || error instanceof GithubUnavailable) throw error;
      console.warn(`train: ${change.changeId} in its place in the line not looked at: ${(error as Error).message}`);
      did.push("wait");
    }
  }
  if (did.includes("moved")) return "moved";
  const gathered = await gather(deps, service, team, write, await write(({ tx }) => lineOrder(tx, deps.host, repo, candidates)), out);
  if (gathered === "moved") return "moved";
  const { goers, held } = gathered;
  const kept = inFlight.map((c) => c.prNumber);
  if (goers.length === 0) {
    await relabel(deps, service, team, write, repo, [], kept);
    return inFlight.length > 0 ? "wait" : held ? "held" : "idle";
  }
  const cap = ciAtOnce(await settingsOf(deps.github, service, team, repo, goers[0]!.pull.base.ref));
  // A change with no PR needs the exact base it checked, even on a train set to merge then verify.
  // Drain earlier places before it starts and leave later places free until it lands.
  const firstOwn = goers.findIndex((g) => isOwn(g.change.prNumber));
  const alone = kept.some(isOwn) || firstOwn === 0;
  const free = alone ? (inFlight.length ? 0 : 1) : Math.min(Math.max(0, cap - inFlight.length), firstOwn < 0 ? goers.length : firstOwn);
  let taken = goers.slice(0, free);
  if (taken.length === 0 && !alone) {
    // A red base's fix goes past the limit, while no other fix is in CI.
    const [fix, fixing] = await write(async ({ tx }) => {
      for (const c of inFlight) if (await fixesRed(tx, deps.host, c)) return [undefined, true] as const;
      for (const g of goers) if (!isOwn(g.change.prNumber) && await fixesRed(tx, deps.host, g.change)) return [g, false] as const;
      return [undefined, false] as const;
    });
    if (fix && !fixing) taken = [fix];
  }
  await write(async (at) => {
    for (const g of goers) if (!taken.includes(g)) await laneNote(at, g.change, alone ? FULL + OWN_ALONE : lanesFull(cap));
  });
  // `fleetd:next` on each PR in a place, before GitHub rebases one it takes, so that push's CI run sees the label.
  await relabel(deps, service, team, write, repo, taken.map((g): [number, boolean] => [g.change.prNumber, hasLabel(g.pull)]), kept);
  for (const g of taken) did.push(await takeAlone(deps, service, team, write, g, out, await admittedSince(deps, service, team, write, g)));
  return did.includes("moved") ? "moved" : "wait";
}

/** Shows `why` the ready Change waits for a place, replacing only the line's own note (the hub's lanes.ts `waits`). */
async function laneNote(at: At, change: Change, why: string): Promise<void> {
  const now = await still(at.tx, change, "ready");
  if (!now) return;
  const shown = now.lastError;
  if (shown === why || (shown !== undefined && !shown.startsWith(FULL))) return;
  await update(at.tx, at.service.clock, change.changeId, ["ready"], (c) => ({ ...c, lastError: why }));
}

/**
 * The `train_waits` kinds of the `fleetd:next` label (the hub's `NextLabels`): each PR that carries it
 * (`label:<repo>#<n>`; `head` when the train put it on, empty when found on it), and each repo whose label exists and
 * whose labelled PRs were read (`labels:<repo>`).
 */
const LABEL_WAIT = "next_label";
const LABELS_WAIT = "next_labels";
/** The `train_waits` kind of a head whose skipped label checks the lead heard of, once per head. */
const LABEL_TOLD_WAIT = "label_told";
/** The `train_waits` kind of a head whose checks wait for a runner: since when. */
const RUNNERS_WAIT = "runners";
const labelKey = (repo: string, n: number) => `label:${repo}#${n}`;
export const isHeld = (pull: Pull) => pull.labels?.some((l) => l.name.toLowerCase() === HOLD_LABEL) ?? false;
const hasLabel = (pull: Pull) => pull.labels?.some((l) => l.name === NEXT_LABEL) ?? false;

/** Each repo's and base's workflows this instance read, with when (the hub's `NextLabels.gated`). */
const workflowsRead = perInstance(() => new Map<string, [number, Workflows]>());
/** When this instance last tried to put the label on a PR in CI whose labelling failed. */
const labelTries = perInstance(() => new Map<string, number>());

/** What the repo's workflows on `base` say, read once per `USES_TTL_MS`; a failed read keeps the last answer. */
async function workflowsOf(deps: TrainDeps, service: Service, team: string, repo: string, base: string): Promise<Workflows | undefined> {
  const key = `${team}\u0000${repo}\u0000${base}`;
  const now = service.clock.now();
  const known = workflowsRead(service).get(key);
  // A read stamped later than now (a clock set back) is read again.
  if (known && now >= known[0] && now - known[0] < USES_TTL_MS) return known[1];
  try {
    const files = await deps.github.workflowFiles(service, team, repo, base);
    const w: Workflows = { label: labelGated(files), batch: batchSkipped(files), jobs: jobChecks(files), files: jobFiles(files) };
    workflowsRead(service).set(key, [now, w]);
    return w;
  } catch (error) {
    if (error instanceof GithubUnavailable && !known) throw error;
    warnHourly(service, `workflows of ${repo}`, `train: workflows of ${repo} not read: ${(error as Error).message}`);
    return known?.[1];
  }
}

/** The checks the label runs in the repo's CI on `base`; unknown while those can't be read. */
async function labelGate(deps: TrainDeps, service: Service, team: string, repo: string, base: string): Promise<Gate> {
  const w = await workflowsOf(deps, service, team, repo, base);
  return w ? { kind: "checks", names: w.label } : { kind: "unknown" };
}

/**
 * While the repo's base is red, which of its Changes on their way fix it (./red_fix.ts `readFixes`), from the base's
 * workflows and each PR's files as this instance last read them. A read that fails holds up no step.
 */
async function redFixesPass(deps: TrainDeps, service: Service, team: string, write: Write, repo: string): Promise<void> {
  try {
    await readFixes((work) => write(({ tx }) => work(tx)), repo, {
      workflows: async () => {
        const base = (await write(({ tx }) => baseOf(tx, repo))) ?? "main";
        return await workflowsOf(deps, service, team, repo, base);
      },
      files: (change) => filesOf(deps, service, team, change),
    }, service.clock.now());
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    warnHourly(service, `red fixes of ${repo}`, `train: a red main's fix on ${repo} not read: ${(error as Error).message}`);
  }
}

/** The checks the repo's workflows skip on the train's batch PR, which a PR's own head must pass (the hub's `batch`). */
async function skipsOf(deps: TrainDeps, service: Service, team: string, repo: string, base: string): Promise<BatchSkip[]> {
  return (await workflowsOf(deps, service, team, repo, base))?.batch ?? [];
}

/**
 * Why a ready Change's own head keeps it out of a batch into `base` (the hub's `ownCiRed`), with the checks of it that
 * failed: its checks and every check the batch skips, which only its own head runs. A cancelled one of those runs again
 * once; a check left pending under a finished run gets that run re-run. Undefined `why`: it may join.
 */
async function ownCi(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, base: string): Promise<{ why?: string; red: CheckRun[] }> {
  const warn = (key: string, line: string) => warnHourly(service, key, line);
  const skips = await skipsOf(deps, service, team, change.repo, base);
  const state = await write(({ tx }) => reruns.load(tx, change.changeId, change.headSha));
  const before = JSON.stringify(state);
  const save = async () => {
    if (JSON.stringify(state) !== before) await write(({ tx }) => reruns.save(tx, change.changeId, change.headSha, state));
  };
  let ci: { read: Checks; own: CheckRun[]; unreported: string[] };
  try {
    const { runs } = await deps.github.checks(service, team, change.repo, change.headSha, base);
    const skipWhy = await reruns.rerunCancelledSkips(deps.github, service, team, change.repo, runs, skips, state, warn);
    if (skipWhy !== undefined) {
      await save();
      return { why: skipWhy, red: [] };
    }
    ci = await ciOf(deps, service, team, change, base, skips);
  } catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    return { why: `its checks could not be read: ${hostOf(change.repo).name}: ${(error as Error).message}`, red: [] };
  }
  const why = ownWhy(ci.read, ci.own, ci.unreported);
  if (why !== undefined && ci.read.kind !== "red") {
    const stale = await reruns.rerunStale(deps.github, service, team, change.repo, change.headSha, ci.own, state, warn);
    await save();
    if (stale) return { why: stale.why, red: [] };
  }
  return { why, red: ci.read.kind === "red" ? ci.read.runs : [] };
}

/** Creates the repo's label and reads the PRs that carry it, once per repo. */
async function labelsKnown(deps: TrainDeps, service: Service, team: string, write: Write, repo: string): Promise<boolean> {
  const known = await write(({ tx }) => tx`select 1 from train_waits where change_id = ${`labels:${repo}`} and kind = ${LABELS_WAIT}`);
  if (known.length > 0) return true;
  let found: number[];
  try {
    await deps.github.createLabel(service, team, repo, NEXT_LABEL, LABEL_COLOR, LABEL_ABOUT);
    found = await deps.github.labelledPulls(service, team, repo, NEXT_LABEL);
  } catch (error) {
    warnHourly(service, `label of ${repo}`, `train: the ${NEXT_LABEL} label could not be set on ${repo}: ${(error as Error).message}`);
    return false;
  }
  await write(async ({ tx }) => {
    for (const n of found) {
      await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${labelKey(repo, n)}, ${LABEL_WAIT}, ${repo}, '', ${service.clock.now()}, 'waiting') on conflict do nothing`;
    }
    await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${`labels:${repo}`}, ${LABELS_WAIT}, ${repo}, '', ${service.clock.now()}, 'waiting') on conflict do nothing`;
  });
  return true;
}

/** How the label is on PR `n`, which `has` it or not, as far as the train knows, putting nothing on. */
async function labelledOf(tx: Tx, repo: string, n: number, has: boolean): Promise<Labelled> {
  if (!has) return { kind: "failed" };
  const [row] = await tx<{ head: string }[]>`select head from train_waits where change_id = ${labelKey(repo, n)} and kind = ${LABEL_WAIT}`;
  return row && row.head !== "" ? { kind: "at", at: Number(row.head) } : { kind: "before" };
}

/** Puts the label on PR `n` unless it `has` it (the hub's `label`). */
async function label(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, n: number, has: boolean): Promise<Labelled> {
  if (!(await labelsKnown(deps, service, team, write, repo))) return { kind: "failed" };
  if (has) {
    return await write(async ({ tx }) => {
      await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${labelKey(repo, n)}, ${LABEL_WAIT}, ${repo}, '', ${service.clock.now()}, 'waiting') on conflict do nothing`;
      return await labelledOf(tx, repo, n, true);
    });
  }
  try {
    await deps.github.addLabel(service, team, repo, n, NEXT_LABEL);
  } catch (error) {
    warnHourly(service, `label of ${repo}`, `train: the ${NEXT_LABEL} label could not be set on ${repo}: ${(error as Error).message}`);
    return { kind: "failed" };
  }
  const at = service.clock.now();
  await write(({ tx }) => tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${labelKey(repo, n)}, ${LABEL_WAIT}, ${repo}, ${String(at)}, ${at}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`);
  return { kind: "at", at };
}

/** The label on each of `wanted` (number, has it), in line order, and off every other PR that carries it but `kept`. */
async function relabel(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, wanted: [number, boolean][], kept: number[]): Promise<void> {
  if (!(await labelsKnown(deps, service, team, write, repo))) return;
  for (const [n, has] of wanted) await label(deps, service, team, write, repo, n, has);
  const rows = await write(({ tx }) => tx<{ change_id: string }[]>`select change_id from train_waits where kind = ${LABEL_WAIT} and repo = ${repo}`);
  const stale = rows.map((r) => Number(r.change_id.slice(r.change_id.lastIndexOf("#") + 1))).filter((n) => !kept.includes(n) && !wanted.some(([w]) => w === n));
  for (const n of stale) {
    try {
      await deps.github.removeLabel(service, team, repo, n, NEXT_LABEL);
    } catch (error) {
      warnHourly(service, `label of ${repo}`, `train: the ${NEXT_LABEL} label could not be taken off ${repo}#${n}: ${(error as Error).message}`);
      continue;
    }
    await write(({ tx }) => tx`delete from train_waits where change_id = ${labelKey(repo, n)} and kind = ${LABEL_WAIT}`);
  }
}

/**
 * Whether the Change's own head may merge as it is, with no rebase and no label (the hub's `testedAlone`): its base's
 * head is already in it, its own CI passed there, with no skipped check the label runs.
 */
async function testedAlone(deps: TrainDeps, service: Service, team: string, write: Write, goer: Goer, gate: Gate): Promise<boolean> {
  const { change, pull } = goer;
  if (pull.head.sha.toLowerCase() !== change.headSha) return false;
  const labelled = await write(({ tx }) => labelledOf(tx, change.repo, change.prNumber, hasLabel(pull)));
  try {
    const baseSha = await deps.github.branchSha(service, team, change.repo, pull.base.ref);
    const range = await deps.github.range(service, team, change.repo, baseSha, change.headSha);
    if (!range || range.base !== baseSha) return false;
    const { read, own } = await observeCi(deps, service, team, write, change, pull.base.ref, await skipsOf(deps, service, team, change.repo, pull.base.ref));
    return read.kind === "green" && unprovenSkips(own, { label: labelled, gate }).length === 0;
  } catch {
    return false;
  }
}

/**
 * A green read of a PR merged alone still holds for a skipped check its label runs (the hub's `holdsForLabel`): the
 * label put on again where it failed, and the lead told once per head when no run replaced the skips in
 * `LABEL_HOLD_MS`. True while it holds.
 */
async function holdsForLabel(deps: TrainDeps, service: Service, team: string, write: Write, head: Change, pull: Pull, own: CheckRun[], sinceMs: number): Promise<boolean> {
  const gate = await labelGate(deps, service, team, head.repo, pull.base.ref);
  if (gate.kind === "checks" && gate.names.length === 0) return false;
  const now = service.clock.now();
  const lone: Lone = { label: await write(({ tx }) => labelledOf(tx, head.repo, head.prNumber, hasLabel(pull))), gate };
  const unproven = unprovenSkips(own, lone);
  // Workflows not read yet: the hold lasts `LABEL_HOLD_MS`, then the skips count.
  if (unproven.length === 0 || (gate.kind === "unknown" && now - loneSince(lone, sinceMs) >= LABEL_HOLD_MS)) return false;
  const tried = labelTries(service).get(`${team}\u0000${head.changeId}`);
  if (lone.label.kind === "failed" && (tried === undefined || now - tried >= LABEL_HOLD_MS)) {
    labelTries(service).set(`${team}\u0000${head.changeId}`, now);
    lone.label = await label(deps, service, team, write, head.repo, head.prNumber, false);
  }
  if (now - loneSince(lone, sinceMs) < LABEL_HOLD_MS) return true;
  const names = unproven.map((r) => r.name);
  const why = lone.label.kind === "failed" ? `the train could not put \`${NEXT_LABEL}\` on it` : "no run replaced them since the label went on";
  const text = `CI didn't start for the labelled PR: ${names.join(", ")} skipped, and ${why}. The train keeps waiting and won't merge it on a skipped check; check the repo's label workflow.`;
  await write(async (at) => {
    const first = await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${head.changeId}, ${LABEL_TOLD_WAIT}, ${head.repo}, ${head.headSha}, ${now}, 'told')
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms where train_waits.head <> excluded.head returning head`;
    if (first.length === 0) return;
    console.warn(`train: label run missing for ${head.changeId}: ${text}`);
    await wake(at.tx, service.clock, head.projectRef, prNote(head.changeId, head.prUrl, text), head);
  });
  return true;
}

/**
 * The note on a Change in CI whose checks have waited `RUNNER_WAIT_MS` for a runner (the hub's `runnerNote`):
 * `waiting for CI runners (N queued)`, gone once none waits.
 */
async function runnerNote(at: At, head: Change, own: CheckRun[]): Promise<void> {
  const { clock } = at.service;
  const q = queued(own);
  const shown = head.lastError;
  const ours = shown?.startsWith(WAITING_FOR_RUNNERS) ?? false;
  if (q === 0) {
    await at.tx`delete from train_waits where change_id = ${head.changeId} and kind = ${RUNNERS_WAIT}`;
    if (ours) {
      await update(at.tx, clock, head.changeId, ["ci"], (c) => {
        const { lastError: _, ...rest } = c;
        return rest;
      });
    }
    return;
  }
  await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${head.changeId}, ${RUNNERS_WAIT}, ${head.repo}, ${head.headSha}, ${clock.now()}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms where train_waits.head <> excluded.head`;
  const [row] = await at.tx<{ since_ms: string }[]>`select since_ms from train_waits where change_id = ${head.changeId} and kind = ${RUNNERS_WAIT}`;
  if (!row || clock.now() - Number(row.since_ms) < RUNNER_WAIT_MS) return;
  const note = `${WAITING_FOR_RUNNERS} (${q} queued)`;
  if (shown !== note) await update(at.tx, clock, head.changeId, ["ci"], (c) => ({ ...c, lastError: note }));
}

/** A batch the step found in flight: its PR, the head CI runs on, when it entered CI, and its members in line order. */
/** `left`: a Change its row names that is no longer in CI or merging, so the batch isn't what CI tests any more. */
type Batch = { pr: number; sha: string; key: string; sinceMs: number; members: Change[]; left: string[] };
/** `untested`: the batch landed a tree no CI ran on (`landedUntested`), read only right after the train's own merge. */
type Landed = { pr: number; mergedSha: string; observed?: Pull; untested?: boolean; ci?: Judged };

const batchKey = (pr: number, sha: string) => `${pr}@${sha}`;
/** The batch's scratch branch and the one built on it, under the train's checkout's branch prefix. */
type Branches = { lead: string; follower: string };
/**
 * `<prefix>train/batch` and `<prefix>1/train/batch` (the hub's `scratchBranch`, `followerName(1)`), the prefix the policy
 * file of the checkout whose project owns the repo's train sets; undefined while that file can't be read.
 */
async function scratch(deps: TrainDeps, service: Service, team: string, write: Write, repo: string): Promise<Branches | undefined> {
  // The repo's own checkout in the project that owns its train, else that project (the hub's `trainCheckout`).
  const checkout = await write(async ({ tx }) => {
    const owner = await records.train(tx, repo);
    if (!owner) return undefined;
    const own = (await repos.of(tx, owner.projectRef)).find((r) => r.repoKey?.toLowerCase() === repoKeyOf(repo.toLowerCase()));
    return own?.checkout ?? owner.projectRef;
  });
  if (!checkout) return undefined;
  let prefix: string;
  try {
    prefix = (await deps.host.branchPrefix(service, team, checkout)) ?? DEFAULT_BRANCH_PREFIX;
  } catch (error) {
    warnHourly(service, `policy of ${repo}'s train`, `train: policy of ${repo}'s train not read for the branch prefix: ${(error as Error).message}`);
    return undefined;
  }
  return { lead: `${prefix}${BATCH_BRANCH}`, follower: `${prefix}1/${BATCH_BRANCH}` };
}

/** The Change moved on from one of `from`, if it is still there at the head it was read at. */
async function shift(at: At, change: Change, from: Change["state"][], next: (c: Change) => Change): Promise<Change | undefined> {
  const now = await records.get(at.tx, change.changeId, true);
  if (!now || !from.includes(now.state) || now.headSha !== change.headSha) return undefined;
  return await update(at.tx, at.service.clock, change.changeId, from, next);
}

/** Keep the membership of a single change that leaves CI. The next step must see it
 * left and discard the whole batch, which still contains its code. */
export async function backInLine(at: At, c: Change, why: string) {
  // One whose re-review still runs goes back to review, its pass under way again (the hub's `release`).
  const back = await shift(at, c, ["rebasing", "ci", "merging"], (x) => ({ ...x, state: reviewed(x) ? "ready" : "reviewing", lastError: records.errorText(why) }));
  if (back?.state === "reviewing") await schedulePass(at.tx, back, at.service.clock.now(), 0);
  return back;
}

/** Back in line with `why` as their note (the hub's `release`); with `alone`, each goes through the train alone next. */
async function release(at: At, changes: Change[], why: string, alone = false): Promise<void> {
  for (const c of changes) {
    await at.tx`delete from train_waits where change_id = ${c.changeId} and kind = ${BATCH_WAIT}`;
    const back = await backInLine(at, c, why);
    if (back && alone) {
      await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${c.changeId}, ${ALONE_WAIT}, ${c.repo}, ${c.headSha}, ${at.service.clock.now()}, 'waiting')
        on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`;
    }
  }
  const repo = changes[0]?.repo;
  if (repo !== undefined) await scheduleStep(at.tx, repo, at.service.clock.now(), afterRelease(at.service, at.team, repo));
}

/** Deletes the batch's scratch branch, which closes its PR; one left behind is deleted when the next batch forms. */
async function dropBranch(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, which: keyof Branches = "lead"): Promise<void> {
  const names = await scratch(deps, service, team, write, repo);
  if (!names) return;
  try {
    await deps.github.deleteBranch(service, team, repo, names[which]);
  } catch (error) {
    warnHourly(service, `${repo}'s batch branch`, `train: ${repo}'s batch branch not deleted: ${(error as Error).message}`);
  }
}

/**
 * The batch (the hub's `takeBatch` and `buildBatch`): its members to `rebasing`, its scratch branch at the base with
 * each member's head merged in, in order, on GitHub, and one PR for it; then its members are in CI on that PR's head.
 * A member that conflicts with the base goes back to its author; one that conflicts only with the PRs ahead of it, or
 * that the base has already, waits in line. With fewer than two left, they go alone.
 */
async function takeBatch(deps: TrainDeps, service: Service, team: string, write: Write, base: string, names: Branches, members: Goer[], out: ToAuthor[]): Promise<Did> {
  const branch = names.lead;
  const { clock } = service;
  const repo = members[0]!.change.repo;
  const building = await write(async (at) => {
    const moved: Change[] = [];
    for (const m of members) {
      const c = await shift(at, m.change, ["ready", "reviewing"], (x) => {
        const { lastError: _, ...rest } = x;
        return { ...rest, state: "rebasing" };
      });
      if (c) moved.push(c);
    }
    if (moved.length === members.length) return moved;
    await release(at, moved, MEMBER_LEFT);
    return undefined;
  });
  if (!building) return "moved";
  const kept: Goer[] = [];
  const dropped: [Change, string][] = [];
  const conflicts: Change[] = [];
  let sha: string;
  let pr: number;
  try {
    sha = await deps.github.branchSha(service, team, repo, base);
    await deps.github.deleteBranch(service, team, repo, branch);
    supported(await deps.github.createBranch(service, team, repo, branch, sha), "create a branch");
    for (const m of members) {
      const merged = supported(await deps.github.mergeInto(service, team, repo, branch, m.change.headSha, `${(m.pull.title ?? "").trim()} (#${m.change.prNumber})`), "merge into a branch");
      if (merged.kind === "merged") {
        sha = merged.sha;
        kept.push(m);
      } else if (merged.kind === "conflict" && kept.length > 0 && m.pull.mergeable !== false) {
        // Only with the PRs ahead of it in this batch: it goes again once they land.
        dropped.push([m.change, `conflicts with the PRs ahead of it in this batch; it goes again once they land on ${base}`]);
      } else if (merged.kind === "conflict") conflicts.push(m.change);
      else dropped.push([m.change, `left out of the batch: ${base} already has its head`]);
    }
    if (kept.length >= 2) {
      pr = await deps.github.openPull(service, team, repo, branch, base, batchTitle(kept), batchBody(base, kept));
      const key = batchKey(pr, sha);
      await write(({ tx }) => batchMade(tx, repo, key, clock.now()));
    }
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    await write((at) => release(at, building, `GitHub: ${(error as Error).message}`));
    await dropBranch(deps, service, team, write, repo);
    return "moved";
  }
  const why = `conflicts with ${base}`;
  // A member that conflicts with the base is regenerated where its repo says how (./regen.ts), back in its place
  // meanwhile (the hub's `buildBatch`); one GitHub couldn't answer for goes again at the next look, alone.
  const bounced: Change[] = [];
  for (const c of conflicts) {
    const m = members.find((x) => x.change.changeId === c.changeId);
    let regenerating = false;
    try {
      regenerating = m !== undefined && (await conflicted(deps, service, team, c, m.pull, why)) === "regenerating";
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      dropped.push([c, `it ${why}`]);
      continue;
    }
    if (regenerating) dropped.push([c, `it ${why}; ${REGENERATING}`]);
    else bounced.push(c);
  }
  const inCi = await write(async (at) => {
    for (const [c, note] of dropped) await release(at, [c], note);
    for (const c of bounced) {
      const back = await shift(at, c, ["rebasing"], (x) => ({ ...x, state: "needs_rebase", lastError: `it ${why}` }));
      if (!back) continue;
      await emit(at, back, "change.needs_rebase", `${back.changeId} needs a rebase: ${back.repo}#${back.prNumber}`, { changeId: back.changeId, workstreamId: back.workstreamId });
      const told = await sendBack(at.tx, back, `the merge train could not rebase it: it ${why}`);
      if (told) out.push(told);
    }
    const left = kept.map((m) => m.change);
    if (kept.length < 2) {
      await release(at, left, "the batch's other PRs conflict or are already in its base", true);
      return false;
    }
    const moved: Change[] = [];
    for (const c of left) {
      const next = await shift(at, c, ["rebasing"], (x) => ({ ...x, state: "ci" }));
      if (next) moved.push(next);
    }
    if (moved.length !== left.length) {
      await release(at, left, MEMBER_LEFT);
      return false;
    }
    const key = batchKey(pr, sha);
    for (const c of moved) {
      await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${c.changeId}, ${BATCH_WAIT}, ${c.repo}, ${key}, ${clock.now()}, 'waiting')
        on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
    }
    return true;
  });
  if (!inCi) {
    await dropBranch(deps, service, team, write, repo);
    return "moved";
  }
  // Its branch already gets the expensive jobs; the label shows it is next.
  await label(deps, service, team, write, repo, pr!, false);
  return "wait";
}

/**
 * A batch in CI (the hub's `ride` for a chain of one): green lands it, red or out of time sends each member through
 * the train alone, anything else waits. A batch PR closed or pushed to forms again; one found merged is finished.
 */
async function batchCi(deps: TrainDeps, service: Service, team: string, write: Write, batch: Batch, chain: Chain, out: ToAuthor[]): Promise<Did> {
  const { clock } = service;
  const lead = batch.members[0]!;
  const bp = await pullAt(deps.github, service, team, lead.repo, batch.pr, { head: batch.sha });
  if (bp.merged) return await finishBatchInCi(deps, service, team, write, batch, bp);
  const base = bp.base.ref;
  const ahead: Lead = { name: `batch #${batch.pr}`, sha: batch.sha, sinceMs: batch.sinceMs, members: batch.members };
  const ranOut = await write(async ({ tx }) => {
    const [row] = await tx<{ state: string }[]>`select state from train_waits where change_id = ${stepKey(lead.repo)} and kind = ${LEAD_RAN_OUT_WAIT} and head = ${batch.key}`;
    return row?.state;
  });
  let failed: string | undefined;
  let ci: Judged | undefined;
  if (ranOut !== undefined) {
    // Its CI already ran out and its runs were stopped for the follower: never read or re-run it again.
    const behind = await beforeLanding(deps, service, team, write, lead.repo, ahead, chain.follower, out, { why: ranOut, needs: [] });
    if (behind !== "go") return behind === "wait" ? "wait" : "moved";
    failed = `timed out: ${ranOut}`;
  } else {
    if (bp.state !== "open" || bp.head.sha.toLowerCase() !== batch.sha) {
      await write((at) => release(at, batch.members, `batch #${batch.pr} was closed or pushed to while in CI; it forms again on ${base}`));
      await dropBranch(deps, service, team, write, lead.repo);
      return "moved";
    }
    ci = await ciOf(deps, service, team, { ...lead, headSha: batch.sha }, base);
    const rerun = await rerunsOf(deps, service, team, write, lead, batch.sha, base, ci, false);
    const read = rerun.read;
    if (rerun.restarted) {
      batch.sinceMs = clock.now();
      await write(({ tx }) => tx`update train_waits set since_ms = ${batch.sinceMs} where kind = ${BATCH_WAIT} and repo = ${lead.repo} and head = ${batch.key}`);
    }
    if (read.kind === "red") failed = "red";
    // CI that runs on its PRs' own branches alone never starts on the batch's.
    else if (read.kind === "none" && (await neverStarts(deps.github, service, team, lead.repo, bp, headsOf(batch)))) failed = NEVER_ON_BATCH;
    else if (read.kind !== "green") {
      const stall = stalled(ci, batch.sinceMs, clock.now());
      if (!stall) {
        // While its CI runs, ready PRs green on their own heads go in a batch built on its head.
        if (!chain.follower) await buildFollower(deps, service, team, write, lead.repo, base, ahead, chain.candidates, out);
        return "wait";
      }
      const why = stallWhy(stall);
      if (chain.follower && chain.follower.members.length > 0) {
        // Its CI runs are cancelled at the end of this step (`stopRuns`), freeing the CI machines for the follower,
        // and later steps won't read or re-run its cancelled checks.
        await write(({ tx }) => tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${stepKey(lead.repo)}, ${LEAD_RAN_OUT_WAIT}, ${lead.repo.toLowerCase()}, ${batch.key}, ${clock.now()}, ${why})
          on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`);
        // The batch built on it has its PRs in it too: while that one can still pass, it isn't thrown away with this one.
        const behind = await beforeLanding(deps, service, team, write, lead.repo, ahead, chain.follower, out, { why, needs: [] });
        if (behind !== "go") return behind === "wait" ? "wait" : "moved";
      }
      failed = `timed out: ${why}`;
    }
  }
  if (failed !== undefined) {
    // Each of its PRs goes alone (the hub's `failAlone`).
    const why = `batch #${batch.pr}'s CI ${failed}; each of its PRs goes alone`;
    await write(async (at) => {
      await at.tx`delete from train_waits where change_id = ${stepKey(lead.repo)} and kind = ${LEAD_RAN_OUT_WAIT}`;
      await release(at, batch.members, why, true);
    });
    await dropBranch(deps, service, team, write, lead.repo);
    return "moved";
  }
  const landing = await beforeLanding(deps, service, team, write, lead.repo, ahead, chain.follower, out);
  if (landing !== "go") return landing === "wait" ? "wait" : "moved";
  return await land(deps, service, team, write, batch, ci!);
}

/** An open PR that is a draft on GitHub: never batched or merged (changes.ts `backToDraft`). */
const draftOpen = (pull: Pull) => pull.draft && pull.state === "open" && !pull.merged;
/** Why the others of a batch go back in line when member #`n` was turned back into a draft during `what`'s CI. */
const draftedWhile = (n: number, what: string) => `#${n} was turned back into a draft while ${what} was in CI`;

/**
 * The batch, its CI green, to merged (the hub's `land`): each member as CI tested it, `fleetd/train` posted on the
 * batch's head, and its PR squash-merged pinned to it, with each member's trailer. A refusal sends each alone.
 */
async function land(deps: TrainDeps, service: Service, team: string, write: Write, batch: Batch, ci: Judged): Promise<Did> {
  const repo = batch.members[0]!.repo;
  // Read now, as every PR a merge is decided on: what was kept of it while its CI ran (../github/told.ts) decides none.
  const bp = await pullNow(deps.github, service, team, repo, batch.pr);
  // Merged, closed or pushed to since the step looked: the next step finds it so (`batchCi`).
  if (bp.merged || bp.state !== "open" || bp.head.sha.toLowerCase() !== batch.sha) return "moved";
  const base = bp.base.ref;
  // A member pushed to, held or closed while CI ran is not what was tested; one whose bot people came to merge
  // meanwhile waits for them. One turned back into a draft waits as a draft, and the others go back in line.
  const pulls: Member[] = [];
  const drafts: Member[] = [];
  let why = baseHold(bp);
  for (const m of batch.members) {
    const p = await pullNow(deps.github, service, team, repo, m.prNumber);
    pulls.push({ change: m, pull: p });
    why ??= baseHold(p);
    const drafted = draftOpen(p);
    if (drafted) drafts.push({ change: m, pull: p });
    else if (p.state === "open" && !p.merged && !isHeld(p) && p.head.sha.toLowerCase() === m.headSha && !(await personMerges(deps, service, team, write, m))) continue;
    why ??= drafted ? draftedWhile(m.prNumber, `batch #${batch.pr}`) : `#${m.prNumber} was pushed to, held or closed while batch #${batch.pr} was in CI`;
  }
  if (why !== undefined) {
    await write(async (at) => {
      for (const d of drafts) await backToDraft(at.tx, service.clock, d.change, d.pull.head.sha, ["ci", "merging"]);
      await release(at, batch.members, why);
    });
    await dropBranch(deps, service, team, write, repo);
    return "moved";
  }
  // CI passed: the merge also waits for the re-reviews still at work (the hub's `land` and `awaitReviews`).
  const reviews = await batchReviews(deps, service, team, write, batch);
  if (reviews === "wait") return "wait";
  if (reviews === "dropped") {
    await dropBranch(deps, service, team, write, repo);
    return "moved";
  }
  // A base that moved since the batch's CI passed: each member goes back in line, its place kept, and the batch forms
  // again on the new base, tested there, as no failed try.
  const checked = await baseMoved(deps, service, team, write, repo, base, batch.sha, `batch #${batch.pr}`);
  if (checked === MOVED) {
    await write((at) => release(at, batch.members, `${BASE_MOVED}${base}`));
    await dropBranch(deps, service, team, write, repo);
    return "moved";
  }
  const merging = await write(async (at) => {
    // Every Change the batch's rows name, as CI tested it: one that left meanwhile refuses the landing.
    const named = await at.tx<{ change_id: string }[]>`select change_id from train_waits where kind = ${BATCH_WAIT} and repo = ${repo} and head = ${batch.key} and state = 'waiting'`;
    if (named.length !== batch.members.length) {
      for (const { change_id } of named) if (!batch.members.some((m) => m.changeId === change_id)) await at.tx`delete from train_waits where change_id = ${change_id} and kind = ${BATCH_WAIT}`;
      await release(at, batch.members, MEMBER_LEFT);
      return false;
    }
    // Final pre-merge guard: re-check all review lanes per member under each gate lock before shifting to merging.
    const unready: Change[] = [];
    for (const m of [...batch.members].sort((a, b) => a.changeId.localeCompare(b.changeId))) {
      await gateFirst(at.tx, m);
      const now = await still(at.tx, m, "ci");
      if (now && !(await gateReady(at.tx, now, base))) unready.push(now);
    }
    if (unready.length > 0) {
      const unreadyIds = new Set(unready.map((c) => c.changeId));
      for (const c of unready) {
        await at.tx`delete from train_waits where change_id = ${c.changeId} and kind = ${BATCH_WAIT}`;
        const back = await update(at.tx, service.clock, c.changeId, ["ci"], (x) => ({
          ...x,
          state: "reviewing",
          reviews: x.reviews.filter((r) => r.patchId !== c.patchId),
        }));
        if (back) await schedulePass(at.tx, back, service.clock.now(), 0);
      }
      const rest = batch.members.filter((m) => !unreadyIds.has(m.changeId));
      if (rest.length > 0) await release(at, rest, `#${unready[0]!.prNumber}'s review is no longer clean`);
      return false;
    }
    const moved: Change[] = [];
    for (const m of batch.members) {
      if (await stopping(at.tx, repo, m.prNumber)) break;
      const c = await shift(at, m, ["ci"], (x) => ({ ...x, state: "merging" }));
      if (c) moved.push(c);
    }
    if (moved.length === batch.members.length) {
      // A member pushed during the squash will go back to review. Its old
      // head still landed, so keep every head for a later member undo.
      await saveBatch(at.tx, batch, base, ci, moved);
      return true;
    }
    await release(at, batch.members, MEMBER_LEFT);
    return false;
  });
  if (!merging) {
    await dropBranch(deps, service, team, write, repo);
    return "moved";
  }
  await deps.github.status(service, team, repo, batch.sha, "success", `batch of ${batch.members.length}: merged onto ${base}, CI green`);
  // The members' issues' `Fixes` lines too: GitHub closes them from the commit, the members showing Closed.
  const fixes = await service.db.transaction(team, (tx) => issueFixes(tx, batch.members));
  const body = withTrailers(memberLines(pulls), batch.members, fixes);
  const hold = await mergeBaseHold(deps, service, team, repo, base, [...batch.members.map((member) => member.prNumber), batch.pr]);
  if (hold) {
    await write((at) => release(at, batch.members, hold));
    await dropBranch(deps, service, team, write, repo);
    return "moved";
  }
  const reply = await startMerge(readOf(write), batch.members, isoMs(service.clock.now()));
  let mergedSha: string;
  try {
    mergedSha = await deps.github.merge(service, team, repo, batch.pr, batch.sha, "squash", { title: `${(bp.title ?? "").trim()} (#${batch.pr})`, body });
  } catch (error) {
    // GitHub not answering is tried again: the next step finds the batch merging, and finishes it if it merged.
    await mergeError(reply, error);
    if (error instanceof GithubUnavailable) throw error;
    const after = await pullNow(deps.github, service, team, repo, batch.pr);
    if (after.merged) return await finishBatch(deps, service, team, write, batch, { pr: batch.pr, mergedSha: (after.merge_commit_sha ?? batch.sha).toLowerCase(), observed: after });
    await rulesAgain(service, team, repo, base);
    const status = error instanceof GithubError ? error.status : undefined;
    const refusal = `GitHub refused batch #${batch.pr}${status === undefined ? "" : ` (HTTP ${status})`}: ${oneLine(saidOf(error as Error))}; each of its PRs goes alone`;
    await write((at) => release(at, batch.members, refusal, true));
    await dropBranch(deps, service, team, write, repo);
    return "moved";
  }
  await reply(mergedSha.toLowerCase());
  // A person's merge to the base after the check above lands the batch on it all the same: a tree no CI ran on.
  const untested = checked !== NOT_CHECKED && (await landedUntested((c) => deps.github.commit(service, team, repo, c), repo, mergedSha, checked, batch.sha));
  return await finishBatch(deps, service, team, write, batch, { pr: batch.pr, mergedSha: mergedSha.toLowerCase(), untested });
}

/**
 * The re-reviews of a batch's members still at work, its CI green (the hub's `land` with `awaitReviews`): a clean one's
 * reviews are added; a blocked one goes back to review, and so does one still at work `REVIEW_WAIT_MS` after CI
 * passed; either way the batch forms again without it ("dropped"). "wait" while one is still at work.
 */
async function batchReviews(deps: TrainDeps, service: Service, team: string, write: Write, batch: Batch): Promise<"go" | "wait" | "dropped"> {
  const pending = batch.members.filter((m) => !reviewed(m));
  if (pending.length === 0) return "go";
  return await write(async (at) => {
    const t = service.clock.now();
    const dropped: [string, string][] = [];
    let waiting = false;
    for (const m of pending) {
      await gateFirst(at.tx, m);
      const now = await records.get(at.tx, m.changeId, true);
      if (!now || now.state !== "ci" || now.headSha !== m.headSha) continue;
      const v = await alongside(at.tx, team, service, deps, now);
      if (v.kind === "ready") await addReviews(at, now, v.reviews);
      else if (v.kind === "blocked") {
        await toReview(at, now);
        dropped.push([now.changeId, `#${now.prNumber}'s re-review found blocking findings`]);
      } else {
        await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${now.changeId}, ${REVIEW_WAIT}, ${now.repo}, ${now.headSha}, ${t}, 'waiting')
          on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms where train_waits.head <> excluded.head`;
        const [since] = await at.tx<{ since_ms: string }[]>`select since_ms from train_waits where change_id = ${now.changeId} and kind = ${REVIEW_WAIT}`;
        if (t - Number(since?.since_ms ?? t) < REVIEW_WAIT_MS) waiting = true;
        else {
          await toReview(at, now, await overdue(at.tx, now, t));
          dropped.push([now.changeId, `#${now.prNumber}'s re-review is still at work`]);
        }
      }
    }
    if (dropped.length === 0) return waiting ? "wait" : "go";
    const why = `batch #${batch.pr} passed CI, but ${dropped.map(([, d]) => d).join(" and ")}; the batch forms again without it`;
    for (const [id] of dropped) await at.tx`delete from train_waits where change_id = ${id} and kind = ${BATCH_WAIT}`;
    await release(at, batch.members.filter((m) => !dropped.some(([id]) => id === m.changeId)), why);
    return "dropped";
  });
}

// An outside merge during CI bypasses land(), for a follower as well as a lead.
async function finishBatchInCi(deps: TrainDeps, service: Service, team: string, write: Write, batch: Batch, bp: Pull) {
  const ci = bp.head.sha.toLowerCase() === batch.sha
    ? await ciOf(deps, service, team, { ...batch.members[0]!, headSha: batch.sha }, bp.base.ref) : undefined;
  return finishBatch(deps, service, team, write, batch, { pr: batch.pr, mergedSha: (bp.merge_commit_sha ?? batch.sha).toLowerCase(), observed: bp, ci });
}

async function saveBatch(tx: Tx, batch: Batch, base: string, ci: Judged, members = batch.members) {
  const batchChecks = evidence(ci, batch.sha);
  for (const c of members) await saveHead(tx, c, base, { batchPr: batch.pr, batchSha: batch.sha, batchChecks, otherHeads: members.filter((m) => m !== c).map((m) => m.headSha) });
}

/**
 * The batch merged as `landed` (the hub's `finishBatchMember`): each member at the head CI tested is merged with the
 * batch's squash, and its own PR closed and marked merged, also one a person closed meanwhile; one pushed to meanwhile
 * goes through the train again.
 */
async function finishBatch(deps: TrainDeps, service: Service, team: string, write: Write, batch: Batch, landed: Landed): Promise<Did> {
  const repo = batch.members[0]!.repo;
  const bp = landed.observed;
  const pulls = new Map<string, Pull>();
  for (const m of batch.members) {
    try {
      pulls.set(m.changeId, await pullNow(deps.github, service, team, repo, m.prNumber));
    } catch (error) {
      if (error instanceof GithubUnavailable) throw error;
      warnHourly(service, `batch member ${m.changeId}`, `train: batch member ${m.changeId} not read; the next step finishes it: ${(error as Error).message}`);
    }
  }
  await write(async (at) => {
    await at.tx`delete from train_waits where change_id = ${stepKey(repo)} and kind = ${LEAD_RAN_OUT_WAIT}`;
    if (landed.ci && bp) await saveBatch(at.tx, batch, bp.base.ref, landed.ci);
    for (const m of batch.members) {
      const p = pulls.get(m.changeId);
      if (!p) continue;
      if (p.head.sha.toLowerCase() !== m.headSha) {
        await recordLanding(at, m, landed.mergedSha, m.headSha, bp?.merged_at, landed.pr, bp);
        const why = `pushed to while batch #${landed.pr} merged: the batch landed its head ${SHORT(m.headSha)}, not the new one, which goes through the train`;
        await at.tx`delete from train_waits where change_id = ${m.changeId} and kind = ${BATCH_WAIT}`;
        await update(at.tx, at.service.clock, m.changeId, ["ready", "rebasing", "ci", "merging"], (c) => ({ ...c, state: "ready", lastError: records.errorText(why) }));
        continue;
      }
      await finishMerged(at, m, landed.mergedSha, { head: p.head, merged_at: landed.observed?.merged_at }, landed.pr, landed.observed, landed.untested);
      await at.tx`update train_waits set state = 'closing' where change_id = ${m.changeId} and kind = ${BATCH_WAIT}`;
    }
  });
  await closeMembers(deps, service, team, write, repo);
  await dropBranch(deps, service, team, write, repo);
  return "moved";
}

/**
 * Closes the PRs of landed batch members as merged (the hub's `closeMember`): the `merged` label and a comment naming
 * the batch's commit, since GitHub shows them Closed. A failure stays on the Change, and the next step tries again. A
 * batch's rows go once all its members are closed.
 */
async function closeMembers(deps: TrainDeps, service: Service, team: string, write: Write, repo: string): Promise<void> {
  const rows = await write(({ tx }) => tx<{ change_id: string; head: string; state: string }[]>`
    select change_id, head, state from train_waits where kind = ${BATCH_WAIT} and repo = ${repo} and head in (
      select head from train_waits where kind = ${BATCH_WAIT} and repo = ${repo} and state = 'closing')`);
  // In line order, as the batch named them.
  const closing = rows.filter((r) => r.state === "closing").sort((x, y) => Number(x.change_id.slice(1)) - Number(y.change_id.slice(1)));
  for (const row of closing) {
    const change = await write(({ tx }) => records.get(tx, row.change_id));
    if (!change?.mergedSha) continue;
    const pr = Number(row.head.split("@")[0]);
    const others = rows.filter((r) => r.head === row.head && r.change_id !== row.change_id);
    const numbers = await write(async ({ tx }) => (await Promise.all(others.map((o) => records.get(tx, o.change_id)))).flatMap((c) => (c ? [`#${c.prNumber}`] : [])));
    const comment =
      `Merged by the train in ${SHORT(change.mergedSha)}: the fleetd merge train landed it in batch #${pr} together with ` +
      `${numbers.join(", ")} after one CI run on the batch, so GitHub shows it Closed, not Merged.`;
    let failure: string | undefined;
    try {
      await deps.github.createLabel(service, team, repo, MERGED_LABEL, MERGED_COLOR, MERGED_ABOUT);
      await deps.github.addLabel(service, team, repo, change.prNumber, MERGED_LABEL);
      await deps.github.close(service, team, repo, change.prNumber, comment);
    } catch (error) {
      failure = (error as Error).message;
    }
    await write(async ({ tx }) => {
      if (failure === undefined) await tx`update train_waits set state = 'closed' where change_id = ${change.changeId} and kind = ${BATCH_WAIT}`;
      await update(tx, service.clock, change.changeId, ["merged"], (c) => {
        const { lastError: _, ...rest } = c;
        return failure === undefined ? rest : { ...rest, lastError: records.errorText(`${NOT_CLOSED}: GitHub: ${failure}`) };
      });
    });
  }
  await write(({ tx }) => tx`delete from train_waits where kind = ${BATCH_WAIT} and repo = ${repo} and head in (
      select head from train_waits where kind = ${BATCH_WAIT} and repo = ${repo} group by head having bool_and(state = 'closed'))`);
}

/** A batch found merging after a step that didn't finish: finished if its PR merged, else back in CI to land again. */
async function batchMerging(deps: TrainDeps, service: Service, team: string, write: Write, batch: Batch): Promise<Did> {
  const bp = await pullNow(deps.github, service, team, batch.members[0]!.repo, batch.pr);
  if (bp.merged) return await finishBatch(deps, service, team, write, batch, { pr: batch.pr, mergedSha: (bp.merge_commit_sha ?? batch.sha).toLowerCase(), observed: bp });
  await write(async (at) => {
    for (const m of batch.members) await shift(at, m, ["merging"], (x) => ({ ...x, state: "ci" }));
  });
  return "moved";
}

/**
 * The batch built on the one in CI (the hub's pipeline of depth 2): its PR and head in `train_waits` kind `follower`
 * (`repo:<repo>`), its own members by their `batch` rows; when the stage ahead of it passed, kind `lead_passed` keeps
 * until when the train waits for it.
 */
const FOLLOWER_WAIT = "follower";
const LEAD_PASSED_WAIT = "lead_passed";

/** The stage in CI a follower is built on: a batch PR, or a PR alone at its own head. */
type Lead = { name: string; sha: string; sinceMs: number; members: Change[] };

/** The batch named `key` (`<pr>@<head>`) from its members' rows, those still in CI or merging, in line order. */
async function batchOf(tx: Tx, repo: string, key: string, sinceMs: number): Promise<Batch> {
  const ids = await tx<{ change_id: string }[]>`select change_id from train_waits where kind = ${BATCH_WAIT} and repo = ${repo} and head = ${key} and state = 'waiting'`;
  const members: Change[] = [];
  const left: string[] = [];
  for (const { change_id } of ids) {
    const c = await records.get(tx, change_id);
    if (c && (c.state === "ci" || c.state === "merging")) members.push(c);
    else left.push(change_id);
  }
  members.sort((x, y) => Number(x.changeId.slice(1)) - Number(y.changeId.slice(1)));
  const [pr, sha] = key.split("@");
  return { pr: Number(pr), sha: sha ?? "", key, sinceMs, members, left };
}

/** The follower's own members back in line with `why` (each alone with `alone`), its branch and records gone. */
async function dropFollower(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, follower: Batch, why: string, alone = false): Promise<void> {
  await write(async (at) => {
    await release(at, follower.members, why, alone);
    await at.tx`delete from train_waits where change_id = ${stepKey(repo)} and kind in (${FOLLOWER_WAIT}, ${LEAD_PASSED_WAIT})`;
  });
  await dropBranch(deps, service, team, write, repo, "follower");
}

/**
 * The re-reviews of the PRs a batch in CI tests, `inFlight` those in CI now: the gate looks at each as a pass would
 * (`inCi` does for a PR alone), so a reviewer that stopped reaches the lead, and the one that takes its place starts,
 * while CI runs. What sends a PR back to review is acted on only once CI passed (`batchReviews`).
 */
async function reviewsBeside(deps: TrainDeps, service: Service, team: string, write: Write, inFlight: Change[]): Promise<void> {
  for (const m of inFlight) {
    if (reviewed(m)) continue;
    await write(async (at) => {
      await gateFirst(at.tx, m);
      const now = await still(at.tx, m, "ci");
      if (!now || reviewed(now)) return;
      const v = await alongside(at.tx, team, service, deps, now);
      if (v.kind === "ready") await addReviews(at, now, v.reviews);
    });
  }
}

/**
 * A batch in CI (`lead`, or the one built on it) one of whose PRs was given the `hold` label is taken apart at once:
 * every member back in line, where the held one waits and the others go again without it. True when one was.
 */
async function releaseHeld(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, lead: Batch | undefined, follower: Batch | undefined): Promise<boolean> {
  const labelled: number[] = [];
  for (const m of [...(lead?.members ?? []), ...(follower?.members ?? [])]) {
    try {
      if (isHeld(await pullAt(deps.github, service, team, repo, m.prNumber, { head: m.headSha }))) labelled.push(m.prNumber);
    } catch (error) {
      if (error instanceof GithubUnavailable) throw error;
      warnHourly(service, `label of ${m.changeId}`, `train: #${m.prNumber} of ${repo} not read for its label: ${(error as Error).message}`);
    }
  }
  const why = (batch: Batch | undefined) => {
    const held = batch?.members.filter((m) => labelled.includes(m.prNumber)).map((m) => `#${m.prNumber}`) ?? [];
    return held.length > 0 ? `${held.join(", ")} got the \`hold\` label while batch #${batch!.pr} was in CI; it forms again without ${held.length === 1 ? "it" : "them"}` : undefined;
  };
  const [first, second] = [why(lead), why(follower)];
  if (second !== undefined) await dropFollower(deps, service, team, write, repo, follower!, second);
  if (first !== undefined) {
    await write(async (at) => {
      await at.tx`delete from train_waits where change_id = ${stepKey(repo)} and kind = ${LEAD_RAN_OUT_WAIT}`;
      await release(at, lead!.members, first);
    });
    await dropBranch(deps, service, team, write, repo);
  }
  return first !== undefined || second !== undefined;
}

/**
 * While `lead` is in CI: a batch of the ready PRs green on their own heads not in it, built on its head (the hub's
 * `follower` and `stacker`), its own PR into the base, in CI meanwhile. Not where each PR merges as itself.
 */
async function buildFollower(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, base: string, lead: Lead, candidates: Candidate[], out: ToAuthor[]): Promise<void> {
  if (noBatches(repo) !== undefined || lead.members.some((m) => isOwn(m.prNumber))) return;
  const { clock } = service;
  const rules = await rulesOf(deps, service, team, repo, base);
  if (rules.approval || rules.method !== "squash" || candidates.length === 0) return;
  const names = await scratch(deps, service, team, write, repo);
  if (!names) return;
  const followerBranch = names.follower;
  const gathered = await gather(deps, service, team, write, candidates, out);
  if (gathered === "moved") return;
  const picked: Goer[] = [];
  for (const g of gathered.goers) {
    if (picked.length === BATCH_MAX) break;
    // One whose re-review still runs goes alone, unless it is urgent: it leads the batch as in the hub's `follower`,
    // and still lands only once that re-review is clean (`land`'s `batchReviews`).
    if (g.change.state !== "ready" && !g.change.urgent) continue;
    if (g.pull.base.ref !== base || isOwn(g.change.prNumber)) continue;
    const own = await ownCi(deps, service, team, write, g.change, base);
    if (own.why === undefined) picked.push(g);
    else if (own.red.length > 0) await write((at) => tellOwnRed(at, g.change, own.red, "the merge train leaves it out of every batch", out));
  }
  if (picked.length === 0) return;
  const building = await write(async (at) => {
    const moved: Change[] = [];
    for (const m of picked) {
      const c = await shift(at, m.change, m.change.urgent ? ["ready", "reviewing"] : ["ready"], (x) => {
        const { lastError: _, ...rest } = x;
        return { ...rest, state: "rebasing" };
      });
      if (c) moved.push(c);
    }
    if (moved.length === picked.length) return moved;
    await release(at, moved, MEMBER_LEFT);
    return undefined;
  });
  if (!building) return;
  const kept: Goer[] = [];
  const dropped: [Change, string][] = [];
  let sha = lead.sha;
  let pr: number | undefined;
  try {
    await deps.github.deleteBranch(service, team, repo, followerBranch);
    supported(await deps.github.createBranch(service, team, repo, followerBranch, lead.sha), "create a branch");
    for (const m of picked) {
      const merged = supported(await deps.github.mergeInto(service, team, repo, followerBranch, m.change.headSha, `${(m.pull.title ?? "").trim()} (#${m.change.prNumber})`), "merge into a branch");
      if (merged.kind === "merged") {
        sha = merged.sha;
        kept.push(m);
      } else if (merged.kind === "conflict") dropped.push([m.change, `conflicts with the PRs in ${lead.name} ahead of it; it goes again once they land`]);
      else dropped.push([m.change, `left out of the batch: ${base} already has its head`]);
    }
    if (kept.length > 0) {
      // Its title and body name every PR it lands: the stage ahead's and its own.
      const ahead: Member[] = [];
      for (const c of lead.members) ahead.push({ change: c, pull: await pullNow(deps.github, service, team, repo, c.prNumber) });
      const all = [...ahead, ...kept];
      pr = await deps.github.openPull(service, team, repo, followerBranch, base, batchTitle(all), batchBody(base, all));
      const key = batchKey(pr, sha);
      await write(({ tx }) => batchMade(tx, repo, key, clock.now()));
    }
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    await write((at) => release(at, building, `GitHub: ${(error as Error).message}`));
    await dropBranch(deps, service, team, write, repo, "follower");
    return;
  }
  const inCi = await write(async (at) => {
    for (const [c, note] of dropped) await release(at, [c], note);
    if (pr === undefined) return false;
    const moved: Change[] = [];
    for (const m of kept) {
      const next = await shift(at, m.change, ["rebasing"], (x) => ({ ...x, state: "ci" }));
      if (next) moved.push(next);
    }
    if (moved.length !== kept.length) {
      await release(at, kept.map((m) => m.change), MEMBER_LEFT);
      return false;
    }
    const key = batchKey(pr, sha);
    for (const c of moved) {
      await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${c.changeId}, ${BATCH_WAIT}, ${c.repo}, ${key}, ${clock.now()}, 'waiting')
        on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
    }
    await at.tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${stepKey(repo)}, ${FOLLOWER_WAIT}, ${repo}, ${key}, ${clock.now()}, 'waiting')
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`;
    return true;
  });
  if (!inCi) {
    await dropBranch(deps, service, team, write, repo, "follower");
    return;
  }
  console.info(`train: batch #${pr} of ${repo} in CI behind ${lead.name}: ${kept.map((m) => `#${m.change.prNumber}`).join(", ")}`);
  await label(deps, service, team, write, repo, pr!, false);
}

/**
 * `lead` passed CI: what of the batch built on it (the hub's `landChain` for a chain of two). Passed too, it lands as
 * one squash of both, and "landed" says so; still in CI, the train waits for it as long as `lead`'s CI took ("wait");
 * red, late or not what CI tested, its own PRs go back in line, and `lead` lands alone ("go").
 *
 * With `ranOut`, `lead`'s CI didn't pass but ran out of time, as its `why` says: the batch built on it, whose CI tests
 * `lead`'s PRs too, gets its own CI's whole time, and lands both once it passes, unless it skipped a check `lead` still
 * `needs`; "go" then gives `lead` up.
 */
async function beforeLanding(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, lead: Lead, follower: Batch | undefined, out: ToAuthor[], ranOut?: { why: string; needs: string[] }): Promise<"wait" | "landed" | "go"> {
  if (!follower || follower.members.length === 0) return "go";
  const { clock } = service;
  // One of its own PRs left CI (sent back to review, say): it isn't what CI tests any more, and forms again.
  if (follower.left.length > 0) {
    await write(async ({ tx }) => {
      for (const id of follower.left) await tx`delete from train_waits where change_id = ${id} and kind = ${BATCH_WAIT}`;
    });
    await dropFollower(deps, service, team, write, repo, follower, MEMBER_LEFT);
    return "go";
  }
  const now = clock.now();
  const waitMs = Math.max(now - lead.sinceMs, 0);
  const until = ranOut !== undefined ? undefined : await write(async ({ tx }) => {
    await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${stepKey(repo)}, ${LEAD_PASSED_WAIT}, ${repo}, ${String(waitMs)}, ${now + waitMs}, 'waiting') on conflict do nothing`;
    const [row] = await tx<{ head: string; since_ms: string }[]>`select head, since_ms from train_waits where change_id = ${stepKey(repo)} and kind = ${LEAD_PASSED_WAIT}`;
    return { at: Number(row!.since_ms), waited: Number(row!.head) };
  });
  const fp = await pullAt(deps.github, service, team, repo, follower.pr, { head: follower.sha });
  const all: Batch = { ...follower, members: [...lead.members, ...follower.members] };
  if (fp.merged) {
    await finishBatchInCi(deps, service, team, write, all, fp);
    return "landed";
  }
  const base = fp.base.ref;
  const forms = `it forms again on ${base}`;
  const without = ranOut === undefined ? `${lead.name} ahead landed without it` : `${lead.name} ahead didn't land (its CI ran out of time: ${ranOut.why})`;
  if (fp.state !== "open" || fp.head.sha.toLowerCase() !== follower.sha) {
    await dropFollower(deps, service, team, write, repo, follower, `batch #${follower.pr} was closed or pushed to while in CI; ${forms}`);
    return "go";
  }
  // A re-review riding in it (an urgent one, `buildFollower`) that came back blocked: it can't land, so the stage
  // ahead doesn't wait for its CI; the others form again, and it goes back to review (`release`).
  const blocked = await write(async (at) => {
    for (const m of follower.members) {
      if (reviewed(m)) continue;
      await gateFirst(at.tx, m);
      const now = await records.get(at.tx, m.changeId, true);
      if (now?.state === "ci" && now.headSha === m.headSha && (await alongside(at.tx, team, service, deps, now)).kind === "blocked") return m;
    }
    return undefined;
  });
  if (blocked) {
    await dropFollower(deps, service, team, write, repo, follower, `#${blocked.prNumber}'s re-review in batch #${follower.pr} found blocking findings; ${without}, and ${forms}`);
    return "go";
  }
  const ci = await ciOf(deps, service, team, { ...follower.members[0]!, headSha: follower.sha }, base);
  const { read, restarted } = await rerunsOf(deps, service, team, write, follower.members[0]!, follower.sha, base, ci, false);
  if (restarted) {
    follower.sinceMs = now;
    await write(({ tx }) => tx`update train_waits set since_ms = ${now} where change_id = ${stepKey(repo)} and kind = ${FOLLOWER_WAIT} and head = ${follower.key}`);
  }
  const stall = read.kind === "pending" || read.kind === "none" ? stalled(ci, follower.sinceMs, now) : undefined;
  const failed =
    read.kind === "red" ? "red"
    : read.kind === "none" && (await neverStarts(deps.github, service, team, repo, fp, headsOf(follower))) ? NEVER_ON_BATCH
    : stall ? `timed out: ${stallWhy(stall)}`
    : undefined;
  if (failed !== undefined) {
    await dropFollower(deps, service, team, write, repo, follower, `batch #${follower.pr}'s CI ${failed}; each of its PRs goes alone`, true);
    return "go";
  }
  // It can't stand in for a check the stage ahead still needs and it didn't run.
  const untested = ranOut ? notRun(ci.reported, ranOut.needs, read.kind === "green") : [];
  if (untested.length > 0) {
    await dropFollower(deps, service, team, write, repo, follower, `batch #${follower.pr} doesn't run ${untested.join(", ")}, which ${lead.name} ahead still needs; ${without}, and ${forms}`);
    return "go";
  }
  if (read.kind !== "green") {
    if (!until || now < until.at) return "wait";
    console.info(`train: batch #${follower.pr} of ${repo} is still in CI; ${lead.name} ahead lands without it`);
    await dropFollower(deps, service, team, write, repo, follower, `batch #${follower.pr} was still in CI ${Math.floor(until.waited / 1000)} s after ${lead.name} ahead of it passed, which landed without it; ${forms}`);
    return "go";
  }
  // Each of its own PRs still as CI tested it, or it gives way to the stage ahead.
  for (const m of follower.members) {
    const p = await pullNow(deps.github, service, team, repo, m.prNumber);
    const drafted = draftOpen(p);
    if (!drafted && p.state === "open" && !p.merged && !isHeld(p) && p.head.sha.toLowerCase() === m.headSha && !(await personMerges(deps, service, team, write, m))) continue;
    const why = drafted ? draftedWhile(m.prNumber, `batch #${follower.pr}`) : `#${m.prNumber} was pushed to, held or closed while batch #${follower.pr} was in CI`;
    if (drafted) await write((at) => backToDraft(at.tx, clock, m, p.head.sha, ["ci"]));
    await dropFollower(deps, service, team, write, repo, follower, `batch #${follower.pr} passed CI but couldn't land (${why}); ${without}, and ${forms}`);
    return "go";
  }
  // The stage ahead's members are in it: its rows name this batch from now on, which lands for all of them. It is no
  // follower any more, in the same write: a step that stops while it lands finds one batch in CI or merging, and
  // finishes it as any batch (`batchMerging`).
  await write(async ({ tx }) => {
    for (const m of lead.members) {
      await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${m.changeId}, ${BATCH_WAIT}, ${m.repo}, ${follower.key}, ${follower.sinceMs}, 'waiting')
        on conflict (team_id, change_id, kind) do update set head = excluded.head, state = excluded.state`;
    }
    await tx`delete from train_waits where change_id = ${stepKey(repo)} and kind in (${FOLLOWER_WAIT}, ${LEAD_PASSED_WAIT}, ${LEAD_RAN_OUT_WAIT})`;
  });
  await land(deps, service, team, write, all, ci);
  await dropBranch(deps, service, team, write, repo);
  return "landed";
}

/** The `train_waits` kind of a repo's last look at its line (`repo:<repo>`): at most every `HELD_SECONDS`. */
const REFRESH_WAIT = "refresh";
/** GitHub finds the PR conflicts with its base, never while it still works it out (the hub's train/github.ts `conflicts`). */
const conflicts = (pull: Pull) => pull.mergeable === false || pull.mergeable_state === "dirty";

/** Each of the repo's Changes whose merge got no clear answer, its PR read anew: merged, or open long enough that it wasn't (./landing.ts). */
async function settleAsked(deps: TrainDeps, service: Service, team: string, write: Write, repo: string): Promise<void> {
  for (const change of await write(({ tx }) => landing.unsettled(tx, repo))) {
    const readAt = service.clock.now();
    const pull = await pullNow(deps.github, service, team, repo, change.prNumber);
    if (pull.merged) await foundMerged(deps, service, team, write, change, pull);
    else await write(({ tx }) => landing.stillOpen(tx, change, readAt));
  }
}

async function refreshDue(tx: Tx, repo: string, now: number): Promise<boolean> {
  const touched = await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${stepKey(repo)}, ${REFRESH_WAIT}, ${repo}, '', ${now}, 'waiting')
    on conflict (team_id, change_id, kind) do update set since_ms = excluded.since_ms
    where train_waits.since_ms > excluded.since_ms or train_waits.since_ms <= excluded.since_ms - ${HELD_SECONDS * 1000}
    returning 1`;
  return touched.length > 0;
}

/**
 * The repo's line as GitHub has it (the hub's `refresh`, its part the review pass and the admit don't do): a PR in
 * line that conflicts with its base goes back to its author, as GitHub runs no CI on it; one whose head no check
 * started on `CHECKS_START_WAIT_MS` after the train first saw it is told to its author and the lead. A queued draft
 * follows its PR's head, and goes to admit once it is marked ready (changes.ts `followQueued`): nothing else reads it,
 * so a webhook GitHub never sent, or a wake the step slept through, can't leave it waiting as a draft. A queued PR
 * closed without merging leaves here too: a draft has no admit or review pass.
 */
async function refresh(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, out: ToAuthor[], line: Change[]): Promise<void> {
  const { clock } = service;
  for (const change of line) {
    let pull: Pull;
    try {
      pull = await pullAt(deps.github, service, team, repo, change.prNumber, { head: change.headSha });
    } catch (error) {
      if (error instanceof GithubUnavailable) throw error;
      warnHourly(service, `refresh of ${change.changeId}`, `train: refresh of ${change.changeId} failed: ${(error as Error).message}`);
      continue;
    }
    if (change.state === "queued" && (pull.state === "closed" || pull.draft || isDraft(change))) {
      await write(({ tx }) => followQueued(tx, clock, change, pull));
      continue;
    }
    // In line, turned back into a draft: it waits as one, as a webhook GitHub sent would have put it.
    if (draftOpen(pull)) {
      await write(({ tx }) => backToDraft(tx, clock, change, pull.head.sha, ["reviewing", "ready"]));
      continue;
    }
    if (pull.merged || pull.state !== "open" || pull.draft || pull.head.sha.toLowerCase() !== change.headSha || baseHold(pull)) continue;
    if (conflicts(pull)) {
      const why = onHost(`conflicts with ${pull.base.ref}, so GitHub runs no CI on it`, repo);
      // Regenerated on its checkout's machine where its repo says how (./regen.ts), keeping its place; else back to its
      // author.
      if ((await conflicted(deps, service, team, change, pull, why)) === "regenerating") continue;
      await write((at) => needsRebase(at, change, why, out));
    } else if (change.state === "ready" || change.state === "reviewing") await unstartedChecks(deps, service, team, write, change, pull, out);
  }
}

/** The `train_waits` kind recording the healed-revert close line before GitHub closes the PR, so whichever pass sees it closed writes the real reason. */
export const HEALED_DROP = "healed_drop";

async function recordHealedDrop(tx: Tx, change: Change, now: number, line: string): Promise<void> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${change.changeId}, ${HEALED_DROP}, ${change.repo}, ${change.headSha}, ${now}, ${line})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
}

async function clearHealedDrop(tx: Tx, changeId: string): Promise<void> {
  await tx`delete from train_waits where change_id = ${changeId} and kind = ${HEALED_DROP}`;
}

/** The recorded healed-revert reason for `change` at its current head, if `dropHealed` closed its PR. */
export async function healedDrop(tx: Tx, change: Pick<Change, "changeId" | "headSha">): Promise<string | undefined> {
  const [row] = await tx<{ state: string }[]>`
    select state from train_waits where change_id = ${change.changeId} and kind = ${HEALED_DROP} and head = ${change.headSha}`;
  return row?.state;
}

/**
 * Each step, before the line is read: a revert the train opened (./verify.ts) that still waits its turn (queued, in
 * review or ready) is dropped once the check it was opened for is green again on its base's head (the hub's
 * `dropHealed`). Main healed by itself (a later merge fixed it), and the revert would break it again. Its PR closes
 * with one line and it leaves the train; the lead hears it as any PR that leaves. A check with no finished run on the
 * head (still running, or skipped there) keeps the revert waiting; one taken already (in CI, merging) goes on, and a
 * PR closed or merged meanwhile is the refresh's to move on. A read GitHub refuses warns at most hourly.
 */
async function dropHealed(deps: TrainDeps, service: Service, team: string, write: Write, repo: string, waiting: Awaited<ReturnType<typeof records.revertsWaiting>>): Promise<void> {
  for (const { change, culpritSha, check } of waiting) {
    let line: string;
    try {
      const pull = await pullNow(deps.github, service, team, repo, change.prNumber);
      if (pull.merged) continue;
      if (pull.state !== "open") {
        // A previous step may have closed this revert as healed and stopped before moving the Change: finish with that reason.
        const saved = await write(({ tx }) => healedDrop(tx, change));
        if (!saved) continue;
        line = saved;
      } else {
        const base = pull.base.ref;
        const head = await deps.github.branchSha(service, team, repo, base);
        const [seen] = seenOf((await deps.github.checks(service, team, repo, head, base)).runs, check);
        if (seen !== "green") {
          await write(({ tx }) => clearHealedDrop(tx, change.changeId));
          continue;
        }
        line = healedLine(check, base, head, culpritSha);
        // Still the step's own and still waiting, right before the close: record the reason so any pass that sees the
        // closed PR before `mover` runs writes it instead of "was closed".
        const recorded = await write(async ({ tx }) => {
          await gateFirst(tx, change);
          if (!(await still(tx, change, change.state))) return false;
          await recordHealedDrop(tx, change, service.clock.now(), line);
          return true;
        });
        if (!recorded) continue;
        await deps.github.close(service, team, repo, change.prNumber, line);
      }
    } catch (error) {
      if (error instanceof LeaseLost || error instanceof GithubUnavailable) throw error;
      const message = (error as Error).message;
      warnHourly(service, `healed revert ${repo}#${change.prNumber}`, `train: revert ${change.prUrl} not checked against ${check} on its base: ${message}`);
      continue;
    }
    console.info(`train: revert ${change.prUrl} dropped: ${check} is green again on ${repo}`);
    await mover(write, service.clock, change)(
      (c) => ({ ...c, state: "abandoned", lastError: line }),
      async (at, c) => {
        await clearReviewWaits(at.tx, c.changeId);
        await wake(at.tx, service.clock, c.projectRef, prLeft(c.changeId, c.prUrl, line), c);
      },
    );
  }
}

/** Parks the Change as needing a rebase with `why`, and tells its author (the hub's `needsRebase`). */
async function needsRebase(at: At, change: Change, why: string, out: ToAuthor[]): Promise<void> {
  const parked = await shift(at, change, ["queued", "reviewing", "ready"], (c) => {
    const next: Change = { ...c, state: "needs_rebase", lastError: records.errorText(why) };
    // Not reviewed yet: its next head goes to review even if its patch stays the same.
    if (c.state === "reviewing") delete next.patchId;
    return next;
  });
  if (!parked) return;
  await emit(at, parked, "change.needs_rebase", `${parked.changeId} needs a rebase: ${why}`, { changeId: parked.changeId, workstreamId: parked.workstreamId });
  const back = await sendBack(at.tx, parked, `the merge train could not rebase it: it ${why}`);
  if (back) out.push(back);
}

/** Its `state` when no check is gone, else what the train says of those that are (`goneChecks`). */
const NONE_GONE = "waiting";
/** Why a batch whose branch no CI runs on goes apart: CI that runs on its PRs' own branches alone. */
const NEVER_ON_BATCH = "never runs on its branch";
const goneOf = ([row]: { state: string }[]) => (row && row.state !== NONE_GONE ? row.state : undefined);
/** The heads a batch's PRs had, where other CI than GitHub Actions' may have reported. */
const headsOf = (batch: Batch) => batch.members.flatMap((m) => [m.headSha, ...earlierHeads(m)]);

/** Both a silent head and a manual run GitHub won't accept can happen to the same PR. Keep one notice
 * across both, even if a different instance takes over or the same head is enqueued again. */
const noticeKey = (c: Change) => `checks:${c.repo.toLowerCase()}#${c.prNumber}@${c.headSha}`;

async function notifyWriter(tx: Tx, service: Service, change: Change, author: string, text: string): Promise<boolean> {
  await tx`savepoint missing_ci_writer`;
  try {
    await queueMessage(tx, service.clock, change.projectRef, author, `${change.prUrl}\n${text}`, change);
    await tx`release savepoint missing_ci_writer`;
    return true;
  } catch (error) {
    if (!(error instanceof ToolError || error instanceof WriteError)) throw error;
    await tx`rollback to savepoint missing_ci_writer`;
    return false;
  }
}

async function missingChecks(at: At, change: Change, why: string) {
  const { tx, service } = at;
  const sent = await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${noticeKey(change)}, 'missing_ci', ${change.repo}, ${change.headSha}, ${service.clock.now()}, 'told')
    on conflict do nothing returning 1`;
  if (!sent.length) return;
  const text = `${why} Make sure the PR base is main. Rebase only if it conflicts with main. On the PR branch run \`git commit --amend --no-edit\`, then \`git push --force-with-lease\` so ${hostOf(change.repo).name} starts the normal PR checks.`;
  const writer = await records.currentWriter(tx, change);
  if (!writer || !(await notifyWriter(tx, service, change, writer, text))) {
    await wake(tx, service.clock, change.projectRef, prNote(change.changeId, change.prUrl, text), change);
  }
}

/** Keep watching a reviewed head when it leaves the line for CI. Both stages share the same first sighting. */
async function unstartedChecks(deps: TrainDeps, service: Service, team: string, write: Write, change: Change, pull: Pull, out: ToAuthor[], sinceMs?: number): Promise<void> {
  const { clock } = service;
  const head = change.headSha;
  const actionable = reviewed(change) && !isHeld(pull);
  const due = await write(async ({ tx }) => {
    await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${WAIT_UNSTARTED}, ${change.repo}, ${change.headSha}, ${sinceMs ?? clock.now()}, 'waiting')
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state where train_waits.head <> excluded.head`;
    const [w] = await tx<{ since_ms: string; state: string }[]>`select since_ms, state from train_waits where change_id = ${change.changeId} and kind = ${WAIT_UNSTARTED}`;
    if (!w || clock.now() - Number(w.since_ms) < CHECKS_START_WAIT_MS) return;
    if (w.state === "waiting" || (actionable && w.state === "deferred")) return w.state;
  });
  if (!due || !reviewed(change)) return;
  let skip: boolean;
  let last = "";
  try {
    // All checks and statuses count here, even outside the fast set. A queued workflow may not have a job yet.
    const { runs, statuses } = await deps.github.checks(service, team, change.repo, head);
    skip = runs.some((r) => r.name !== TRAIN_CONTEXT) || statuses.some((s) => s.context !== TRAIN_CONTEXT) ||
      (await deps.github.headRuns(service, team, change.repo, head)).length > 0;
    // In CI the no-CI gate has already run. The line still needs its usual check before sending any notice.
    if (!skip && change.state !== "ci") skip = await withoutCi(deps.github, service, team, change.repo, pull, earlierHeads(change));
    if (!skip) {
      const { seen, text } = await lastCheck(deps.github, service, team, change.repo, pull, earlierHeads(change));
      last = text;
      // Told to push again only with a check seen on another commit, CI that reports only on PRs included.
      if (actionable && !seen) skip = true;
    }
  } catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    warnHourly(service, `checks of ${change.changeId}`, `train: check runs of ${change.changeId} not read: ${(error as Error).message}`);
    return;
  }
  await write(async (at) => {
    // A hold or review note is sent once, but the same head may still need restart instructions on release.
    const read = await at.tx`update train_waits set state = ${actionable || skip ? "read" : "deferred"}
      where change_id = ${change.changeId} and kind = ${WAIT_UNSTARTED} and head = ${head} and state = ${due} returning head`;
    if (read.length === 0 || skip) return;
    const min = Math.floor(CHECKS_START_WAIT_MS / 60_000);
    if (actionable) {
      const current = await still(at.tx, change, change.state);
      if (current && reviewed(current)) await missingChecks(at, current, `No check started on ${SHORT(head)} in ${min} minutes. ${last}.`);
      return;
    }
    const text = `no check started on its head ${SHORT(head)} in ${min} min. ${last}. It ` +
      (isHeld(pull) ? "is on hold and keeps its place in the train" : "is still in review. Do not push before the round finishes");
    if (change.taskId !== undefined) out.push({ change, text: `Your PR ${change.prUrl} (${change.changeId}): ${text}.` });
    await wake(at.tx, clock, change.projectRef, prNote(change.changeId, change.prUrl, text), change);
  });
}

/**
 * `train.step`: one step of the repo's train, when this job is still the repo's own. One step of a repo runs at a
 * time across instances, held by the lease `train.step:<repo>` (./lease.ts), renewed while it runs; a job that finds it
 * held looks again later. No transaction is open while GitHub answers: what the step does is written in short ones
 * under the repo's step lock, each checking the lease is still this step's and the Change is still as it was read.
 * Every step tells the status area the repo's train is live; one that fails says why.
 */
export const stepJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { repo } = job.data as { repo: string };
    const { db, clock } = service;
    const taken = await db.transaction(team, async (tx) => {
      await lock(tx, `step:${repo}`);
      const mine = await tx`select 1 from train_waits where change_id = ${stepKey(repo)} and kind = ${STEP_WAIT} and head = ${job.jobId}`;
      if (mine.length === 0) return undefined;
      const lease = await takeLease(tx, service, team, `train.step:${repo}`);
      // Another step of the repo still runs: this one looks again after it.
      if (!lease) await scheduleStep(tx, repo, clock.now(), STEP_SECONDS);
      return lease ? { lease, waiting: await records.revertsWaiting(tx, repo) } : undefined;
    });
    if (!taken) return;
    const { lease, waiting } = taken;
    // Renewed only now that the lease's taking is committed.
    lease.start();
    try {
      await steps(deps, service, team, repo, job.jobId, lease, waiting);
    } finally {
      await lease.release();
    }
  });

/** The step itself, under its lease. */
async function steps(deps: TrainDeps, service: Service, team: string, repo: string, jobId: string, lease: Held, waiting: Awaited<ReturnType<typeof records.revertsWaiting>>): Promise<void> {
  const { db, clock } = service;
  const write: Write = (work) => db.transaction(team, async (tx) => {
    await lock(tx, `step:${repo}`);
    if (!(await lease.holds(tx))) throw new LeaseLost(`the step of ${repo} lost its lease`);
    return await work({ tx, team, service, deps });
  });
  try {
    // A revert of the train's own whose check is green again on its base is dropped before it is reviewed or lands,
    // and before the line is read, so this step doesn't take it.
    await dropHealed(deps, service, team, write, repo, waiting);
  } catch (error) {
    // As the step's own failures below: the repo's train says why.
    if (!(error instanceof LeaseLost)) {
      await db.transaction(team, (tx) => fail(tx, train(repo), (error as Error).message));
      throw error;
    }
    // Another step has the repo now: this one leaves it, as one that lost its lease below does.
    await db.transaction(team, async (tx) => {
      const mine = await tx`select 1 from train_waits where change_id = ${stepKey(repo)} and kind = ${STEP_WAIT} and head = ${jobId}`;
      if (mine.length > 0) await scheduleStep(tx, repo, clock.now(), STEP_SECONDS);
    });
    return;
  }
  const seen = await write(async ({ tx }) => {
    const inFlight = await records.inTrain(tx, repo, HEAD_STATES);
    // The batch built on the one in CI, if any: the head is the oldest in flight that isn't one of its own.
    const [frow] = await tx<{ head: string; since_ms: string }[]>`select head, since_ms from train_waits where change_id = ${stepKey(repo)} and kind = ${FOLLOWER_WAIT}`;
    let follower = frow ? await batchOf(tx, repo, frow.head, Number(frow.since_ms)) : undefined;
    // One none of whose PRs is in CI any more (landed, or each gone its way) is no follower: its records go.
    if (follower && follower.members.length === 0) {
      for (const id of follower.left) await tx`delete from train_waits where change_id = ${id} and kind = ${BATCH_WAIT} and head = ${follower.key}`;
      await tx`delete from train_waits where change_id = ${stepKey(repo)} and kind in (${FOLLOWER_WAIT}, ${LEAD_PASSED_WAIT})`;
      follower = undefined;
    }
    const head = inFlight.find((c) => c.state !== "rebasing" && !follower?.members.some((m) => m.changeId === c.changeId));
    // When the head entered CI, kept per head so a step on any instance counts its time from there.
    const ciSince = head?.state === "ci" ? await ciSinceOf(tx, head, service.clock.now()) : service.clock.now();
    // "Merge, then verify": every Change in CI or merging has a place of its own, and ready ones go beside them.
    const verify = await verifying(tx, deps.host, repo);
    // A batch in flight: its members, by the row each has naming it.
    let batch: Batch | undefined;
    const [row] = head ? await tx<{ head: string; since_ms: string }[]>`select head, since_ms from train_waits where change_id = ${head.changeId} and kind = ${BATCH_WAIT} and state = 'waiting'` : [];
    if (row) batch = await batchOf(tx, repo, row.head, Number(row.since_ms));
    const [ranOutRow] = await tx<{ head: string }[]>`select head from train_waits where change_id = ${stepKey(repo)} and kind = ${LEAD_RAN_OUT_WAIT}`;
    if (ranOutRow && (!batch || batch.key !== ranOutRow.head)) {
      await tx`delete from train_waits where change_id = ${stepKey(repo)} and kind = ${LEAD_RAN_OUT_WAIT}`;
    }
    // Members of a batch whose step stopped while it formed: no step forms one but under this lease.
    const stale = inFlight.filter((c) => c.state === "rebasing");
    // Timed-out heads, watched while no head is in CI, and beside the others where each PR has a place of its own.
    const late = head && !verify ? [] : (await records.inTrain(tx, repo, ["ci_failed"])).filter(timedOut);
    const candidates: Candidate[] = [];
    const refreshLine = await refreshDue(tx, repo, clock.now()) ? await records.inTrain(tx, repo, records.QUEUED_STATES) : undefined;
    // The ready line: to take from, or to build a batch from on the head in CI; beside the others, merging, then verifying.
    if (!head || (head.state === "ci" && !follower) || verify) {
      for (const c of refreshLine ? records.prioritized(refreshLine) : await records.line(tx, repo)) {
        if (isDraft(c)) continue;
        // A Change in review goes only as a re-review, which runs alongside its CI (the hub's `rereviewing`).
        if (c.state !== "ready" && !(c.state === "reviewing" && (await rereviewing(tx, team, service, deps, c)))) continue;
        candidates.push(await candidateOf(tx, c));
      }
    }
    return { head, candidates, refreshLine, ciSince, late, batch, stale, follower, verify, inFlight: inFlight.filter((c) => c.state !== "rebasing") };
  });
  if (!seen) return;
  const out: ToAuthor[] = [];
  let did: Did;
  try {
    const chain = { follower: seen.follower, candidates: seen.candidates };
    // What a merge with no clear answer came to, then the line as GitHub has it: conflicts sent back, unstarted checks told.
    if (readsMergeBack(repo)) await settleAsked(deps, service, team, write, repo);
    if (seen.refreshLine) await refresh(deps, service, team, write, repo, out, seen.refreshLine);
    // The writers' ready PRs onto the train, each as its writer's (./ready.ts): read at most every minute.
    await readyPass(deps, service, team, repo);
    // While main is red, what tells its fix on the train apart: the status and the line go by it.
    await redFixesPass(deps, service, team, write, repo);
    if (seen.stale.length > 0) {
      await write((at) => release(at, seen.stale, MEMBER_LEFT));
      await dropBranch(deps, service, team, write, repo);
      await dropBranch(deps, service, team, write, repo, "follower");
      did = "moved";
    } else if (seen.batch && seen.head?.state === "ci" && seen.batch.left.length > 0) {
      // A member left CI (sent back to review, say): its code is in the batch's head, so the batch forms again without
      // it, as the hub's `advance` that misses one refuses (MEMBER_LEFT).
      const batch = seen.batch;
      await write(async (at) => {
        for (const id of batch.left) await at.tx`delete from train_waits where change_id = ${id} and kind = ${BATCH_WAIT}`;
        await release(at, batch.members, MEMBER_LEFT);
      });
      await dropBranch(deps, service, team, write, repo);
      did = "moved";
    } else if (await releaseHeld(deps, service, team, write, repo, seen.head?.state === "ci" ? seen.batch : undefined, seen.follower)) did = "moved";
    else if (seen.verify && !seen.batch && !seen.follower) {
      // A batch formed before the bot switched lands first, as itself; from then on each PR has its own place.
      await watchLate(deps, service, team, write, seen.late, out);
      did = await lanes(deps, service, team, write, repo, seen.inFlight, seen.candidates, out);
    } else if (seen.follower && !seen.head) {
      // The stage it was built on left CI without it: its own PRs form again on the base.
      const base = (await pullNow(deps.github, service, team, repo, seen.follower.pr)).base.ref;
      await dropFollower(deps, service, team, write, repo, seen.follower, `the batch or PR ahead of it didn't land with it; it forms again on ${base}`);
      did = "moved";
    } else if (seen.batch && seen.head?.state === "ci") did = await batchCi(deps, service, team, write, seen.batch, chain, out);
    else if (seen.batch && seen.head?.state === "merging") did = await batchMerging(deps, service, team, write, seen.batch);
    else if (seen.head?.state === "ci") did = await inCi(deps, service, team, write, seen.head, seen.ciSince, chain, out);
    else if (seen.head?.state === "merging") did = await merging(deps, service, team, write, seen.head, out);
    else if (seen.head) did = "wait";
    else {
      await watchLate(deps, service, team, write, seen.late, out);
      did = await take(deps, service, team, write, repo, seen.candidates, out);
    }
    if (seen.batch || seen.follower) await reviewsBeside(deps, service, team, write, seen.inFlight);
    // Landed batch members whose PRs aren't closed yet: tried again.
    await closeMembers(deps, service, team, write, repo);
    // The CI runs of a batch this step, or one that stopped half way, gave up: the next batch gets their machines.
    await stopRuns(deps.github, service, team, write, repo);
    // Held ready PRs: ask the lead once at 2 hours (and 2 hours after a renewal).
    await checkHeldWaits(deps, service, team, write, repo);
    // A step that asked GitHub nothing still reads the repo, as the hub's pass refreshes it: GitHub reads live for
    // the repo while it answers, and stale once it doesn't, whatever the train has to do.
    if (seen.head ? !["ci", "merging"].includes(seen.head.state) && !seen.verify : seen.candidates.length === 0) await deps.github.reach(service, team, repo);
  } catch (error) {
    // A step that lost its lease leaves the repo to the one that has it, if any: while the wait is still this job's,
    // none took it on, so the next step is added here, or the repo's train would stop.
    if (error instanceof LeaseLost) {
      await db.transaction(team, async (tx) => {
        const mine = await tx`select 1 from train_waits where change_id = ${stepKey(repo)} and kind = ${STEP_WAIT} and head = ${jobId}`;
        if (mine.length > 0) await scheduleStep(tx, repo, clock.now(), STEP_SECONDS);
      });
      return;
    }
    await db.transaction(team, (tx) => fail(tx, train(repo), (error as Error).message));
    throw error;
  }
  const nextIn = nextStepIn(service, team, repo, did);
  await write(async ({ tx }) => {
    await touch(tx, clock, train(repo), clock.now());
    // Only while the wait is still this job's: an admit on another instance may have scheduled the next step meanwhile.
    const mine = await tx`select 1 from train_waits where change_id = ${stepKey(repo)} and kind = ${STEP_WAIT} and head = ${jobId}`;
    // An idle repo is looked at again too, as the hub's loop passes every repo: its train reads live, and a PR a
    // person readied on GitHub is seen.
    if (mine.length > 0) await scheduleStep(tx, repo, clock.now(), nextIn);
    // Every train repo's base is watched (./watch.ts): its CI, its scheduled runs.
    await ensureWatch(tx, repo, clock.now());
  });
  // Messages to authors go once the step's writes are in: the tasks area writes in transactions of its own.
  for (const { change, text } of out) {
    const writer = await service.db.transaction(team, (tx) => records.currentWriter(tx, change));
    void deps.reviewers.message(service, team, change.projectRef, writer!, text).catch((error: Error) => {
      console.warn(`train: ${change.changeId}'s author not told: ${error.message}`);
    });
  }
}
