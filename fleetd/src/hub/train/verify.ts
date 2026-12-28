// "Merge, then verify": a bot's PRs merge on their own green CI, each on a rebase onto its base as the base was when
// that CI started, so two PRs that break only together are found on the base's own CI after the merge. A check red on
// a merged commit again after the watch's one re-run (a flake passes then and nothing happens: watch.ts) is blamed on
// one commit: the first one red since the check was last green, bisecting the commits between. A commit the check has
// no run on counts as its parent (a check scoped to some paths skips it); a cancelled run there is re-run, the one in
// the middle first, until the first red commit's parent is green. The culprit's PR gets a revert PR from GitHub, which
// the train lands before any other PR; its writer hears it was reverted, and the lead hears once. Before it reverts, the
// failure must repeat: a test its first red run named (or, for a gate job, the test jobs it reports) fails again on
// the train's re-run (`confirm`). One that doesn't, or a different test failing each time, is flaky: a line in the
// log, and nothing opens. What it can't pin down or confirm (no green run within `WALK` commits, no re-run to compare,
// a commit with no PR, a revert GitHub refuses, a failure that may only repeat a job cut off at its time limit or a
// flaky check of another workflow run) opens the usual fix order.
import { prUrl } from "../../shared/git_host.ts";
import type { Change, ProjectRef } from "../../shared/contracts.ts";
import { prNote } from "./events.ts";
import { failedTests, testLeaf } from "./flaky.ts";
import { type CheckRun, jobOf, workflowRun } from "./github.ts";
import { hostApi, supported } from "./host_api.ts";
import { QUEUED_STATES, type Watch } from "./records.ts";
import { isRed, short } from "./rules.ts";
import { TRAIN_BY, type Train } from "./service.ts";

/** How many commits back from a red one the bisect looks for the check's last green run. */
export const WALK = 30;
/** A probe's re-run that shows no newer run this long after the train asked for it counts as not run. */
const PROBE_SHOW_MS = 15 * 60_000;

/** What the watch records on the red commit: a cancelled run there it re-ran to bisect (`probe:<sha>`), as its run id. */
const PROBE = "probe:";

/** What the watch records about a job cut off at its time limit, which it re-ran once (watch.ts `cutOff`). */
export const CUT = "cut_off";

/** What it records about a check whose failure didn't repeat on its re-run (`confirm`): as run 0, and left. */
export const FLAKY = "flaky";

/** The check on one commit, as the bisect reads it. */
export type Seen = "green" | "red" | "pending" | "cancelled" | "none";

/** The bisect's next step: the culprit, a commit to re-run, a re-run to wait for, or no green to start from. */
export type Step = { kind: "culprit"; at: number } | { kind: "probe"; at: number } | { kind: "wait" } | { kind: "unknown" };

/**
 * The next step over the check's runs on consecutive commits, oldest first. The culprit is the first red commit whose
 * nearest commit with a run before it is green; commits without a run (`none`) count as their parent. Between the last
 * green and the first red, a run still going is waited for, else the cancelled one in the middle is re-run.
 */
export function bisect(seen: Seen[]): Step {
  const red = seen.indexOf("red");
  if (red < 0) return { kind: "unknown" };
  const green = seen.lastIndexOf("green", red);
  if (green < 0) return { kind: "unknown" };
  const open: number[] = [];
  for (let i = green + 1; i < red; i++) if (seen[i] !== "none") open.push(i);
  if (open.length === 0) return { kind: "culprit", at: red };
  if (open.some((i) => seen[i] === "pending")) return { kind: "wait" };
  return { kind: "probe", at: open[Math.floor((open.length - 1) / 2)]! };
}

/** `name`'s newest run among `runs`, as the bisect reads it. A skipped run counts as none. */
export function seenOf(runs: CheckRun[], name: string): [Seen, CheckRun | undefined] {
  const run = runs.filter((r) => r.name === name).sort((a, b) => b.id - a.id)[0];
  if (!run) return ["none", undefined];
  if (run.status !== "completed") return ["pending", run];
  if (run.conclusion === "cancelled") return ["cancelled", run];
  if (run.conclusion === "skipped") return ["none", run];
  return [isRed(run) ? "red" : "green", run];
}

/**
 * What the watch does about a check red again on a merged commit: blamed and reverted (or already), still bisecting, a
 * fix order, or flaky: its failure didn't repeat on the re-run, so nothing.
 */
export type Blame = "taken" | "waiting" | "order" | "flaky";

/**
 * The tests main's first red run named (`first`) that failed again on the train's re-run of it (`again`), compared by
 * their own names (`testLeaf`): the failure repeats when any does. Undefined when the first run named none (a build or
 * lint failure, a check with no log): its failing again is all there is to confirm, as before.
 */
export function repeated(first: string[], again: string[]): string[] | undefined {
  if (first.length === 0) return undefined;
  const key = (n: string) => testLeaf(n) || n;
  const seen = new Set(again.map(key));
  return first.filter((n) => seen.has(key(n)));
}

/** The one line a flaky failure gets in the log, naming its tests. */
export function flakyLine(check: string, repo: string, sha: string, first: string[], again: string[]): string {
  const then = again.length > 0 ? again.join(", ") : "none";
  return `train: ${check} on ${repo}@${short(sha)} is flaky, not reverted: ${first.join(", ")} failed, then ${then} on its re-run`;
}

/** The text the culprit's writer gets. */
export function writerText(culprit: Culprit, check: CheckRun, base: string, revertUrl: string): string {
  const link = check.html_url ? ` (its run: ${check.html_url})` : "";
  return (
    `Your PR ${culprit.prUrl} merged as ${short(culprit.sha)} and turned \`${check.name}\` red on ${base}${link}: it passed on ` +
    `your PR's own CI, but not with what merged beside it. The merge train reverted it in ${revertUrl}, which lands ` +
    `first. Bring your change back in a new PR from a fresh origin/${base} (\`git fetch origin && git checkout -B ` +
    `<branch>-2 origin/${base}\`), with the fix that makes \`${check.name}\` pass there, and open it as usual.`
  );
}

/** The one line the lead gets, about the culprit's Change (`change`, its id or its short sha). */
export function leadLine(change: string, culprit: Culprit, check: CheckRun, w: Watch, revertUrl: string, writer: string | undefined): string {
  const told = writer !== undefined ? `; its writer ${writer} brings it back with a fix` : "; it has no writer to send it back to";
  return prNote(
    change,
    culprit.prUrl,
    `reverted: \`${check.name}\` went red on ${w.base} at ${short(w.sha)}, and again on its re-run, and bisecting the merges since ` +
      `it was last green blamed this PR (${short(culprit.sha)}). The train opened the revert ${revertUrl} and lands it before any ` +
      `other PR${told}`,
  );
}

/** The commit a bisect blamed and the PR it came from. */
export type Culprit = { sha: string; prNumber: number; prUrl: string };

/** The revert PR's body: why, and the words that tell the train it reverts on purpose (`reverts.ts` `deliberate`). */
export function revertBody(culprit: Culprit, check: CheckRun, w: Watch): string {
  const link = check.html_url ? ` ([run](${check.html_url}))` : "";
  return (
    `Reverts #${culprit.prNumber} (${short(culprit.sha)}).\n\n` +
    `\`${check.name}\` failed on ${w.base} at ${short(w.sha)}${link}, and again when the merge train re-ran it. Bisecting the ` +
    `merges since it was last green blamed this one: it was green before ${short(culprit.sha)} and red from it. The train ` +
    "lands this revert before any other PR; the PR's writer brings the change back with a fix."
  );
}

/**
 * In "Merge, then verify": what the watch does instead of opening a fix order for `check`, red on `w`'s commit again
 * after its re-run (`reran`, the checks the watch re-ran there). Bisects, re-running a cancelled run on
 * the way (`waiting` until it shows); blames a commit and, once the failure is confirmed (`confirm`), reverts its PR
 * (`taken`, as when its revert is already open); `flaky` when it isn't; else `order`.
 */
export async function blame(t: Train, w: Watch, check: CheckRun, reran: Reran[]): Promise<Blame> {
  const { repo } = w;
  const name = check.name;
  let commits: string[];
  try {
    commits = await hostApi(t, repo).recentCommits(repo, w.sha, WALK);
  } catch (error) {
    console.warn(`train: commits before ${repo}@${short(w.sha)} not read to bisect ${name}: ${(error as Error).message}`);
    return "waiting";
  }
  // Newest first from the red commit, until the first green one.
  const read: [string, Seen, CheckRun | undefined][] = [[w.sha, "red", check]];
  for (const sha of commits.slice(commits[0] === w.sha ? 1 : 0)) {
    let runs: CheckRun[];
    try {
      runs = await hostApi(t, repo).checkRuns(repo, sha, w.base);
    } catch (error) {
      console.warn(`train: checks of ${repo}@${short(sha)} not read to bisect ${name}: ${(error as Error).message}`);
      return "waiting";
    }
    const [seen, run] = seenOf(runs, name);
    read.push([sha, probing(t, w, name, sha, seen, run) ? "pending" : seen, run]);
    if (seen === "green") break;
  }
  const oldest = [...read].reverse();
  const step = bisect(oldest.map(([, s]) => s));
  if (step.kind === "unknown") {
    console.info(`train: ${name} red on ${repo}@${short(w.sha)}: no green run of it in the ${WALK} commits before; a fix order instead`);
    return "order";
  }
  if (step.kind === "wait") return "waiting";
  if (step.kind === "probe") {
    const [sha, , run] = oldest[step.at]!;
    const job = run ? jobOf(run) : undefined;
    if (job === undefined) return "order";
    try {
      supported(await hostApi(t, repo).rerunJob(repo, job), "run one check again");
    } catch (error) {
      console.warn(`train: ${name}'s cancelled run on ${repo}@${short(sha)} not re-run to bisect; a fix order instead: ${(error as Error).message}`);
      return "order";
    }
    console.info(`train: bisecting ${name} red on ${repo}@${short(w.sha)}: re-ran its cancelled run on ${short(sha)}`);
    t.records.putWatchCheck(repo, w.sha, name, run!.id, `${PROBE}${sha}`, t.nowMs());
    return "waiting";
  }
  return revert(t, w, check, oldest[step.at]![0], reran);
}

/** A check the watch re-ran on the merged commit, by the run of it that failed first (an Actions check run's id is its job's). */
export type Reran = { name: string; runId: number };

/**
 * Whether `check`'s failure on `w`'s commit repeats on the train's re-run (`reran`, the checks it re-ran there):
 * undefined when it does. A check whose first red run named tests repeats when one of them fails again on its own
 * re-run, or that re-run names no test. One whose first run named none (a build, lint, or a gate job reporting other jobs) repeats by failing again,
 * as before, unless it waited on test jobs of its own workflow run (they finished before it started) that are red
 * again too: then it is theirs, and repeats when one of their tests does. `flaky`, logged, when it doesn't; `order`
 * when `check` has no newer run to compare, or names no test and may only report a job cut off at its time limit
 * (`cutOffBefore`) or a flaky check of another workflow run, still red when it ran again; `waiting` while a re-run is still going. A log not read counts as
 * repeated: it never makes a real failure look flaky.
 */
async function confirm(t: Train, w: Watch, check: CheckRun, reran: Reran[]): Promise<Blame | undefined> {
  const { repo, sha } = w;
  const own = reran.find((r) => r.name === check.name);
  if (own === undefined || own.runId === check.id) {
    console.info(`train: ${check.name} red on ${repo}@${short(sha)}: no re-run of it to confirm the failure; a fix order instead`);
    return "order";
  }
  const mine = await compare(t, repo, own.runId, check);
  if (mine.repeats && mine.before.length > 0) return undefined;
  if (mine.repeats === false) {
    console.info(flakyLine(check.name, repo, sha, mine.before, mine.after));
    return "flaky";
  }
  // It named no test: the test jobs of its own workflow run, red again, that it waited on.
  let runs: CheckRun[];
  let started: number;
  let cut: string | undefined;
  try {
    runs = await hostApi(t, repo).checkRuns(repo, sha, w.base);
    started = Date.parse((await firstRun(t, w, own))?.started_at ?? "");
    cut = await cutOffBefore(t, w, check);
  } catch (error) {
    console.warn(`train: checks of ${repo}@${short(sha)} not read to confirm ${check.name}'s failure: ${(error as Error).message}`);
    return "waiting";
  }
  const before: string[] = [];
  const after: string[] = [];
  for (const r of reran) {
    const now = runs.find((x) => x.name === r.name);
    if (r === own || now === undefined || now.id === r.runId || workflowRun(now) !== workflowRun(check)) continue;
    if (now.status !== "completed") return "waiting";
    if (!isRed(now) || now.conclusion === "cancelled") continue;
    let first: CheckRun | undefined;
    try {
      first = await firstRun(t, w, r);
    } catch (error) {
      console.warn(`train: runs of ${r.name} on ${repo}@${short(sha)} not read to confirm ${check.name}'s failure: ${(error as Error).message}`);
      return "waiting";
    }
    if (!(Date.parse(first?.completed_at ?? "") <= started)) continue;
    const theirs = await compare(t, repo, r.runId, now);
    if (theirs.repeats === true) return undefined;
    if (theirs.repeats === undefined) continue;
    before.push(...theirs.before.filter((n) => !before.includes(n)));
    after.push(...theirs.after.filter((n) => !after.includes(n)));
  }
  if (mine.repeats || before.length === 0) {
    const seen = t.records.watchChecks(repo, sha);
    const flaky = runs.find((r) => isRed(r) && workflowRun(r) !== workflowRun(check) && Date.parse(r.completed_at ?? "") <= Date.parse(check.started_at ?? "") && seen.some((s) => s.name === r.name && s.did === FLAKY));
    if (cut === undefined && flaky === undefined) return undefined;
    console.info(`train: ${check.name} red on ${repo}@${short(sha)} may only report ${cut !== undefined ? `${cut}, cut off at its time limit` : `${flaky!.name}, which is flaky`}; a fix order instead`);
    return "order";
  }
  console.info(flakyLine(check.name, repo, sha, before, after));
  return "flaky";
}

/**
 * The job of `w`'s commit whose cut-off at its time limit `check`'s last run may only report: that run ended after the
 * cut-off, and began before the job had run to its end again (one cancelled again hasn't).
 */
async function cutOffBefore(t: Train, w: Watch, check: CheckRun): Promise<string | undefined> {
  for (const s of t.records.watchChecks(w.repo, w.sha)) {
    if (s.did !== CUT || s.name === check.name) continue;
    const attempts = (await hostApi(t, w.repo).checkAttempts(w.repo, w.sha, s.name)).sort((a, b) => a.id - b.id);
    const cut = attempts.find((r) => r.id === s.runId);
    const next = attempts.find((r) => r.id > s.runId && r.conclusion !== "cancelled");
    const before = Date.parse(check.completed_at ?? "") < Date.parse(cut?.completed_at ?? "");
    const after = Date.parse(check.started_at ?? "") >= Date.parse(next?.completed_at ?? "");
    if (!before && !after) return s.name;
  }
  return undefined;
}

/** The first red run of re-ran check `r` on `w`'s commit, among its every attempt. */
async function firstRun(t: Train, w: Watch, r: Reran): Promise<CheckRun | undefined> {
  return (await hostApi(t, w.repo).checkAttempts(w.repo, w.sha, r.name)).find((x) => x.id === r.runId);
}

/**
 * The tests a check's first red run (job `first`) named, `before`, against those its newer red run `again` names,
 * `after`: `repeats` when one fails again, or the newer run names none or its log can't be read; undefined when the
 * first named none.
 */
async function compare(t: Train, repo: string, first: number, again: CheckRun): Promise<{ repeats: boolean | undefined; before: string[]; after: string[] }> {
  const before = await testsOf(t, repo, first);
  if (before === undefined) return { repeats: true, before: [], after: [] };
  if (before.length === 0) return { repeats: undefined, before, after: [] };
  const after = await testsOf(t, repo, jobOf(again));
  // A re-run red naming no test (a lost runner, a job timeout) can't show the tests passed: it counts as repeated.
  if (after === undefined || after.length === 0) return { repeats: true, before, after: after ?? [] };
  return { repeats: (repeated(before, after) ?? []).length > 0, before, after };
}

/** The failing tests Actions job `job`'s log names: none without a job, undefined when its log can't be read. */
async function testsOf(t: Train, repo: string, job: number | undefined): Promise<string[] | undefined> {
  if (job === undefined) return [];
  try {
    return failedTests(supported(await hostApi(t, repo).jobLog(repo, job), "show the log of a check"));
  } catch (error) {
    console.warn(`train: the log of job ${job} on ${repo} not read to confirm a failure; it counts as repeated: ${(error as Error).message}`);
    return undefined;
  }
}

/** Whether the train re-ran `run`, the cancelled run of `name` on `sha`, to bisect, and the re-run hasn't shown yet. */
function probing(t: Train, w: Watch, name: string, sha: string, seen: Seen, run: CheckRun | undefined): boolean {
  if (seen !== "cancelled" || !run) return false;
  const asked = t.records.watchChecks(w.repo, w.sha).find((s) => s.name === name && s.runId === run.id && s.did === `${PROBE}${sha}`);
  return asked !== undefined && t.nowMs() - asked.atMs < PROBE_SHOW_MS;
}

/**
 * Reverts the PR that merged as `sha`, the culprit of `check` red on `w`'s commit, once its failure is confirmed
 * (`confirm`); tells its writer and the lead.
 */
async function revert(t: Train, w: Watch, check: CheckRun, sha: string, reran: Reran[]): Promise<Blame> {
  const { repo } = w;
  const known = t.records.revertOf(repo, sha);
  if (known !== undefined) {
    console.info(`train: ${check.name} red on ${repo}@${short(w.sha)} is ${short(sha)}'s, whose revert is #${known}`);
    return "taken";
  }
  const unconfirmed = await confirm(t, w, check, reran);
  if (unconfirmed !== undefined) return unconfirmed;
  let pulls;
  try {
    pulls = await hostApi(t, repo).mergedPullsOf(repo, sha);
  } catch (error) {
    console.warn(`train: the PR of ${repo}@${short(sha)} not read: ${(error as Error).message}`);
    return "waiting";
  }
  const pull = pulls[0];
  if (!pull) {
    console.info(`train: ${check.name} red on ${repo}@${short(w.sha)} came with ${short(sha)}, which no PR merged; a fix order instead`);
    return "order";
  }
  const change = t.records.latestFor(repo, pull.number);
  const culprit: Culprit = { sha, prNumber: pull.number, prUrl: prUrl(repo, pull.number) };
  let opened: { number: number; url: string };
  try {
    opened = supported(await hostApi(t, repo).revertPull(repo, culprit.prNumber, revertBody(culprit, check, w)), "open a revert of a merged PR");
  } catch (error) {
    console.warn(`train: GitHub didn't revert ${culprit.prUrl}; a fix order instead: ${(error as Error).message}`);
    return "order";
  }
  console.info(`train: ${check.name} red on ${repo}@${short(w.sha)}: bisect blamed ${culprit.prUrl}; revert #${opened.number} opened`);
  t.records.putRevert(repo, sha, check.name, w.sha, opened.number, t.nowMs());
  const projectRef = change?.projectRef ?? w.projectRef;
  await landFirst(t, projectRef, change, opened.url, culprit, check, w);
  const owned = change && t.withWriter(change);
  const writer = owned?.taskId;
  if (owned && writer !== undefined) await tellWriter(t, owned, writerText(culprit, check, w.base, opened.url));
  await t.wakeLead(projectRef, leadLine(change?.changeId ?? short(sha), culprit, check, w, opened.url, writer), change?.workstreamId);
  return "taken";
}

/** The one line a revert the train drops gets on its PR, and its Change's reason. */
export const healedLine = (check: string, base: string, headSha: string, culpritSha: string) =>
  `Closed by the merge train: \`${check}\` is green again on ${base} at ${short(headSha)}, so this revert of ${short(culpritSha)} ` +
  "is no longer needed, and landing it would undo what made it green.";

/**
 * Each pass, before review and landing: a revert the train opened that is still waiting its turn (queued, in review or
 * ready) is dropped once the check it was opened for is green again on its base's head. Main healed by itself (a later
 * merge fixed it), and the revert would break it again. Its PR closes with one line and it leaves the train; the lead
 * hears it as any PR that leaves. A check with no finished run on the head (still running, or skipped there) keeps
 * the revert waiting. One taken already (rebasing, in CI, merging) goes on.
 */
export async function dropHealed(t: Train, repo: string): Promise<void> {
  for (const change of t.records.inTrain(repo, QUEUED_STATES)) {
    const reverts = t.records.revertIn(repo, change.prNumber);
    if (!reverts) continue;
    try {
      const base = (await hostApi(t, repo).pull(repo, change.prNumber)).base.ref;
      const [seen, run] = seenOf(await hostApi(t, repo).checkRuns(repo, base, base), reverts.check);
      const head = run?.head_sha;
      if (seen !== "green" || !head) continue;
      const line = healedLine(reverts.check, base, head, reverts.culpritSha);
      await hostApi(t, repo).close(repo, change.prNumber, line, true);
      console.info(`train: revert ${change.prUrl} dropped: ${reverts.check} is green again on ${repo}@${short(head)}`);
      await t.abandon(change, line);
    } catch (error) {
      const message = (error as Error).message;
      t.warnHourly(["verify.healed", repo, String(change.prNumber)], message, `train: revert ${change.prUrl} not checked against ${reverts.check} on its base: ${message}`);
    }
  }
}

/**
 * The revert goes on the train at the front of its line: under the culprit's order while it is open (its reviewer
 * reviews it as any PR), else in a new order the lead lands it through.
 */
async function landFirst(t: Train, projectRef: ProjectRef, change: Change | undefined, url: string, culprit: Culprit, check: CheckRun, w: Watch): Promise<void> {
  const ws = change ? t.host.workstream(change.workstreamId) : undefined;
  if (change && ws?.open) {
    try {
      const queued = await t.enqueue(projectRef, { prUrl: url, workstreamId: change.workstreamId });
      t.records.toFront(queued.changeId);
      return;
    } catch (error) {
      console.warn(`train: revert ${url} not enqueued under ${change.workstreamId}; a new order lands it: ${(error as Error).message}`);
    }
  }
  const text =
    `Land the merge train's revert ${url}: \`${check.name}\` failed on ${w.base} after ${culprit.prUrl} merged ` +
    `(${short(culprit.sha)}), and bisecting blamed it. Enqueue the revert with \`change_enqueue\`; the train lands it before any other PR.`;
  try {
    await t.host.openOrder(projectRef, text, `train-revert:${w.repo}:${culprit.sha}`);
  } catch (error) {
    t.warnHourly(["verify.revert_order", w.repo, culprit.sha], (error as Error).message, `train: order for revert ${url} not opened: ${(error as Error).message}`);
  }
}

async function tellWriter(t: Train, change: Change, text: string): Promise<void> {
  try {
    await t.host.messageTask(change.projectRef, TRAIN_BY, change.taskId!, text);
  } catch (error) {
    console.warn(`train: writer ${change.taskId} of reverted ${change.changeId} not messaged: ${(error as Error).message}`);
  }
}

/** Whether the project's PRs merge, then verify (its `mergeMode`). */
export const verifying = (t: Train, projectRef: ProjectRef) => t.host.mergeMode?.(projectRef) === "verify_after";

/**
 * Whether `repo`'s train merges, then verifies: the mode of the bot it is bound to, one for every PR on it, whichever
 * bot sharing the repo it is from (W845).
 */
export const repoVerifying = (t: Train, repo: string, projectRef: ProjectRef) => verifying(t, t.trainProject(repo, projectRef));
