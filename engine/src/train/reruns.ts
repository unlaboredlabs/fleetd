// Re-runs of a head's checks (the hub's train/flaky.ts, stale.ts and next.ts `rerunJobs`): a cancelled check is never
// a failure, so its job runs again on its own; a check that failed on a PR's own head gets one more try before it
// counts red, and the author and the lead hear in one line that it was flaky once the head is green; a check GitHub
// still shows pending after its workflow run finished gets that run re-run, once per head. What the hub keeps in
// memory per head is a row of `train_reruns` per Change (`load`, `save`); GitHub is asked with no transaction open.
// `latest`, `failedTests`, `flakyText` and the stale check's words are copied from the hub's train/github.ts,
// flaky.ts and stale.ts, which the package doesn't export.
import { type CheckRun, jobOf, logOf, workflowRun } from "fleetd/hub/train/checks";
import { rerunFloor, rerunsJobs } from "fleetd/hub/train/host_rules";
import { type BatchSkip, gatedName, noRerun, RERUN_BACKOFF_MS, RERUN_TRIES, type Reran, reran, type Rerun, rerunKey, type Reruns } from "fleetd/hub/train/next_rules";
import { hostOf } from "fleetd/shared/git_host";
import { parseMs } from "fleetd/hub/store/time";
import type { Service, Tx } from "../area.ts";
import { supported } from "../github/unsupported.ts";
import { askedAgain } from "./asked.ts";
import type { TrainGithub } from "./host.ts";
import { askAgain, keeping } from "./rerun.ts";

/** How many times the train re-runs a job whose check failed on a PR's own head before it counts it red. */
export const FAILED_RERUNS = 1;
/** How long a workflow run has been finished before a check of it GitHub still shows pending counts as stale. */
export const STALE_AFTER_MS = 5 * 60_000;
/** How often the train reads the workflow run of a check still pending on a head. */
const READ_EVERY_MS = 60_000;

/** A check that failed and was re-run, with the test its log named. */
export type Flaky = { check: string; test?: string };

/** What the train re-ran on one head. */
export type State = {
  /** Per job, by workflow run and check name: how often it re-ran, the run it saw, and GitHub's refusals. */
  jobs: [number, string, Rerun][];
  /** The checks that failed and re-ran, said once the head is green. */
  flaky: Flaky[];
  /** The workflow run re-ran for a stale check, with those checks' ids; when each pending run was read. */
  stale: { reran?: [number, number[]]; read: Record<string, number> };
};

/** Logs a warning at most hourly per key (merge.ts `warnHourly`). */
type Warn = (key: string, line: string) => void;

const fresh = (): State => ({ jobs: [], flaky: [], stale: { read: {} } });

/** The jobs as the hub's `Reruns`, keyed by `rerunKey` (whose NUL a jsonb row can't hold), and back. */
const rerunsOf = (state: State): Reruns => new Map(state.jobs.map(([run, name, r]) => [rerunKey(run, name), r]));
const keep = (state: State, reruns: Reruns): void => {
  state.jobs = [...reruns].map(([key, r]) => {
    const at = key.indexOf("\u0000");
    return [Number(key.slice(0, at)), key.slice(at + 1), r];
  });
};

/** What the train re-ran on the Change's head `sha`; nothing for a head it hasn't seen. */
export async function load(tx: Tx, changeId: string, sha: string): Promise<State> {
  const [row] = await tx<{ head_sha: string; data: State }[]>`select head_sha, data from train_reruns where change_id = ${changeId}`;
  return row && row.head_sha === sha ? row.data : fresh();
}

export async function save(tx: Tx, changeId: string, sha: string, state: State): Promise<void> {
  await tx`insert into train_reruns (change_id, head_sha, data) values (${changeId}, ${sha}, ${JSON.stringify(state)}::text::jsonb)
    on conflict (team_id, change_id) do update set head_sha = excluded.head_sha, data = excluded.data`;
}

export async function forget(tx: Tx, changeId: string): Promise<void> {
  await tx`delete from train_reruns where change_id = ${changeId}`;
}

/** The latest run of each check in `runs`, first-seen order (the hub's train/github.ts `latest`). */
export function latest(runs: CheckRun[]): CheckRun[] {
  const order: string[] = [];
  const twins = new Map<string, CheckRun[]>();
  for (const r of runs) {
    const seen = twins.get(r.name);
    if (seen === undefined) {
      order.push(r.name);
      twins.set(r.name, [r]);
    } else seen.push(r);
  }
  return order.map((n) => standing(twins.get(n)!));
}

/**
 * The run that stands for a check among its runs (the hub's `standing`): the newest, except that a
 * cancelled twin never stands in for a run that is still going, and a skipped twin never stands in for a run that ran.
 * Chosen from them all at once, not pairwise, so the order GitHub lists them in doesn't change it.
 */
function standing(twins: CheckRun[]): CheckRun {
  let pool = twins;
  if (pool.some((r) => r.status !== "completed")) pool = pool.filter((r) => r.conclusion !== "cancelled");
  if (pool.some((r) => r.conclusion !== "skipped")) pool = pool.filter((r) => r.conclusion !== "skipped");
  return pool.reduce((newest, r) => (r.id > newest.id ? r : newest));
}

/**
 * Re-runs each of `jobs` on its own, at most `most` times each, never while its workflow run still runs, and backing
 * off when GitHub refuses (the hub's `rerunJobs`). `runs` are all of the head's. Where the host runs no single job, each
 * check once more its own way (./rerun.ts).
 */
export async function rerunJobs(github: TrainGithub, service: Service, team: string, repo: string, jobs: CheckRun[], runs: CheckRun[], state: State, most: number, warn: Warn): Promise<Reran> {
  if (!rerunsJobs(repo)) return askAgain(github, service, team, repo, jobs, runs, warn);
  const now = service.clock.now();
  const reruns = rerunsOf(state);
  const busy = new Set(runs.filter((r) => r.status !== "completed").map(workflowRun).filter((w): w is number => w !== undefined));
  const out = noRerun();
  for (const r of jobs) {
    const run = workflowRun(r);
    const job = jobOf(r);
    if (run === undefined || job === undefined) {
      out.unknown = true;
      continue;
    }
    const key = rerunKey(run, r.name);
    const rerun = reruns.get(key) ?? { times: 0, seen: 0, refused: 0, at: 0 };
    reruns.set(key, rerun);
    if (rerun.times > 0 && r.id <= rerun.seen) out.pending = true;
    else if (rerun.times >= most) out.spent = true;
    else if (rerun.refused >= RERUN_TRIES) out.gaveUp = true;
    else if (now < rerun.at) out.refused = true;
    else if (busy.has(run)) out.busy = true;
    else {
      try {
        supported(await github.rerunJob(service, team, repo, job), "re-run a job");
        console.info(`train: re-ran a job: ${repo} run ${run} job ${job} (${r.name})`);
        reruns.set(key, { times: rerun.times + 1, seen: r.id, refused: 0, at: 0 });
        busy.add(run);
        out.now = true;
      } catch (error) {
        rerun.refused += 1;
        rerun.at = now + RERUN_BACKOFF_MS * 2 ** (rerun.refused - 1);
        warn(`job not re-run ${repo} ${job}`, `train: job not re-run (${repo} job ${job}, try ${rerun.refused}): ${(error as Error).message}`);
        if (rerun.refused >= RERUN_TRIES) out.gaveUp = true;
        else out.refused = true;
      }
    }
  }
  keep(state, reruns);
  return out;
}

/**
 * Re-runs each job of `red` that failed (not cancelled), and each cancelled job of its workflow run, on its own, once
 * (the hub's `rerunFailed`): whether it re-ran one now. Undefined when the failure stands. Each failed job it re-ran
 * goes in the state's `flaky`, with the test its log names.
 */
export async function rerunFailed(github: TrainGithub, service: Service, team: string, repo: string, red: CheckRun[], runs: CheckRun[], state: State, warn: Warn): Promise<boolean | undefined> {
  const cancelled = (r: CheckRun) => r.conclusion === "cancelled";
  const failed = red.filter((r) => !cancelled(r));
  if (failed.length === 0) return false;
  // A job that failed because one it needs was cancelled passes only once that one re-runs too.
  const failedRuns = failed.map(workflowRun).filter((w): w is number => w !== undefined);
  const beside = latest(runs)
    .filter((r) => cancelled(r) && failedRuns.includes(workflowRun(r) ?? -1))
    .filter((r) => !failed.some((f) => f.name === r.name));
  const all = [...failed, ...beside].sort((a, b) => a.id - b.id);
  const out = await rerunJobs(github, service, team, repo, all, runs, state, FAILED_RERUNS, warn);
  if (out.unknown || out.spent || out.gaveUp) return undefined;
  const reruns = rerunsOf(state);
  // A host that runs no single job keeps what was asked for itself (./asked.ts).
  const sha = failed[0]!.head_sha;
  const again = rerunsJobs(repo) || !sha ? undefined : await service.db.transaction(team, (tx) => askedAgain(tx, repo, sha));
  for (const r of all) {
    if (cancelled(r) || !(again ? again.has(r.name) : reran(reruns, r)) || state.flaky.some((f) => f.check === r.name)) continue;
    let test: string | undefined;
    const log = again ? logOf(r) : jobOf(r);
    if (log !== undefined) {
      try {
        test = failedTest(supported(await github.jobLog(service, team, repo, Number(log), again ? log : undefined), "read a job's log"));
      } catch (error) {
        warn(`job log ${repo} ${log}`, `train: job log not read (${repo} job ${log}): ${(error as Error).message}`);
      }
    }
    state.flaky.push(test === undefined ? { check: r.name } : { check: r.name, test });
  }
  return out.now;
}

/** The most failing tests `failedTests` names (the hub's flaky.ts `TESTS_MAX`). */
const TESTS_MAX = 20;

/** The first failing test a job's log names (cargo, nextest, Go, pytest, Bun, vitest, jest, Playwright); undefined for none. */
export function failedTest(log: string): string | undefined {
  return failedTests(log)[0];
}

/**
 * How Bun in colour, vitest and Playwright print a failed test. Each ends its line with the test's time, and Playwright
 * puts the test's number in the run first: both differ on every run, so neither is in the name. A line with a cross and
 * no time is some program's own ("✗  git is not installed; ..."), printed whatever test failed.
 */
const CROSSED = [/^✗ (.+) \[[\d.]+m?s\]$/, /^× (.+?) [\d.]+m?s(?: \(.+\))?$/, /^✘ +\d+ (.+) \([\d.]+(?:ms|s|m|h)\)$/];
/** Bun in colour leaves the time out for a test that failed within microseconds: its name is in bold, the space before it too. */
const BUN_UNTIMED = /\u001b\[31m✗\u001b\[0m.*\u001b\[1m [^\u001b]+\u001b\[0m\s*$/;

/**
 * Every failing test a job's log names, in order, each once, at most `TESTS_MAX`: the hub's flaky.ts `failedTests`, but
 * a line with a cross counts only as a test runner prints it (`CROSSED`).
 */
export function failedTests(log: string): string[] {
  const out: string[] = [];
  for (const raw of log.split("\n")) {
    const line = plain(raw.endsWith("\r") ? raw.slice(0, -1) : raw).trim();
    let name: string | undefined;
    if (line.startsWith("test ") && line.endsWith(" ... FAILED")) name = line.slice(5, -" ... FAILED".length);
    else if (line.startsWith("FAIL [") && line.indexOf("]") >= 0) name = line.slice(line.indexOf("]") + 1);
    else if (line.startsWith("--- FAIL: ")) name = line.slice(10).split(/\s+/)[0] ?? "";
    else if (line.startsWith("FAILED ")) name = line.slice(7).split(" - ")[0] ?? "";
    // Bun: `(fail) describe > test [97.28ms]`.
    else if (line.startsWith("(fail) ")) name = line.slice(7).replace(/ \[[\d.]+m?s\]$/, "");
    else {
      const mark = ["FAIL ", "● "].find((m) => line.startsWith(m));
      name = mark !== undefined ? line.slice(mark.length) : CROSSED.map((c) => c.exec(line)?.[1]).find((n) => n !== undefined)
        ?? (BUN_UNTIMED.test(raw) ? line.slice(1) : undefined);
      if (name === undefined) continue;
    }
    const n = [...name.trim()].slice(0, 200).join("");
    if (n !== "" && !out.includes(n)) out.push(n);
    if (out.length >= TESTS_MAX) break;
  }
  return out;
}

/** A log line without GitHub's timestamp and terminal colours. */
function plain(line: string): string {
  const sp = line.indexOf(" ");
  let rest = line;
  if (sp >= 0) {
    const stamp = line.slice(0, sp);
    if (Buffer.byteLength(stamp) >= 20 && stamp.endsWith("Z") && stamp.includes("T")) rest = line.slice(sp + 1);
  }
  // An escape: `ESC [ ... letter`.
  return rest.replace(/\u001b[^A-Za-z]*[A-Za-z]?/g, "");
}

/** The line the author and the lead get when a re-run passed. */
export function flakyText(sha: string, flaky: Flaky[]): string {
  const checks = flaky.map((f) => (f.test !== undefined ? `${f.check} (test ${f.test})` : f.check));
  return `flaky CI on ${sha.slice(0, 12)}: ${checks.join(", ")} failed, then passed when the train re-ran it, so the train carries on; nothing to do`;
}

/** Why a head waits on `stale`, checks of a workflow run the train re-ran. */
function rerunWhy(stale: CheckRun[]): string {
  const names = stale.map((r) => `\`${r.name}\``).join(", ");
  return `its own head's ${names} stayed pending after its workflow run finished; the train re-ran that run and waits for the fresh result`;
}

/**
 * Re-runs the workflow run of a check in `waited` that GitHub still shows pending though the run finished
 * `STALE_AFTER_MS` ago (the hub's `rerunStale`): once per head, its runs read at most every `READ_EVERY_MS`. Defined
 * while a check it re-ran is still the stale one; undefined when no check is stale.
 */
export async function rerunStale(github: TrainGithub, service: Service, team: string, repo: string, sha: string, waited: CheckRun[], state: State, warn: Warn): Promise<{ now: boolean; why: string } | undefined> {
  const pending = waited.filter((r) => r.status !== "completed");
  if (pending.length === 0) return undefined;
  const now = service.clock.now();
  const head = state.stale;
  if (head.reran) {
    const ids = head.reran[1];
    const still = pending.filter((r) => ids.includes(r.id));
    return still.length > 0 ? { now: false, why: rerunWhy(still) } : undefined;
  }
  const due = [...new Set(pending.map(workflowRun).filter((w): w is number => w !== undefined))]
    .sort((a, b) => a - b)
    .filter((run) => {
      const at = head.read[String(run)];
      return at === undefined || now - at >= READ_EVERY_MS;
    });
  for (const run of due) head.read[String(run)] = now;
  for (const run of due) {
    let read;
    try {
      read = supported(await github.workflowRun(service, team, repo, run), "read a workflow run");
    } catch (error) {
      warn(`workflow run ${repo} ${run}`, `train: workflow run ${run} of ${repo} not read: ${(error as Error).message}`);
      continue;
    }
    const doneAt = read.status === "completed" && read.updated_at ? parseMs(read.updated_at) : undefined;
    if (doneAt === undefined || now - doneAt < STALE_AFTER_MS) continue;
    const stale = pending.filter((r) => workflowRun(r) === run);
    const again = async () => void supported(await github.rerunRun(service, team, repo, run), "re-run a workflow run");
    try {
      if (rerunsJobs(repo)) await again();
      else await keeping(service, team, repo, sha, new Map(stale.map((r) => [r.name, rerunFloor(repo, r, now)])), stale.map((r) => r.name), again);
    } catch (error) {
      warn(`stale run ${repo} ${run}`, `train: stale workflow run ${run} of ${repo} not re-run: ${(error as Error).message}`);
      continue;
    }
    console.info(`train: re-ran workflow run ${run} of ${repo}@${sha}, whose ${stale.map((r) => r.name).join(", ")} stayed pending after it finished`);
    head.reran = [run, stale.map((r) => r.id)];
    return { now: true, why: rerunWhy(stale) };
  }
  return undefined;
}

/**
 * A cancelled check the batch skips, or a cancelled job one of them needs, on a PR's own head: re-run once, and said
 * (the hub's next.ts `rerunCancelledSkips`, its words). Undefined when none is cancelled.
 */
export async function rerunCancelledSkips(github: TrainGithub, service: Service, team: string, repo: string, runs: CheckRun[], batch: BatchSkip[], state: State, warn: Warn): Promise<string | undefined> {
  const watched = (name: string) => batch.some((b) => gatedName(b.name, name) || b.needs.some((n) => gatedName(n, name)));
  const cancelled = runs.filter((r) => r.conclusion === "cancelled" && watched(r.name));
  if (cancelled.length === 0) return undefined;
  const names = cancelled.map((r) => `\`${r.name}\``).join(", ");
  const r = await rerunJobs(github, service, team, repo, cancelled, runs, state, 1, warn);
  if (r.gaveUp) return `its own head's ${names} was cancelled, and ${hostOf(repo).name} refused to re-run it ${RERUN_TRIES} times: push again or re-run it`;
  if (r.spent) return `its own head's ${names} was cancelled again after the train re-ran it: push again or re-run it`;
  if (r.now || r.pending) return `its own head's ${names} was cancelled; the train re-ran it`;
  if (r.busy) return `its own head's ${names} was cancelled; the train re-runs it once its workflow run is done`;
  if (r.refused) return `its own head's ${names} was cancelled, and ${hostOf(repo).name} refused to re-run it: the train asks again`;
  return `its own head's ${names} was cancelled, and the train could not re-run it`;
}
