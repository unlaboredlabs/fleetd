// The PR views: a project's PRs (`pr_list`) and one PR in detail (`pr_get`,
// `pr_files`, `pr_diff`). Joins the merge queue's Changes, the review gate's verdicts and the task that wrote each PR
// with what GitHub says, read through `PrsGitHub`'s short cache. Read-only; owns no table and runs no loop.
import type { Change, ChangeState, PrQueueStep, PrReviewEntry, ProjectRef, Task } from "../../shared/contracts.ts";
import { redact } from "../../shared/redact.ts";
import type { Hub } from "../api/hub.ts";
import { AppGh } from "../github_app/gh.ts";
import { githubApps } from "../github_app/index.ts";
import { ordersChangesVersion } from "../orders/index.ts";
import { readCouncilSnapshots } from "../reviews/council_store.ts";
import { openOf } from "../reviews/people.ts";
import { prKey, type ReviewVerdict } from "../reviews/verdicts.ts";
import { tasksVersion } from "../store/table_version.ts";
import { ChangeRecords } from "../train/records.ts";
import { clip, isoMs, tasks } from "../train/seams.ts";
import { TERMINAL_STATES } from "../train/states.ts";
import { isBack } from "../train/back.ts";
import { STRANDED, stranded } from "../train/stranded.ts";
import { type GhPull, type GhReview, PrsGitHub } from "./github.ts";
import { agentOf, councilFor, normalizeIso, roleOf, rowCtx, type PageLanding, type RowCtx } from "./join.ts";

/** Tasks read per project to name PR writers and reviewers. */
const PROJECT_TASKS = 500;
/** Changes read per project. */
const PROJECT_CHANGES = 200;
/** Agent verdicts read per PR. */
const PR_VERDICTS = 30;
/** Queue moves read per PR. */
const PR_HISTORY = 30;

/** The PR views' GitHub reads, through the hub's `gh` (as the App where it reaches). */
export const prsGithub = (hub: Hub): PrsGitHub => hub.area("prs", (h) => new PrsGitHub(new AppGh(githubApps(h)), h.clock));

/** The repos a project lands PRs on: those whose merge queue it owns, and those of its Changes. */
export function projectRepos(hub: Hub, project: ProjectRef, changes: Change[]): string[] {
  const records = new ChangeRecords(hub.db);
  const seen = new Set<string>();
  const out: string[] = [];
  const owned = records
    .trains()
    .filter((t) => t.projectRef.machineId === project.machineId && t.projectRef.projectId === project.projectId)
    .map((t) => t.repo);
  for (const repo of [...owned, ...changes.map((c) => c.repo)]) {
    const k = repo.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(repo);
    }
  }
  return out;
}

/** A named open PR belongs to its Change's bot. The shared repo's queue can belong to another. */
export function ownerOf(hub: Hub, repo: string, number?: number): ProjectRef | undefined {
  const records = new ChangeRecords(hub.db);
  if (number !== undefined) return records.openFor(repo, number)?.projectRef;
  return records.train(repo)?.projectRef ?? records.list({ repo, limit: 1 })[0]?.projectRef;
}

const recentTasks = new WeakMap<
  Hub,
  { project: ProjectRef; version: string; rows: Task[]; tasksById: Map<string, Task>; tasksByBranch: Map<string, Task> }
>();

export function listTasks(hub: Hub, project: ProjectRef): Task[] {
  return listTasksWithMaps(hub, project).rows;
}

export function listTasksCtx(hub: Hub, project: ProjectRef): RowCtx {
  const { tasksById, tasksByBranch } = listTasksWithMaps(hub, project);
  return { tasksById, tasksByBranch, queues: new Map(), holds: new Map(), recovery: new Map(), councils: new Map() };
}

function listTasksWithMaps(hub: Hub, project: ProjectRef): { rows: Task[]; tasksById: Map<string, Task>; tasksByBranch: Map<string, Task> } {
  let version: string;
  try {
    version = tasksVersion(hub.db.conn);
  } catch {
    const rows = projectTasks(hub, project);
    const { tasksById, tasksByBranch } = rowCtx(rows);
    return { rows, tasksById, tasksByBranch };
  }
  const cached = recentTasks.get(hub);
  if (cached?.version === version && cached.project.machineId === project.machineId && cached.project.projectId === project.projectId) {
    return cached;
  }
  const rows = projectTasks(hub, project);
  const { tasksById, tasksByBranch } = rowCtx(rows);
  const entry = { project, version, rows, tasksById, tasksByBranch };
  if (rows.length) recentTasks.set(hub, entry);
  return entry;
}

export function projectTasks(hub: Hub, project: ProjectRef): Task[] {
  try {
    return tasks<Task>(hub.db.conn, { projectRef: project, limit: PROJECT_TASKS });
  } catch (error) {
    console.warn(`prs: tasks not read: ${error}`);
    return [];
  }
}

const recentPositionedChanges = new WeakMap<Hub, { version: string; projects: Map<string, Change[]>; queues: Map<string, number> }>();

function changesCache(hub: Hub): { projects: Map<string, Change[]>; queues: Map<string, number> } | undefined {
  try {
    const version = ordersChangesVersion(hub);
    let cached = recentPositionedChanges.get(hub);
    if (cached?.version !== version) {
      cached = { version, projects: new Map(), queues: new Map() };
      recentPositionedChanges.set(hub, cached);
    }
    return cached;
  } catch {
    return undefined;
  }
}

export function projectChanges(hub: Hub, project: ProjectRef): Change[] {
  const cached = changesCache(hub);
  const key = `${project.machineId}\u0000${project.projectId}`;
  const hit = cached?.projects.get(key);
  if (hit) return hit;
  const records = new ChangeRecords(hub.db);
  const list = records.positioned(records.list({ projectRef: project, limit: PROJECT_CHANGES }));
  if (cached && cached.projects.size < 32) cached.projects.set(key, list);
  return list;
}

/** A page can include older batch members and PRs landed by another bot on the same repo. Only
 * read landing evidence for the exact revisions GitHub returned, not the other bot's task or order. */
export function pageLandings(hub: Hub, pulls: [string, GhPull][]): PageLanding[] {
  const keys = pulls.map(([repo, p]) => [repo.toLowerCase(), p.number, p.headRefOid]);
  return hub.db.conn.query<PageLanding, [string]>(
    `SELECT c.repo, c.pr_number AS prNumber, json_extract(c.data, '$.headSha') AS headSha,
            json_extract(c.data, '$.changeId') AS changeId, json_extract(c.data, '$.updatedAt') AS updatedAt
       FROM json_each(?) p JOIN changes c
         ON c.repo = json_extract(p.value, '$[0]') AND c.pr_number = json_extract(p.value, '$[1]')
      WHERE c.state = 'merged' AND json_extract(c.data, '$.headSha') = json_extract(p.value, '$[2]')
      ORDER BY c.n DESC`,
  ).all(JSON.stringify(keys));
}

/** The hub's side of the join: how many wait in each repo's line, those left for a person not among them. */
export function fillCtx(hub: Hub, ctx: RowCtx, repos: string[]): void {
  const cached = changesCache(hub);
  let records: ChangeRecords | undefined;
  for (const repo of repos) {
    const k = repo.toLowerCase();
    let len = cached?.queues.get(k);
    if (len === undefined) {
      records ??= new ChangeRecords(hub.db);
      len = records.inLine(repo).length;
      if (cached && cached.queues.size < 64) cached.queues.set(k, len);
    }
    ctx.queues.set(k, len);
  }
}

/** No stored decision: keep individual reports in pr_get rather than inventing a settled review. */
export function fillCouncils(hub: Hub, ctx: RowCtx, changes: Change[]): void {
  const snapshots = readCouncilSnapshots(hub.db.conn, changes.map((c) => c.changeId));
  const missing: string[] = [];
  for (const { plan } of snapshots.values()) {
    for (const slot of plan?.slots ?? []) if (slot.taskId && !slot.failure && !slot.reportId) missing.push(slot.taskId);
  }
  const reports = new Map<string, { sha: string; blocking: boolean }>();
  if (missing.length) {
    const rows = hub.db.conn.query<{ task_id: string; sha: string; data: string }, [string]>(
      "SELECT task_id, sha, data FROM review_verdicts WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY n",
    ).all(JSON.stringify(missing));
    for (const r of rows) {
      try {
        const v = JSON.parse(r.data) as ReviewVerdict;
        reports.set(r.task_id, { sha: r.sha, blocking: requestsChanges(v) });
      } catch {
        // An unreadable row is not evidence of a report.
      }
    }
  }
  for (const change of changes) {
    const stored = snapshots.get(change.changeId);
    if (!stored) continue;
    const council = councilFor(change, stored.snapshot, stored.plan, reports);
    if (council) ctx.councils.set(change.changeId, council);
  }
}

/** Additional holds not in the council: legacy bindings and people's reviews on GitHub. Returns true if any check depended on `hub.clock.now()`. */
export function fillHolds(hub: Hub, ctx: RowCtx, changes: Change[]): boolean {
  let clockDependent = false;
  let records: ChangeRecords | undefined;
  let findings: ReturnType<typeof hub.db.conn.query<{ n: number | null }, [string, string, string]>> | undefined;
  for (const c of changes) {
    if (TERMINAL_STATES.includes(c.state) || ctx.holds.has(c.changeId)) continue;
    records ??= new ChangeRecords(hub.db);
    if (records.mergeReady(c)) (ctx.mergeReady ??= new Set()).add(c.changeId);
    if (isBack(c) && records.wait(c.changeId, STRANDED)?.head === c.headSha) {
      clockDependent = true;
      const recovery = stranded(records, c, hub.clock.now());
      if (recovery) ctx.recovery.set(c.changeId, recovery.shipping);
    }
    const council = ctx.councils.get(c.changeId);
    let blocking = 0;
    if (council === undefined) {
      findings ??= hub.db.conn.query<{ n: number | null }, [string, string, string]>(
        `SELECT SUM(b.blocking) AS n FROM review_bindings b JOIN review_tasks t ON t.task_id = b.task_id
           WHERE t.change_id = ?1 AND t.role NOT IN ('resolved', 'superseded') AND b.blocking > 0 AND b.pr_head_sha = ?3 AND (?2 = '' OR b.patch_id = ?2)`,
      );
      try {
        blocking = findings.get(c.changeId, c.patchId ?? "", c.headSha)?.n ?? 0;
      } catch (error) {
        console.warn(`prs: review findings not read: ${error}`);
      }
    }
    const people = openOf(hub.db.conn, c.prUrl).length;
    if (blocking > 0 || people > 0) ctx.holds.set(c.changeId, { blocking, people });
  }
  return clockDependent;
}

/** Agent verdicts on the PR, newest first: task id, head sha, at, verdict. */
export function verdicts(hub: Hub, prUrl: string): { taskId: string; sha: string; at: string; verdict: ReviewVerdict }[] {
  let rows: { task_id: string; sha: string; at_ms: number; data: string }[];
  try {
    rows = hub.db.conn
      .query<{ task_id: string; sha: string; at_ms: number; data: string }, [string, number]>(
        "SELECT task_id, sha, at_ms, data FROM review_verdicts WHERE pr_key = ?1 ORDER BY n DESC LIMIT ?2",
      )
      .all(prKey(prUrl), PR_VERDICTS);
  } catch (error) {
    console.warn(`prs: verdicts not read: ${error}`);
    return [];
  }
  return rows.flatMap((r) => {
    try {
      return [{ taskId: r.task_id, sha: r.sha, at: isoMs(r.at_ms), verdict: JSON.parse(r.data) as ReviewVerdict }];
    } catch {
      return [];
    }
  });
}

const requestsChanges = (v: ReviewVerdict) => v.blocking > 0 || v.resolved?.some((answer) => answer.status === "open") === true;

/** An agent verdict as a review entry. `current`: it reviewed the PR's current change. */
export function agentReview(verdict: ReviewVerdict, at: string, reviewer: Task | undefined, current: boolean): PrReviewEntry {
  return {
    verdict: requestsChanges(verdict) ? "changes_requested" : "commented",
    ...(reviewer ? { agent: agentOf(reviewer, roleOf(reviewer)) } : {}),
    blocking: verdict.blocking,
    nonBlocking: verdict.nonBlocking,
    text: clip(redact(verdict.summary), 2000),
    current,
    at,
  };
}

/** A person's review on GitHub as a review entry; undefined for a pending (unsubmitted) one. */
export function personReview(r: GhReview, head: string): PrReviewEntry | undefined {
  const verdict = (
    { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented", DISMISSED: "dismissed" } as const
  )[r.state.toUpperCase() as "APPROVED"];
  if (verdict === undefined) return undefined;
  const login = r.author ? clip(r.author.login, 100) : "";
  return {
    verdict,
    ...(login.trim() !== "" ? { login } : {}),
    text: clip(redact(r.body), 2000),
    current: r.commit?.oid === head,
    at: normalizeIso(r.submittedAt ?? ""),
  };
}

/** The PR's moves through the merge queue, newest first, from the `change.state` events of its Changes. */
export function history(hub: Hub, changeIds: string[]): PrQueueStep[] {
  const out: PrQueueStep[] = [];
  for (const id of changeIds) {
    let rows: { data: string }[] = [];
    try {
      rows = hub.db.conn
        .query<{ data: string }, [string, number]>(
          `SELECT data FROM events WHERE type = 'change.state'
             AND json_extract(data, '$.data.changeId') = ?1 ORDER BY seq DESC LIMIT ?2`,
        )
        .all(id, PR_HISTORY);
    } catch {}
    for (const row of rows) {
      try {
        const e = JSON.parse(row.data) as { at?: string; data?: { from?: ChangeState; to?: ChangeState } };
        if (typeof e.at === "string" && e.data?.from && e.data.to) out.push({ at: e.at, from: e.data.from, to: e.data.to });
      } catch {}
    }
  }
  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return out.slice(0, PR_HISTORY);
}

/** Changes of one PR, newest first. */
export function prChanges(hub: Hub, repo: string, number: number): Change[] {
  const records = new ChangeRecords(hub.db);
  return records.positioned(records.forPr(repo, number, PROJECT_CHANGES));
}

export const count = (n: number) => Math.max(n, 0);
