// `wait_ci` (the hub's hub/tasks/ci_wait.ts): a task asks to be woken when a GitHub Actions run,
// or the checks on a PR's head, finish. Each wait is a row of `ci_waits`; a pass reads GitHub for each, and one that
// finished continues its task's thread with one line: the outcome and the failing jobs.
//
// With `merged`, a PR's wait ends only when the PR merges, read from the merge train (a batch merges its PRs by
// closing them, so GitHub alone can't say): a writer whose next step needs another PR in waits on it so. It wakes its
// task too when the PR is closed unmerged (and ends), or is nobody's active work any more (and goes on; the hub's
// train/next_rules.ts `adrift`): a failure the PR's own writer is fixing is no news to the others that wait on it. On its
// own PR, a writer's merge wait wakes it when the PR fails on the train, and when the PR's own CI finishes red while the PR waits in the train's line:
// the train sends back only what fails in its own CI, so nothing else would tell the writer. A PR's red
// checks that are red on main too say not to re-run them: the train rebases the PR once main's fix lands. A writer's
// CI wait on its own PR ends without waking it once the PR passed review and is on the train and its checks passed, or
// it merged: the train sends red CI, conflicts and blocking findings back to it as a new turn, so the writer stays
// ended (`quietOwnWake`).
//
// What the hub does in memory, and what does here:
// - Its loop, every POLL_EVERY_MS for as long as the hub runs. Here a job per team (CI_WAITS) while the team has a
//   wait: `wait_ci` asks for one, and a pass asks for the next while a wait is left. GitHub is read with no
//   transaction open (`outsideJob`); each wait's outcome is one short transaction of its own that takes the task's
//   row and then the wait's (as `wait_ci` does), so a pass whose instance died leaves every wait as it was, and the
//   next pass, on any instance, reads it again. Two passes of a team never run at once (the job's key).
// - Its train's GitHub reader (`gh`) with its budget's spread. Here the github area's client as the team's App
//   (`forRepo`), whose rate limits and retries are its own: a rate limit leaves the wait for the next pass, as the
//   hub's `limitReset` does. A pass that meets it asks GitHub nothing more, and the next is due when it lifts, not in
//   POLL_EVERY_MS: a spent limit read again every minute is a call of the limit's each time, and GitHub may count it.
// - The train's `upstream` with its 10 s memory of GitHub's answers for a merge wait. Here the train's Changes are
//   rows, read in a transaction, and GitHub is asked for a PR with no open Change at each pass, a minute apart.
//
// Its rules and its words are the hub's (fleetd/hub/tasks/ci_rules), and where an upstream PR stands is the train's
// (fleetd/hub/train/next_rules `upstreamOf`), imported; the hub's file holds its SQLite, so the waits are kept here.
import type { ChangeState, ProjectRef, Task } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { parseMs } from "fleetd/hub/store/time";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import {
  giveUpMs,
  givenUpLine,
  HEAD_RED,
  headRead,
  headRedLine,
  type Merge,
  mergeLine,
  notProjectRepo,
  ownPr,
  PER_TASK,
  POLL_EVERY_MS,
  passed,
  quietOwnWake,
  READ_TRIES,
  type Read,
  repoOf,
  summary,
  type Target,
  targetFor,
  targetOf,
  targetUrl,
  tooManyWaits,
  unreadLine,
  type Waiting,
  waitingMerge,
  waitLabel,
  waitNext,
  waitsNote,
} from "fleetd/hub/tasks/ci_rules";
import { holdsPr } from "fleetd/hub/tasks/pr";
import { adrift, asksGitHub, needsHand, type UpstreamPull, upstreamOf } from "fleetd/hub/train/next_rules";
import { ToolError } from "fleetd/shared/errors";
import { hostOf, isOwn } from "fleetd/shared/git_host";
import { addJob, type JobHandler, numberOf, outsideJob, perInstance, type Service, type Tx } from "../area.ts";
import { type Auth, commitStatuses, forRepo, type Github, GithubError, rateLimitedUntil } from "../github/index.ts";
import { type HostReads, type PullNow, readsOf, type RunNow } from "../github/reads.ts";
import { pullAt } from "../github/told.ts";
import { supported } from "../github/unsupported.ts";
import { onGithub } from "../hosts/index.ts";
import { otherReads } from "../hosts/reads.ts";
import { failure } from "../log.ts";
import { repos } from "../projects/store.ts";
import { GithubRateLimited, type TrainGithub } from "../train/host.ts";
import { directCi } from "../train/own_checks.ts";
import { canonical as changeNumber, get as storedChange } from "../train/own.ts";
import { mainCi } from "../train/main_ci.ts";
import { currentWriter, latestFor, moveWriterWait, wasWriter } from "../train/records.ts";
import { openBlocking } from "../train/review_read.ts";
import { inHand } from "../train/stranded.ts";
import { refusedFor, taskRow } from "./calls/ask.ts";
import { starts } from "./launch.ts";
import { closedOrder, wakeTask } from "./tasks.ts";

export { summary, waitsNote };
/** The job of a team's pass over its waits. */
export const CI_WAITS = "tasks.ci_waits";
/** Waits one pass reads GitHub for; the rest go to the next pass, due at once. */
export const PASS_WAITS = 50;

/** Each of `taskIds`' open wait URLs, by task id, oldest first; a wait with `merged` says so. */
export async function openCiWaits(tx: Tx, taskIds: readonly string[]): Promise<Map<string, string[]>> {
  const open = new Map<string, string[]>();
  if (taskIds.length === 0) return open;
  const rows = await tx<{ task_id: string; url: string; merged: string | null }[]>`
    select task_id, url, merged from ci_waits where task_id = any (string_to_array(${taskIds.join(",")}, ',')) order by created_ms, task_id, url`;
  for (const w of rows) open.set(w.task_id, [...(open.get(w.task_id) ?? []), waitLabel(w.url, w.merged !== null)]);
  return open;
}

/** Has the team's waits read in `inSeconds`, unless a pass nobody has taken yet is due by then. */
async function passDue(tx: Tx, inSeconds: number): Promise<void> {
  await tx`
    insert into jobs (kind, data, due_at) select ${CI_WAITS}, '{}'::jsonb, now() + make_interval(secs => ${inSeconds})
    where not exists (select 1 from jobs where kind = ${CI_WAITS} and leased_until is null and due_at <= now() + make_interval(secs => ${inSeconds}))`;
}

/**
 * `wait_ci`: keeps `url` for the calling task until it finishes, or with `merged` (a PR's only), until it merges. Only
 * a run or PR in one of the task's project's repos, or its own PR's.
 */
export async function waitCi(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  const agent = caller.agent;
  if (agent.kind !== "task") return refusedFor(agent, "wait_ci");
  const url = String(call.url);
  const merged = call.merged === true;
  return await service.db.transaction(team, async (tx) => {
    // The task's row, so its waits are counted and kept one call at a time.
    const task = await taskRow(tx, agent.taskId, true);
    if (!task) throw new ToolError("not_found", `No task ${agent.taskId}.`);
    const target = targetFor(url, merged);
    if (target.kind === "pr") target.number = await changeNumber(tx, target.repo, target.number);
    const canonical = targetUrl(target);
    if (!ownPr(task, target) && !(await repos.of(tx, task.projectRef)).some((repo) => holdsPr(repo, canonical))) throw notProjectRepo(target);
    const [row] = await tx<{ n: string }[]>`select count(*) as n from ci_waits where task_id = ${task.taskId} and url <> ${canonical}`;
    const open = Number(row?.n ?? 0);
    if (open >= PER_TASK) throw tooManyWaits(task.taskId, open);
    // Asked again, a wait keeps its start and the failure it last woke for; the newest call says which kind it is.
    await tx`
      insert into ci_waits (task_id, url, created_ms, merged) values (${task.taskId}, ${canonical}, ${service.clock.now()}, ${merged ? "" : null})
      on conflict (team_id, task_id, url) do update set
        created_ms = case when (excluded.merged is null) = (ci_waits.merged is null) then ci_waits.created_ms else excluded.created_ms end,
        merged = case when excluded.merged is null then null else coalesce(ci_waits.merged, '') end`;
    await passDue(tx, POLL_EVERY_MS / 1000);
    const own = target.kind === "pr" && task.kind === "write" && [task.pr, task.result?.prUrl].some((p) => p !== undefined && p.toLowerCase() === canonical.toLowerCase());
    return {
      url: canonical,
      next: target.kind === "pr" && isOwn(target.number) ? waitNext(merged, own).replaceAll("PR", "change") : waitNext(merged, own),
    };
  });
}

export const MONITOR_DUE = "tasks.monitor_due";

export type Watch = { sleepMs: number; output?: string } | { target: Target; merged: boolean };

/** The caller holds the task. Keep the wait and its deadline together, so cancellation,
 * closing the order and preserving the worktree all see exactly what wait_ci sees. */
export async function keepMonitor(tx: Tx, now: number, task: Task, watch: Watch, timeout: number, description?: string): Promise<string | undefined> {
  const { taskId } = task;
  const timer = "sleepMs" in watch;
  const ms = timer ? Math.min(watch.sleepMs, timeout) : timeout;
  const label = timer ? `Timer until ${new Date(now + ms).toISOString()}` : targetUrl(watch.target);
  if (!timer && !ownPr(task, watch.target) && !(await repos.of(tx, task.projectRef)).some((repo) => holdsPr(repo, label))) return;
  // A separate key so an explicit wait_ci on this same PR never replaces the Monitor or vice versa.
  const url = timer ? label : `${label}#monitor`;
  const waits = await tx<{ url: string }[]>`select url from ci_waits where task_id = ${taskId}`;
  if (waits.length >= PER_TASK || waits.some((w) => w.url === url)) return;
  const result = timer && watch.sleepMs <= timeout ? watch.output ?? "timer finished" : `timed out after ${timeout}ms`;
  const text = `Monitor "${description || label}" ${result}`;
  const job = await addJob(tx, MONITOR_DUE, { taskId, url, text }, ms / 1000);
  await tx`insert into ci_waits (task_id, url, created_ms, merged, monitor_job)
    values (${taskId}, ${url}, ${now}, ${!timer && watch.merged ? "" : null}, ${job})`;
  if (!timer) await passDue(tx, timeout <= POLL_EVERY_MS ? 0 : POLL_EVERY_MS / 1000);
  return !timer && watch.merged ? `the merge of ${label}` : label;
}

/** The deadline and the CI pass both take the task before the wait. Only the winner queues a wake. */
async function finishMonitor(tx: Tx, clock: Clock, task: Task, url: string, jobId: string, text: string): Promise<boolean> {
  const claimed = await tx`delete from ci_waits where task_id = ${task.taskId} and url = ${url} and monitor_job = ${jobId} returning 1`;
  if (!claimed.length || !task.threadRef || task.state === "cancelled" || task.state === "failed" || await closedOrder(tx, task)) return false;
  await wakeTask(tx, clock, task, text, undefined, `${task.threadRef.threadId}-monitor-${jobId}`);
  return true;
}

export const monitorDue: JobHandler = async ({ tx, clock }, job) => {
  const { taskId, url, text } = job.data as { taskId: string; url: string; text: string };
  const task = await taskRow(tx, taskId, true);
  if (task) await finishMonitor(tx, clock, task, url, job.jobId, text);
  else await tx`delete from ci_waits where monitor_job = ${job.jobId}`;
};

/** GitHub for `repo` as the team's App; undefined when the team has none there. */
export type Open = (service: Service, team: string, repo: string) => Promise<{ github: Github; auth: Auth } | undefined>;

/** How this instance reaches GitHub for the waits: the team's App, or a test's stand-in GitHub. */
export const ciGithub = perInstance((): { open: Open; train?: TrainGithub } => ({ open: (service, team, repo) => forRepo(service, team, repo) }));

/** A refusal for GitHub's rate limit (the client's words for it): no failure of the wait, which reads again later. */
const retryAt = (error: unknown) => error instanceof GithubRateLimited ? error.retryAtMs : rateLimitedUntil(error);
const rateLimited = (error: unknown) => retryAt(error) !== undefined;

/** The longest a pass's rate limit puts the next pass off: the jobs' own cap on a retry time. */
const LIMIT_WAIT_MAX_SECONDS = 3600;

/** What a pass learned of one git host's rate limit: once it is spent, the pass asks that host nothing more until it lifts. */
export class PassLimit {
  constructor(private readonly host = "GitHub") {}

  /** When the spent limit lifts (ms since the epoch); undefined while none was met. */
  untilMs: number | undefined;

  /** Notes a refusal for the rate limit; any other error is left as it is. */
  note(error: unknown): void {
    const until = retryAt(error);
    if (until !== undefined) this.untilMs = Math.max(this.untilMs ?? 0, until);
  }

  /** Throws the refusal GitHub would give while the limit is spent, without asking it. */
  check(nowMs: number): void {
    if (this.untilMs !== undefined && this.untilMs > nowMs) throw new GithubError(`${this.host}'s rate limit is spent until ${new Date(this.untilMs).toISOString()}`, 403, undefined, this.untilMs);
  }

  /** In how many seconds the next pass is due: POLL_EVERY_MS, or once the spent limit lifts. */
  nextIn(nowMs: number): number {
    const poll = POLL_EVERY_MS / 1000;
    if (this.untilMs === undefined) return poll;
    return Math.min(Math.max(poll, Math.ceil((this.untilMs - nowMs) / 1000)), LIMIT_WAIT_MAX_SECONDS);
  }
}

async function opened(service: Service, team: string, repo: string, limit: PassLimit, monitor = false): Promise<HostReads> {
  limit.check(service.clock.now());
  if (!onGithub(repo)) return otherReads(service, team, repo);
  const at = await ciGithub(service).open(service, team, repo);
  if (!at) throw new Error(`the workspace's GitHub App isn't installed on ${repo}`);
  const host = readsOf(at);
  if (!monitor) return host;
  // gh pr checks includes the latest commit status for each context alongside check runs.
  return {
    ...host,
    async allCheckRuns(repo, sha, base) {
      const checks = await host.allCheckRuns(repo, sha, base);
      const statuses = await commitStatuses(at, repo, sha);
      return [...checks, ...statuses.map(s => ({
        id: 0, name: s.context, status: s.state === "pending" ? "in_progress" : "completed",
        conclusion: s.state,
      }))];
    },
  };
}

/** What GitHub says of `target` now (the hub's `hubReads().read`); a spent rate limit is noted in `limit`. */
export async function read(service: Service, team: string, target: Target, limit: PassLimit, monitor = false): Promise<Read> {
  try {
    return await readNow(service, team, target, limit, monitor);
  } catch (error) {
    limit.note(error);
    throw error;
  }
}

async function readNow(service: Service, team: string, target: Target, limit: PassLimit, monitor: boolean): Promise<Read> {
  if (target.kind === "pr" && isOwn(target.number)) {
    // Only the landing commit is checked. Never ask GitHub for a synthetic PR or count the branch's runs.
    const { repo, number } = target;
    const current = () => service.db.transaction(team, tx => storedChange(tx, repo, number));
    const change = await current();
    if (change?.landedSha) return { kind: "over", why: "was merged" };
    if (!change || change.closedMs !== undefined) return { kind: "over", why: "was withdrawn" };
    if (!change.landing) return { kind: "running" };
    limit.check(service.clock.now());
    const sha = change.landing.sha;
    const host = ciGithub(service).train ?? (await import("../train/deps.ts")).TRAIN.github;
    const ci = await directCi(host, service, team, repo, change.base, sha, undefined);
    if (ci.read.kind === "pending" || ci.read.kind === "none") return { kind: "running" };
    // A push can beat the train's next refresh of own_changes. Confirm both parents after reading CI.
    if (await host.branchSha(service, team, repo, change.branch) !== change.landing.tip ||
        await host.branchSha(service, team, repo, change.base) !== change.landing.base) return { kind: "running" };
    const latest = await current();
    if (latest?.closedMs !== undefined || latest?.landing?.sha !== sha) return { kind: "running" };
    return { kind: "finished", label: sha.slice(0, 7), failing: ci.read.kind === "red" ? ci.read.runs.map(r => r.name) : [], total: ci.reported.length };
  }
  const host = await opened(service, team, target.repo, limit, monitor);
  if (target.kind === "run") {
    let run: RunNow | null;
    try {
      run = supported(await host.workflowRun(target.repo, target.id), "read a workflow run");
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return { kind: "over", why: "is not a run GitHub has" };
      throw error;
    }
    if (run?.status !== "completed") return { kind: "running" };
    const list = supported(await host.runJobs(target.repo, target.id), "list a workflow run's jobs");
    return {
      kind: "finished",
      ...(typeof run.conclusion === "string" ? { conclusion: run.conclusion } : {}),
      label: run.name ?? "run",
      failing: list.filter((j) => !passed(j.conclusion)).flatMap((j) => (typeof j.name === "string" ? [j.name] : [])),
      total: list.length,
    };
  }
  // As last read while no webhook says it changed; a head found finished is the PR's own still, read anew.
  const at = (fresh: boolean) => pullAt({ pull: (_service, _team, repo, n) => host.pull(repo, n) }, service, team, target.repo, target.number, { fresh });
  const looked = await prRead(service, host, target.repo, await at(false), monitor);
  if (looked.read.kind !== "finished") return looked.read;
  const now = await at(true);
  return now?.state === "open" && now.head?.sha === looked.sha ? looked.read : (await prRead(service, host, target.repo, now, monitor)).read;
}

/** What GitHub says of the PR's head: its checks, and only once each of them ended, its workflow runs (one may have jobs still to start). */
async function prRead(service: Service, host: HostReads, repo: string, pull: Partial<PullNow> | null, monitor: boolean): Promise<{ read: Read; sha?: string }> {
  if (pull?.merged === true || (pull?.merged_at ?? null) !== null) return { read: { kind: "over", why: "was merged" } };
  if (pull?.state !== "open") return { read: { kind: "over", why: "was closed" } };
  const sha = pull.head?.sha ?? "";
  const checks = (await host.allCheckRuns(repo, sha, pull.base?.ref)).map((c) => {
    // gh pr checks reports as soon as everything finishes. Zero skips headRead's
    // settling delay for Monitors while still waiting for pending checks and runs.
    const completedMs = monitor ? 0 : c.completed_at ? parseMs(c.completed_at) : undefined;
    return {
      name: c.name,
      status: c.status,
      ...(typeof c.conclusion === "string" ? { conclusion: c.conclusion } : {}),
      ...(completedMs !== undefined ? { completedMs } : {}),
    };
  });
  const read = headRead(sha, [], checks, service.clock.now());
  if (read.kind !== "finished") return { read, sha };
  const runs = await host.shaRuns(repo, sha);
  return { read: headRead(sha, runs.flatMap((r) => (typeof r.status === "string" ? [r.status] : [])), checks, service.clock.now()), sha };
}

/**
 * Where the upstream PR stands (the hub's train `upstream`): undefined once it merged. Its Change on the train says,
 * else GitHub, asked with no transaction open. `others`: as an agent of that bot that waits on somebody else's PR hears
 * of it, failed only once nobody works on it (`adrift`).
 */
export async function upstream(service: Service, team: string, target: Target & { kind: "pr" }, limit: PassLimit, others?: ProjectRef): Promise<Waiting | undefined> {
  const repo = repoOf(target);
  const n = target.number;
  const latest = await service.db.transaction(team, (tx) => latestFor(tx, repo, n));
  let read: UpstreamPull | undefined;
  if (asksGitHub(latest) && isOwn(n)) {
    const row = await service.db.transaction(team, tx => storedChange(tx, repo, n));
    read = { kind: row?.landedSha ? "merged" : row && row.closedMs === undefined ? "open" : "closed" };
  } else if (asksGitHub(latest)) {
    try {
      const pull = await (await opened(service, team, repo, limit)).pull(repo, n);
      read = pull?.merged === true ? { kind: "merged" } : pull?.state !== "open" ? { kind: "closed" } : { kind: "open" };
    } catch (error) {
      limit.note(error);
      read = { kind: "unread", message: error instanceof Error ? error.message : String(error) };
    }
  }
  const waiting = upstreamOf(repo, n, latest, read);
  if (!waiting || !others) return waiting;
  const now = service.clock.now();
  const pr = { projectRef: others, repo, prNumber: n, prUrl: targetUrl(target) };
  return adrift(latest, waiting, needsHand(latest, waiting) ? await service.db.transaction(team, (tx) => inHand(tx, pr, latest, now)) : {}, now);
}

async function waitWriter(tx: Tx, task: Task, target: Target): Promise<string | undefined> {
  if (target.kind !== "pr" || task.kind === "review") return;
  const prUrl = targetUrl(target);
  const latest = await latestFor(tx, repoOf(target), target.number);
  const named = [task.pr, task.result?.prUrl].some((url) => url && prKey(url) === prKey(prUrl));
  const owner = latest?.taskId && latest.workstreamId === task.workstreamId ? await currentWriter(tx, latest) : undefined;
  if (!named && latest?.taskId !== task.taskId && owner !== task.taskId && !await wasWriter(tx, task.taskId, prUrl)) return;
  if (task.kind !== "write") return task.taskId;
  return owner ?? currentWriter(tx, { ...task, prUrl });
}

/** The state of the PR's newest Change on the train; undefined when it has none. */
async function trainState(service: Service, team: string, target: Target & { kind: "pr" }): Promise<ChangeState | undefined> {
  return (await service.db.transaction(team, (tx) => latestFor(tx, repoOf(target), target.number)))?.state;
}

/** The PR's own head finished red: what the wait keeps for it, and the writer's line; undefined otherwise or unread. */
async function headRed(service: Service, team: string, target: Target & { kind: "pr" }, url: string, limit: PassLimit): Promise<[string, string] | undefined> {
  let now: Read;
  try {
    now = await read(service, team, target, limit);
  } catch (error) {
    console.warn(`merge wait: the PR's own CI not read (${url}): ${failure(error)}`);
    return undefined;
  }
  const line = headRedLine(url, now);
  return line === undefined || now.kind !== "finished" ? undefined : [`${HEAD_RED}${now.label}`, `${line}${await sameAsMain(service, team, target, now)}`];
}

/**
 * A PR's red checks that are red on its base too: re-run, each hangs or fails again and takes one of the repo's places
 * in CI from the base's fix, so the line says to leave them ('' otherwise).
 */
async function sameAsMain(service: Service, team: string, target: Target & { kind: "pr" }, now: Read): Promise<string> {
  if (now.kind !== "finished" || now.failing.length === 0) return "";
  const ci = await service.db.transaction(team, (tx) => mainCi(tx, repoOf(target)));
  const main = ci?.state === "red" ? ci.failing : [];
  const same = now.failing.filter((name) => main.includes(name));
  return same.length === 0 ? "" : ` ${same.join(", ")} ${same.length === 1 ? "is" : "are"} red on main too: don't re-run ${same.length === 1 ? "it" : "them"}, as the train rebases your PR once main's fix lands.`;
}

/** A wait's row: a wait with `merged` keeps the failure it last woke its task for ('' none); null for a CI wait, which
 * keeps how far its PR's checks have got ("7/12") once a pass read them running. */
type WaitRow = { task_id: string; url: string; created_ms: string; errors: string; merged: string | null; progress: string | null; monitor_job: string | null };

/** What a pass does with one wait, decided from GitHub with no transaction open. */
type Outcome =
  /** Leave it as it is, for the next pass. */
  | { kind: "keep" }
  /** It goes, silently: its task ended or is gone, its order is closed (its token went with it), its URL is none, or its writer's own PR passed review and is on the train, green (`quietOwnWake`). */
  | { kind: "drop" }
  /** Its row changes, and nobody is woken. */
  | { kind: "note"; errors?: number; merged?: string; progress?: string | null }
  /** Its task is woken with `line`: after it, the wait goes, or a merge wait goes on having told `goesOn`. */
  | { kind: "wake"; line: string; goesOn?: string; givenUp: boolean; errors?: number };

async function decide(service: Service, team: string, wait: WaitRow, task: Task | undefined, closed: boolean, limit: PassLimit): Promise<Outcome> {
  if (!task || closed) return { kind: "drop" };
  const target = targetOf(wait.url);
  if (!target) return { kind: "drop" };
  const writer = () => service.db.transaction(team, (tx) => waitWriter(tx, task, target));
  if (task.state === "cancelled" || task.state === "failed") {
    if (wait.monitor_job) return { kind: "drop" };
    const owner = await writer();
    if (!owner || owner === task.taskId) return { kind: "drop" };
  }
  const errors = Number(wait.errors);
  const merged = wait.merged;
  let line: string | undefined;
  let goesOn: string | undefined;
  let note: { errors?: number; merged?: string; progress?: string | null } | undefined;
  if (merged === null) {
    try {
      const now = await read(service, team, target, limit, wait.monitor_job !== null);
      if (errors > 0) note = { errors: 0 };
      // How far its checks have got, kept when it moved: the agents list says it while the task waits (the hub's
      // `setProgress`).
      const progress = now.kind === "running" && now.done !== undefined && now.total !== undefined ? `${now.done}/${now.total}` : null;
      if (progress !== wait.progress) note = { ...note, progress };
      // Its own PR passed review and is on the train, green or merged: no news, so its writer stays ended.
      if (!wait.monitor_job && target.kind === "pr" && await writer() && quietOwnWake(now, await trainState(service, team, target))) {
        console.info(`ci wait: ${task.taskId}'s own PR passed review and is on the train; its wait ends without a wake (${wait.url})`);
        return { kind: "drop" };
      }
      line = summary(target, now);
      if (line !== undefined && target.kind === "pr") line += await sameAsMain(service, team, target, now);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      // GitHub's rate limit is used up: no failure of the wait, which reads again once it resets.
      if (rateLimited(error)) return { kind: "keep" };
      if (errors + 1 < READ_TRIES) {
        console.warn(`ci wait: ${hostOf(repoOf(target)).name} not read (${wait.url}): ${failure(error)}`);
        note = { errors: errors + 1 };
      } else {
        line = unreadLine(wait.url, why);
      }
    }
  } else {
    if (target.kind !== "pr") return { kind: "drop" };
    // A merge read that fails leaves the wait as it is, for the next pass.
    let m: Merge;
    let own: boolean;
    try {
      own = (await writer()) !== undefined;
      m = waitingMerge(await upstream(service, team, target, limit, own || wait.monitor_job ? undefined : task.projectRef));
    } catch (error) {
      console.warn(`merge wait: the train not read (${wait.url}): ${failure(error)}`);
      return { kind: "keep" };
    }
    // A Monitor polling for a merge waits through intermediate train failures.
    if (wait.monitor_job && (m.kind === "pending" || m.kind === "failed")) return { kind: "keep" };
    if (m.kind === "pending") {
      const red = own && !isOwn(target.number) ? await headRed(service, team, target, wait.url, limit) : undefined;
      if (red !== undefined && merged !== red[0]) [line, goesOn] = [red[1], red[0]];
      // Back on its way, its next failure wakes the task again.
      else if (red === undefined && merged !== "") note = { merged: "" };
    } else if (m.kind === "failed" && m.why !== merged) {
      line = mergeLine(wait.url, m, own);
      goesOn = m.why;
    } else if (m.kind === "merged" || m.kind === "over") line = mergeLine(targetUrl(target), m, own);
  }
  const givenUp = service.clock.now() - Number(wait.created_ms) >= giveUpMs(merged !== null);
  if (line === undefined && givenUp) {
    line = givenUpLine(wait.url, merged !== null);
    goesOn = undefined;
  }
  if (line === undefined) return note ? { kind: "note", ...note } : { kind: "keep" };
  return { kind: "wake", line, givenUp, ...(goesOn !== undefined ? { goesOn } : {}), ...(note?.errors !== undefined ? { errors: note.errors } : {}) };
}

/**
 * The wait's row, taken, as the pass read it; undefined once it is gone (a pass before this one, or its task's
 * erase), or changed since: another pass woke its task for a failure on the train meanwhile (a pass whose instance
 * died, ending late), or the task asked again for the other kind of wait. The next pass reads it as it is now.
 */
async function taken(tx: Tx, wait: WaitRow): Promise<WaitRow | undefined> {
  const [row] = await tx<WaitRow[]>`select task_id, url, created_ms, errors, merged, progress, monitor_job from ci_waits where task_id = ${wait.task_id} and url = ${wait.url} for update`;
  return row && row.merged === wait.merged && row.monitor_job === wait.monitor_job ? row : undefined;
}

const done = (tx: Tx, wait: WaitRow) => tx`delete from ci_waits where task_id = ${wait.task_id} and url = ${wait.url}`;

/**
 * Wakes the waiting task with `line`, in `tx` (the hub's `tasks.message` by `ci`): whether it is to be started once
 * the transaction is in. The wait goes, or a merge wait goes on having told `goesOn`.
 */
async function wake(service: Service, tx: Tx, wait: WaitRow, outcome: Outcome & { kind: "wake" }): Promise<boolean> {
  const task = await taskRow(tx, wait.task_id);
  if (!task) throw new ToolError("not_found", `No task ${wait.task_id}.`);
  const target = targetOf(wait.url);
  let line = outcome.line;
  // A PR's CI wake carries its still-open blocking findings, so a writer back from a rebase still fixes them.
  if (target?.kind === "pr" && task.kind !== "review" && wait.merged === null) {
    const open = await openBlocking(tx, targetUrl(target));
    if (open !== "") line = `${line}\n\n${open}`;
  }
  const start = await wakeTask(tx, service.clock, task, line, target?.kind === "pr" ? "train" : undefined);
  if (outcome.goesOn !== undefined && !outcome.givenUp) await tx`update ci_waits set merged = ${outcome.goesOn} where task_id = ${wait.task_id} and url = ${wait.url}`;
  else await done(tx, wait);
  return start;
}

/** One wait's outcome, in a transaction of its own; whether a task was woken. */
async function settle(service: Service, team: string, wait: WaitRow, outcome: Outcome): Promise<boolean> {
  if (outcome.kind === "keep") return false;
  if (outcome.kind === "wake") {
    let sent: { taskId: string; start: boolean } | undefined;
    try {
      // The task's row first, then the wait's, as `wait_ci` takes them.
      sent = await service.db.transaction(team, async (tx) => {
        const task = await taskRow(tx, wait.task_id, true);
        const target = targetOf(wait.url);
        if (!task || !target) return;
        if (wait.monitor_job) {
          if (!(await finishMonitor(tx, service.clock, task, wait.url, wait.monitor_job, outcome.line))) return;
          return { taskId: task.taskId, start: false };
        }
        const taskId = await waitWriter(tx, task, target) ?? task.taskId;
        if (taskId !== task.taskId) await taskRow(tx, taskId, true);
        const row = await taken(tx, wait);
        if (!row) return;
        if (taskId !== task.taskId && !(await moveWriterWait(tx, task.taskId, taskId, row.url))) return;
        return { taskId, start: await wake(service, tx, { ...row, task_id: taskId }, outcome) };
      });
    } catch (error) {
      // Kept, to try again on the next pass, until it is given up.
      if (!outcome.givenUp) {
        console.warn(`ci wait: task not woken (${wait.task_id}): ${failure(error)}`);
        if (outcome.errors !== undefined) await service.db.transaction(team, (tx) => tx`update ci_waits set errors = ${outcome.errors ?? 0} where task_id = ${wait.task_id} and url = ${wait.url}`);
        return false;
      }
      console.warn(`ci wait: given up unsent (${wait.task_id}): ${failure(error)}`);
      await service.db.transaction(team, async (tx) => void ((await taken(tx, wait)) && (await done(tx, wait))));
      return false;
    }
    // An ended task goes on with the line: started now, or by the queue's next try if this start doesn't.
    if (sent?.start) {
      try {
        await starts(service).start(team, sent.taskId);
      } catch (error) {
        console.warn(`ci wait: ${sent.taskId} not started now, the queue's next try starts it: ${failure(error)}`);
      }
    }
    return sent !== undefined;
  }
  await service.db.transaction(team, async (tx) => {
    if (!(await taken(tx, wait))) return;
    if (outcome.kind === "drop") await done(tx, wait);
    else {
      if (outcome.errors !== undefined) await tx`update ci_waits set errors = ${outcome.errors} where task_id = ${wait.task_id} and url = ${wait.url}`;
      if (outcome.merged !== undefined) await tx`update ci_waits set merged = ${outcome.merged} where task_id = ${wait.task_id} and url = ${wait.url}`;
      if (outcome.progress !== undefined) await tx`update ci_waits set progress = ${outcome.progress} where task_id = ${wait.task_id} and url = ${wait.url} and merged is null`;
    }
  });
  return false;
}

/** Where a pass goes on from: the last wait the one before it read. */
type Cursor = { taskId: string; url: string };

/**
 * A pass over the team's waits (the hub's `pollCiWaits`), PASS_WAITS at most, in the order of their keys: one that
 * finished wakes its task and goes; a wait of a failed, cancelled or deleted task, or of one whose order is closed,
 * goes silently. One wait that fails
 * holds up no other. The next pass is due at once while waits are left past this one's, else in POLL_EVERY_MS while
 * any is open. One that meets a host's rate limit spent asks that host nothing more (`PassLimit`), and with no other
 * host to ask the next is due when the limit lifts, the rest of the waits read then.
 */
export const ciWaitsJob = outsideJob(
  async ({ service, team }, job) => {
    const after = (job.data as { after?: Cursor } | null)?.after;
    const { waits, tasks } = await service.db.transaction(team, async (tx) => {
      const waits = await tx<WaitRow[]>`
        select task_id, url, created_ms, errors, merged, progress, monitor_job from ci_waits
        where url not like 'Timer %' and (${after?.taskId ?? null}::text is null or (task_id, url) > (${after?.taskId ?? ""}, ${after?.url ?? ""}))
        order by task_id, url limit ${PASS_WAITS}`;
      const ns = [...new Set(waits.map((w) => numberOf("T", w.task_id)).filter((n) => n !== undefined))];
      const rows =
        ns.length === 0
          ? []
          : await tx<{ data: Task; closed: boolean }[]>`
            select t.data, coalesce(w.state <> 'open', false) as closed from tasks t left join workstreams w on 'W' || w.n = t.workstream_id
            where t.n = any (string_to_array(${ns.join(",")}, ',')::bigint[])`;
      return { waits, tasks: new Map(rows.map((row) => [row.data.taskId, row])) };
    });
    let woken = 0;
    // One limit for each host the pass asks: one that is spent holds up no other's waits.
    const limits = new Map<string, PassLimit>();
    const limitOf = (url: string): PassLimit => {
      const target = targetOf(url);
      const host = target ? hostOf(repoOf(target)).name : "GitHub";
      const limit = limits.get(host) ?? new PassLimit(host);
      limits.set(host, limit);
      return limit;
    };
    for (const wait of waits) {
      try {
        const limit = limitOf(wait.url);
        const row = tasks.get(wait.task_id);
        if (await settle(service, team, wait, await decide(service, team, wait, row?.data, row?.closed === true, limit))) woken++;
      } catch (error) {
        console.error(`ci wait: ${wait.task_id}'s wait on ${wait.url} not read: ${failure(error)}`);
      }
    }
    if (woken > 0) console.info(`${woken} tasks woken by the CI they waited on`);
    for (const [host, { untilMs }] of limits) if (untilMs !== undefined) console.info(`ci wait: ${host}'s rate limit is spent until ${new Date(untilMs).toISOString()}: the waits are read again then`);
    const spent = limits.size > 0 && [...limits.values()].every((limit) => limit.untilMs !== undefined);
    const last = waits.at(-1);
    await service.db.transaction(team, async (tx) => {
      // Spent, the waits past this pass's are read once it lifts, from the start: those of this one were kept.
      if (waits.length === PASS_WAITS && last && !spent) await tx`insert into jobs (kind, data) values (${CI_WAITS}, ${{ after: { taskId: last.task_id, url: last.url } }}::jsonb)`;
      else if ((await tx`select 1 from ci_waits where url not like 'Timer %' limit 1`).length > 0) {
        const now = service.clock.now();
        const next = Math.min(...[...limits.values()].map((limit) => limit.nextIn(now)));
        await passDue(tx, Number.isFinite(next) ? next : new PassLimit().nextIn(now));
      }
    });
  },
  { key: () => CI_WAITS },
);
