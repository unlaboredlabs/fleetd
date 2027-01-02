// Scheduled runs on the base (the hub's hub/train/scheduled.ts). A workflow a schedule starts checks what pull
// requests don't, long after their merge. When the newest finished scheduled run of a workflow on the base failed, a
// fix order opens for the project's lead: it names the failed jobs, the run's link and the commits since that
// workflow's last green scheduled run. Each red night until the next green wakes that order's lead once.
//
// What the hub keeps in memory, and where it is here: when each repo's runs were last read (`scheduledReads`) and the
// runs dealt with (`scheduledSeen`) are the repo's `train_main_ci` row and `train_scheduled_seen` rows. Besides the
// hub's day, a run counts only once it finished after the train first read the repo's scheduled runs: a base that
// was already red when the team came is history, not a new failure.
//
// `newestFailures` and `scheduledOrderText` are the hub's, not in the package, copied with its words.
import { hostOf } from "fleetd/shared/git_host";
import type { ProjectRef } from "fleetd/contracts";
import { parseMs } from "fleetd/hub/store/time";
import { short } from "fleetd/hub/train/rules";
import type { WorkflowRun } from "fleetd/hub/train/host_types";
import { failure, type Tx } from "../area.ts";
import { supported } from "../github/unsupported.ts";
import { LeaseLost } from "./lease.ts";
import * as ci from "./main_ci.ts";
import { warnHourly } from "./warn.ts";
import { openOrder, type Pass } from "./fix_orders.ts";
import { wake } from "./wake.ts";

const SCHEDULED_EVERY_MS = 10 * 60_000;
const SCHEDULED_RECENT_MS = 24 * 60 * 60_000;
const COMMITS_SHOWN = 20;

/** A run or job that failed: a cancelled one didn't. */
const failed = (conclusion: string | null | undefined) => conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure";

/** Of `runs` (newest first), each workflow's newest run when it failed since `sinceMs`, with its newest green run before it. */
export function newestFailures(runs: WorkflowRun[], sinceMs: number): [WorkflowRun, WorkflowRun | undefined][] {
  const workflows = new Set<number>();
  const out: [WorkflowRun, WorkflowRun | undefined][] = [];
  runs.forEach((r, i) => {
    if (workflows.has(r.workflow_id)) return;
    workflows.add(r.workflow_id);
    const at = r.updated_at ? parseMs(r.updated_at) : undefined;
    if (!failed(r.conclusion) || at === undefined || at < sinceMs) return;
    out.push([r, runs.slice(i + 1).find((g) => g.workflow_id === r.workflow_id && g.conclusion === "success")]);
  });
  return out;
}

/** The fix order's text: which workflow failed where, its failed jobs and link, and the commits since its last green run. */
export function scheduledOrderText(base: string, run: WorkflowRun, jobs: string[], green: WorkflowRun | undefined, commits: { commits: [string, string][]; total: number } | undefined, host = "GitHub"): string {
  const workflow = run.name ?? "a scheduled workflow";
  const names = jobs.map((j) => `\`${j}\``).join(", ");
  let since: string;
  if (!green) since = "None of its recent scheduled runs passed, so the commits that broke it aren't narrowed down.";
  else if (green.head_sha.toLowerCase() === run.head_sha.toLowerCase()) {
    since = `Its scheduled run passed on this same commit before (${green.html_url}), so a flaky check or a change outside the repo is likelier than a commit.`;
  } else if (!commits) since = `${host} didn't list the commits since its last green scheduled run, at ${short(green.head_sha)}.`;
  else {
    since = `The commits since its last green scheduled run, at ${short(green.head_sha)}:`;
    for (const [sha, title] of commits.commits.slice(0, COMMITS_SHOWN)) since += `\n- ${sha} ${title}`;
    const more = Math.max(0, commits.total - Math.min(commits.commits.length, COMMITS_SHOWN));
    if (more > 0) since += `\n- and ${more} more`;
  }
  const file = run.path?.split("/").at(-1);
  const again = file !== undefined ? ` \`gh workflow run ${file} --ref ${base}\` runs it again.` : "";
  return (
    `Fix the scheduled run of \`${workflow}\` on ${base}: it failed at ${short(run.head_sha)} in ${names}. Its run: ${run.html_url} ` +
    `Pull requests and the merge train don't run it, so this is the first check of these commits there. ${since}\n` +
    `Find what broke it and make it pass again on ${base}.${again}`
  );
}

const markSeen = (tx: Tx, repo: string, run: number, atMs: number) => tx`insert into train_scheduled_seen (repo, run_id, at_ms) values (${repo}, ${run}, ${atMs}) on conflict do nothing`;

/**
 * At most every SCHEDULED_EVERY_MS: each workflow's newest scheduled run on the base read, a fix order for a failure
 * (the hub's `scheduledPass`). The base is the one main CI's read found; none yet, nothing is read.
 */
export async function scheduledPass(p: Pass): Promise<void> {
  const { service, team, repo } = p;
  const now = service.clock.now();
  const due = await p.write(async (tx) => {
    const r = await ci.row(tx, repo);
    if (r.scheduled_ms !== null && now - Number(r.scheduled_ms) < SCHEDULED_EVERY_MS) return undefined;
    await tx`update train_main_ci set scheduled_ms = ${now} where repo = ${repo}`;
    // Seen rows past the day looked back over go: their runs no longer count.
    await tx`delete from train_scheduled_seen where repo = ${repo} and at_ms < ${now - 2 * SCHEDULED_RECENT_MS}`;
    return { base: r.base, from: r.scheduled_from_ms === null ? undefined : Number(r.scheduled_from_ms) };
  });
  if (!due || due.base === null) return;
  const base = due.base;
  let runs: WorkflowRun[];
  try {
    runs = supported(await p.after.github.scheduledRuns(service, team, repo, base), "list scheduled runs");
  } catch {
    return;
  }
  // The first read: what failed before it is history.
  if (due.from === undefined) {
    await p.write((tx) => tx`update train_main_ci set scheduled_from_ms = ${now} where repo = ${repo} and scheduled_from_ms is null`);
    return;
  }
  for (const [run, green] of newestFailures(runs, Math.max(now - SCHEDULED_RECENT_MS, due.from))) {
    const seen = await p.write(async (tx) => (await tx`select 1 from train_scheduled_seen where repo = ${repo} and run_id = ${run.id}`).length > 0);
    if (seen) continue;
    let jobs;
    try {
      jobs = supported(await p.after.github.runJobs(service, team, repo, run.id), "list a workflow run's jobs");
    } catch (error) {
      warnHourly(service, `${team} train: a scheduled run's jobs not read (${repo} run ${run.id})`, failure(error), `train: a scheduled run's jobs not read (${repo} run ${run.id}): ${failure(error)}`);
      continue;
    }
    const red = jobs.filter((j) => failed(j.conclusion)).map((j) => j.name);
    // A run that failed before any job started (a broken workflow file): the workflow is what failed.
    if (red.length === 0) red.push(run.name ?? String(run.id));
    await scheduledFixOrder(p, p.projectRef, base, run, green, red);
  }
}

/** One fix order per failure, its run marked seen with it; left unseen when the order couldn't be opened, to try again next pass. */
async function scheduledFixOrder(p: Pass, projectRef: ProjectRef, base: string, run: WorkflowRun, green: WorkflowRun | undefined, jobs: string[]): Promise<void> {
  const { service, team, repo } = p;
  const now = service.clock.now();
  const sha = run.head_sha.toLowerCase();
  // Shards can change between nights and two nights can test the same commit. Track the workflow and
  // run separately from push checks. A green run ends the failure even if its order is still open.
  const workflow = `scheduled:${run.workflow_id}:`;
  const check = `${workflow}${run.id}`;
  const passed = green?.updated_at && parseMs(green.updated_at);
  const joined = await p.write(async (tx) => {
    const [last] = await tx<{ workstream_id: string; at_ms: string }[]>`
      select workstream_id, at_ms from train_fix_orders where repo = ${repo} and starts_with(check_name, ${workflow})
      order by at_ms desc limit 1`;
    if (!last || (passed && passed > Number(last.at_ms))) return false;
    const order = await p.deps.host.workstream(tx, last.workstream_id);
    if (!order?.open) return false;
    const line = `${order.workstreamId}: ${run.name ?? "Scheduled run"} failed again on ${repo}@${short(sha)} in ${jobs.join(", ")}. ${run.html_url}`;
    await wake(tx, service.clock, order.projectRef, line, order);
    await ci.putFixOrder(tx, repo, check, sha, order.workstreamId, now);
    await markSeen(tx, repo, run.id, now);
    return true;
  });
  if (joined) return;
  let commits: { commits: [string, string][]; total: number } | undefined;
  if (green && green.head_sha.toLowerCase() !== run.head_sha.toLowerCase()) {
    try {
      commits = await p.after.github.commitsSince(service, team, repo, green.head_sha, run.head_sha);
    } catch {
      commits = undefined;
    }
  }
  try {
    const order = await p.write(async (tx) => {
      const id = await openOrder(tx, service.clock, projectRef, scheduledOrderText(base, run, jobs, green, commits, hostOf(repo).name), `train-scheduled:${repo}:${run.id}`);
      await ci.putFixOrder(tx, repo, check, sha, id, now);
      await markSeen(tx, repo, run.id, now);
      return id;
    });
    console.info(`train: a scheduled run failed (${repo} run ${run.id}); fix order ${order} opened`);
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    warnHourly(service, `${team} train: fix order not opened for ${repo} run ${run.id}; tried again next pass`, failure(error), `train: fix order not opened for ${repo} run ${run.id}; tried again next pass: ${failure(error)}`);
  }
}
