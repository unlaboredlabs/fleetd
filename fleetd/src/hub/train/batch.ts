// Batches: two or more ready Changes into one base, each reviewed for its
// current patch and green on its own head by its fast set and by the checks the batch's CI skips, up to `BATCH_MAX`
// in queue order, merged together after one CI run. The train builds the batch on GitHub: its scratch branch at the
// base, each member's head merged into it in order, and one PR for it. Green, the train posts `fleetd/train` on that
// head and squash-merges the batch PR pinned to it; each member is then closed with a link and the `merged` label. Red, timed out or refused,
// every member goes alone. The next pass's sweep deletes the scratch branch, which closes a batch PR left open.
import { hostOf, prUrl } from "../../shared/git_host.ts";
import type { Change, ChangeState } from "../../shared/contracts.ts";
import { BATCH_MARKER, batchHeads, type CheckRun, type CommitStatus, GhError, githubWhy, held, labelled, latest, MERGED_LABEL, NEXT_LABEL, type Pull } from "./github.ts";
import { batchMade, stopRuns } from "./batch_runs.ts";
import { hostApi, supported } from "./host_api.ts";
import { heldPass } from "./held.ts";
import * as next from "./next.ts";
import * as person from "./person.ts";
import { fixesFirst, fixesRed } from "./red_fix.ts";
import { DRAFT, errorText, WAIT_CI, WAIT_OWN_RED, WAITING } from "./records.ts";
import { conflicted, earlyMigration, REGENERATING } from "./regen.ts";
import { restack, waitingForBase } from "./restack.ts";
import { Fast, isRed, short, statusRuns } from "./rules.ts";
import type { Between, Train } from "./service.ts";
import { rerunStale } from "./stale.ts";
import { notRun, stallWhy, timeAlone } from "./stall.ts";
import { landedUntested, watchFinished, watchMerge } from "./watch.ts";

const BATCH_MAX = 8;

import { BASE_MOVED, approvalNote, HELD, heldFor, LEFT_OUT, LINE_STOPPED, PASSED_WAITING, passedWaiting, RAN_OUT_WAITING, peopleNote, RULES_HELD } from "./notes.ts";

export { HELD, LEFT_OUT, PEOPLE } from "./notes.ts";

/** How hubs before D642 held a ready PR in a repo with no CI: a note of theirs still shown clears. */
const NO_CI_HELD = "held: this repo has no CI";
/** Why a PR no CI runs on goes on its own: it merges on its review (D642), and a batch would have no checks to land on. */
export const NO_CI_ALONE = "no CI runs on it, so it merges alone once its review approves it";
/** Why PRs go one at a time where CI runs on their own branches and not on a batch's: a batch would wait for nothing. */
export const NO_BATCH_CI = "no CI runs on a batch in this repo, so each PR merges alone on its own checks";
/** Why the others wait for a red base's fix (red_fix.ts): it goes first, alone, so no other PR's failure holds it. */
export const RED_FIX_ALONE = "it fixes the red base, so it merges first, on its own";
const MEMBER_LEFT = "a PR left the batch while it formed; the next pass forms it again";
const NOT_CLOSED = "landed, but its PR is not closed yet";
/** GitHub's own colour for a merged PR. */
const MERGED_COLOR = "8250df";
const MERGED_ABOUT = "Merged by the fleetd merge train in a batch commit";
/** The trailer that names a Change on the squash that lands it (contracts `metrics::CHANGE_TRAILER`). */
export const CHANGE_TRAILER = "Fleetd-Change";

const named = (names: string[]) => names.map((n) => `\`${n}\``).join(", ");

/** Why a ready PR's own head keeps it out of a batch, by its fast set and the checks the batch skips; undefined: it may join. */
export function ownChecks(runs: CheckRun[], statuses: CommitStatus[], fast: Fast | undefined, batch: string[]): string | undefined {
  return ownVerdict(runs, statuses, fast, batch).why;
}

/** A check that failed on a PR's own head, with its log (the run's page, the status's target). */
export type Red = { name: string; url?: string };
type HeadChecks = { why?: string; red: Red[]; pending?: boolean; empty?: boolean };

/** `ownChecks`, with the checks of it that failed. */
function ownVerdict(runs: CheckRun[], statuses: CommitStatus[], fast: Fast | undefined, batch: string[]): HeadChecks {
  // Statuses alone are its checks only where the fast set names them (`Train.statusRuns` stands the others in).
  if (runs.length === 0 && (statuses.length === 0 || (fast?.set.length ?? 0) === 0)) return { why: "its own head has no checks yet", red: [], empty: true };
  const judged = ownJudged(runs, fast, batch);
  const red: Red[] = judged.filter(isRed).map((r) => (r.html_url ? { name: r.name, url: r.html_url } : { name: r.name }));
  const set = fast?.set ?? [];
  const wanted: string[] = [];
  for (const name of [...set, ...batch]) if (!wanted.includes(name) && !runs.some((r) => next.gatedName(name, r.name))) wanted.push(name);
  const missing: string[] = [];
  for (const name of wanted) {
    const status = statuses.find((s) => s.context === name);
    if (status?.state === "success") continue;
    if (status?.state === "failure" || status?.state === "error") red.push(status.target_url ? { name, url: status.target_url } : { name });
    else missing.push(name);
  }
  const running = judged.filter((r) => r.status !== "completed").map((r) => r.name);
  if (red.length > 0) return { why: `its own head's ${named(red.map((r) => r.name))} failed`, red, pending: running.length > 0 || missing.length > 0 };
  if (running.length > 0) return { why: `its own head's ${named(running)} still running`, red };
  if (missing.length > 0) return { why: `its own head hasn't reported ${named(missing)} yet`, red };
  return { red };
}

/** The runs of `runs` that `ownChecks` judges a PR's own head by. */
function ownJudged(runs: CheckRun[], fast: Fast | undefined, batch: string[]): CheckRun[] {
  const cancelled = (r: CheckRun) => r.conclusion === "cancelled";
  const skippedByBatch = (r: CheckRun) => batch.some((n) => next.gatedName(n, r.name));
  if (fast && fast.set.length > 0) return runs.filter((r) => skippedByBatch(r) || (fast.holds(r.name) && !cancelled(r)));
  return fast ? runs.filter((r) => skippedByBatch(r) || !cancelled(r)) : runs;
}

/** A clean review is bound to the Change's current patch: nothing else lets the train take it. */
export const reviewed = (c: Change) => c.patchId !== undefined && c.reviews.some((r) => r.blocking === 0 && r.patchId === c.patchId && r.prHeadSha === c.headSha);

/**
 * The batch PR a Change landed in. `found`: read back from GitHub after a restart or a failed call, the batch PR's base
 * and the head its CI passed on, so a merge whose watch never began is watched as its members finish (`watchFinished`).
 */
export type Landed = { prNumber: number; mergedSha: string; members: number[]; found?: { base: string; tested: string } };

/** A ready Change and its PR as this pass read it. */
export type Candidate = { change: Change; pull: Pull };

/** A batch PR in CI, or (`lone`) a PR in CI alone at its rebased head, which batches stack on. */
export type Stage = { pr: number; sha: string; title: string; members: Candidate[]; added: number; lone: boolean };

const own = (s: Stage) => s.members.slice(s.members.length - s.added);
const stageName = (s: Stage) => (s.lone ? `#${s.pr}` : `batch #${s.pr}`);

/** How a batch in CI failed to pass: its CI (`ranOut`: what ran out, where it was time alone), still in CI this long after the one ahead passed, or the `hold` label on some of its PRs. */
type Failed = { kind: "ci"; what: string; ranOut?: string } | { kind: "late"; waitMs: number } | { kind: "held"; ids: string[] };
const failedWhat = (f: Failed) => (f.kind === "held" ? "had a PR that got the `hold` label" : f.kind === "ci" ? `didn't pass: its CI ${f.what}` : `was still in CI ${Math.floor(f.waitMs / 1000)} s after the one ahead passed`);

/** Why a batch whose CI passed didn't land. */
type Unlanded =
  | { kind: "members"; ids: string[]; why: string }
  | { kind: "refused"; why: string }
  | { kind: "failed"; why: string }
  | { kind: "unknown"; why: string }
  | { kind: "moved"; why: string };

const followerName = (k: number) => `${k}/train/batch`;

/** The scratch branch names under `<prefix>train/` of every batch a train of `depth` may have in CI. */
export function batchNames(depth: number): string[] {
  const out = ["batch"];
  for (let k = 1; k < Math.max(depth, 1); k++) out.push(followerName(k));
  return out;
}

function batchTitle(members: Candidate[]): string {
  const parts = members.map((m) => {
    const t = m.pull.title.trim();
    return t === "" ? `#${m.change.prNumber}` : `${t} (#${m.change.prNumber})`;
  });
  const title = `batch: ${parts.join("; ")}`;
  const chars = [...title];
  return chars.length > 250 ? `${chars.slice(0, 249).join("")}…` : title;
}

const memberLines = (members: Candidate[]) => members.map((m) => `- #${m.change.prNumber} ${m.pull.title.trim()}`).join("\n");

/** The trailer that names a Change on the squash that lands it, `Fleetd-Change: X12 (T45, W9)`. */
export function changeTrailer(c: Change): string {
  return `${CHANGE_TRAILER}: ${c.changeId} (${c.taskId !== undefined ? `${c.taskId}, ` : ""}${c.workstreamId})`;
}

/**
 * A squash message's body with the Changes' trailers last, in its own trailer block when it ends with one, and before
 * them the `fixes` lines it doesn't say yet (an issue's order's `Fixes #N`, hub/issues): GitHub closes the issue from the
 * commit, which a PR landed in a batch needs, since GitHub shows it Closed, not Merged.
 */
export function withTrailers(raw: string, changes: Change[], fixes: string[] = []): string {
  const trailers = changes.map(changeTrailer);
  let body = raw.replaceAll("\r\n", "\n").trim();
  const missing = fixes.filter((f, i) => fixes.indexOf(f) === i && !body.includes(f));
  if (missing.length > 0) body = body === "" ? missing.join("\n") : `${body}\n\n${missing.join("\n")}`;
  const last = body.split("\n\n").at(-1) ?? "";
  const block =
    last !== "" &&
    last.split("\n").every((l) => {
      const at = l.indexOf(": ");
      if (at < 0) return false;
      const token = l.slice(0, at);
      return token !== "" && l.slice(at + 2).trim() !== "" && /^[A-Za-z0-9-]+$/.test(token);
    });
  if (body === "") return trailers.join("\n");
  return block ? `${body}\n${trailers.join("\n")}` : `${body}\n\n${trailers.join("\n")}`;
}

function batchBody(base: string, members: Candidate[]): string {
  const numbers = members.map((m) => `#${m.change.prNumber}@${m.change.headSha}`);
  return (
    `The fleetd merge train's batch: these ready PRs, each reviewed at its current patch and green on its own, ` +
    `merged onto ${base} in queue order and tested by this PR's one CI run. Once this merges, each is closed ` +
    `with a link here. Red CI sends each through the train alone.\n\n${memberLines(members)}\n\n${BATCH_MARKER} ${numbers.join(" ")}\n`
  );
}

/** `<prefix>train/<name>` in the namespace of the repo's checkout in the train's project; undefined when unreadable. */
export async function scratchBranch(t: Train, change: Change, name: string): Promise<string | undefined> {
  const checkout = t.trainCheckout(change.repo, change.projectRef);
  const prefix = await t.host.branchPrefix(checkout);
  return prefix === undefined ? undefined : `${prefix}train/${name}`;
}

/** `<prefix>train/` of the repo's checkout in the project that owns its train. */
export async function scratchPrefix(t: Train, repo: string): Promise<string | undefined> {
  if (t.options.bench?.privateGit) return undefined;
  const owner = t.records.train(repo)?.projectRef;
  if (!owner) return undefined;
  const prefix = await t.host.branchPrefix(t.trainCheckout(repo, owner));
  return prefix === undefined ? undefined : `${prefix}train/`;
}

/**
 * After refresh: a batch of the ready Changes into the first one's base that are green on their own heads, or the
 * first one alone. True when it took or settled one. `fleetd:next` goes on the one taken alone and off every other.
 */
export async function next_(t: Train, repo: string): Promise<boolean> {
  const ready = t.records.inTrain(repo, ["reviewing", "ready"]).filter((c) => c.state === "ready" || rereviewing(t, c));
  const [cands, settled] = await candidates(t, repo, urgentFirst(fixesFirst(t, ready)));
  await heldPass(t, repo);
  next.pruneHeads(t, repo);
  const head = cands[0];
  if (!head) {
    await next.relabel(t, repo, [], []);
    return settled;
  }
  const base = head.pull.base.ref;
  const members: Candidate[] = [];
  const left: [Candidate, string][] = [];
  const reds = new Map<string, Red[]>();
  const single = head.change.urgent === true ? "it is marked urgent" : fixesRed(t, head.change) ? RED_FIX_ALONE : (await t.withoutCi(head.change, base)) ? NO_CI_ALONE : await t.oneAtATime(repo, base);
  if (single !== undefined) {
    // No batch: each PR merges as itself.
    for (const c of cands.slice(1)) left.push([c, `${head.change.changeId} goes first: ${single}`]);
  } else if (cands.length >= 2) {
    for (const c of cands) {
      let why: string | undefined;
      if (members.length === BATCH_MAX) why = `the batch is full (${BATCH_MAX} PRs)`;
      else if (c.pull.base.ref !== base) why = `it merges into ${c.pull.base.ref}, and this batch into ${base}`;
      else {
        const own = await ownCiRed(t, repo, c.change, base);
        if (own.red.length > 0) reds.set(c.change.changeId, own.red);
        why = own.why;
      }
      if (why === undefined) members.push(c);
      else left.push([c, why]);
    }
  }
  if (members.length >= 2 && !(await t.batchHasCi(members.map((m) => m.change), base, "batch"))) {
    for (const m of members.splice(0)) if (m !== head) left.push([m, `${head.change.changeId} goes first: ${NO_BATCH_CI}`]);
  }
  if (members.length < 2) {
    // Alone: the head goes, and every other PR waits for it.
    const own = left.find(([c]) => c.change.changeId === head.change.changeId);
    const alone = own ? `${head.change.changeId} goes alone first, as ${own[1]}` : `${head.change.changeId} goes alone first: no other ready PR could join it`;
    for (const m of members) left.push([cands.find((c) => c.change.changeId === m.change.changeId) ?? head, alone]);
  }
  const taken = members.length >= 2 ? members : [head];
  for (const c of cands) {
    const why = taken.some((x) => x.change.changeId === c.change.changeId) ? undefined : left.find(([l]) => l.change.changeId === c.change.changeId)?.[1];
    leftOut(t, repo, c.change, why);
    // One that goes alone is told by its CI instead.
    const red = reds.get(c.change.changeId);
    if (why !== undefined && red) await tellOwnRed(t, c.change, red);
  }
  // A PR its own CI already tested on the base as it is now needs no label.
  const tested = members.length < 2 && (await testedAlone(t, head.change, head.pull));
  const wanted: [number, boolean][] = members.length >= 2 || tested ? [] : [[head.change.prNumber, labelled(head.pull, NEXT_LABEL)]];
  const kept = members.map((m) => m.change.prNumber);
  if (tested) kept.push(head.change.prNumber);
  await next.relabel(t, repo, wanted, kept);
  if (members.length >= 2) await takeBatch(t, repo, base, members);
  else await t.take(head.change);
  return true;
}
export { next_ as next };

/** The ready Changes the train may take now, in order, with their PRs; settles what moved meanwhile. */
export async function candidates(t: Train, repo: string, ready: Change[]): Promise<[Candidate[], boolean]> {
  const out: Candidate[] = [];
  let settled = false;
  for (let change of ready) {
    let pull: Pull;
    try {
      pull = await t.readPull(repo, change.prNumber);
    } catch (error) {
      readyError(t, change, (error as Error).message);
      continue;
    }
    if (pull.merged) {
      if (await t.mergedOnGitHub(change, pull)) settled = true;
      continue;
    }
    if (pull.state !== "open") {
      try {
        await t.closed(change);
      } catch (error) {
        readyError(t, change, (error as Error).message);
      }
      settled = true;
      continue;
    }
    // A re-review whose head moved is refresh's to send to the gate.
    if (change.state === "reviewing" && pull.head.sha.toLowerCase() !== change.headSha) continue;
    if (pull.head.sha.toLowerCase() !== change.headSha) {
      try {
        await t.readyMoved(change, pull);
      } catch (error) {
        readyError(t, change, (error as Error).message);
      }
      settled = true;
      const moved = t.records.get(change.changeId);
      if (moved && moved.headSha === pull.head.sha.toLowerCase() && (moved.state === "ready" || rereviewing(t, moved))) change = moved;
      else continue;
    }
    if (!reviewed(change) && change.state === "ready") {
      const reviewing = t.update(change.changeId, ["ready"], (c) => ({ ...c, state: "reviewing" }));
      if (reviewing) await t.toGate(reviewing);
      settled = true;
      continue;
    }
    const restacked = await restack(t, change, pull, "merge");
    if (restacked === "held") continue;
    if (restacked) {
      t.invalidatePull(repo, change.prNumber);
      settled = true;
      continue;
    }
    const waiting = await next.waitingOn(t, change);
    const decided = await t.mergeDecision(change);
    t.noteDecision(change, decided);
    let hold: string | undefined;
    if (pull.draft) hold = DRAFT;
    // A hold comes first: a Merge button on a PR someone holds would only say so once pressed.
    else if (held(pull)) hold = HELD;
    else if (decided.by === "person") hold = peopleNote(repo);
    else if (waiting) hold = waiting.note;
    else hold = await person.ruled(t, change, pull.base.ref);
    const shown = change.lastError;
    const ours = [DRAFT, peopleNote(repo), HELD, approvalNote(repo)];
    const wasWaiting = (shown?.startsWith(next.WAITING_ON) || shown?.startsWith(NO_CI_HELD) || shown?.startsWith(RULES_HELD) || shown?.startsWith(LINE_STOPPED)) ?? false;
    if (hold !== shown && (hold !== undefined || wasWaiting || (shown !== undefined && ours.includes(shown)))) {
      t.update(change.changeId, ["ready"], (c) => {
        const { lastError: _, ...rest } = c;
        return hold === undefined ? rest : { ...rest, lastError: errorText(hold) };
      });
    }
    if (hold === peopleNote(repo) || hold === HELD || hold === approvalNote(repo)) await person.waits(t, change, pull, hold);
    else if (hold?.startsWith(RULES_HELD)) await person.ruleWaits(t, change, hold);
    if (hold !== undefined) continue;
    // Regenerated first, or still being regenerated: its new head comes through as a push.
    if (await earlyMigration(t, change, pull)) continue;
    out.push({ change, pull });
  }
  return [out, settled];
}

function readyError(t: Train, change: Change, message: string): void {
  const why = errorText(`${hostOf(change.repo).name}: ${message}`);
  t.update(change.changeId, ["ready"], (c) => ({ ...c, lastError: why }));
}

/** Why the Change's own head keeps it out of a batch into `base`; undefined when it may join. */
export async function ownCi(t: Train, repo: string, change: Change, base: string): Promise<string | undefined> {
  return (await ownCiRed(t, repo, change, base)).why;
}

/** `ownCi`, with the checks that failed on the head. */
export async function ownCiRed(t: Train, repo: string, change: Change, base: string): Promise<HeadChecks> {
  let runs: CheckRun[];
  try {
    runs = await hostApi(t, repo).checkRuns(repo, change.headSha, base);
    runs = [...runs, ...(await t.statusRuns(repo, change.headSha, base, runs.length > 0))];
  } catch (error) {
    return { why: `its checks could not be read: ${hostOf(repo).name}: ${(error as Error).message}`, red: [] };
  }
  const fast = await t.fast(repo, base);
  const workflows = await next.workflows(t, repo, base);
  if (!workflows) return { why: "its workflows could not be read for the checks a batch skips", red: [] };
  const sha = change.headSha;
  const skipWhy = await next.rerunCancelledSkips(t, repo, sha, runs, workflows.batch);
  if (skipWhy !== undefined) return { why: skipWhy, red: [] };
  runs = next.provenRuns(runs, workflows.batch);
  const batch = next.batchNames(workflows);
  // A check of the fast set whose job its tree doesn't define can't run on its head: the batch's CI decides it.
  if (fast) {
    const unrun = fast.set.filter((n) => !batch.includes(n) && !runs.some((r) => next.gatedName(n, r.name)));
    if (unrun.length > 0) {
      const gone = await next.undefinedAt(t, repo, base, sha, unrun);
      fast.set = fast.set.filter((n) => !gone.includes(n));
    }
  }
  // Not all the base requires is known: what is, and what the repo's file names, is waited for beside every check on the head.
  const known = fast ? [] : await t.namedChecks(repo, base);
  const must = [...batch, ...known.filter((n) => !batch.includes(n))];
  const unrun = [...(fast?.set ?? []), ...must].some((n) => !runs.some((r) => next.gatedName(n, r.name)));
  let statuses: CommitStatus[] = [];
  if (unrun || runs.length === 0) {
    try {
      statuses = await hostApi(t, repo).statuses(repo, change.headSha);
    } catch (error) {
      return { why: `its statuses could not be read: ${hostOf(repo).name}: ${(error as Error).message}`, red: [] };
    }
  }
  const verdict = ownVerdict(runs, statuses, fast, must);
  if (workflows.label.length && t.gate.collecting?.(change)) {
    const label = next.labelled(t, repo, change.prNumber, t.nextLabels.labelled.get(repo)?.has(change.prNumber) ?? false);
    if (next.unprovenSkips(runs, { label, gate: { kind: "checks", names: workflows.label } }).length) verdict.pending = true;
  }
  // Still running, none failed: a check GitHub left pending under a finished run goes again (`rerunStale`).
  const judged = ownJudged(runs, fast, batch);
  if (verdict.why !== undefined && !judged.some(isRed)) {
    const stale = await rerunStale(t, repo, sha, judged);
    if (stale) return { why: stale.why, red: verdict.red };
  }
  // Green: a later red head is told again (`tellOwnRed`).
  if (verdict.why === undefined) {
    const wasRed = t.records.wait(change.changeId, WAIT_OWN_RED) !== undefined;
    t.records.endWait(change.changeId, WAIT_OWN_RED);
    if (wasRed) mergeableMoved(t, change);
  }
  return verdict;
}

/** One a person merges went red, or green again: it is no longer theirs to merge, or is once more. */
function mergeableMoved(t: Train, change: Change): void {
  if (heldFor(change) === "person") t.sayHeld(change, "person");
}

/**
 * Tells the author of a ready Change left out of the batch for its own head's red checks (`red`, each with its log):
 * the train never takes that head, and a writer done with its PR hears of nothing else. Once per head, kept in the
 * hub's database (`train_waits` kind `own_red`), so a restart never tells one again. `what` when it is out of the line
 * for another reason.
 */
export async function tellOwnRed(t: Train, change: Change, red: Red[], what = "the merge train leaves it out of every batch"): Promise<void> {
  const head = change.headSha;
  if (!t.records.startWait(change, WAIT_OWN_RED, head, t.nowMs(), "told")) return;
  mergeableMoved(t, change);
  const url = red.find((r) => r.url)?.url;
  const log = url ? ` (log: ${url})` : "";
  const names = named(red.map((r) => r.name));
  await t.tellAuthor(change, `${what}: its own head's ${names} failed on ${short(head)}${log}`);
}

/** Records why this pass left a ready Change out of the batch (`LEFT_OUT`); undefined clears an earlier reason. */
function leftOut(t: Train, repo: string, change: Change, why: string | undefined): void {
  const shown = change.lastError;
  const ours = shown?.startsWith(LEFT_OUT) ?? false;
  const note = why !== undefined ? `${LEFT_OUT}${why}` : undefined;
  if (why !== undefined) console.info(`train: ${repo}#${change.prNumber} (${change.changeId}) left out of the batch: ${why}`);
  if (note === shown || (note === undefined && !ours)) return;
  t.update(change.changeId, ["ready"], (c) => {
    const { lastError: _, ...rest } = c;
    return note === undefined ? rest : { ...rest, lastError: errorText(note) };
  });
}

/** Deletes the train's scratch branches: no batch is in flight between passes, so any left is a leftover. */
export async function sweepScratch(t: Train, repo: string): Promise<void> {
  if (t.scratchSwept.has(repo) && !t.scratchDirty.has(repo)) return;
  const prefix = await scratchPrefix(t, repo);
  if (prefix === undefined) return;
  let branches: string[];
  try {
    branches = await hostApi(t, repo).matchingBranches(repo, prefix);
  } catch {
    return;
  }
  let allDeleted = true;
  for (const branch of branches) {
    try {
      await hostApi(t, repo).deleteBranch(repo, branch);
    } catch (error) {
      allDeleted = false;
      t.warnHourly([`train: scratch branch ${branch} of ${repo} not deleted`], (error as Error).message, `train: scratch branch ${branch} of ${repo} not deleted: ${(error as Error).message}`);
    }
  }
  if (allDeleted) {
    t.scratchDirty.delete(repo);
    t.scratchSwept.add(repo);
  }
}

/** A Change in review, approved at an earlier patch, whose re-review is at work: it may go through the train meanwhile. */
export function rereviewing(t: Train, change: Change): boolean {
  return (
    change.state === "reviewing" &&
    !t.gate.collecting?.(change) &&
    !t.overdueReview(change) &&
    change.patchId !== undefined &&
    change.reviews.some((r) => r.blocking === 0 && (r.patchId !== change.patchId || r.prHeadSha !== change.headSha)) &&
    t.gateRereview(change)
  );
}

/** Urgent Changes first, preserving relative order within urgent and non-urgent. */
export function urgentFirst(ready: Change[]): Change[] {
  const urgent = ready.filter((c) => c.urgent === true);
  if (urgent.length === 0) return ready;
  return [...urgent, ...ready.filter((c) => c.urgent !== true)];
}

/** Back in place, with `why` as their last error: to ready, or to review for one whose re-review is not done. */
function release(t: Train, members: Candidate[], why: string): void {
  for (const m of members) {
    t.update(m.change.changeId, ["rebasing", "ci", "merging"], (c) => ({ ...c, state: reviewed(c) ? "ready" : "reviewing", lastError: errorText(why) }));
  }
}

/** The `members` of `stage` back in place at once, those that got the `hold` label (`ids`) held: the next pass goes without them. */
function releaseHeld(t: Train, stage: Stage, members: Candidate[], ids: string[]): void {
  const isIn = (m: Candidate) => ids.includes(m.change.changeId);
  for (const m of members.filter(isIn)) t.stepAside(m.change);
  const named = stage.members.filter(isIn).map((m) => `#${m.change.prNumber}`).join(", ");
  release(t, members.filter((m) => !isIn(m)), `${named} got the \`hold\` label while ${stageName(stage)} was in CI; it forms again without it`);
}

/** Moves each member from `from` to `to`; the ones that were not in it any more are left out. */
function advance(t: Train, members: Candidate[], from: ChangeState, to: ChangeState): Candidate[] {
  return members.flatMap((m) => {
    const change = t.update(m.change.changeId, [from], (c) => ({ ...c, state: to }));
    return change ? [{ change, pull: m.pull }] : [];
  });
}

/** Move ready PRs and active re-reviews together, in the order they were picked for the batch. */
function startBatch(t: Train, members: Candidate[]): Candidate[] {
  return members.flatMap((m) => {
    const from = m.change.state;
    return from === "ready" || from === "reviewing" ? advance(t, [m], from, "rebasing") : [];
  });
}

/** Each member alone, in order, released to ready first with `why`; one handed back to ready stops the rest. */
async function alone(t: Train, members: Candidate[], why: string): Promise<void> {
  release(t, members, why);
  for (const m of members) {
    const { repo, changeId } = m.change;
    // Each solo retry is a new turn. Let the next train pass take a runnable urgent PR first.
    const urgent = t.records.inTrain(repo, ["reviewing", "ready"]).filter((c) => c.urgent && (c.state === "ready" || rereviewing(t, c)));
    const [eligible] = await candidates(t, repo, urgent);
    if (eligible.length > 0) return;
    const ready = t.records.get(changeId);
    if (ready && !ready.urgent && (ready.state === "ready" || rereviewing(t, ready))) {
      await t.take(ready);
      const after = t.records.get(changeId);
      if (after && (after.state === "ready" || rereviewing(t, after))) return;
    }
  }
}

/** Makes `branch` the base with each member's head merged in, in order, on GitHub. The batch's head and its members. */
async function buildBatch(t: Train, repo: string, base: string, branch: string, members: Candidate[]): Promise<[string, Candidate[]]> {
  let head = await hostApi(t, repo).branchSha(repo, base);
  t.scratchDirty.add(repo);
  t.batchesDirty.add(repo);
  supported(await hostApi(t, repo).createBranch(repo, branch, head), "make a branch to test PRs together");
  const kept: Candidate[] = [];
  for (const m of members) {
    const out = supported(await hostApi(t, repo).mergeInto(repo, branch, m.change.headSha, `${m.pull.title.trim()} (#${m.change.prNumber})`), "merge a commit into a branch");
    if (out.kind === "merged") {
      head = out.sha;
      kept.push(m);
    } else if (out.kind === "conflict" && kept.length > 0 && m.pull.mergeable !== false) {
      // Only with the PRs ahead of it in this batch: it goes again once they land.
      release(t, [m], `conflicts with the PRs ahead of it in this batch; it goes again once they land on ${base}`);
    } else if (out.kind === "conflict") {
      const why = `conflicts with ${base}`;
      if ((await conflicted(t, m.change, m.pull, why)) === "regenerating") release(t, [m], `it ${why}; ${REGENERATING}`);
    } else release(t, [m], `left out of the batch: ${base} already has its head`);
  }
  return [head, kept];
}

async function takeBatch(t: Train, repo: string, base: string, members: Candidate[]): Promise<void> {
  const building = startBatch(t, members);
  if (building.length !== members.length) return release(t, building, MEMBER_LEFT);
  const branch = await scratchBranch(t, building[0]!.change, "batch");
  if (branch === undefined) return release(t, building, "the batch's branch name could not be read");
  let sha: string;
  let kept: Candidate[];
  try {
    [sha, kept] = await buildBatch(t, repo, base, branch, building);
  } catch (error) {
    if (!(error instanceof GhError)) throw error;
    t.hostRefused(repo);
    return release(t, building, githubWhy(error));
  }
  if (kept.length < 2) return alone(t, kept, "the batch's other PRs conflict or are already in its base");
  // As built: without the PRs that conflicted, and with the workflow files its PRs change.
  if (!(await t.batchHasCi(kept.map((m) => m.change), base, "batch", sha))) return alone(t, kept, NO_BATCH_CI);
  const title = batchTitle(kept);
  let pr: number;
  try {
    pr = await hostApi(t, repo).openPull(repo, branch, base, title, batchBody(base, kept), false);
  } catch (error) {
    if (!(error instanceof GhError)) throw error;
    t.hostRefused(repo);
    return release(t, kept, githubWhy(error));
  }
  batchMade(t, repo, pr, sha);
  // Its branch already gets the expensive jobs; the label shows it is next.
  await next.label(t, repo, pr, false);
  const inCi = advance(t, kept, "rebasing", "ci");
  if (inCi.length !== kept.length) return release(t, kept, MEMBER_LEFT);
  t.pushed.set(inCi[0]!.change.changeId, [sha, t.nowMs()]);
  await ride(t, repo, base, { pr, sha, title, members: inCi, added: inCi.length, lone: false });
}

/** The batch PR behind `ahead` (the `k`th of the chain): the ready PRs green on their own heads not in it, built on it. */
async function follower(t: Train, repo: string, base: string, ahead: Stage, k: number): Promise<Stage | undefined> {
  const ready = t.records.inTrain(repo, ["reviewing", "ready"]).filter((c) => c.state === "ready" || rereviewing(t, c));
  const [cands] = await candidates(t, repo, urgentFirst(ready));
  const picked: Candidate[] = [];
  for (const c of cands) {
    if (picked.length === BATCH_MAX) break;
    if (c.pull.base.ref !== base) continue;
    const own = await ownCiRed(t, repo, c.change, base);
    if (own.why === undefined) picked.push(c);
    else if (own.red.length > 0) await tellOwnRed(t, c.change, own.red);
  }
  if (picked.length === 0) return undefined;
  const runsCi = (added: Candidate[], sha?: string) => t.batchHasCi([...ahead.members, ...added].map((m) => m.change), base, followerName(k), sha);
  if (!(await runsCi(picked))) return undefined;
  const building = startBatch(t, picked);
  if (building.length !== picked.length) {
    release(t, building, MEMBER_LEFT);
    return undefined;
  }
  const branch = await scratchBranch(t, ahead.members[0]!.change, followerName(k));
  if (branch === undefined) {
    release(t, building, "the batch's branch name could not be read");
    return undefined;
  }
  let sha: string;
  const kept: Candidate[] = [];
  try {
    t.scratchDirty.add(repo);
    t.batchesDirty.add(repo);
    supported(await hostApi(t, repo).createBranch(repo, branch, ahead.sha), "make a branch to test PRs together");
    sha = ahead.sha;
    for (const m of building) {
      const out = supported(await hostApi(t, repo).mergeInto(repo, branch, m.change.headSha, `${m.pull.title.trim()} (#${m.change.prNumber})`), "merge a commit into a branch");
      if (out.kind === "merged") {
        sha = out.sha;
        kept.push(m);
      } else if (out.kind === "conflict") {
        release(t, [m], `conflicts with the PRs in ${stageName(ahead)} ahead of it; it goes again once they land`);
      } else release(t, [m], `left out of the batch: ${base} already has its head`);
    }
  } catch (error) {
    release(t, building, githubWhy(error));
    return undefined;
  }
  if (kept.length === 0) return undefined;
  if (!(await runsCi(kept, sha))) {
    release(t, kept, NO_BATCH_CI);
    return undefined;
  }
  const all = [...ahead.members, ...kept];
  const title = batchTitle(all);
  let pr: number;
  try {
    pr = await hostApi(t, repo).openPull(repo, branch, base, title, batchBody(base, all), false);
  } catch (error) {
    release(t, kept, githubWhy(error));
    return undefined;
  }
  batchMade(t, repo, pr, sha);
  await next.label(t, repo, pr, false);
  const inCi = advance(t, kept, "rebasing", "ci");
  if (inCi.length !== kept.length) {
    release(t, kept, MEMBER_LEFT);
    return undefined;
  }
  t.pushed.set(inCi[0]!.change.changeId, [sha, t.nowMs()]);
  // Its CI's time counts from here, not from when the train turns to it.
  t.records.startWait(inCi[0]!.change, WAIT_CI, sha, t.nowMs(), WAITING);
  console.info(`train: batch #${pr} of ${repo} in CI behind #${ahead.pr}: ${inCi.map((m) => `#${m.change.prNumber}`).join(", ")}`);
  return { pr, sha, title, members: [...ahead.members, ...inCi], added: inCi.length, lone: false };
}

/** What runs between reads of the CI of `chain`'s first stage, at most once per poll: a batch built on its last stage. */
export function stacker(t: Train, repo: string, base: string, chain: Stage[]): Between {
  const depth = Math.max(t.options.pipelineDepth, 1);
  const every = t.options.pollIntervalMs;
  let tried: number | undefined;
  return async () => {
    const now = t.nowMs();
    if (tried !== undefined && now - tried < every) return;
    tried = now;
    // A batch given up whose runs GitHub hasn't stopped yet; without one it asks nothing.
    await stopRuns(t, repo, chain);
    if (chain.length >= depth) return;
    const ahead = chain.at(-1);
    if (!ahead) return;
    const nextStage = await follower(t, repo, base, ahead, chain.length);
    if (nextStage) chain.push(nextStage);
  };
}

/** From `lead` in CI to merged, with batches behind it in CI meanwhile, then landed by `landChain`. */
async function ride(t: Train, repo: string, base: string, lead: Stage): Promise<void> {
  const started = t.nowMs();
  const chain: Stage[] = [lead];
  const failed = await stageCi(t, repo, base, lead, undefined, stacker(t, repo, base, chain));
  if (failed?.kind === "ci" && failed.ranOut !== undefined) return withBehind(t, repo, base, chain, started, failed.ranOut, () => failAlone(t, lead, failed.what));
  if (failed) {
    // Before its PRs go alone: their own CI wants the machines.
    await dropBehind(t, chain, failedWhat(failed), base);
    if (failed.kind === "held") return releaseHeld(t, lead, lead.members, failed.ids);
    if (failed.kind === "ci") return failAlone(t, lead, failed.what);
  }
  await landChain(t, repo, base, chain, started);
}

/**
 * `chain`'s first stage ran out of time in CI, as `ranOut` says, with none of its checks red: `giveUp` gives it up. The
 * batch stacked on it tests its PRs too, so while that one can still pass neither is thrown away: it gets its own CI's
 * whole time, and lands both once it passes, having run each check the first stage still `needs`. Red, held or out of
 * time as well, it goes, and then the first stage does.
 */
export async function withBehind(t: Train, repo: string, base: string, chain: Stage[], started: number, ranOut: string, giveUp: () => Promise<void>, needs: string[] = []): Promise<void> {
  const lead = chain[0]!;
  const behind = chain[1];
  const timedOut = `didn't pass: its CI timed out: ${ranOut}`;
  if (!behind) {
    await dropBehind(t, chain, timedOut, base);
    return giveUp();
  }
  console.info(`train: ${stageName(lead)} of ${repo} ran out of time in CI (${ranOut}); batch #${behind.pr} built on it can still land both`);
  waitNote(t, lead, `${RAN_OUT_WAITING}${ranOut}; batch #${behind.pr} behind it can still land both`);
  // Its CI is never read again: a batch's runs give their machines to the one behind. A PR's own head keeps its runs.
  await stopRuns(t, repo, chain.slice(1));
  const failed = await stageCi(t, repo, base, behind);
  waitNote(t, lead, undefined);
  const untested = failed || needs.length === 0 ? [] : notRun(await reported(t, repo, base, behind.sha).catch(() => []), needs);
  if (untested.length > 0) {
    const why = `batch #${behind.pr} doesn't run ${untested.join(", ")}, which ${stageName(lead)} ahead still needs; it forms again on ${base}`;
    for (const stage of chain.slice(1)) release(t, own(stage), why);
    await stopRuns(t, repo);
    return giveUp();
  }
  // Passed, it is the first stage: every PR in it is its own.
  if (!failed) return landChain(t, repo, base, [{ ...behind, added: behind.members.length }, ...chain.slice(2)], started);
  const why = `batch #${behind.pr} ahead of it ${failedWhat(failed)}; it forms again on ${base}`;
  for (const stage of chain.slice(2)) release(t, own(stage), why);
  if (failed.kind === "held") {
    releaseHeld(t, behind, own(behind), failed.ids);
    for (const m of lead.members) if (failed.ids.includes(m.change.changeId)) t.stepAside(m.change);
  }
  await stopRuns(t, repo);
  await giveUp();
  if (failed.kind === "ci") await failAlone(t, behind, failed.what);
}

/** Everything that reported on `sha`: its check runs, and the commit statuses another CI provider posts. */
async function reported(t: Train, repo: string, base: string, sha: string): Promise<CheckRun[]> {
  const [runs, statuses] = await Promise.all([hostApi(t, repo).allCheckRuns(repo, sha, base), hostApi(t, repo).statuses(repo, sha)]);
  return [...latest(runs), ...statusRuns(statuses, new Fast([], { fastChecks: [], afterMerge: [] }))];
}

/**
 * The batches stacked on `chain`'s first stage, which `what`: their own PRs back in line, for a batch on the base. The
 * CI runs of the whole chain's batches stop with it: the first stage is given up too, or a PR alone, whose runs stay.
 */
export async function dropBehind(t: Train, chain: Stage[], what: string, base: string): Promise<void> {
  const lead = chain[0];
  if (!lead) return;
  const why = `${stageName(lead)} ahead of it ${what}; it forms again on ${base}`;
  for (const stage of chain.slice(1)) release(t, own(stage), why);
  await stopRuns(t, lead.members[0]!.change.repo);
}

/** `chain`, whose first stage passed CI, to merged: the furthest batch that passed lands as one squash of all. */
export async function landChain(t: Train, repo: string, base: string, chain: Stage[], started: number): Promise<void> {
  const waitMs = t.options.followerWaitMs ?? Math.max(t.nowMs() - started, 0);
  const until = t.nowMs() + waitMs;
  let landing = 0;
  let failed: [number, Failed] | undefined;
  const behind = chain[1];
  if (behind) {
    // Not "ci" any more: its CI passed, and it holds for the batch behind to land as one.
    const note = passedWaiting(waitMs, behind.pr);
    console.info(`train: batch #${chain[0]!.pr} of ${repo} ${note}`);
    waitNote(t, chain[0]!, note);
  }
  for (let i = 1; i < chain.length; i++) {
    const f = await stageCi(t, repo, base, chain[i]!, [until, waitMs]);
    if (!f) landing = i;
    else {
      failed = [i, f];
      break;
    }
  }
  if (behind) waitNote(t, chain[0]!, undefined);
  const lands = chain[landing]!;
  if (failed) {
    const [at, f] = failed;
    const stage = chain[at]!;
    if (f.kind === "late") {
      console.info(`train: batch #${stage.pr} of ${repo} is still in CI; ${stageName(lands)} ahead lands without it`);
      release(
        t,
        own(stage),
        `batch #${stage.pr} was still in CI ${Math.floor(waitMs / 1000)} s after ${stageName(lands)} ahead of it passed, which landed without it; it forms again on ${base}`,
      );
    }
    if (f.kind === "held") releaseHeld(t, stage, own(stage), f.ids);
    const why = `batch #${stage.pr} ahead of it ${failedWhat(f)}; it forms again on ${base}`;
    for (const behind of chain.slice(at + 1)) release(t, own(behind), why);
    await stopRuns(t, repo, chain.slice(0, landing + 1));
  }
  // The furthest passed batch lands; one that can't gives way to the nearest passed stage ahead of it still clean.
  let at = landing;
  let landed: { ok: true } | { ok: false; at: number; unlanded: Unlanded };
  for (;;) {
    if (at === 0 && chain[0]!.lone) {
      await mergeAloneStage(t, chain[0]!, base);
      landed = { ok: true };
      break;
    }
    const u = await land(t, repo, base, chain[at]!);
    if (!u) {
      landed = { ok: true };
      break;
    }
    let ahead: number | undefined;
    if (at === 0) ahead = undefined;
    else if (u.kind === "members") {
      for (let j = at - 1; j >= 0; j--) {
        if (!chain[j]!.members.some((m) => u.ids.includes(m.change.changeId))) {
          ahead = j;
          break;
        }
      }
    } else if (u.kind === "refused" || u.kind === "failed") ahead = at - 1;
    if (ahead === undefined) {
      landed = { ok: false, at, unlanded: u };
      break;
    }
    console.info(`train: batch #${chain[at]!.pr} of ${repo} can't land (${u.why}); ${stageName(chain[ahead]!)} ahead lands`);
    const why = `batch #${chain[at]!.pr} passed CI but couldn't land (${u.why}); ${stageName(chain[ahead]!)} ahead of it landed without it, and it forms again on ${base}`;
    for (const stage of chain.slice(ahead + 1, at + 1)) release(t, own(stage), why);
    at = ahead;
  }
  // GitHub may still have taken a merge it didn't answer: the next pass reads whether it did.
  if (landed.ok || landed.unlanded.kind !== "unknown") await stopRuns(t, repo, landed.ok ? [chain[at]!] : []);
  if (landed.ok) {
    if (failed?.[1].kind === "ci") await failAlone(t, chain[failed[0]]!, failed[1].what);
  } else {
    // Nothing landed ahead of the red batch: its own PRs form again with the rest.
    if (failed) release(t, own(chain[failed[0]]!), landed.unlanded.why);
    if (landed.unlanded.kind === "refused") await alone(t, chain[landed.at]!.members, landed.unlanded.why);
    else release(t, chain[landed.at]!.members, landed.unlanded.why);
  }
}

/** `note` on each of `stage`'s members still in CI; undefined takes a waiting note off. */
function waitNote(t: Train, stage: Stage, note: string | undefined): void {
  for (const m of stage.members) {
    const shown = t.records.get(m.change.changeId)?.lastError;
    if (note === undefined && !shown?.startsWith(PASSED_WAITING) && !shown?.startsWith(RAN_OUT_WAITING)) continue;
    t.update(m.change.changeId, ["ci"], (c) => {
      const { lastError: _, ...rest } = c;
      return note === undefined ? rest : { ...rest, lastError: errorText(note) };
    });
  }
}

/** The PR alone at the front of a chain, whose CI passed and whose batches behind didn't land: merged alone. */
async function mergeAloneStage(t: Train, stage: Stage, base: string): Promise<void> {
  const m = stage.members[0];
  if (!m) return;
  const change = t.records.get(m.change.changeId) ?? m.change;
  try {
    await t.mergeAlone(change, m.pull, base);
  } catch (error) {
    if (!(error instanceof GhError)) throw error;
    t.hostRefused(change.repo);
    t.putBack(change, githubWhy(error, change.repo));
  }
}

/** The batch's CI on its head: undefined once it passed, else how it failed. `late`: when it is given up, and the wait. */
async function stageCi(t: Train, repo: string, base: string, stage: Stage, late?: [number, number], between?: Between): Promise<Failed | undefined> {
  console.info(`train: batch #${stage.pr} of ${repo} in CI at ${stage.sha}: ${stage.members.map((m) => `#${m.change.prNumber}`).join(", ")}`);
  const noted = own(stage).map((m) => m.change.changeId);
  const outcome = await t.watchCi(own(stage)[0]!.change, repo, stage.sha, base, undefined, noted, late?.[0], between, stage.members.map((m) => m.change));
  if (!outcome) return { kind: "late", waitMs: late?.[1] ?? 0 };
  if (outcome.kind === "green") return undefined;
  if (outcome.kind === "red") return { kind: "ci", what: "red" };
  if (outcome.kind === "timeout") {
    const why = stallWhy(outcome.stall, t.options);
    return { kind: "ci", what: `timed out: ${why}`, ...(timeAlone(outcome.stall) ? { ranOut: why } : {}) };
  }
  if (outcome.kind === "held") return outcome;
  return { kind: "ci", what: "superseded" };
}

/** A batch whose CI failed: each of its own PRs goes alone. */
async function failAlone(t: Train, stage: Stage, what: string): Promise<void> {
  console.info(`train: batch #${stage.pr} red at ${stage.sha}, each member goes alone`);
  await alone(t, own(stage), `batch #${stage.pr}'s CI ${what}; each of its PRs goes alone`);
}

/** The batch PR `stage`, whose CI passed, to merged; when it can't, why, its members back in `ci`. */
async function land(t: Train, repo: string, base: string, stage: Stage): Promise<Unlanded | undefined> {
  const { pr, sha, title } = stage;
  const inCi = stage.members;
  const numbers = inCi.map((m) => m.change.prNumber);
  // CI passed: the merge also waits for the re-reviews still at work.
  const pending = inCi.map((m) => t.records.get(m.change.changeId)).filter((c): c is Change => c !== undefined && !reviewed(c));
  if (pending.length > 0) {
    const waits = await t.awaitReviews(pending, inCi.map((m) => m.change));
    if ("held" in waits) return { kind: "members", ids: waits.held, why: `a PR got the \`hold\` label while batch #${pr} waited for its re-reviews; it forms again without it` };
    const dropped: string[] = [];
    const ids: string[] = [];
    pending.forEach((change, i) => {
      const w = waits[i]!;
      if (w.kind === "clean") t.addReviews(change, w.reviews);
      else if (w.kind === "blocked") {
        t.toReview(change);
        ids.push(change.changeId);
        dropped.push(`#${change.prNumber}'s re-review found blocking findings`);
      } else {
        t.toReview(change, t.reviewOverdue(change));
        ids.push(change.changeId);
        dropped.push(`#${change.prNumber}'s re-review is still at work`);
      }
    });
    if (dropped.length > 0) {
      console.info(`train: a re-review dropped PRs from batch #${pr}: ${dropped.join("; ")}`);
      return { kind: "members", ids, why: `batch #${pr} passed CI, but ${dropped.join(" and ")}; the batch forms again without it` };
    }
  }
  // A member pushed to, held or closed while CI ran is not what was tested; one whose bot people came to merge
  // meanwhile waits for them. One turned back into a draft never lands: back in line, `candidates` holds it as a draft
  // until it is marked ready.
  const moved: string[] = [];
  let why: string | undefined;
  let unread = false;
  for (const m of inCi) {
    try {
      const p = await hostApi(t, repo).pull(repo, m.change.prNumber);
      const main = await next.defaultBase(t, repo, p);
      if (p.base.ref !== main) {
        moved.push(m.change.changeId);
        why ??= waitingForBase(p.base.ref, main);
        continue;
      }
      const drafted = p.draft && p.state === "open" && !p.merged;
      if (!drafted && p.state === "open" && !p.merged && !held(p) && p.head.sha.toLowerCase() === m.change.headSha) {
        const decided = await t.mergeDecision(m.change);
        t.noteDecision(m.change, decided);
        if (decided.by !== "person") continue;
      }
      moved.push(m.change.changeId);
      why ??= drafted ? `#${m.change.prNumber} was turned back into a draft while batch #${pr} was in CI` : `#${m.change.prNumber} was pushed to, held or closed while batch #${pr} was in CI`;
    } catch (error) {
      moved.push(m.change.changeId);
      why ??= githubWhy(error);
      unread = true;
    }
  }
  if (unread) t.hostRefused(repo);
  if (why !== undefined) return { kind: "members", ids: moved, why };
  // Batches form only in "Test, then merge": a base moved outside the train since the batch was built on it would get
  // the batch squashed onto it, a tree no CI ran on, where the base doesn't require branches up to date. Every stage of
  // the chain was built on that base, so none lands: its PRs go back in line and form again on the base as it is now.
  let baseSha: string;
  try {
    baseSha = await hostApi(t, repo).branchSha(repo, base);
    if (!(await hostApi(t, repo).contains(repo, baseSha, sha))) {
      console.info(`train: ${base} of ${repo} moved to ${short(baseSha)} after batch #${pr}'s CI passed; its PRs form again on it`);
      return { kind: "moved", why: `${BASE_MOVED}${base}` };
    }
  } catch (error) {
    t.hostRefused(repo);
    return { kind: "failed", why: githubWhy(error) };
  }
  const merging = advance(t, inCi, "ci", "merging");
  const back = (u: Unlanded) => {
    advance(t, merging, "merging", "ci");
    return u;
  };
  if (merging.length !== inCi.length) return back({ kind: "failed", why: MEMBER_LEFT });
  const guardReviews = (): Unlanded | undefined => {
    const blockedIds: string[] = [];
    const blockedNotes: string[] = [];
    for (const m of merging) {
      const current = t.records.get(m.change.changeId);
      if (!current || current.state !== "merging" || !t.reviewReady(current)) {
        if (current && current.patchId !== undefined) t.pullBackToReview(current.changeId, current.patchId);
        blockedIds.push(m.change.changeId);
        blockedNotes.push(`#${m.change.prNumber}'s review gate is no longer clean`);
      }
    }
    if (blockedIds.length === 0) return undefined;
    advance(
      t,
      merging.filter((m) => !blockedIds.includes(m.change.changeId)),
      "merging",
      "ci",
    );
    return { kind: "members", ids: blockedIds, why: `batch #${pr} passed CI, but ${blockedNotes.join(" and ")}; the batch forms again without it` };
  };
  // Final pre-merge guard: re-check every member's review gate on its current head before posting fleetd/train or merging.
  const preStatusGuard = guardReviews();
  if (preStatusGuard !== undefined) return preStatusGuard;
  try {
    await hostApi(t, repo).postTrainStatus(repo, sha, `batch of ${merging.length}: merged onto ${base}, CI green`);
  } catch (error) {
    t.hostRefused(repo);
    return back({ kind: "failed", why: githubWhy(error) });
  }
  const message = withTrailers(memberLines(merging), merging.map((m) => m.change), t.fixesOf(merging.map((m) => m.change)));
  const [heading, commitBody] = (await t.unlinkOpen(repo, [`${title} (#${pr})`, message], [pr, ...numbers])) as [string, string];
  try {
    const [pull, ...members] = await Promise.all([hostApi(t, repo).pull(repo, pr), ...numbers.map((number) => hostApi(t, repo).pull(repo, number))]);
    const main = await next.defaultBase(t, repo, pull);
    if (base !== main || pull.base.ref !== main) return back({ kind: "moved", why: `batch #${pr} must be built and merged into ${main}` });
    const retargeted = members.find((member) => member.base.ref !== main);
    if (retargeted) return back({ kind: "moved", why: `#${retargeted.number} now targets ${retargeted.base.ref} instead of ${main}` });
  } catch (error) {
    t.hostRefused(repo);
    return back({ kind: "failed", why: githubWhy(error) });
  }
  const preMergeGuard = guardReviews();
  if (preMergeGuard !== undefined) return preMergeGuard;
  // From the merge to its members' closes, an update waits for it before it restarts the hub.
  t.landings += 1;
  try {
    let out;
    try {
      out = await hostApi(t, repo).merge(repo, pr, sha, [heading, commitBody], undefined, { ref: base, sha: baseSha });
    } catch (error) {
      // GitHub may have merged it all the same: the next pass's reconcile finishes the members if it did.
      t.hostRefused(repo);
      return back({ kind: "unknown", why: githubWhy(error) });
    }
    if (out.kind === "refused") {
      console.info(`train: batch #${pr} refused (HTTP ${out.status}): ${out.message}; each member goes alone`);
      return back({ kind: "refused", why: `GitHub refused batch #${pr} (HTTP ${out.status}): ${out.message}; each of its PRs goes alone` });
    }
    t.hostTook(repo);
    // A person's merge to the base after the check above lands the batch on it all the same: a tree no CI ran on.
    const untested = await landedUntested(t, repo, out.sha, baseSha, sha);
    watchMerge(t, repo, base, out.sha, prUrl(repo, pr), untested);
    const landed: Landed = { prNumber: pr, mergedSha: out.sha, members: numbers };
    for (const m of merging) await finishBatchMember(t, m.change, landed);
    return undefined;
  } finally {
    t.landings -= 1;
  }
}

/** Merged in `landed`: recorded as merged with the batch's squash, and its own PR closed and marked merged. */
export async function finishBatchMember(t: Train, change: Change, landed: Landed): Promise<void> {
  let pull: Pull;
  try {
    pull = await hostApi(t, change.repo).pull(change.repo, change.prNumber);
  } catch (error) {
    return t.warnHourly([`train: batch member ${change.changeId} not read; the next pass finishes it`], (error as Error).message, `train: batch member ${change.changeId} not read; the next pass finishes it: ${(error as Error).message}`);
  }
  if (pull.head.sha.toLowerCase() !== change.headSha) {
    const why =
      `pushed to while batch #${landed.prNumber} merged: the batch landed its head ${short(change.headSha)}, not the new one, which goes ` +
      "through the train";
    t.update(change.changeId, ["ready", "rebasing", "ci", "merging"], (c) => ({ ...c, state: "ready", lastError: errorText(why) }));
    return;
  }
  if (landed.found) {
    const { base, tested } = landed.found;
    await watchFinished(t, change.repo, base, landed.mergedSha, prUrl(change.repo, landed.prNumber), tested);
  }
  // Recorded as not closed with the merge itself: a hub gone between the two (a restart) leaves reconcile the close.
  // One a person closed meanwhile is marked merged all the same.
  await t.finishMerged(change, landed.mergedSha, landed, NOT_CLOSED);
  await closeMember(t, change, landed);
}

/**
 * Closes a landed member's PR as merged: the `merged` label and a comment naming the batch's commit, since GitHub
 * shows it Closed. Its comment goes out once however often it is tried; a failure stays on the Change for reconcile.
 */
async function closeMember(t: Train, change: Change, landed: Landed): Promise<void> {
  const others = landed.members.filter((n) => n !== change.prNumber).map((n) => `#${n}`);
  const comment =
    `Merged by the train in ${short(landed.mergedSha)}: the fleetd merge train landed it in batch #${landed.prNumber} together with ` +
    `${others.join(", ")} after one CI run on the batch, so GitHub shows it Closed, not Merged.`;
  let failure: string | undefined;
  try {
    await hostApi(t, change.repo).createLabel(change.repo, MERGED_LABEL, MERGED_COLOR, MERGED_ABOUT);
    await hostApi(t, change.repo).addLabel(change.repo, change.prNumber, MERGED_LABEL);
    await hostApi(t, change.repo).close(change.repo, change.prNumber, comment, true);
  } catch (error) {
    failure = (error as Error).message;
    const line = `train: ${change.changeId} landed in batch #${landed.prNumber}, but its PR #${change.prNumber} is not closed; the next pass tries again`;
    t.warnHourly([line], failure, `${line}: ${failure}`);
  }
  t.update(change.changeId, ["merged"], (c) => {
    const { lastError: _, ...rest } = c;
    return failure === undefined ? rest : { ...rest, lastError: errorText(`${NOT_CLOSED}: GitHub: ${failure}`) };
  });
}

/** Each pass: members of merged batch PRs not finished (a restart, a failed call) are finished now, at their recorded heads. */
export async function reconcileBatches(t: Train, repo: string): Promise<void> {
  const needsCheck =
    !t.batchesReconciled.has(repo) ||
    t.batchesDirty.has(repo) ||
    t.records.inTrain(repo, ["rebasing", "ci", "merging"]).length > 0 ||
    t.records.hasUnclosedMerged(repo, NOT_CLOSED);
  if (!needsCheck) return;
  const prefix = await scratchPrefix(t, repo);
  if (prefix === undefined) return;
  const pulls: Pull[] = [];
  for (const name of batchNames(t.options.pipelineDepth)) {
    try {
      pulls.push(...(await hostApi(t, repo).pullsFor(repo, `${prefix}${name}`, "closed")));
    } catch {
      return;
    }
  }
  for (const p of pulls.filter((p) => p.merged_at != null)) {
    const heads = batchHeads(p.body ?? "");
    const found = { base: p.base.ref, tested: p.head.sha.toLowerCase() };
    const landed: Landed = { prNumber: p.number, mergedSha: p.merge_commit_sha ?? "", members: heads.map(([n]) => n), found };
    for (const [n, sha] of heads) {
      const change = t.records.latestFor(repo, n);
      if (!change || sha !== change.headSha) continue;
      if (change.state === "merged" && change.lastError?.startsWith(NOT_CLOSED)) await closeMember(t, change, landed);
      else if (["ready", "rebasing", "ci", "merging"].includes(change.state)) await finishBatchMember(t, change, landed);
    }
  }
  t.batchesReconciled.add(repo);
  if (!t.records.hasUnclosedMerged(repo, NOT_CLOSED)) t.batchesDirty.delete(repo);
}

/** After a restart, the batch whose members are all in `ci` at the heads the open batch PR names goes on being watched. */
export async function resumeBatch(t: Train, repo: string, inCi: Change[]): Promise<boolean> {
  const first = inCi[0];
  if (!first) return false;
  t.scratchDirty.add(repo);
  t.batchesDirty.add(repo);
  const branch = await scratchBranch(t, first, "batch");
  if (branch === undefined) return false;
  let open: Pull[];
  try {
    open = await hostApi(t, repo).pullsFor(repo, branch, "open");
  } catch {
    return false;
  }
  const b = open[0];
  if (!b) return false;
  const heads = batchHeads(b.body ?? "");
  const builtFrom = (c: Change) => heads.some(([n, sha]) => n === c.prNumber && sha === c.headSha);
  if (heads.length !== inCi.length || !inCi.every(builtFrom)) return false;
  const members: Candidate[] = [];
  for (const [n] of heads) {
    const change = inCi.find((c) => c.prNumber === n);
    if (!change) return false;
    try {
      members.push({ change, pull: await hostApi(t, repo).pull(repo, n) });
    } catch {
      return false;
    }
  }
  console.info(`train: the workspace restarted; watching batch #${b.number}'s CI again`);
  await ride(t, repo, b.base.ref, { pr: b.number, sha: b.head.sha.toLowerCase(), title: b.title, members, added: members.length, lone: false });
  return true;
}

/** The merged batch PR that names this Change's PR at its head, for a hub that restarted while merging it. */
export async function landedInBatch(t: Train, change: Change): Promise<Landed | undefined> {
  const pulls: Pull[] = [];
  for (const name of batchNames(t.options.pipelineDepth)) {
    const branch = await scratchBranch(t, change, name);
    if (branch === undefined) return undefined;
    try {
      pulls.push(...(await hostApi(t, change.repo).pullsFor(change.repo, branch, "closed")));
    } catch {
      return undefined;
    }
  }
  for (const p of pulls) {
    const heads = batchHeads(p.body ?? "");
    if (p.merged_at != null && heads.some(([n, sha]) => n === change.prNumber && sha === change.headSha)) {
      const found = { base: p.base.ref, tested: p.head.sha.toLowerCase() };
      return { prNumber: p.number, mergedSha: p.merge_commit_sha ?? "", members: heads.map(([n]) => n), found };
    }
  }
  return undefined;
}

/**
 * Whether the Change's own head may merge as it is, with no rebase and no label: its base's head is already in it, and
 * its fast set already passed there, with no skipped check the label runs (but on a PR that has the label).
 */
export async function testedAlone(t: Train, change: Change, pull: Pull): Promise<boolean> {
  const repo = change.repo;
  const base = pull.base.ref;
  const head = change.headSha;
  if (pull.head.sha.toLowerCase() !== head) return false;
  try {
    const baseSha = await hostApi(t, repo).branchSha(repo, base);
    const range = await hostApi(t, repo).range(repo, baseSha, head);
    if (!range || range.base !== baseSha) return false;
    if ((await ownCi(t, repo, change, base)) !== undefined) return false;
    const runs = await hostApi(t, repo).checkRuns(repo, head, base);
    const has = labelled(pull, NEXT_LABEL);
    const lone: next.Lone = { label: next.labelled(t, repo, change.prNumber, has), gate: await next.labelGate(t, repo, base) };
    return next.unprovenSkips(runs, lone).length === 0;
  } catch {
    return false;
  }
}
