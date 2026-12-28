// "Merge, then verify" (the hub's hub/train/verify.ts): a bot's PRs merge on their own green CI, each on a rebase onto
// its base as the base was when that CI started (./lanes.ts), so two PRs that break only together are found on the
// base's own CI after the merge. A check red on a merged commit again after the watch's one re-run (a flake passes then
// and nothing happens: ./watch.ts) is blamed on one commit: the first one red since the check was last green,
// bisecting the commits between. A commit the check has no run on counts as its parent (a check scoped to some paths
// skips it); a cancelled run there is re-run, the one in the middle first, until the first red commit's parent is
// green. Before it opens a revert, the train checks that the same test fails again on its re-run of main; a failure
// that doesn't repeat, or a different test failing each time, is logged as flaky and reverts nothing (`confirm`): main's
// next green run clears it. The culprit's PR gets a revert PR from GitHub, which the train lands before any other PR;
// its writer hears it was reverted, and the lead hears once. A revert still waiting its turn when the check is green
// again on its base's head (a later merge healed it) is closed and dropped instead (./merge.ts `dropHealed`), as
// landing it would break the check again. What it can't pin down (no green run within `WALK`
// commits, a commit with no PR, a failure its re-run didn't show again, one that may only repeat a job cut off at its
// time limit or a flaky check of another workflow run, a revert GitHub refuses) opens the usual fix order.
//
// The hub's rules and words aren't in the package (its verify.ts imports the hub's service): they are copied here,
// each saying so. GitHub is read with no transaction open, through the watch's pass (./fix_orders.ts `Pass`); what it
// records is the pass's short writes, so a pass whose lease went writes nothing.
import { hostOf, prUrl } from "fleetd/shared/git_host";
import type { Change, ProjectRef } from "fleetd/contracts";
import { type CheckRun, jobOf, workflowRun } from "fleetd/hub/train/checks";
import { prNote } from "fleetd/hub/train/events";
import { gatedName } from "fleetd/hub/train/next_rules";
import { isRed, short } from "fleetd/hub/train/rules";
import { failure, type Service } from "../area.ts";
import { supported, type Unsupported } from "../github/unsupported.ts";
import { enqueue } from "./changes.ts";
import { openOrder, type Pass } from "./fix_orders.ts";
import { anyVerify } from "./any_host.ts";
import { LeaseLost } from "./lease.ts";
import * as ci from "./main_ci.ts";
import * as records from "./records.ts";
import { warnHourly } from "./warn.ts";
import { failedTests } from "./reruns.ts";
import { wake } from "./wake.ts";
import type { Watch } from "./watch.ts";

/** How many commits back from a red one the bisect looks for the check's last green run (the hub's). */
export const WALK = 30;
/** A probe's re-run that shows no newer run this long after the train asked for it counts as not run (the hub's). */
const PROBE_SHOW_MS = 15 * 60_000;
/** What the watch records on the red commit: a cancelled run there it re-ran to bisect (`probe:<sha>`), as its run id. */
const PROBE = "probe:";
/** What the watch records on the red commit for a check it blamed and reverted (or found reverted): nothing more to do. */
export const REVERTED = "reverted";

/** What the bisect asks of GitHub beyond the watch's reads, as the team's App: a commit's PR, and its revert. */
export type VerifyGithub = {
  /** The PRs that merged as commit `sha` (`GET /repos/{repo}/commits/{sha}/pulls`), merged ones only. */
  mergedPullsOf(service: Service, team: string, repo: string, sha: string): Promise<number[]>;
  /** GitHub's revert of PR `number` as a PR of its own (`revertPullRequest`), with `body`. */
  revertPull(service: Service, team: string, repo: string, number: number, body: string): Promise<{ number: number; url: string } | Unsupported>;
  /** The workflow file behind workflow run `run`, and the commit it ran on (`GET /repos/{repo}/actions/runs/{run}`). */
  workflowRun(service: Service, team: string, repo: string, run: number): Promise<{ path: string; head_sha: string } | Unsupported>;
};

/** The check on one commit, as the bisect reads it. */
export type Seen = "green" | "red" | "pending" | "cancelled" | "none";

/** The bisect's next step: the culprit, a commit to re-run, a re-run to wait for, or no green to start from. */
export type Step = { kind: "culprit"; at: number } | { kind: "probe"; at: number } | { kind: "wait" } | { kind: "unknown" };

/**
 * The next step over the check's runs on consecutive commits, oldest first (the hub's `bisect`). The culprit is the
 * first red commit whose nearest commit with a run before it is green; commits without a run (`none`) count as their
 * parent. Between the last green and the first red, a run still going is waited for, else the cancelled one in the
 * middle is re-run.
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

/** `name`'s newest run among `runs`, as the bisect reads it (the hub's `seenOf`). A skipped run counts as none. */
export function seenOf(runs: CheckRun[], name: string): [Seen, CheckRun | undefined] {
  const run = runs.filter((r) => r.name === name).sort((a, b) => b.id - a.id)[0];
  if (!run) return ["none", undefined];
  if (run.status !== "completed") return ["pending", run];
  if (run.conclusion === "cancelled") return ["cancelled", run];
  if (run.conclusion === "skipped") return ["none", run];
  return [isRed(run) ? "red" : "green", run];
}

/**
 * What the watch does about a check red again on a merged commit: blamed and reverted (or already), still bisecting,
 * a flake (its re-run failed on other tests than before: nothing reverted, nothing opened), or a fix order.
 */
export type Blame = "taken" | "waiting" | "flaky" | "order";

/** The commit a bisect blamed and the PR it came from. */
export type Culprit = { sha: string; prNumber: number; prUrl: string };

/** The text the culprit's writer gets (the hub's `writerText`, its words). */
export function writerText(culprit: Culprit, check: CheckRun, base: string, revertUrl: string): string {
  const link = check.html_url ? ` (its run: ${check.html_url})` : "";
  return (
    `Your PR ${culprit.prUrl} merged as ${short(culprit.sha)} and turned \`${check.name}\` red on ${base}${link}: it passed on ` +
    `your PR's own CI, but not with what merged beside it. The merge train reverted it in ${revertUrl}, which lands ` +
    `first. Bring your change back in a new PR from a fresh origin/${base} (\`git fetch origin && git checkout -B ` +
    `<branch>-2 origin/${base}\`), with the fix that makes \`${check.name}\` pass there, and open it as usual.`
  );
}

/** The one line the lead gets, about the culprit's Change (`change`, its id or its short sha); the hub's `leadLine`. */
export function leadLine(change: string, culprit: Culprit, check: CheckRun, w: Pick<Watch, "base" | "sha">, revertUrl: string, writer: string | undefined): string {
  const told = writer !== undefined ? `; its writer ${writer} brings it back with a fix` : "; it has no writer to send it back to";
  return prNote(
    change,
    culprit.prUrl,
    `reverted: \`${check.name}\` went red on ${w.base} at ${short(w.sha)}, and again on its re-run, and bisecting the merges since ` +
      `it was last green blamed this PR (${short(culprit.sha)}). The train opened the revert ${revertUrl} and lands it before any ` +
      `other PR${told}`,
  );
}

/** The revert PR's body: why, and the words that tell the review gate it reverts on purpose (./reverts.ts); the hub's `revertBody`. */
export function revertBody(culprit: Culprit, check: CheckRun, w: Pick<Watch, "base" | "sha">): string {
  const link = check.html_url ? ` ([run](${check.html_url}))` : "";
  return (
    `Reverts #${culprit.prNumber} (${short(culprit.sha)}).\n\n` +
    `\`${check.name}\` failed on ${w.base} at ${short(w.sha)}${link}, and again when the merge train re-ran it. Bisecting the ` +
    `merges since it was last green blamed this one: it was green before ${short(culprit.sha)} and red from it. The train ` +
    "lands this revert before any other PR; the PR's writer brings the change back with a fix."
  );
}

const githubOf = (p: Pass): VerifyGithub => p.after.verify ?? anyVerify();

/**
 * In "Merge, then verify": what the watch does instead of opening a fix order for `check`, red on `w`'s commit again
 * after its re-run (the hub's `blame`). Bisects, re-running a cancelled run on the way (`waiting` until it shows);
 * blames a commit and reverts its PR (`taken`, as when its revert is already open); else `order`.
 */
export async function blame(p: Pass, w: Watch, check: CheckRun, runs: CheckRun[]): Promise<Blame> {
  const { service, team, repo } = p;
  const name = check.name;
  let commits: string[];
  try {
    commits = await p.deps.github.recentCommits(service, team, repo, w.sha, WALK);
  } catch (error) {
    console.warn(`train: commits before ${repo}@${short(w.sha)} not read to bisect ${name}: ${failure(error)}`);
    return "waiting";
  }
  // Newest first from the red commit, until the first green one.
  const read: [string, Seen, CheckRun | undefined][] = [[w.sha, "red", check]];
  const asked = await p.write((tx) => ci.watchChecks(tx, repo, w.sha));
  for (const sha of commits.slice(commits[0]?.toLowerCase() === w.sha ? 1 : 0)) {
    let runs: CheckRun[];
    try {
      runs = await p.after.github.checkRuns(service, team, repo, sha, w.base);
    } catch (error) {
      console.warn(`train: checks of ${repo}@${short(sha)} not read to bisect ${name}: ${failure(error)}`);
      return "waiting";
    }
    const [seen, run] = seenOf(runs, name);
    // A cancelled run the train re-ran to bisect, whose re-run hasn't shown yet: still to come.
    const probing = seen === "cancelled" && run !== undefined && asked.some((s) => s.name === name && s.runId === run.id && s.did === `${PROBE}${sha}` && service.clock.now() - s.atMs < PROBE_SHOW_MS);
    read.push([sha.toLowerCase(), probing ? "pending" : seen, run]);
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
    // Still the pass's own, right before the re-run: a pass that lost its lease asks GitHub for nothing.
    await p.write(async () => {});
    try {
      supported(await p.after.github.rerunJob(service, team, repo, job), "re-run a job");
    } catch (error) {
      console.warn(`train: ${name}'s cancelled run on ${repo}@${short(sha)} not re-run to bisect; a fix order instead: ${failure(error)}`);
      return "order";
    }
    console.info(`train: bisecting ${name} red on ${repo}@${short(w.sha)}: re-ran its cancelled run on ${short(sha)}`);
    await p.write((tx) => tx`insert into train_watch_checks (repo, sha, check_name, run_id, did, at_ms) values (${repo}, ${w.sha}, ${name}, ${run!.id}, ${`${PROBE}${sha}`}, ${service.clock.now()}) on conflict do nothing`);
    return "waiting";
  }
  return await revert(p, w, check, oldest[step.at]![0], runs);
}

/** What the watch's re-run of a commit's failed checks showed (`confirm`). */
export type Confirmed = { kind: "same" } | { kind: "repeats"; what: string } | { kind: "flaky"; first: string[]; again: string[] } | { kind: "unrun" } | { kind: "wait" };

/**
 * Whether `check`, red on `w`'s commit (its checks now `runs`), failed again on the same test, before any revert; the
 * hub's rule. Judged on `check` alone: the tests its first red run's log named against its re-run's (the watch re-runs
 * a workflow run's failed jobs together: ./watch.ts), `same` when one failed in both, else a flake (`flaky`). A re-run
 * red on no named test (a lost runner, a job's timeout) is the same failure until shown otherwise, and so is a log
 * that can't be read. A first run that named no test (a build, a lint, a gate) is red twice, the same failure, unless
 * its job `needs` jobs in its workflow file (a gate, as a `check` job with `needs: part`) whose checks the watch re-ran in
 * the same workflow run and are red again: then it is theirs, `same` when one of them is, else `flaky`. A workflow
 * file, or a job in it, that can't be read leaves it on its own. Never pooled across workflow runs, nor with a check
 * that ran beside it. `check` with no newer run than the one re-run (or never re-run)
 * is `unrun`; a re-run still going is waited for. An Actions check's run id is its job's id, so a run's log reads by it.
 * `repeats`: it names no test and may only report a job of the commit cut off at its time limit, or a flaky check of
 * another workflow run, still red when it ran again.
 */
export async function confirm(p: Pass, w: Watch, check: CheckRun, runs: CheckRun[]): Promise<Confirmed> {
  const { service, team, repo } = p;
  const seen = await p.write((tx) => ci.watchChecks(tx, repo, w.sha));
  const reran = seen.filter((s) => s.did === ci.RERAN);
  const mine = reran.find((s) => s.name === check.name && s.runId !== check.id);
  if (mine === undefined) return { kind: "unrun" };
  const testsOf = async (job: number): Promise<string[] | undefined> => {
    try {
      return failedTests(supported(await p.after.github.jobLog(service, team, repo, job), "read a job's log"));
    } catch (error) {
      console.warn(`train: job log not read (${repo} job ${job}), so ${check.name} red twice on ${short(w.sha)} counts as the same failure: ${failure(error)}`);
      return undefined;
    }
  };
  // A job whose cut-off at its time limit `check`'s last run may only report: that run ended after the cut-off, and
  // began before the job had run to its end again, one cancelled again not counted (the hub's `cutOffBefore`).
  const flaky = runs.find((r) => isRed(r) && workflowRun(r) !== workflowRun(check) && Date.parse(r.completed_at ?? "") <= Date.parse(check.started_at ?? "") && seen.some((s) => s.name === r.name && s.did === ci.FLAKY));
  let unnamed: Confirmed = flaky ? { kind: "repeats", what: `${flaky.name}, which is flaky` } : { kind: "same" };
  try {
    for (const s of seen) {
      if (s.did !== ci.CUT || s.name === check.name) continue;
      const attempts = ((await p.after.github.checkAttempts?.(service, team, repo, w.sha, s.name)) ?? []).sort((a, b) => a.id - b.id);
      const cut = attempts.find((r) => r.id === s.runId);
      const next = attempts.find((r) => r.id > s.runId && r.conclusion !== "cancelled");
      const before = Date.parse(check.completed_at ?? "") < Date.parse(cut?.completed_at ?? "");
      const after = Date.parse(check.started_at ?? "") >= Date.parse(next?.completed_at ?? "");
      if (!before && !after) unnamed = { kind: "repeats", what: `${s.name}, cut off at its time limit` };
    }
  } catch (error) {
    console.warn(`train: runs of the jobs cut off on ${repo}@${short(w.sha)} not read to confirm ${check.name}'s failure: ${failure(error)}`);
    return { kind: "wait" };
  }
  // One check's first red run (`first`, by id) against its re-run `now`, red: "untested" when the first named no test.
  const byTests = async (first: number, now: CheckRun): Promise<Confirmed | { kind: "untested" }> => {
    const job = jobOf(now);
    if (job === undefined) return unnamed;
    const was = await testsOf(first);
    if (was === undefined) return unnamed;
    if (was.length === 0) return { kind: "untested" };
    const is = await testsOf(job);
    if (is === undefined || is.length === 0 || was.some((t) => is.includes(t))) return { kind: "same" };
    return { kind: "flaky", first: was, again: is };
  };
  const own = await byTests(mine.runId, check);
  if (own.kind !== "untested") return own;
  // The jobs `check`'s job needs, re-run in the same workflow run and red again.
  const run = workflowRun(check);
  const others = reran.filter((s) => s.name !== check.name);
  if (run === undefined || others.length === 0) return unnamed;
  const needs = await needsOf(p, w, check.name, run);
  if (needs === undefined || needs.length === 0) return unnamed;
  const first: string[] = [];
  const again: string[] = [];
  let theirs = 0;
  for (const s of others) {
    const now = runs.find((r) => r.name === s.name);
    if (!now || now.id === s.runId || workflowRun(now) !== run || !needs.some((n) => gatedName(n, s.name))) continue;
    if (now.status !== "completed") return { kind: "wait" };
    // Green again (the gate would be too) or cancelled: not what keeps `check` red.
    if (!isRed(now) || now.conclusion === "cancelled") continue;
    const shard = await byTests(s.runId, now);
    if (shard.kind !== "flaky") return shard.kind === "same" ? shard : unnamed;
    theirs++;
    first.push(...shard.first.filter((t) => !first.includes(t)));
    again.push(...shard.again.filter((t) => !again.includes(t)));
  }
  return theirs === 0 ? unnamed : { kind: "flaky", first, again };
}

/** How much of a workflow file the train reads: GitHub's contents API gives no more. */
const WORKFLOW_MAX_BYTES = 1024 * 1024;

/** The checks the job reporting `name` needs, in workflow run `run`'s file at its commit; undefined when unread. */
async function needsOf(p: Pass, w: Watch, name: string, run: number): Promise<string[] | undefined> {
  const { service, team, repo } = p;
  try {
    const { path, head_sha: sha } = supported(await githubOf(p).workflowRun(service, team, repo, run), "read a workflow run");
    const file = await p.deps.github.file(service, team, repo, path, sha, WORKFLOW_MAX_BYTES);
    const needs = file !== undefined && "text" in file ? neededBy(file.text, name) : undefined;
    if (needs === undefined) console.warn(`train: the job of ${name} not found in ${repo}'s ${path} at ${short(sha)}, so ${name} red twice on ${short(w.sha)} counts as the same failure`);
    return needs;
  } catch (error) {
    console.warn(`train: the workflow of ${name} (${repo} run ${run}) not read, so ${name} red twice on ${short(w.sha)} counts as the same failure: ${failure(error)}`);
    return undefined;
  }
}

const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The check a workflow job reports, as a pattern `gatedName` reads (the hub's `jobFiles`). */
function checkOf(id: string, raw: unknown): string {
  const job = obj(raw) ?? {};
  const base = typeof job.name === "string" ? job.name : id;
  if (job.uses !== undefined) return `${base} / \${{ job }}`;
  return obj(job.strategy)?.matrix !== undefined && !base.includes("${{") ? `${base} (\${{ matrix }})` : base;
}

/**
 * The checks of the jobs that the job reporting check `name` directly `needs` in workflow file `text`, as patterns
 * `gatedName` reads (the hub's `neededBy`); undefined when the file doesn't parse or no job reports `name`.
 */
export function neededBy(text: string, name: string): string[] | undefined {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch {
    return undefined;
  }
  const jobs = obj(obj(doc)?.jobs);
  if (!jobs) return undefined;
  const found = Object.entries(jobs).find(([id, raw]) => gatedName(checkOf(id, raw), name));
  if (!found) return undefined;
  const needs = obj(found[1])?.needs;
  const ids = typeof needs === "string" ? [needs] : Array.isArray(needs) ? needs.filter((n): n is string => typeof n === "string") : [];
  return ids.filter((n) => n in jobs).map((n) => checkOf(n, jobs[n]));
}

/** The one line the train logs for a flake it doesn't revert (the hub's words). */
export function flakyLine(check: string, repo: string, sha: string, first: string[], again: string[]): string {
  return `train: ${check} on ${repo}@${short(sha)} is flaky, not reverted: ${first.join(", ")} failed, then ${again.length > 0 ? again.join(", ") : "none"} on its re-run`;
}

/**
 * Reverts the PR that merged as `sha`, the culprit of `check` red on `w`'s commit, once the failure is confirmed: the
 * same test failed again on the watch's re-run (`confirm`); the bisect found its parent green. Tells its writer and
 * the lead.
 */
async function revert(p: Pass, w: Watch, check: CheckRun, sha: string, runs: CheckRun[]): Promise<Blame> {
  const { service, team, repo } = p;
  const known = await p.write((tx) => records.revertOf(tx, repo, sha));
  if (known !== undefined) {
    console.info(`train: ${check.name} red on ${repo}@${short(w.sha)} is ${short(sha)}'s, whose revert is #${known}`);
    return "taken";
  }
  const confirmed = await confirm(p, w, check, runs);
  if (confirmed.kind === "wait") return "waiting";
  if (confirmed.kind === "flaky") {
    console.info(flakyLine(check.name, repo, w.sha, confirmed.first, confirmed.again));
    return "flaky";
  }
  if (confirmed.kind === "repeats") {
    console.info(`train: ${check.name} red on ${repo}@${short(w.sha)} may only report ${confirmed.what}; a fix order instead of a revert`);
    return "order";
  }
  if (confirmed.kind === "unrun") {
    console.info(`train: ${check.name} red on ${repo}@${short(w.sha)} wasn't seen again on a re-run; a fix order instead of a revert`);
    return "order";
  }
  const github = githubOf(p);
  let pulls: number[];
  try {
    pulls = await github.mergedPullsOf(service, team, repo, sha);
  } catch (error) {
    console.warn(`train: the PR of ${repo}@${short(sha)} not read: ${failure(error)}`);
    return "waiting";
  }
  const number = pulls[0];
  if (number === undefined) {
    console.info(`train: ${check.name} red on ${repo}@${short(w.sha)} came with ${short(sha)}, which no PR merged; a fix order instead`);
    return "order";
  }
  const culprit: Culprit = { sha, prNumber: number, prUrl: prUrl(repo, number) };
  const change = await p.write((tx) => records.latestFor(tx, repo, number));
  // Still the pass's own, right before the revert: a pass that lost its lease opens nothing.
  await p.write(async () => {});
  let opened: { number: number; url: string };
  try {
    opened = supported(await github.revertPull(service, team, repo, number, revertBody(culprit, check, w)), "revert a pull request");
  } catch (error) {
    console.warn(`train: ${hostOf(repo).name} didn't revert ${culprit.prUrl}; a fix order instead: ${failure(error)}`);
    return "order";
  }
  console.info(`train: ${check.name} red on ${repo}@${short(w.sha)}: bisect blamed ${culprit.prUrl}; revert #${opened.number} opened`);
  await p.write((tx) => records.putRevert(tx, repo, sha, check.name, w.sha, opened.number, service.clock.now()));
  const projectRef = change?.projectRef ?? w.projectRef;
  await landFirst(p, projectRef, change, opened.url, culprit, check, w);
  const writer = change && await p.write((tx) => records.currentWriter(tx, change));
  if (change && writer !== undefined) {
    await p.deps.reviewers.message(service, team, change.projectRef, writer, writerText(culprit, check, w.base, opened.url)).catch((error: unknown) => {
      console.warn(`train: writer ${writer} of reverted ${change.changeId} not messaged: ${failure(error)}`);
    });
  }
  await p.write((tx) => wake(tx, service.clock, projectRef, leadLine(change?.changeId ?? short(sha), culprit, check, w, opened.url, writer)));
  return "taken";
}

/** The one line a revert the train drops gets on its PR, and its Change's reason (the hub's `healedLine`, its words). */
export const healedLine = (check: string, base: string, headSha: string, culpritSha: string) =>
  `Closed by the merge train: \`${check}\` is green again on ${base} at ${short(headSha)}, so this revert of ${short(culpritSha)} ` +
  "is no longer needed, and landing it would undo what made it green.";

/**
 * The revert goes on the train at the front of its line: under the culprit's order while it is open (its reviewer
 * reviews it as any PR), else in a new order the lead lands it through (the hub's `landFirst`).
 */
async function landFirst(p: Pass, projectRef: ProjectRef, change: Change | undefined, url: string, culprit: Culprit, check: CheckRun, w: Watch): Promise<void> {
  const { service, team, repo } = p;
  const open = change ? await p.write(async (tx) => (await p.deps.host.workstream(tx, change.workstreamId))?.open === true) : false;
  if (change && open) {
    try {
      const queued = await enqueue(p.deps, service, team, projectRef, { prUrl: url, workstreamId: change.workstreamId });
      await p.write((tx) => records.toFront(tx, queued.changeId));
      return;
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      console.warn(`train: revert ${url} not enqueued under ${change.workstreamId}; a new order lands it: ${failure(error)}`);
    }
  }
  const text =
    `Land the merge train's revert ${url}: \`${check.name}\` failed on ${w.base} after ${culprit.prUrl} merged ` +
    `(${short(culprit.sha)}), and bisecting blamed it. Enqueue the revert with \`change_enqueue\`; the train lands it before any other PR.`;
  try {
    await p.write((tx) => openOrder(tx, service.clock, projectRef, text, `train-revert:${repo}:${culprit.sha}`));
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    warnHourly(service, `${team} verify.revert_order ${repo} ${culprit.sha}`, failure(error), `train: order for revert ${url} not opened: ${failure(error)}`);
  }
}
