// A PR onto its repo's train, and the list of Changes (the hub's `Train.enqueue`, `changes_list`, the lead call
// `change_enqueue`, train/next.ts's `after` rules).
//
// What guards an enqueue on the hub, and what does here:
// - Its per-PR lock (`enqueueLocks`) from the look for an open Change until the new one is stored, and its lock for
//   enqueues with `after` from the loop check until the Change records them. Here each is a row of train_locks
//   (./locks.ts), taken in the transaction that stores the Change: two instances enqueueing one PR make one Change.
// - The PR read from GitHub inside those locks. Here no transaction waits on GitHub: the checks run, the PR is read
//   with none open, and the checks run again under the locks in the transaction that stores the Change, so what
//   changed meanwhile (another enqueue of the PR, a loop through `after`) is seen there.
// - Events appended after the write. Here each is a row of the same transaction.
//
// A Change is stored `queued`, with the job that reads its patch and hands it to the review gate (./reviews.ts,
// `train.admit`) in the same transaction. A re-enqueue of a blocked Change asks for independent confirmation of the
// open findings; one after a merge GitHub refused by a rule tries it again.
import { changeLabel, githubPrExample, HOSTS, hostOf, isOwn, prUrl as pullUrl } from "fleetd/shared/git_host";
import type { Change, ChangesListInput, ChangesListOutput, ChangeState, PersonRef, ProjectRef } from "fleetd/contracts";
import { GITHUB_STALE_MS, github, TRAIN_STALE_MS, train } from "fleetd/hub/status/sources";
import { isoMs } from "fleetd/hub/store/time";
import { loopsBackVia, upstreams } from "fleetd/hub/train/next_rules";
import { prLeft, prRefused } from "fleetd/hub/train/events";
import { askedToMerge, changeNext, CLOSED, heldFor, timedOut } from "fleetd/hub/train/notes";
import { whoOf } from "fleetd/hub/api/grants";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { writersBranch } from "fleetd/hub/tasks/pr";
import { addJob, allows, type Caller, eventsFirst, isHuman, outsideJob, requireRole, type Service, type Tool, type Tx } from "../area.ts";
import { connected } from "../hosts/index.ts";
import { GithubRateLimited, GithubSignedOut, GithubUnavailable, type Pull, type ReviewTasks, type TrainGithub, type TrainHost } from "./host.ts";
import { closeLabelled } from "./label.ts";
import { canonical, openThread } from "./own.ts";
import { pendingDraft } from "./draft.ts";
import { written } from "./history.ts";
import { lock } from "./locks.ts";
import { queued as issueQueued } from "../github/issue_rows.ts";
import { orderSender, type OrderSenders } from "../leads/requester.ts";
import { requireReviewOrders } from "./order_account.ts";
import { bindWriter } from "./panel.ts";
import { askNews } from "../orders/asks.ts";
import { looked } from "./landing.ts";
import { ALONE_WAIT, BATCH_WAIT, ensureStep, failedChecks, healedDrop, isHeld, PARENT_HELD, recheckCi, RULE_HELD, scheduleStep } from "./merge.ts";
import { emit, holdChanged, holdSide, note, reviewSide, sideChanged } from "./note.ts";
import { expect } from "../status/fresh.ts";
import { retell } from "../chat/messages.ts";
import { settleTrain } from "../projects/settings.ts";
import * as records from "./records.ts";
import { mergeOver } from "./person_chat.ts";
import { clearReviewWaits, parked, resolve, schedulePass, setReady } from "./reviews.ts";
import { type ChangeThreads } from "./threads.ts";
import { wake } from "./wake.ts";
import { warnHourly } from "./warn.ts";

/** `change_enqueue`'s call (contracts `ChangeEnqueueCall`). */
export type EnqueueCall = { fromWriter?: boolean; taskId?: string; prUrl: string; workstreamId?: string; after?: string[] };
type EnqueueSource = { direct?: OrderSenders };

export type TrainDeps = {
  readonly host: TrainHost;
  readonly github: TrainGithub;
  readonly reviewers: ReviewTasks;
  readonly undoGit?: Pick<import("./own_git.ts").OwnGit, "make" | "drop" | "files">;
  readonly threads?: ChangeThreads;
};

/** The job that takes a queued Change to review (./reviews.ts `admitJob`). */
export const ADMIT_JOB = "train.admit";
export const FUNDING_ADMIT_JOB = "train.admit_funded";
/** A lead's enqueue GitHub's rate limit held, made by itself once the limit lifts (`enqueueJob`). */
export const ENQUEUE_JOB = "train.enqueue";

export async function scheduleAdmit(tx: Tx, change: Change, delay = 0): Promise<void> {
  await addJob(tx, ADMIT_JOB, { changeId: change.changeId }, delay);
}

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** The train's `{ code, message, fix }` as a tool error, in the hub's words (train/tools.ts `toolError`). */
const err = (code: "invalid" | "not_found" | "failed", message: string, fix?: string) => new ToolError(code, message, fix);
/** A PR that already merged, enqueued from a task's result: no refusal, nothing to tell. */
export class AlreadyMerged extends Error {}

type Refusal = { message: string; fix: string };

/**
 * Applies `next` to the stored Change if it is still in one of `from` (any state when undefined), its row locked
 * meanwhile; a state it leaves is told as `change.state` (`Train.update`). Undefined when it isn't there or moved on.
 */
export async function update(tx: Tx, clock: Clock, changeId: string, from: ChangeState[] | undefined, next: (c: Change) => Change, closingOrder?: string): Promise<Change | undefined> {
  const current = await records.get(tx, changeId, true);
  if (!current || (from && !from.includes(current.state))) return undefined;
  const was = current.state;
  const shown = current.lastError;
  const changed = { ...next({ ...current, reviews: [...current.reviews] }), updatedAt: isoMs(clock.now()) };
  await records.put(tx, changed);
  await sideChanged(tx, clock, current, changed);
  await holdChanged(tx, clock, current, changed);
  if (current.taskId && changed.taskId && current.taskId !== changed.taskId) {
    await records.moveWriterWait(tx, current.taskId, changed.taskId, current.prUrl);
  }
  if (changed.state !== was) {
    const bounced = changed.state === "ready" && records.HEAD_STATES.includes(was);
    const reason = bounced || changed.lastError !== shown ? changed.lastError : undefined;
    const data: Record<string, unknown> = { changeId: changed.changeId, workstreamId: changed.workstreamId, repo: changed.repo, prNumber: changed.prNumber, from: was, to: changed.state, ...reviewSide(changed), ...holdSide(changed) };
    if (reason !== undefined) data.reason = reason;
    const summary = `${changed.changeId} ${was} → ${changed.state}: ${changed.repo}#${changed.prNumber}${reason !== undefined ? ` (${reason})` : ""}`;
    await emit(tx, clock, changed.projectRef, "change.state", summary, data);
    // It was theirs to merge until now: the bot's chat state says so no more.
    if (heldFor(current) === "person") await retell(tx, clock, changed.projectRef);
    // A lead that asked this project for the order hears a merge or a failure (the orders area's bridge).
    await askNews(tx, clock, { workstreamId: changed.workstreamId, prNumber: changed.prNumber, repo: changed.repo, to: changed.state });
    // A labelled PR's order closes with it, unless its lead is already closing it. Then the lead's close records
    // its reason, drops waits and stops leftover agents. A second close would report "already done".
    if (changed.workstreamId !== closingOrder) await closeLabelled(tx, clock, changed);
  }
  // Merged by whoever, or closed: nobody can merge it any more, so what its chat asks about merging it is over.
  if (changed.state !== was && (changed.state === "merged" || changed.state === "abandoned")) await mergeOver(tx, clock, changed.projectRef, changed.prNumber, changed.prUrl);
  // Parked out of the line now, its state changed or not (CI that timed out, then finished red): the review pass reads
  // its PR, as the hub's refresh does, and takes a push back to admit.
  if (parked(changed) && !parked(current)) await schedulePass(tx, changed, clock.now());
  return changed;
}

/** Only a confirmed close without a merge lets a queued PR go. The state guard makes concurrent reads tell the lead once. */
export async function closedQueued(tx: Tx, clock: Clock, change: Change, closingOrder?: string, from = records.QUEUED_STATES): Promise<Change | undefined> {
  await lock(tx, `gate:${change.changeId}`);
  const why = (await healedDrop(tx, change)) ?? CLOSED;
  const done = await update(tx, clock, change.changeId, from, (c) => ({ ...c, state: "abandoned", lastError: why }), closingOrder);
  if (done) {
    await clearReviewWaits(tx, done.changeId);
    await wake(tx, clock, done.projectRef, prLeft(done.changeId, done.prUrl, why), done);
  }
  return done;
}

/**
 * Before refusing a close, check the order's queued PRs. Never hold a transaction over GitHub, or start reviews here.
 * Commit each closure even when another PR still blocks the order. The close checks again under the order's lock.
 */
export async function checkQueued(reader: Pick<TrainGithub, "pull">, service: Service, team: string, r: ProjectRef, workstreamId: string): Promise<void> {
  const changes = await service.db.transaction(team, (tx) => records.unlanded(tx, r, workstreamId));
  for (const change of changes) {
    if (!records.QUEUED_STATES.includes(change.state)) continue;
    let pull: Pull;
    try {
      pull = await reader.pull(service, team, change.repo, change.prNumber);
    } catch (error) {
      warnHourly(service, `${team} reread of ${change.changeId}`, (error as Error).message, `train: reread of ${change.changeId} failed: ${(error as Error).message}`);
      continue;
    }
    if (pull.state === "closed" && !pull.merged) await service.db.transaction(team, (tx) => closedQueued(tx, service.clock, change, workstreamId));
  }
}

/**
 * A queued Change with its PR just read from GitHub (the hub's refresh: `holdDraft`, and its admit once the PR is ready).
 * A draft waits at its PR's head, so one pushed to shows the head it is at; one marked ready, or no draft, leaves
 * `DRAFT` and goes to admit, which reads its patch at its head and hands it to review. A closed PR leaves even if
 * still a draft. Undefined when nothing changed.
 */
export async function followQueued(tx: Tx, clock: Clock, change: Change, pull: Pull): Promise<Change | undefined> {
  if (change.state !== "queued" || pull.merged) return undefined;
  if (pull.state === "closed") return closedQueued(tx, clock, change);
  if (pull.state !== "open") return undefined;
  const headSha = pull.head.sha.toLowerCase();
  if (pull.draft) {
    if (records.isDraft(change) && change.headSha === headSha) return undefined;
    return await update(tx, clock, change.changeId, ["queued"], (c) => ({ ...c, headSha, lastError: records.DRAFT }));
  }
  const admitted = await update(tx, clock, change.changeId, ["queued"], (c) => {
    const { lastError: _, ...rest } = c;
    return { ...rest, headSha };
  });
  if (admitted) await scheduleAdmit(tx, admitted);
  return admitted;
}

/**
 * A Change whose PR was turned back into a draft on GitHub after it was enqueued, still in one of `from`: back to
 * "draft, waiting to be marked ready" (queued, `DRAFT`) at `headSha`, out of any batch, as a PR enqueued as a draft
 * waits, and the repo's step goes on without it. Marked ready again, it is admitted again, through the review gate
 * (`followQueued`).
 * Teams keep a PR a draft until a stronger review has seen it (money, sign-in), so a PR converted back to a draft
 * must leave any active batch and never merge. Undefined when it was in none of `from`.
 */
export async function backToDraft(tx: Tx, clock: Clock, change: Change, headSha: string, from: ChangeState[]): Promise<Change | undefined> {
  const back = await update(tx, clock, change.changeId, from, (c) => ({ ...c, state: "queued", headSha: headSha.toLowerCase(), lastError: records.DRAFT }));
  if (!back) return undefined;
  await tx`delete from train_waits where change_id = ${back.changeId} and kind in (${BATCH_WAIT}, ${ALONE_WAIT})`;
  console.info(`train: ${back.changeId} (${back.repo}#${back.prNumber}) was turned back into a draft; it waits until it is marked ready`);
  await scheduleStep(tx, back.repo, clock.now());
  return back;
}

/**
 * GitHub's `converted_to_draft` for PR `n` of `repo` at `headSha` (src/github/webhook.ts): its open Change waiting in
 * line goes back to draft at once. One the step already took (rebasing, in CI, merging) is the step's: it reads the PR
 * right before it lands, and a draft never does.
 */
export async function draftedOnGitHub(tx: Tx, clock: Clock, repo: string, n: number, headSha: string): Promise<Change | undefined> {
  const change = await records.openFor(tx, repo, n);
  // Already waiting as a draft at that head (a delivery GitHub sent again): nothing to do.
  if (!change || (records.isDraft(change) && change.state === "queued" && change.headSha === headSha.toLowerCase())) return undefined;
  return await backToDraft(tx, clock, change, headSha, ["queued", "reviewing", "ready"]);
}

/** One Change with its position in its queue. */
const one = async (tx: Tx, change: Change) => (await records.positioned(tx, [change]))[0]!;

/** The PR of `after` that already waits, through its own `after`, on `prUrl` (the hub's `loopsBack`). */
async function loopsBack(tx: Tx, prUrl: string, after: string[]): Promise<string | undefined> {
  const waits = new Map<string, string[]>();
  const rows = await tx<{ repo: string; pr_number: string; after: string[] | null }[]>`
    select repo, pr_number, data -> 'after' as after from changes where state not in ('merged', 'refused', 'abandoned') order by n`;
  for (const r of rows) waits.set(`${r.repo}#${r.pr_number}`, r.after ?? []);
  return loopsBackVia(prUrl, after, (repo, n) => waits.get(`${repo.toLowerCase()}#${n}`));
}

/**
 * What one pass of the checks came to: a Change, a refusal to throw once its events are in, or the PR to read (for a
 * Change already queued, `again`: a read that fails leaves it as it is).
 */
type Decided = { redirect: string } | { change: Change } | { error: Error } | { read: true; again?: true };

/**
 * The enqueue's checks and, with the PR read, its write: in one transaction, under the PR's lock (and the team's
 * `after` lock when it names any). Without `pull` it stops where the PR has to be read.
 */
async function decide(
  tx: Tx,
  of: { service: Service; team: string; deps: TrainDeps },
  projectRef: ProjectRef,
  input: EnqueueCall,
  result: boolean,
  pull: Pull | undefined,
  unread = false,
  source?: EnqueueSource,
): Promise<Decided> {
  const { clock } = of.service;
  const { host } = of.deps;
  const parsed = records.parsePrUrl(input.prUrl)!;
  const repo = parsed.repo.toLowerCase();
  const prNumber = parsed.number;
  const linked = (pull && await pendingDraft(tx, of.service, repo, pull)) ?? await canonical(tx, repo, prNumber);
  if (linked !== prNumber) return { redirect: pullUrl(repo, linked) };
  const prUrl = pullUrl(repo, prNumber);
  const refuse = async (refusal: Refusal, row?: Change): Promise<Decided> => {
    if (row) {
      // The events counter before the Changes', as a queued PR takes them (`settleTrain`).
      await eventsFirst(tx);
      const at = isoMs(clock.now());
      await records.create(tx, { ...row, state: "refused", lastError: records.errorText(`${refusal.message} Fix: ${refusal.fix}`), createdAt: at, updatedAt: at });
    }
    await emit(tx, clock, projectRef, "change.refused", `Refused ${prUrl}: ${refusal.message}`, { prUrl, fix: refusal.fix });
    return { error: err("invalid", `The train refused ${prUrl}: ${refusal.message}`, refusal.fix) };
  };
  const after: string[] = [];
  for (const url of upstreams(input.after ?? [])) {
    const ref = records.parsePrUrl(url)!;
    const upstream = pullUrl(ref.repo, await canonical(tx, ref.repo, ref.number));
    if (!after.includes(upstream)) after.push(upstream);
  }
  if (after.includes(prUrl)) return refuse({ message: "It names itself in `after`.", fix: "drop it from `after`" });
  // One enqueue with `after` at a time, from the loop check until its Change records them.
  if (after.length > 0) await lock(tx, "after");
  const upstream = await loopsBack(tx, prUrl, after);
  if (upstream !== undefined) return refuse({ message: `${upstream} already waits on it, so neither could merge.`, fix: `drop ${upstream} from \`after\`` });
  const task = input.taskId !== undefined ? await host.task(tx, input.taskId) : undefined;
  if (input.taskId !== undefined && !(task && sameRef(task.projectRef, projectRef))) return { error: err("not_found", `No task ${input.taskId} in this bot.`, "Call `agents`.") };
  if (source) await requireReviewOrders(tx, projectRef, input, source.direct);
  await lock(tx, `enqueue:${repo}#${prNumber}`);
  const existing0 = await records.openFor(tx, repo, prNumber);
  if (existing0) {
    // Its gate before its row, as every look at its review takes them (./locks.ts): `resolve` below looks.
    await lock(tx, `gate:${existing0.changeId}`);
    // Another project's Change is its lead's alone.
    if (!sameRef(existing0.projectRef, projectRef)) {
      return { error: err("invalid", `${prUrl} is already on the merge train for another bot.`, "leave it to that bot's lead; enqueue a PR of your own bot's work") };
    }
    if (input.fromWriter && (task?.workstreamId !== existing0.workstreamId || task?.taskId !== await records.currentWriter(tx, existing0))) {
      throw new ToolError("forbidden", "That change belongs to another writer or order.");
    }
    if (result && task?.taskId !== existing0.taskId) await records.currentWriter(tx, existing0);
    if (source) await requireReviewOrders(tx, projectRef, (await records.get(tx, existing0.changeId)) ?? existing0, source.direct);
    if (records.HEAD_STATES.includes(existing0.state) && after.some((u) => !(existing0.after ?? []).includes(u))) {
      return refuse({
        message: "It is already being merged (rebasing, in CI or merging), so it can't wait on another PR now.",
        fix: "to keep it from landing first, add the `hold` label to it, and remove the label once the other PR merges",
      });
    }
    // Read every waiting PR before retrying or resolving its review. Never take a member out of an in-flight batch.
    if (records.QUEUED_STATES.includes(existing0.state)) {
      if (pull === undefined && !unread) return { read: true, again: true };
      if (pull?.state === "closed" && !pull.merged) {
        const done = await closedQueued(tx, clock, existing0);
        return { change: await one(tx, done ?? (await records.get(tx, existing0.changeId)) ?? existing0) };
      }
    }
    const reassigned = !result && task && task.taskId !== existing0.taskId;
    if (reassigned && (task.kind !== "write" || task.state === "cancelled" || task.state === "failed")) {
      return refuse({ message: `${task.taskId} cannot take over this PR.`, fix: "Choose a live writer." });
    }
    const [cutoff] = reassigned ? await tx<{ last: string }[]>`select max(n) as last from tasks where workstream_id = ${existing0.workstreamId}` : [];
    const added = !reassigned && after.every((u) => (existing0.after ?? []).includes(u))
      ? existing0
      : ((await update(tx, clock, existing0.changeId, undefined, (c) => {
          const list = [...(c.after ?? [])];
          for (const u of after) if (!list.includes(u)) list.push(u);
          return { ...c, ...(list.length ? { after: list } : {}), ...(reassigned ? { taskId: task.taskId, writerAfter: Number(cutoff?.last ?? 0) } : {}) };
        })) ?? existing0);
    if (reassigned) {
      await bindWriter({ tx, ...of }, added);
      if (added.state === "reviewing") await schedulePass(tx, added, clock.now(), 0);
    }
    // A recheck still has to answer every earlier finding.
    const resolved = !result && !reassigned && added.state === "reviewing" ? await resolve(tx, of.team, of.service, of.deps, added) : undefined;
    if (resolved !== undefined) await note(tx, clock, added.changeId, resolved);
    // Enqueued again after it landed not as checked: its lead has looked, its repo's line goes on, and its pass reads
    // its PR as merged by hand (./landing.ts).
    if (!result && (await looked(tx, added.changeId))) await schedulePass(tx, added, clock.now(), 0);
    // Enqueued again after a merge GitHub refused by a rule: the rule or the PR has changed, so it is tried again. Its
    // patch's review is looked at once more (the hub's `again`), and a clean one is ready for the train at once.
    // Enqueued again after its CI timed out: its lead asks the train to try it again (CI fixed, or a repo found to have
    // none). Its review stands: ready for the train, CI's clock starting over.
    if (!result && added.state === "ci_failed" && timedOut(added)) {
      const again = await update(tx, clock, added.changeId, ["ci_failed"], (c) => {
        const { lastError: _, ...rest } = c;
        return { ...rest, state: "ready" };
      });
      if (again) {
        await tx`delete from train_waits where change_id = ${again.changeId} and kind = 'ci'`;
        await scheduleStep(tx, again.repo, clock.now());
      }
    }
    if (!result && added.state === "ci_failed" && (added.lastError?.endsWith(RULE_HELD) || added.lastError?.endsWith(PARENT_HELD))) {
      const again = await update(tx, clock, added.changeId, ["ci_failed"], (c) => {
        const { lastError: _, ...rest } = c;
        return { ...rest, state: "reviewing" };
      });
      if (again) await schedulePass(tx, again, clock.now(), 0);
    }
    if (pull !== undefined) await followQueued(tx, clock, added, pull);
    // Enqueued again while its repo's steps stopped: they go again (merge.ts `ensureStep`).
    await ensureStep(tx, added.repo, clock.now());
    return { change: await one(tx, (await records.get(tx, added.changeId)) ?? added) };
  }
  const repos = await host.githubRepos(tx, projectRef);
  // Only a project with several repos is held to them, and only for a PR not on the train yet.
  if (repos.length >= 2 && !repos.includes(repo)) {
    return refuse({ message: `${repo} is not one of this bot's repos (${repos.join(", ")}).`, fix: "enqueue a PR of one of its repos, or have a person add the repo to the bot" });
  }
  const workstreamId = input.workstreamId ?? task?.workstreamId;
  if (workstreamId === undefined) return refuse({ message: "It names no workstream.", fix: "pass taskId T<n> (the write task that opened it) or workstreamId W<n>" });
  const ws = await host.workstream(tx, workstreamId);
  if (!ws || !sameRef(ws.projectRef, projectRef)) return { error: err("not_found", `No workstream ${workstreamId} in this bot.`, "Use a workstream id from your digest.") };
  if (!ws.hasBrief) return refuse({ message: `${workstreamId} has no brief yet.`, fix: `register its brief with \`brief\` for ${workstreamId} first` });
  if (!pull) return { read: true };
  const now = isoMs(clock.now());
  const row: Change = {
    changeId: "X0",
    projectRef,
    repo,
    prNumber,
    prUrl,
    branch: pull.head.ref,
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    workstreamId,
    headSha: pull.head.sha.toLowerCase(),
    state: "queued",
    reviews: [],
    ...(after.length > 0 ? { after } : {}),
    createdAt: now,
    updatedAt: now,
  };
  if (pull.merged && result) return { error: new AlreadyMerged(`${prUrl} is already merged.`) };
  if (pull.merged || pull.state !== "open") return refuse({ message: `It is ${pull.merged ? "already merged" : pull.state}.`, fix: "enqueue an open PR" }, row);
  if (pull.head.repo?.full_name.toLowerCase() !== repo) {
    return refuse({ message: "Its branch lives in another repository.", fix: `push the branch to ${repo} and open the PR from there` }, row);
  }
  // A URL discovered in the writer's output might name a dependency. Its review plan and
  // order only follow it automatically when GitHub confirms the writer's branch or a slice.
  if (result && (!task?.branch || !writersBranch(task.taskId, task.branch, pull.head.ref))) {
    return refuse({ message: "This PR's branch is not the writer's.", fix: "If this is the intended PR, explicitly assign it with change_enqueue." });
  }
  // A train left with a bot that isn't live goes on to a live bot of the repo first, else to this one (`settleTrain`).
  await settleTrain(tx, repo, projectRef);
  await records.ensureTrain(tx, repo, projectRef, clock.now());
  // The status area reads the repo's train and GitHub for it as live while they answer (the hub's fresh sources).
  await expect(tx, github(repo), GITHUB_STALE_MS, clock.now());
  await expect(tx, train(repo), TRAIN_STALE_MS, clock.now());
  const change = await records.create(tx, row);
  await written(tx, change, pull);
  await emit(tx, clock, projectRef, "change.queued", `${change.changeId} queued: ${repo}#${change.prNumber}`, { changeId: change.changeId, workstreamId: change.workstreamId, repo, prNumber: change.prNumber, ...reviewSide(change) });
  // A PR of a GitHub issue's order: its description gets the issue's `Fixes` line (src/github/issues.ts).
  await issueQueued(tx, change);
  const held = pull.draft ? await update(tx, clock, change.changeId, ["queued"], (c) => ({ ...c, lastError: records.DRAFT })) : undefined;
  if (!pull.draft) await scheduleAdmit(tx, change);
  // The repo's train looks at its line: ready Changes no step took on (one held, or ready before steps ran) go now.
  await ensureStep(tx, repo, clock.now());
  return { change: await one(tx, held ?? change) };
}

/** Why the PR of an enqueue couldn't be read from its host, as the error the caller gets. */
function unreadPr(prUrl: string, repo: string, error: unknown, why: string): Error {
  const { id, name } = hostOf(repo);
  // GitHub's rate limit: nothing is wrong with the PR, and the caller waits for the limit to lift (a job is tried
  // again then, src/jobs.ts), never refuses it.
  if (error instanceof GithubRateLimited) {
    return Object.assign(err("failed", `${prUrl} is ${why}: it goes on the train by itself then. Nothing is wrong with the PR.`, "nothing to do"), {
      retryAtMs: error.retryAtMs,
    });
  }
  // Nothing changes until a person signs in: a caller that tries a failed enqueue again by itself tells the lead at once.
  if (error instanceof GithubSignedOut) {
    return Object.assign(err("failed", `${prUrl} isn't on the train yet: ${why}. Nothing is wrong with the PR.`, "then enqueue it again"), { signedOut: true });
  }
  if (error instanceof GithubUnavailable) {
    return err("failed", `${name} was unavailable for ${prUrl}: ${why}. Nothing is wrong with the PR.`, "enqueue it again in a minute");
  }
  return err("invalid", `Could not read ${prUrl} from ${name}: ${why}`, `Check the URL; the train reads PRs as ${id === "github" ? "the workspace's GitHub App" : `fleetd's app on ${name}`}.`);
}

/**
 * Validates the PR and puts it on its repo's train; the same open PR returns its Change. Throws the hub's refusals
 * as ToolErrors; with `result` (a write task's own PR), a PR already merged throws `AlreadyMerged`.
 */
export async function enqueue(deps: TrainDeps, service: Service, team: string, projectRef: ProjectRef, input: EnqueueCall, result = false, source?: EnqueueSource): Promise<Change> {
  const parsed = records.parsePrUrl(input.prUrl);
  if (!parsed) throw err("invalid", `${input.prUrl} is not a ${HOSTS.github.key} pull request URL.`, `Pass ${githubPrExample}.`);
  const prUrl = pullUrl(parsed.repo.toLowerCase(), parsed.number);
  const { name } = hostOf(parsed.repo);
  if (!(await connected(service, team, parsed.repo))) {
    throw err("invalid", `fleetd isn't connected to ${name}, so ${prUrl} can't go on the train.`, `connect ${name} first, then enqueue it again.`);
  }
  const { db, clock } = service;
  const pass = (pull?: Pull, unread = false) => db.transaction(team, (tx) => decide(tx, { service, team, deps }, projectRef, input, result, pull, unread, source));
  let decided = await pass();
  if ("read" in decided) {
    let pull: Pull | undefined;
    try {
      pull = await deps.github.pull(service, team, parsed.repo.toLowerCase(), parsed.number);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      // A Change already queued, enqueued again: returned as it is, and the step's refresh reads it again.
      if (!decided.again) throw unreadPr(prUrl, parsed.repo, error, why);
      console.warn(`train: ${prUrl}, enqueued again, not read from ${name}: ${why}`);
    }
    decided = await pass(pull, pull === undefined);
  }
  if ("redirect" in decided) return enqueue(deps, service, team, projectRef, { ...input, prUrl: decided.redirect }, result, source);
  if ("error" in decided) throw decided.error;
  if ("read" in decided) throw new Error("the PR was read and the enqueue still asked for it");
  return decided.change;
}

/**
 * The lead call `change_enqueue`: the Change and what the lead does next. One GitHub's rate limit holds is made by
 * itself once the limit lifts (`ENQUEUE_JOB`), and the lead is told so: nothing is dropped, nothing to do again.
 */
export async function changeEnqueue(deps: TrainDeps, service: Service, team: string, projectRef: ProjectRef, input: EnqueueCall, caller?: LeadCaller): Promise<{ change: Change; next: string }> {
  // Automatic train work calls enqueue directly. Explicit lead work keeps its source even across a rate-limit retry.
  const source = { direct: caller && await service.db.transaction(team, tx => orderSender(tx, caller)) };
  let change: Change;
  try {
    change = await enqueue(deps, service, team, projectRef, input, false, source);
  } catch (error) {
    const at = (error as { retryAtMs?: unknown }).retryAtMs;
    if (error instanceof ToolError && typeof at === "number") {
      const inSeconds = Math.max(Math.ceil((at - service.clock.now()) / 1000), 1);
      await service.db.transaction(team, (tx) => addJob(tx, ENQUEUE_JOB, { projectRef, input, source }, inSeconds));
    }
    throw error;
  }
  let report = "";
  if (failedChecks(change)) {
    const { changeId, repo, prNumber, headSha, lastError } = change;
    const pull = await deps.github.pull(service, team, repo, prNumber).catch(() => undefined);
    if (!pull) return { change, next: "Could not read the PR. Try again shortly." };
    if (pull.merged || pull.state !== "open") return { change, next: "The PR is no longer open." };
    if (pull.head.sha.toLowerCase() !== headSha) return { change, next: "The head moved. The train will check the new head." };
    if (pull.draft || isHeld(pull)) return { change, next: pull.draft ? "The PR is a draft." : "The PR is on hold." };
    const checks = await recheckCi(deps, service, team, change, pull).catch(() => undefined);
    if (!checks) return { change, next: "Could not read CI. Try again shortly." };
    if (checks.kind === "red") return { change, next: `CI still fails on ${checks.runs.map(r => r.name).join(", ")}.` };
    if (checks.kind !== "green") return { change, next: "CI is still running or waiting for checks to report." };
    change = await service.db.transaction(team, async tx => {
      await lock(tx, `gate:${changeId}`);
      const now = await records.get(tx, changeId, true);
      if (!now || now.headSha !== headSha || now.lastError !== lastError || !failedChecks(now)) return now ?? change;
      const ready = await setReady({ tx, team, service, deps }, now, []);
      return one(tx, ready ?? now);
    });
    if (change.headSha === headSha && change.state === "ready") report = "CI passed. ";
  }
  // Where people merge its bot's PRs, the lead is told the train never merges it unless its rules let it.
  const whoMerges = deps.host.whoMerges;
  const people = whoMerges === undefined ? false : await service.db.transaction(team, async (tx) => (await whoMerges(tx, projectRef)).merges === "people").catch(() => false);
  return { change, next: report + changeNext(change, people) };
}

/**
 * `ENQUEUE_JOB`: a lead's enqueue GitHub's rate limit held, once the limit lifted. Held again, it waits again (the
 * jobs' `retryAtMs`); refused now, the lead hears why, as from its own call.
 */
export const enqueueJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { projectRef, input, source = {} } = job.data as { projectRef: ProjectRef; input: EnqueueCall; source?: EnqueueSource };
    try {
      const change = await enqueue(deps, service, team, projectRef, input, false, source);
      console.info(`train: ${input.prUrl} enqueued once GitHub's rate limit lifted: ${change.changeId}`);
    } catch (error) {
      if (!(error instanceof ToolError) || error.code === "failed") throw error;
      await service.db.transaction(team, (tx) => wake(tx, service.clock, projectRef, prRefused(input.prUrl, input.taskId ?? "its lead", error.message, error.fix)));
    }
  });

/** Only a signed-in person's device, on this Change's machine. No lead call or GitHub label sets priority.
 * The row lock serializes toggles with each other and train writes. The next step, audit and flag commit together. */
export const prPriority: Tool<"pr_priority"> = async ({ tx, clock, caller }, { repo, number, urgent }) => {
  if (!isHuman(caller) || !caller.person) throw new ToolError("forbidden", "Only a person may mark a PR urgent.", "Sign in to the app and change the PR's priority in the queue.");
  number = await canonical(tx, repo, number);
  // Several bots can share a repo; its train may also have been handed on when a bot was archived.
  const train = await records.train(tx, repo);
  if (train) requireRole(caller, "operate", train.projectRef.machineId);
  const open = await records.openFor(tx, repo, number);
  const current = open && await records.get(tx, open.changeId, true);
  if (!current || records.TERMINAL_STATES.includes(current.state)) throw err("not_found", `${repo}#${number} isn't on the merge train.`);
  requireRole(caller, "operate", current.projectRef.machineId);
  if (!!current.urgent !== urgent) {
    const { urgent: _, ...rest } = current;
    await records.put(tx, { ...rest, ...(urgent ? { urgent: true } : {}), updatedAt: isoMs(clock.now()) });
    await scheduleStep(tx, current.repo, clock.now());
  }
  return { urgent, next: urgent ? "This PR goes first when it can run. Its reviews and checks still apply." : "This PR is back in normal order." };
};

/**
 * A person pressed Merge on a Change that waits for them (the hub's `askMerge`): kept on it with the patch they saw, so
 * new work needs a new press, and the repo's step takes it now. It merges as any other does, with every check the train
 * makes. Pressed twice is pressed once: its row is locked from the look to the write.
 */
async function askMerge(tx: Tx, clock: Clock, repo: string, number: number, by: PersonRef): Promise<void> {
  const name = isOwn(number) ? `${repo} ${changeLabel(number)}` : `${repo}#${number}`;
  const open = await records.openFor(tx, repo, number);
  const change = open && (await records.get(tx, open.changeId, true));
  if (!change || records.TERMINAL_STATES.includes(change.state)) throw err("not_found", `${name} isn't waiting to be merged.`, "It may have been merged or closed: reload it.");
  if (askedToMerge(change)) return;
  const held = heldFor(change);
  const { patchId } = change;
  if (held !== "person" || patchId === undefined) {
    const host = hostOf(repo).name;
    if (held === "approval") throw err("failed", `${name} needs an approval on ${host} first.`, `Approve it on ${host}: fleetd merges it then.`);
    if (held === "hold") throw err("failed", `${name} is on hold.`, `Take the \`hold\` label off it on ${host} first.`);
    throw err("failed", `${name} isn't ready to merge yet.`, "The chat says when it is.");
  }
  if (await openThread(tx, repo, number)) throw err("failed", `${name} has an open review thread.`, "Wait for the writer’s reply and resolve the thread first.");
  if (!(await records.mergeReady(tx, [change])).has(change.changeId)) throw err("failed", `${name}'s checks haven't passed yet.`, "The chat says when it is ready to merge.");
  await update(tx, clock, change.changeId, ["ready"], (c) => {
    const { lastError: _, mergeRule: _rule, ...rest } = c;
    return { ...rest, mergeAsked: { by, at: isoMs(clock.now()), patchId } };
  });
  await scheduleStep(tx, change.repo, clock.now());
}

/** Whether the caller may press Merge on a PR of the project: a signed-in person who may operate it, never a lead, an agent or an automation. */
export const mayMerge = (caller: Caller, project: ProjectRef): boolean => isHuman(caller) && caller.person !== undefined && allows(caller, "operate", project.machineId);

/** `pr_merge`: the person's press, on the PR's own bot (several may share a repo). */
export const prMerge: Tool<"pr_merge"> = async ({ tx, clock, caller }, { repo, number }) => {
  number = await canonical(tx, repo, number);
  const project = (await records.openFor(tx, repo, number))?.projectRef ?? (await records.train(tx, repo))?.projectRef;
  if (!project) throw err("not_found", `No bot of this workspace lands PRs on ${repo}.`, "pr_list shows a bot's PRs.");
  requireRole(caller, "operate", project.machineId);
  if (caller.person === undefined || !mayMerge(caller, project)) {
    throw new ToolError("forbidden", "Only a person may merge this PR.", "Don't merge it or ask another agent to: the person presses Merge in the chat or on the PR.");
  }
  await askMerge(tx, clock, repo, number, { personId: caller.person.personId, name: whoOf(caller) });
  return { asked: true, next: `fleetd is merging ${repo}${isOwn(number) ? " " : ""}${changeLabel(number)}.` };
};

/** `changes_list`: newest first, each with its place in its queue, what the caller may read. */
export async function changesList(tx: Tx, host: TrainHost, caller: Caller, input: ChangesListInput): Promise<ChangesListOutput> {
  const { projectRef, repo, state } = input;
  const limit = input.limit ?? 50;
  if (projectRef) requireRole(caller, "read", projectRef.machineId);
  const listed = await records.list(tx, {
    limit: projectRef ? limit + 1 : 1000,
    ...(projectRef ? { projectRef } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(state !== undefined ? { state } : {}),
  });
  const all = (await records.positioned(tx, listed)).filter((c) => allows(caller, "read", c.projectRef.machineId));
  const truncated = all.length > limit;
  return {
    changes: truncated ? all.slice(0, limit) : all,
    next: truncated ? "Narrow the list with projectRef, repo or state." : "Only the train merges; events_wait for pr.merged.",
    ...(truncated ? { truncated: true } : {}),
  };
}
