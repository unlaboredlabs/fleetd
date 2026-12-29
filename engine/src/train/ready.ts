// A writer's ready PR is a slice (the hub's train `readyPass`, `writersBranch` and `writerOpenedPr`): an open, non-draft
// PR from one of a writer's branches goes on its repo's train as that writer's, once per head, while the writer's order
// is open. Not only the PR the writer's end finds for its own branch (../tasks/pr.ts): a second or third PR, from
// `fleetd/T7-pricing-2` or `fleetd/T7-docs`, in any of the bot's repos, opened before or after the end, too.
//
// What that is on the hub, and what it is here:
// - The hub's pass of the repo's loop. Here each step of the repo (./merge.ts) runs it, on one instance at a time:
//   at most every minute, and only once a webhook said a PR changed or five minutes passed (../github/told.ts); a repo
//   with no train yet has no step, so a writer's end adds `READY_JOB` for its project, which reads each of the
//   project's repos that has none.
// - A ready PR no task opened, labelled `fleetd-train`, goes on too, under an order of its own (./label.ts), in the
//   bot whose train has the repo, else the writer's at its end: so the pass reads the repo whether it has writers or
//   not, as the hub's does wherever its host opens such orders.
// - The hub's set of heads already offered. Here a Change of the PR at that head in any state, so a head the train
//   refused, or a lead took off, is never offered again until a push, on any instance; and a set per instance for
//   the heads offered since it started.
import { prUrl as pullUrl, repoKeyOf, repoOfKey } from "fleetd/shared/git_host";
import type { ProjectRef, Task } from "fleetd/contracts";
import { prRefused } from "fleetd/hub/train/events";
import { ToolError } from "fleetd/shared/errors";
import { writersBranch } from "fleetd/hub/tasks/pr";
import { outsideJob, perInstance, type Service, type Tx } from "../area.ts";
import { listAgain, takeList } from "../github/told.ts";
import { connected } from "../hosts/index.ts";
import { enqueue, type TrainDeps } from "./changes.ts";
import type { Pull } from "./host.ts";
import { labelKnown, labelReady, reopened, trainLabelled } from "./label.ts";
import * as records from "./records.ts";
import { wake } from "./wake.ts";
import { warnHourly } from "./warn.ts";

/** The job that reads, at a writer's end, its project's repos that have no train yet. */
export const READY_JOB = "train.ready";
/** How often a repo's open PRs are read at most (the hub's `readyEveryMs`). */
export const READY_EVERY_MS = 60_000;
/** The writers read per repo, newest first (the hub's `WRITERS_MAX`, per order there). */
const WRITERS_MAX = 500;

type Writer = { taskId: string; branch: string; projectRef: ProjectRef };

/** The heads offered since this instance started. */
const offered = perInstance(() => new Set<string>());

/** The project whose train has the repo, else `fallback`'s (a writer's end, for a repo with no train yet). */
async function ownerOf(tx: Tx, repo: string, fallback: ProjectRef | undefined): Promise<ProjectRef | undefined> {
  return (await records.train(tx, repo))?.projectRef ?? fallback;
}

/**
 * The write tasks of open orders that are running, idle, done or failed, with their branches: of the projects that
 * have the repo, and of the project its train runs in.
 */
export async function writersOf(tx: Tx, repo: string): Promise<Writer[]> {
  const owner = await records.train(tx, repo);
  const rows = await tx<{ data: Task }[]>`
    select t.data from (${records.openOrderTasks(tx)}) t
    where t.data ->> 'kind' = 'write' and t.state in ('running', 'idle', 'done', 'failed') and t.data ? 'branch'
      and (exists (select 1 from repos r where r.machine_id = t.machine_id and r.project_id = t.project_id and lower(r.repo_key) = ${repoKeyOf(repo)})
        or (t.machine_id = ${owner?.projectRef.machineId ?? null} and t.project_id = ${owner?.projectRef.projectId ?? null}))
    order by t.n desc limit ${WRITERS_MAX}`;
  return rows.flatMap(({ data: t }) => (t.branch ? [{ taskId: t.taskId, branch: t.branch, projectRef: t.projectRef }] : []));
}

/** Whether the PR at `head` is on the train already, or was at this head: nothing to offer. */
async function known(tx: Tx, repo: string, n: number, head: string): Promise<boolean> {
  if (await records.openFor(tx, repo, n)) return true;
  return (await records.latestFor(tx, repo, n))?.headSha === head;
}

/**
 * The repo's writers' ready PRs onto its train, each as its writer's, and its PRs labelled `fleetd-train` under orders
 * of their own in `owner`'s bot (./label.ts); a refusal goes to that writer's or that bot's lead. Never throws: GitHub
 * unavailable leaves the PR for a later read. `fallback`: the bot a repo with no train yet goes to, at a writer's end,
 * which reads now, whenever the repo was read last.
 */
export async function readyPass(deps: TrainDeps, service: Service, team: string, rawRepo: string, fallback?: ProjectRef): Promise<void> {
  const repo = rawRepo.toLowerCase();
  const { db, clock } = service;
  const key = `${team}\u0000${repo}`;
  const where = `train: open PRs of ${repo}`;
  /** Offered at a later read, though no webhook says it changed. */
  const later = () => db.transaction(team, (tx) => listAgain(tx, repo, "open"));
  try {
    if (!(await db.transaction(team, (tx) => takeList(tx, repo, "open", clock.now(), READY_EVERY_MS, fallback !== undefined)))) return;
    const initial = await db.transaction(team, async (tx) => {
      const owner = await ownerOf(tx, repo, fallback);
      return { owner, writers: owner ? undefined : await writersOf(tx, repo) };
    });
    const { owner } = initial;
    let { writers } = initial;
    if (writers?.length === 0) return;
    let pulls: Pull[];
    try {
      pulls = await deps.github.openPulls(service, team, repo);
    } catch (error) {
      await later();
      return warnHourly(service, `${team} ${where}`, (error as Error).message, `${where} not read: ${(error as Error).message}`);
    }
    for (const pull of pulls) {
      // A fork's PR is a person's, whatever its branch is called, and whatever its labels.
      if (pull.draft || pull.head.repo?.full_name.toLowerCase() !== repo) continue;
      const head = pull.head.sha.toLowerCase();
      const seen = `${key}\u0000${pull.number}\u0000${head}`;
      const labelled = owner !== undefined && trainLabelled(pull);
      if (!labelled && offered(service).has(seen)) continue;
      writers ??= await db.transaction(team, (tx) => writersOf(tx, repo));
      const writer = writers.find((candidate) => writersBranch(candidate.taskId, candidate.branch, pull.head.ref));
      if (!writer && !labelled) continue;
      // Offered here before, unless it is a labelled PR closed and reopened since at the same head (./label.ts).
      if (offered(service).has(seen) && (writer || !(await db.transaction(team, (tx) => reopened(tx, repo, pull.number, head))))) continue;
      if (await db.transaction(team, (tx) => (writer ? known : labelKnown)(tx, repo, pull.number, head))) continue;
      offered(service).add(seen);
      if (!writer) {
        if (!(await labelReady(deps, service, team, owner!, repo, pull))) {
          offered(service).delete(seen);
          await later();
        }
        continue;
      }
      const prUrl = pullUrl(repo, pull.number);
      try {
        const change = await enqueue(deps, service, team, writer.projectRef, { taskId: writer.taskId, prUrl });
        console.info(`train: a writer's ready PR is a slice: ${change.changeId} ${prUrl}`);
      } catch (error) {
        // GitHub didn't answer ("failed"), or anything else went wrong: nothing is wrong with the PR, and a later read
        // offers it again.
        if (!(error instanceof ToolError) || error.code === "failed") {
          offered(service).delete(seen);
          await later();
          warnHourly(service, `${team} ${prUrl}`, (error as Error).message, `train: ${prUrl} not offered: ${(error as Error).message}`);
          continue;
        }
        await db.transaction(team, (tx) => wake(tx, clock, writer.projectRef, prRefused(prUrl, writer.taskId, error.message, error.fix)));
      }
    }
  } catch (error) {
    warnHourly(service, `${team} ${where}`, (error as Error).message, `${where} not offered: ${(error as Error).message}`);
  }
}

/** At a writer's end: each of its project's repos on a host the team can read that has no train yet is read (`READY_JOB`). */
export const readyJob = (deps: TrainDeps) =>
  outsideJob(
    async ({ team, service }, job) => {
      const { projectRef: r } = job.data as { projectRef: ProjectRef };
      const untrained = await service.db.transaction(team, async (tx) => {
        const rows = await tx<{ repo_key: string }[]>`
          select distinct lower(repo_key) as repo_key from repos where machine_id = ${r.machineId} and project_id = ${r.projectId} and repo_key is not null`;
        const out: string[] = [];
        for (const { repo_key } of rows) {
          const repo = repoOfKey(repo_key);
          if (!repo) continue;
          if (!(await records.train(tx, repo))) out.push(repo);
        }
        return out;
      });
      for (const repo of untrained) {
        if (!(await connected(service, team, repo))) continue;
        await readyPass(deps, service, team, repo, r);
      }
    },
    { key: (job) => `train.ready:${(job.data as { projectRef: ProjectRef }).projectRef.machineId}/${(job.data as { projectRef: ProjectRef }).projectRef.projectId}` },
  );
