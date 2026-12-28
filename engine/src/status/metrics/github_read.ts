// One repo read from its git host (the hub's sweep.ts `sweepRepo` and host_acts.ts `read`): the landed changes since its
// cursor, written in one transaction with the cursor's move, then the people's reviews and comments as touches. The
// reader is the hub's own GitHubSource (./hosts.ts), or the client of the repo's host when that is GitCafe or Origin
// (src/hosts); the rules are the package's. The host is waited on with no transaction open; what the rows need of the
// team's other rows is read in the transaction that writes them.
import { commitUrl, pathOf, repoOfKey } from "fleetd/shared/git_host";
import type { ActorKind, Change, TrainEventData } from "fleetd/contracts";
import { GitHubSource } from "fleetd/hub/metrics/github";
import * as human from "fleetd/hub/metrics/human";
import { DAY_MS, type MergeRow, SKIPPED, type TouchRow, trainRepo } from "fleetd/hub/metrics/rows";
import { BACKFILL_MS, headTask, landedSince, mergedByHand, OVERLAP_MS, skipWhy } from "fleetd/hub/metrics/rules";
import { type GitHostSource, type HostAct, HostError, hostOf, type LandedCommit, type MergedPr, type RepoInfo, type RepoRef } from "fleetd/hub/metrics/source";
import { isGitHubRepo } from "fleetd/hub/projects/inspect";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { kindCode } from "fleetd/hub/time/kinds";
import type { Tx } from "../../area.ts";
import { type HostClient, onGithub, type OtherHostId } from "../../hosts/index.ts";
import { retentionDays } from "../time/store.ts";
import { landed } from "./project.ts";
import * as store from "./store.ts";
import { cursors, failed, inTx, ownerOf, type Sweeping, write } from "./sweep.ts";

/** The branches fleetd's write tasks push. */
const FLEETD_BRANCH = "fleetd/";

/** A failure's words: the host's own, or the database's. */
const whyOf = (error: unknown) => (error instanceof HostError ? error.message : `fleetd's database: ${error instanceof Error ? error.message : String(error)}`);

/** Reads one repo from GitHub and writes what it found; on failure the repo keeps its rows and says why (thrown). */
export async function readGithub(s: Sweeping, remote: string, now: number): Promise<{ rows: number; touches: number }> {
  const path = trainRepo(remote);
  const gh = path && (await kept(s, remote, () => s.hosts.github(s.service, s.team, path)));
  if (!gh) {
    const why = "the workspace's GitHub App isn't installed on this repository";
    await failed(s, remote, why);
    throw new HostError(why);
  }
  const source = new GitHubSource({
    run: (args) => {
      s.calls++;
      return gh.run(args);
    },
  });
  return await read(s, source, { remote, path }, now);
}

/** Reads one repo through the client of its own host, which isn't GitHub; as `readGithub` on failure. */
export const readHost = (s: Sweeping, host: { id: OtherHostId; client: HostClient }, remote: string, now: number): Promise<{ rows: number; touches: number }> =>
  read(s, host.client, { remote, path: repoOfKey(remote) ?? remote }, now, host.id);

async function read(s: Sweeping, source: GitHostSource, repo: RepoRef, now: number, api?: OtherHostId): Promise<{ rows: number; touches: number }> {
  const rows = await kept(s, repo.remote, () => readRepo(s, source, repo, now, api));
  const touches = await kept(s, repo.remote, () => readActs(s, source, repo.remote, now));
  return { rows, touches };
}

/** One part of a read: its failure is kept on the repo and thrown in the same words. */
async function kept<T>(s: Sweeping, remote: string, part: () => Promise<T>): Promise<T> {
  try {
    return await part();
  } catch (error) {
    const why = whyOf(error);
    await failed(s, remote, why);
    throw new HostError(why);
  }
}

/**
 * The landed changes since the repo's cursor, written in one transaction with the cursor's move. `api` is the host's id
 * when it isn't GitHub. Such a repo may have been read from git alone until now, which knows no pull requests: its first
 * read through the host goes back as far as a new repo's.
 */
async function readRepo(s: Sweeping, source: GitHostSource, repo: RepoRef, now: number, api?: OtherHostId): Promise<number> {
  const { remote } = repo;
  const was = await inTx(s, (tx) => cursors(tx, remote));
  const c = api === undefined || was.host === api ? was : { ...was, cursor: undefined, head: undefined, resume: undefined, floor: undefined };
  const headSeen = c.head;
  const since = c.cursor ?? now - BACKFILL_MS;
  const info = await source.repoInfo(repo);
  const top = await source.mergedSince(repo, since);
  const pulls = [...top.pulls];
  // A read the page cap cut short goes on from where it stopped, down to the oldest point any read still owes, on this
  // read and the next ones, so the cursor never moves past PRs not read yet.
  const floor = Math.min(c.floor ?? since, since);
  let rest: string | undefined;
  let readTo: number;
  if (top.rest) [rest, readTo] = top.rest;
  else if (c.resume) {
    const more = await source.mergedSince(repo, floor, c.resume);
    pulls.push(...more.pulls);
    if (more.rest) [rest, readTo] = more.rest;
    else readTo = floor;
  } else readTo = since;
  const commits = await source.defaultCommits(repo, info.defaultBranch, since, headSeen);
  // A commit the host didn't list with its PRs is asked about now, before the write's transaction.
  const pushed = landedSince(commits, headSeen, since);
  const prsOf = new Map<string, number[]>();
  for (const commit of pushed) prsOf.set(commit.sha, commit.prs ?? (await source.prsOfCommit(repo, commit.sha)));
  const head = commits[0]?.sha;
  return await inTx(s, async (tx) => {
    await store.lockWriter(tx);
    const owner = await ownerOf(tx, remote);
    const out = await prRows(tx, repo, info, pulls, owner);
    const landedShas = new Set([...pulls.flatMap((p) => p.mergeSha ?? []), ...(await knownShas(tx, remote))]);
    for (const commit of pushed) if (!landedShas.has(commit.sha) && (prsOf.get(commit.sha) ?? []).length === 0) out.push(pushRow(repo, commit, owner));
    await store.seeRepo(tx, remote, hostOf(remote));
    for (const row of out) {
      await write(tx, row);
      const t = mergedByHand(row);
      if (t) await store.upsertTouch(tx, t);
    }
    // Merges are known back to where the reads have reached; a cut-short read leaves it partly read.
    await tx`update metric_repos set host = ${api ?? hostOf(remote)}, default_branch = ${info.defaultBranch}, merged_cursor_ms = ${now - OVERLAP_MS},
        commits_cursor_sha = coalesce(${head ?? null}, commits_cursor_sha), last_ok_ms = ${now}, last_error = null,
        backfilled_ms = least(coalesce(backfilled_ms, ${readTo}), ${readTo}), merged_resume = ${rest ?? null},
        merged_resume_floor = ${rest === undefined ? null : floor}
      where repo = ${remote}`;
    return out.length;
  });
}

/** The commits already known as landed on the repo: merges and squashes the train or a PR left. */
async function knownShas(tx: Tx, remote: string): Promise<string[]> {
  const rows = await tx<{ sha: string }[]>`select merged_sha as sha from metric_merges where repo = ${remote} and merged_sha is not null and unit_key like 'pr:%'`;
  return rows.map((r) => r.sha);
}

/** The newest Change for a PR, if fleetd ever enqueued it. */
async function changeOf(tx: Tx, repo: string, pr: number): Promise<Change | undefined> {
  const [row] = await tx<{ data: Change }[]>`select data from changes where repo = ${repo.toLowerCase()} and pr_number = ${pr} order by n desc limit 1`;
  return row?.data;
}

const actorKind = (k: ActorKind): ActorKind | undefined => (k === "unknown" ? undefined : k);
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const hostRow = (row: MergeRow): MergeRow => ({ ...row, src: "host" });

/** The rows the merged PRs make: a batch PR's members one each, every other PR as the projector would route it. */
async function prRows(tx: Tx, repo: RepoRef, info: RepoInfo, pulls: MergedPr[], fallback: [string, string] | undefined): Promise<MergeRow[]> {
  const lower = repo.path.toLowerCase();
  const train = isGitHubRepo(lower) || !onGithub(lower) ? lower : undefined;
  const out: MergeRow[] = [];
  for (const pr of pulls) {
    const base: TrainEventData = defined({ repo: train, mergedSha: pr.mergeSha, mergedAt: isoMs(pr.mergedMs), base: pr.base });
    if (pr.batchMembers.length > 0) {
      // The train's batch PR: its members landed in it, and it isn't counted itself.
      for (const n of pr.batchMembers) {
        const change = await changeOf(tx, repo.path, n);
        const d: TrainEventData = defined({ ...base, prNumber: n, batchPr: pr.number, changeId: change?.changeId, head: change?.branch });
        const row = await landed(tx, true, d, pr.mergedMs, fallback, undefined);
        if (row) out.push(hostRow(row));
      }
      continue;
    }
    const change = await changeOf(tx, repo.path, pr.number);
    // A Change a person merged on GitHub is fleetd's work merged by hand.
    const byTrain = change?.state === "merged" && change.byHand !== true;
    const d: TrainEventData = defined({
      ...base,
      prNumber: pr.number,
      prUrl: pr.url,
      changeId: change?.changeId,
      head: pr.head,
      prCreatedAt: pr.createdMs === undefined ? undefined : isoMs(pr.createdMs),
      authorKind: actorKind(pr.author),
      mergedByKind: actorKind(pr.mergedBy),
      mergedBy: pr.mergedByLogin,
    });
    const landedRow = await landed(tx, byTrain, d, pr.mergedMs, fallback, info.defaultBranch);
    if (!landedRow) continue;
    const row = hostRow(landedRow);
    if (pr.title !== "") row.title = pr.title;
    else delete row.title;
    if (pr.additions === undefined) delete row.additions;
    else row.additions = pr.additions;
    if (pr.deletions === undefined) delete row.deletions;
    else row.deletions = pr.deletions;
    const why = !byTrain && row.route !== SKIPPED ? skipWhy(pr, pathOf(repo.path), info) : undefined;
    if (why !== undefined) {
      row.route = SKIPPED;
      row.skipWhy = why;
    }
    out.push(row);
  }
  return out;
}

/** A first-parent commit no PR brought in: pushed straight to the default branch. */
function pushRow(repo: RepoRef, c: LandedCommit, owner: [string, string] | undefined): MergeRow {
  const row: MergeRow = {
    repo: repo.remote,
    unitKey: `commit:${c.sha}`,
    mergedMs: c.atMs,
    mergedSha: c.sha,
    route: c.bot ? SKIPPED : "direct",
    authorKind: c.bot ? "bot" : "human",
    url: commitUrl(repo.path, c.sha),
    src: "host",
  };
  if (owner) [row.machineId, row.projectId] = owner;
  if (c.bot) row.skipWhy = "bot";
  if (c.title !== "") row.title = c.title;
  return row;
}

/**
 * The repo's reviews and comments since its cursor (90 days back the first time), the people's written as touches,
 * and the cursor moved to `now` (host_acts.ts `read`). What fleetd's agents did under the same account is left out.
 */
async function readActs(s: Sweeping, source: GitHostSource, remote: string, now: number): Promise<number> {
  const since = (await inTx(s, (tx) => store.reviewsCursor(tx, remote))) ?? now - BACKFILL_MS;
  let acts: HostAct[];
  try {
    acts = await source.acts().actsSince(remote, since);
  } catch (error) {
    throw new HostError(`the git host was not read: ${error instanceof Error ? error.message : String(error)}`);
  }
  return await inTx(s, async (tx) => {
    await store.lockWriter(tx);
    let n = 0;
    for (const act of acts) {
      if (act.bot || (await agentsAct(tx, remote, act, now))) continue;
      await store.upsertTouch(tx, await touch(tx, remote, act));
      n++;
    }
    await store.setReviewsCursor(tx, remote, now);
    return n;
  });
}

/**
 * Whether an act on `remote` was made during a run of the fleetd task that wrote its PR (sweep.ts `agentsAct`): its
 * Change's task, else the task its `fleetd/T<n>` branch names when that task is one of the team's projects with the
 * repo. A run counts from its recorded run span; while the task runs, from its current attempt's start; and older
 * than the spans' retention, from the task's start to its end.
 */
export async function agentsAct(tx: Tx, remote: string, act: HostAct, nowMs: number): Promise<boolean> {
  const path = trainRepo(remote) ?? remote;
  const changeTask = (await changeOf(tx, path, act.prNumber))?.taskId;
  let n: number | undefined;
  if (changeTask !== undefined) {
    const digits = changeTask.slice(1);
    n = /^[+-]?\d+$/.test(digits) ? Number(digits) : undefined;
  } else {
    const t = act.head === undefined ? undefined : headTask(act.head);
    n = t !== undefined && (await taskOnRepo(tx, t, remote, path)) ? t : undefined;
  }
  if (n === undefined) return false;
  const taskId = `T${n}`;
  const inRun = await tx`select 1 from time_spans where task_id = ${taskId} and kind = ${kindCode("run")}
    and start_ms <= ${act.atMs} and (end_ms is null or end_ms >= ${act.atMs}) limit 1`;
  if (inRun.length > 0) return true;
  const [row] = await tx<{ state: string; started: string | null; ended: string | null }[]>`
    select state, data ->> 'startedAt' as started, ended_at as ended from tasks where n = ${n}`;
  if (!row) return false;
  const started = row.started === null ? undefined : parseMs(row.started);
  if (row.state === "running") {
    const [attempt] = await tx<{ v: string | null }[]>`
      select max(created_ms) as v from events where type = 'task.started' and data #>> '{data,taskId}' = ${taskId}`;
    const start = attempt?.v != null ? Number(attempt.v) : started;
    if (start !== undefined && act.atMs >= start) return true;
  }
  const spansFrom = nowMs - (await retentionDays(tx)) * DAY_MS;
  const end = (row.ended === null ? undefined : parseMs(row.ended)) ?? nowMs;
  return act.atMs < spansFrom && started !== undefined && act.atMs >= started && act.atMs <= end;
}

/** Whether task `n` belongs to a project of the team that has the repo: checked out, owning its train, or with a Change on it. */
async function taskOnRepo(tx: Tx, n: number, remote: string, path: string): Promise<boolean> {
  const lower = path.toLowerCase();
  const rows = await tx`select 1 from tasks t where t.n = ${n} and (
      exists (select 1 from metric_project_repos o where o.repo = ${remote} and o.machine_id = t.machine_id and o.project_id = t.project_id)
      or exists (select 1 from trains r where r.repo = ${lower} and r.machine_id = t.machine_id and r.project_id = t.project_id)
      or exists (select 1 from changes h where h.repo = ${lower} and h.machine_id = t.machine_id and h.project_id = t.project_id))`;
  return rows.length > 0;
}

/**
 * The order a PR belongs to and the project that owns it, when fleetd wrote it: its Change's, or the task its
 * `fleetd/T<n>-…` head names, or a landed change already routed as fleetd's (host_acts.ts `owner`).
 */
type Owner = { fleetd: boolean; workstreamId?: string; project?: [string, string] };

async function owner(tx: Tx, repo: string, pr: number, head: string | undefined): Promise<Owner> {
  const train = repoOfKey(repo);
  if (train !== undefined) {
    const [change] = await tx<{ w: string | null; m: string; p: string }[]>`
      select data ->> 'workstreamId' as w, machine_id as m, project_id as p from changes where repo = ${train.toLowerCase()} and pr_number = ${pr} order by n desc limit 1`;
    if (change) return { fleetd: true, ...(change.w === null ? {} : { workstreamId: change.w }), project: [change.m, change.p] };
  }
  const task = head?.startsWith(FLEETD_BRANCH) ? /^T(\d+)/.exec(head.slice(FLEETD_BRANCH.length))?.[1] : undefined;
  const [row] = await tx<{ route: string; w: string | null; m: string | null; p: string | null }[]>`
    select route, workstream_id as w, machine_id as m, project_id as p from metric_merges where repo = ${repo} and unit_key = ${`pr:${pr}`}`;
  const landedOwner: Owner = row
    ? {
        fleetd: row.route === "train" || row.route === "fleetd_by_hand",
        ...(row.w === null ? {} : { workstreamId: row.w }),
        ...(row.m !== null && row.p !== null ? { project: [row.m, row.p] as [string, string] } : {}),
      }
    : { fleetd: false };
  if (task !== undefined) {
    const [t] = await tx<{ w: string | null; m: string; p: string }[]>`select workstream_id as w, machine_id as m, project_id as p from tasks where n = ${Number(task)}`;
    const project = t ? ([t.m, t.p] as [string, string]) : landedOwner.project;
    return { fleetd: true, ...(t?.w ? { workstreamId: t.w } : {}), ...(project ? { project } : {}) };
  }
  return landedOwner;
}

async function touch(tx: Tx, repo: string, act: HostAct): Promise<TouchRow> {
  const [kind, credit] = act.kind === "review" ? ["host.review", human.reviewMs(act.lines)] : ["host.comment", human.COMMENT_MS];
  const o = await owner(tx, repo, act.prNumber, act.head);
  const t: TouchRow = { src: "host", srcKey: `${repo}#${kind}:${act.id}`, kind, atMs: act.atMs, creditMs: credit, repo, prNumber: act.prNumber, estimated: true, outside: !o.fleetd };
  if (o.project) [t.machineId, t.projectId] = o.project;
  if (o.workstreamId !== undefined) t.workstreamId = o.workstreamId;
  if (act.login !== undefined) t.keyId = act.login;
  return t;
}
