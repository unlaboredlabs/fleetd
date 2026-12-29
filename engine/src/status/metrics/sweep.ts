// The host sweep (the hub's hub/metrics/sweep.ts): every project's repo read through its git host, not only repos with
// a train. It finds each project's origin by asking its node, then per repo reads the PRs merged since its cursor
// (90 days back the first time), the default branch's first-parent commits to find direct pushes, and the reviews and
// comments for the person's touches (./github_read.ts). A repo on a host with no reader here, or on one the team hasn't
// connected, is read from git alone on a machine with it checked out (./git_read.ts). The rules (when a repo is due, the first-parent line, what a merged
// PR is) are the package's (fleetd/hub/metrics/rules).
//
// What the hub leans on that an instance doesn't have: one loop that ticks each minute, reads every due repo in turn
// and remembers in memory which repos it tried, which a read asked for and which nodes it asked. Here those are rows
// (metric_repos.tried_ms and wanted_ms, metric_origin_asks), and the sweep is a chain of short jobs,
// `status.metrics_step`, that the team's minute tick (./upkeep.ts) starts when none runs. Each step does one thing,
// holding no transaction while it waits: it asks one node for a checkout's origin, or reads one repo from its host.
// Then it adds the next step, due at once, with what the tick has spent so far. So a team's other jobs are taken
// between steps, a repo that fails is kept as failing and the chain goes on, and only one step of a team runs at a
// time, on one instance. A step reads in a short transaction, waits, then writes in another, each write under the
// team's metrics writer lock.
//
// Bounds per team and tick (a minute): REPOS_PER_TICK repos read, ORIGINS_PER_TICK nodes asked, and no repo started
// once CALLS_PER_TICK GitHub calls are spent; one repo's read is held by the reader's own page caps (20 pages each of
// merged PRs, commits and PRs' reviews). REPOS_MAX repos are known. What is left waits for the next tick.
import { CAP_REPOS } from "fleetd/shared/node_link";
import { hostOf, remoteKey } from "fleetd/hub/metrics/source";
import { hostOf as gitHostOf, repoOfKey } from "fleetd/shared/git_host";
import { due, ORIGIN_EVERY_MS, ORIGIN_RETRY_MS } from "fleetd/hub/metrics/rules";
import { clip } from "fleetd/hub/train/text";
import { addJob, type Job, perInstance, type Run, type Service, type Tx } from "../../area.ts";
import { access, type HostClient, type OtherHostId } from "../../hosts/index.ts";
import { num } from "../time/store.ts";
import { readGit } from "./git_read.ts";
import { readGithub, readHost } from "./github_read.ts";
import { HOSTS, type Hosts } from "./hosts.ts";
import * as store from "./store.ts";
import { repoProjects } from "./tools.ts";

export const STEP_KIND = "status.metrics_step";
export const REPOS_PER_TICK = 10;
export const CALLS_PER_TICK = 300;
export const ORIGINS_PER_TICK = 20;
export const REPOS_MAX = 500;
/** How long a node has to look at a checkout (projects' SCAN_TIMEOUT_MS). */
const INSPECT_SEC = 10;

/** One step of the sweep: where it reads, and how many GitHub calls it has made. */
export type Sweeping = { readonly service: Service; readonly team: string; readonly hosts: Hosts; calls: number };

/** What a tick's chain has spent so far, carried from step to step. */
type Spent = { repos: number; origins: number; calls: number };

/** A short transaction of the team's own. */
export const inTx = <T>(s: Sweeping, work: (tx: Tx) => Promise<T>): Promise<T> => s.service.db.transaction(s.team, work);

/** Per instance: where it reads (a test puts its own). */
export const sweeps = perInstance(() => ({ hosts: HOSTS }));

/** Starts the tick's chain when none runs; its caller holds the team's metrics writer lock, so one is added. */
export async function startSweep(tx: Tx): Promise<void> {
  if ((await tx`select 1 from jobs where kind = ${STEP_KIND} limit 1`).length === 0) await addJob(tx, STEP_KIND, { repos: 0, origins: 0, calls: 0 } satisfies Spent, 0);
}

/**
 * One step (job `status.metrics_step`, outside): one node asked for its checkout's origin, or one due repo read; then
 * the next step, due at once, while the tick's bounds allow and something is left to do.
 */
export async function step(run: Omit<Run, "tx">, job: Job): Promise<void> {
  const { service, team, clock } = run;
  const spent = { repos: 0, origins: 0, calls: 0, ...(job.data as Partial<Spent>) };
  const s: Sweeping = { service, team, hosts: sweeps(service).hosts, calls: spent.calls };
  const now = clock.now();
  let did = false;
  if (spent.origins < ORIGINS_PER_TICK) {
    const project = await nextOrigin(s, now);
    if (project) {
      await askOrigin(s, project, now);
      spent.origins++;
      did = true;
    }
  }
  if (!did && spent.repos < REPOS_PER_TICK && s.calls < CALLS_PER_TICK) {
    const repo = await nextRepo(s, now);
    if (repo) {
      try {
        if (repo.host === "github") await readGithub(s, repo.repo, now);
        else {
          const host = await otherHost(s, repo.repo);
          if (host) await readHost(s, host, repo.repo, now);
          else await readGit(s, repo.repo, now);
        }
      } catch (error) {
        console.warn(`metrics: repo ${repo.repo} not read: ${error instanceof Error ? error.message : String(error)}`);
      }
      spent.repos++;
      did = true;
    }
  }
  spent.calls = s.calls;
  if (did) await inTx(s, (tx) => addJob(tx, STEP_KIND, spent, 0));
}

/** The repo's own host when it isn't GitHub and the team has connected it; a repo it can't be opened for says why. */
async function otherHost(s: Sweeping, remote: string): Promise<{ id: OtherHostId; client: HostClient } | undefined> {
  const repo = repoOfKey(remote);
  if (repo === undefined) return undefined;
  const { id } = gitHostOf(repo);
  if (id === "github") return undefined;
  try {
    const client = await access(s.service).hosts.open(s.service, s.team, id, repo);
    return client && { id, client };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    await failed(s, remote, why);
    throw error;
  }
}

/** The first due repo, marked tried now; undefined when none is. */
async function nextRepo(s: Sweeping, now: number): Promise<Sweepable | undefined> {
  return await inTx(s, async (tx) => {
    for (const r of await sweepable(tx)) {
      const tries = [r.triedMs, r.lastOkMs].filter((v): v is number => v !== undefined);
      const wanted = r.wantedMs !== undefined && (r.triedMs === undefined || r.wantedMs > r.triedMs);
      if (!due(tries.length ? Math.max(...tries) : undefined, r.lastMergeMs, wanted, now)) continue;
      await tx`update metric_repos set tried_ms = ${now} where repo = ${r.repo}`;
      return r;
    }
    return undefined;
  });
}

/** A repo the sweep may read. */
export type Sweepable = { repo: string; host: string; lastOkMs?: number; lastMergeMs?: number; triedMs?: number; wantedMs?: number };

/** Every repo the metrics know (projects' origins, trains, Changes), each made known to `metric_repos` up to REPOS_MAX. */
export async function sweepable(tx: Tx): Promise<Sweepable[]> {
  await store.lockWriter(tx);
  const [count] = await tx<{ n: string }[]>`select count(*) as n from metric_repos`;
  let room = REPOS_MAX - Number(count?.n ?? 0);
  for (const repo of (await repoProjects(tx)).keys()) {
    if (room <= 0) break;
    const added = await tx`insert into metric_repos (repo, host) values (${repo}, ${hostOf(repo)}) on conflict do nothing returning 1`;
    room -= added.length;
  }
  const rows = await tx<{ repo: string; host: string; ok: string | null; merged: string | null; tried: string | null; wanted: string | null }[]>`
    select r.repo, r.host, r.last_ok_ms as ok, r.tried_ms as tried, r.wanted_ms as wanted,
      (select max(merged_ms) from metric_merges m where m.repo = r.repo) as merged
    from metric_repos r order by r.repo`;
  return rows.map((r) => ({
    repo: r.repo,
    host: r.host,
    ...(r.ok === null ? {} : { lastOkMs: Number(r.ok) }),
    ...(r.merged === null ? {} : { lastMergeMs: Number(r.merged) }),
    ...(r.tried === null ? {} : { triedMs: Number(r.tried) }),
    ...(r.wanted === null ? {} : { wantedMs: Number(r.wanted) }),
  }));
}

/** A metrics read of `repos`: each is read again at the next tick if its last read is over a minute old. */
export async function want(tx: Tx, repos: string[], nowMs: number): Promise<void> {
  if (repos.length === 0) return;
  await store.lockWriter(tx);
  await tx`update metric_repos set wanted_ms = ${nowMs}
    where repo in (select jsonb_array_elements_text(${JSON.stringify(repos)}::text::jsonb)) and (wanted_ms is null or wanted_ms <= coalesce(tried_ms, 0))`;
}

type Checkout = { m: string; p: string; root: string };

/**
 * The next project whose node is due to be asked for its checkout's origin (once a day, or ten minutes after one that
 * didn't answer), marked asked now; projects that are gone are forgotten first.
 */
async function nextOrigin(s: Sweeping, now: number): Promise<Checkout | undefined> {
  return await inTx(s, async (tx) => {
    await store.lockWriter(tx);
    await tx`delete from metric_project_repos o where not exists (select 1 from projects p where p.machine_id = o.machine_id and p.project_id = o.project_id)`;
    await tx`delete from metric_origin_asks a where not exists (select 1 from projects p where p.machine_id = a.machine_id and p.project_id = a.project_id)`;
    const [next] = await tx<Checkout[]>`
      select p.machine_id as m, p.project_id as p, p.data ->> 'workspaceRoot' as root from projects p
      left join metric_project_repos o on o.machine_id = p.machine_id and o.project_id = p.project_id
      left join metric_origin_asks a on a.machine_id = p.machine_id and a.project_id = p.project_id
      where (o.checked_ms is null or o.checked_ms < ${now - ORIGIN_EVERY_MS}) and (a.asked_ms is null or a.asked_ms < ${now - ORIGIN_RETRY_MS})
        and p.data ->> 'workspaceRoot' is not null
      order by p.machine_id, p.project_id limit 1`;
    if (!next) return undefined;
    await tx`insert into metric_origin_asks (machine_id, project_id, asked_ms) values (${next.m}, ${next.p}, ${now})
      on conflict (team_id, machine_id, project_id) do update set asked_ms = excluded.asked_ms`;
    return next;
  });
}

/** Asks the project's node for its checkout's origin, and keeps it; a node that can't say is asked again later. */
async function askOrigin(s: Sweeping, { m, p, root }: Checkout, now: number): Promise<void> {
  let facts: { remote?: string; defaultBranch?: string };
  try {
    if (!(await s.hosts.can(s.service, s.team, m, CAP_REPOS))) return;
    const out = await s.hosts.read(s.service, s.team, m, { op: "repo_inspect", path: root }, INSPECT_SEC);
    if (out.kind !== "repo_facts") return;
    facts = out;
  } catch {
    return;
  }
  const repo = facts.remote === undefined ? undefined : remoteKey(facts.remote);
  if (repo === undefined) return;
  await inTx(s, async (tx) => {
    await store.lockWriter(tx);
    await store.seeRepo(tx, repo, hostOf(repo));
    await tx`insert into metric_project_repos (machine_id, project_id, repo, checked_ms) values (${m}, ${p}, ${repo}, ${now})
      on conflict (team_id, machine_id, project_id) do update set repo = excluded.repo, checked_ms = excluded.checked_ms`;
    await tx`update metric_repos set default_branch = ${facts.defaultBranch ?? null} where repo = ${repo} and default_branch is null`;
  });
}

/** Keeps why a repo's read failed; its rows stay. */
export async function failed(s: Sweeping, remote: string, why: string): Promise<void> {
  try {
    await inTx(s, async (tx) => {
      await store.lockWriter(tx);
      await store.seeRepo(tx, remote, hostOf(remote));
      await tx`update metric_repos set last_error = ${clip(why, 500)} where repo = ${remote}`;
    });
  } catch (error) {
    console.error(`metrics: a repo's read error not kept: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The project a repo's rows belong to when no train or Change says: the first with it checked out. */
export async function ownerOf(tx: Tx, remote: string): Promise<[string, string] | undefined> {
  const [row] = await tx<{ m: string; p: string }[]>`select machine_id as m, project_id as p from metric_project_repos where repo = ${remote} order by machine_id, project_id limit 1`;
  return row ? [row.m, row.p] : undefined;
}

/**
 * Writes a row the sweep made. A PR's row replaces the direct push its commit was taken for before the host linked them,
 * and the row git alone made of its commit.
 */
export async function write(tx: Tx, row: import("fleetd/hub/metrics/rows").MergeRow): Promise<void> {
  const r = { ...row };
  if (row.changeId !== undefined) {
    const passed = await store.reviewPassed(tx, row.changeId);
    if (passed === undefined) delete r.reviewPassedMs;
    else r.reviewPassedMs = passed;
  }
  await store.upsertMerge(tx, r);
  if (row.mergedSha !== undefined && row.unitKey.startsWith("pr:")) {
    await tx`delete from metric_merges where repo = ${row.repo} and unit_key = ${`commit:${row.mergedSha}`} and (route in ('direct', 'skipped') or src = 'git')`;
  }
}

/** The repo's cursors, as the last read left them. */
export async function cursors(tx: Tx, remote: string) {
  const [row] = await tx<{ host: string; cursor: string | null; head: string | null; resume: string | null; floor: string | null; branch: string | null }[]>`
    select host, merged_cursor_ms as cursor, commits_cursor_sha as head, merged_resume as resume, merged_resume_floor as floor, default_branch as branch
    from metric_repos where repo = ${remote}`;
  return { host: row?.host, cursor: num(row?.cursor), head: row?.head ?? undefined, resume: row?.resume ?? undefined, floor: num(row?.floor), branch: row?.branch ?? undefined };
}
