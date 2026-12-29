// A repo on a host fleetd can't read through an API (the hub's hub/metrics/no_host.ts): its landed changes come from
// git alone, the default branch's first-parent line as a node with it checked out reads it (`landed_log`). How each
// commit is routed is the package's (fleetd/hub/metrics/rules: a `Fleetd-Change` trailer or a Change's merge sha is
// the train's, a fleetd task's commits by hand are `fleetd_by_hand`, another merge `outside`, any other commit
// `direct`). The node is waited on with no transaction open; the rows and the cursor's move are one transaction.
import type { Change } from "fleetd/contracts";
import { type MergeRow, SKIPPED } from "fleetd/hub/metrics/rows";
import { BACKFILL_MS, changeTrailer, isSync, subjectPr, subjectTask } from "fleetd/hub/metrics/rules";
import { hostOf } from "fleetd/hub/metrics/source";
import { parseMs } from "fleetd/hub/store/time";
import { clip } from "fleetd/hub/train/text";
import { CAP_LANDED_LOG } from "fleetd/shared/node_link";
import type { GitCommit, LandedLog } from "fleetd/shared/sessions";
import type { Tx } from "../../area.ts";
import { change as changeOf, requested, taskWorkstream, workstream } from "./project.ts";
import * as store from "./store.ts";
import { cursors, failed, inTx, type Sweeping, write } from "./sweep.ts";

/** How long a node has to read a checkout's landed log (the node's own LANDED_LOG_TIMEOUT). */
const LANDED_LOG_SEC = 60;

/** A project's checkout: machine, project. */
type At = [string, string];

class Unread extends Error {}

/** Reads one repo from git on a checkout of it and writes what it found; on failure the repo keeps its rows and says why. */
export async function readGit(s: Sweeping, remote: string, now: number): Promise<number> {
  try {
    return await readRepo(s, remote, now);
  } catch (error) {
    const why = error instanceof Unread ? error.message : `fleetd's database: ${error instanceof Error ? error.message : String(error)}`;
    await failed(s, remote, why);
    throw new Unread(why);
  }
}

async function readRepo(s: Sweeping, remote: string, now: number): Promise<number> {
  const [repo, checkouts] = await inTx(s, async (tx) => [
    await cursors(tx, remote),
    await tx<{ m: string; p: string }[]>`select machine_id as m, project_id as p from metric_project_repos where repo = ${remote} order by machine_id, project_id`,
  ] as const);
  const branch = repo.branch;
  if (branch === undefined) throw new Unread("its default branch isn't known yet: no node has said");
  let found: { m: string; p: string } | undefined;
  for (const r of checkouts) {
    if (await s.hosts.can(s.service, s.team, r.m, CAP_LANDED_LOG)) {
      found = r;
      break;
    }
  }
  if (!found) throw new Unread("no machine with it checked out is connected to read its git log");
  const at: At = [found.m, found.p];
  const since = repo.cursor ?? now - BACKFILL_MS;
  let log: LandedLog;
  try {
    const call = { op: "landed_log" as const, projectId: found.p, branch, sinceMs: Math.max(since, 0), ...(repo.head === undefined ? {} : { stopAt: repo.head }) };
    const out = await s.hosts.read(s.service, s.team, found.m, call, LANDED_LOG_SEC);
    if (out.kind !== "landed_log") throw new Error("the node sent no landed log");
    const { kind: _kind, ...rest } = out;
    log = rest;
  } catch (error) {
    throw new Unread(error instanceof Error ? error.message : String(error));
  }
  const head = log.commits[0]?.sha;
  return await inTx(s, async (tx) => {
    await store.lockWriter(tx);
    const out = await rows(tx, remote, branch, at, log.commits);
    await store.seeRepo(tx, remote, hostOf(remote));
    for (const row of out) await write(tx, row);
    // A failed fetch read the last fetched copy: its rows count, but the repo isn't read as of now.
    const error = log.fetchFailed === undefined ? null : clip(`git fetch failed: ${log.fetchFailed}`, 500);
    await tx`update metric_repos set host = ${hostOf(remote)}, default_branch = ${branch}, merged_cursor_ms = ${now},
        commits_cursor_sha = coalesce(${head ?? null}, commits_cursor_sha),
        last_ok_ms = case when ${error}::text is null then ${now} else last_ok_ms end, last_error = ${error},
        backfilled_ms = coalesce(backfilled_ms, ${since})
      where repo = ${remote}`;
    return out.length;
  });
}

/** The Changes the train merged, by their merge sha: one each, or a batch's members. */
async function mergedBySha(tx: Tx): Promise<Map<string, Change[]>> {
  const out = new Map<string, Change[]>();
  const found = await tx<{ sha: string; data: Change }[]>`
    select lower(data ->> 'mergedSha') as sha, data from changes where state = 'merged' and data ->> 'mergedSha' is not null order by n`;
  for (const { sha, data } of found) {
    let list = out.get(sha);
    if (!list) out.set(sha, (list = []));
    list.push(data);
  }
  return out;
}

/** The route-free fields every row from git has. */
function baseRow(remote: string, c: GitCommit, owner: At | undefined): MergeRow {
  const row: MergeRow = { repo: remote, unitKey: `commit:${c.sha}`, mergedMs: c.atMs, mergedSha: c.sha.toLowerCase(), route: "", src: "git" };
  if (owner) [row.machineId, row.projectId] = owner;
  if (c.subject !== "") row.title = c.subject;
  return row;
}

/** Fills a fleetd row's order: its workstream and when it was asked for. */
async function withOrder(tx: Tx, row: MergeRow, ws: string | undefined): Promise<void> {
  const w = ws ?? (row.taskId === undefined ? undefined : await taskWorkstream(tx, row.taskId));
  const order = w === undefined ? undefined : await workstream(tx, w);
  if (order) {
    const r = await requested(tx, order);
    row.requestedMs = r.atMs;
    row.requestedBasis = r.basis;
  }
  if (w === undefined) delete row.workstreamId;
  else row.workstreamId = w;
}

/** The train's row for one Change a commit landed. */
async function trainRow(tx: Tx, base: MergeRow, id: string, change: Change | undefined, task: string | undefined, ws: string | undefined): Promise<MergeRow> {
  const row: MergeRow = { ...base, unitKey: change ? `pr:${change.prNumber}` : `change:${id}`, route: "train", changeId: id, mergedByKind: "train" };
  if (change) {
    row.prNumber = change.prNumber;
    row.url = change.prUrl;
    const created = parseMs(change.createdAt);
    if (created !== undefined) row.firstPrMs = created;
    row.machineId = change.projectRef.machineId;
    row.projectId = change.projectRef.projectId;
  }
  const t = change?.taskId ?? task;
  if (t !== undefined) row.taskId = t;
  await withOrder(tx, row, change?.workstreamId ?? ws);
  return row;
}

/** The rows the default branch's line makes, newest first, as the rules route them. */
export async function rows(tx: Tx, remote: string, branch: string, owner: At | undefined, commits: GitCommit[]): Promise<MergeRow[]> {
  const out: MergeRow[] = [];
  // The tasks of the last commit when it was one of a task's by hand: the commits after it in a row are the same rebase.
  let run: string | undefined;
  const landed = await mergedBySha(tx);
  for (const c of commits) {
    const base = baseRow(remote, c, owner);
    const merge = c.parents.length > 1;
    const tasks = c.tasks ?? [];
    const byTrailer = (c.changes ?? []).map(changeTrailer).filter((t) => t !== undefined);
    if (byTrailer.length > 0) {
      run = undefined;
      for (const [id, task, ws] of byTrailer) out.push(await trainRow(tx, base, id, await changeOf(tx, id), task, ws));
      continue;
    }
    const sha = c.sha.toLowerCase();
    const merged = landed.get(sha);
    if (merged) {
      landed.delete(sha);
      run = undefined;
      for (const change of merged) out.push(await trainRow(tx, base, change.changeId, change, undefined, undefined));
      continue;
    }
    const key = JSON.stringify(tasks);
    if (!merge && tasks.length > 0 && run === key) continue;
    run = undefined;
    const row = base;
    if (c.authorName.endsWith("[bot]")) {
      row.route = SKIPPED;
      row.skipWhy = "bot";
      row.authorKind = "bot";
    } else if (merge && isSync(c.subject, branch)) {
      row.route = SKIPPED;
      row.skipWhy = "merge_back";
    } else {
      const task = merge ? (c.mergedTasks?.[0] ?? subjectTask(c.subject) ?? tasks[0]) : tasks[0];
      const pr = merge ? subjectPr(c.subject) : undefined;
      if (pr !== undefined) row.prNumber = pr;
      row.route = task !== undefined ? "fleetd_by_hand" : merge ? "outside" : "direct";
      if (task !== undefined) {
        row.taskId = task;
        await withOrder(tx, row, undefined);
        if (!merge) run = key;
      }
    }
    out.push(row);
  }
  return out;
}
