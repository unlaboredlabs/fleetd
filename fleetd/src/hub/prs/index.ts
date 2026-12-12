// The PR views: a project's PRs (`pr_list`) and one PR in detail (`pr_get`,
// `pr_files`, `pr_diff`). Joins the merge queue's Changes, the review gate's verdicts and the task that wrote each PR
// with what GitHub says, read through `PrsGitHub`'s short cache. Read-only; owns no table and runs no loop.
import type { AiCompany, Change, ChangeState, PrCouncil, PrQueueStep, PrReviewEntry, ProjectRef, Task } from "../../shared/contracts.ts";
import { companyOf } from "../../shared/ai_models.ts";
import { redact } from "../../shared/redact.ts";
import type { Hub } from "../api/hub.ts";
import { AppGh } from "../github_app/gh.ts";
import { githubApps } from "../github_app/index.ts";
import { profiles } from "../projects/profiles.ts";
import { readCouncilSnapshots, reviewCommentUrl } from "../reviews/council_store.ts";
import { buildCouncil, toStoredFinding } from "../reviews/council_view.ts";
import { type Lane, type LaneVerdict } from "../reviews/panel_rules.ts";
import { evaluateRound } from "../reviews/plan.ts";
import { openOf } from "../reviews/people.ts";
import { prKey, type ReviewVerdict } from "../reviews/verdicts.ts";
import { ChangeRecords } from "../train/records.ts";
import { clip, isoMs, tasks } from "../train/seams.ts";
import { TERMINAL_STATES } from "../train/states.ts";
import { type GhReview, PrsGitHub } from "./github.ts";
import { agentOf, normalizeIso, roleOf, type RowCtx } from "./join.ts";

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

export function projectTasks(hub: Hub, project: ProjectRef): Task[] {
  try {
    return tasks(hub.db.conn, { projectRef: project, limit: PROJECT_TASKS });
  } catch (error) {
    console.warn(`prs: tasks not read: ${error}`);
    return [];
  }
}

export function projectChanges(hub: Hub, project: ProjectRef): Change[] {
  const records = new ChangeRecords(hub.db);
  return records.positioned(records.list({ projectRef: project, limit: PROJECT_CHANGES }));
}

/** The hub's side of the join: how many wait in each repo's line, those left for a person not among them. */
export function fillCtx(hub: Hub, ctx: RowCtx, repos: string[]): void {
  const records = new ChangeRecords(hub.db);
  for (const repo of repos) ctx.queues.set(repo.toLowerCase(), records.inLine(repo).length);
}

/**
 * Populates `ctx.councils` with each Change's unified `PrCouncil` object (from `review_councils` snapshot when
 * stored, else synthesized from recorded agent verdicts so older/pre-council PRs render in the same shape).
 */
export function fillCouncils(hub: Hub, ctx: RowCtx, changes: Change[]): void {
  const todo = changes.filter((c) => !ctx.councils.has(c.changeId));
  if (todo.length === 0) return;
  const snapshots = readCouncilSnapshots(
    hub.db.conn,
    todo.map((c) => c.changeId),
  );
  const missing: Change[] = [];
  for (const c of todo) {
    const snap = snapshots.get(c.changeId);
    if (snap !== undefined) ctx.councils.set(c.changeId, snap);
    else missing.push(c);
  }
  if (missing.length === 0) return;
  // Batch verdicts for all Changes without a council snapshot in one query instead of N queries.
  const verdictsByKey = new Map<string, { taskId: string; sha: string; at: string; verdict: ReviewVerdict }[]>();
  const keys = [...new Set(missing.map((c) => prKey(c.prUrl)))];
  try {
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = hub.db.conn
        .query<{ pr_key: string; task_id: string; sha: string; at_ms: number; data: string }, string[]>(
          `SELECT pr_key, task_id, sha, at_ms, data FROM review_verdicts WHERE pr_key IN (${placeholders}) ORDER BY n DESC`,
        )
        .all(...chunk);
      for (const r of rows) {
        let list = verdictsByKey.get(r.pr_key);
        if (!list) verdictsByKey.set(r.pr_key, (list = []));
        if (list.length >= PR_VERDICTS) continue;
        try {
          list.push({ taskId: r.task_id, sha: r.sha, at: isoMs(r.at_ms), verdict: JSON.parse(r.data) as ReviewVerdict });
        } catch {}
      }
    }
  } catch (error) {
    console.warn(`prs: verdicts not read: ${error}`);
  }
  for (const c of missing) {
    if (ctx.councils.has(c.changeId)) continue;
    const vs = verdictsByKey.get(prKey(c.prUrl)) ?? [];
    if (vs.length === 0) continue;
    const newestSha = vs[0]!.sha;
    const seen = new Set<string>();
    const laneVerdicts: LaneVerdict[] = [];
    const lanes: { company: AiCompany; model: string; verdict: "approved" | "blocked" | "reviewing" }[] = [];
    for (const v of vs) {
      if (v.sha !== newestSha || seen.has(v.taskId)) continue;
      seen.add(v.taskId);
      const t = ctx.tasksById.get(v.taskId);
      let model = v.verdict.model;
      if (model === undefined && t?.profile !== undefined) {
        try {
          model = profiles(hub).byName(t.profile)?.model;
        } catch {}
      }
      model ??= "unknown";
      const company: AiCompany = v.verdict.company ?? companyOf(model);
      const lane: Lane = company === "claude" ? "claude" : company === "google" ? "google" : company === "openai" ? "openai" : "reviewer";
      const findings = Array.isArray(v.verdict.findings)
        ? v.verdict.findings
        : v.verdict.blocking > 0
          ? [{ severity: "blocking" as const, claim: clip(v.verdict.summary, 500) }]
          : [];
      laneVerdicts.push({ taskId: v.taskId, lane, company, model, findings });
      lanes.push({ company, model, verdict: v.verdict.blocking > 0 ? "blocked" : "approved" });
    }
    const merged = evaluateRound(laneVerdicts, []).merged;
    const stored = merged.map(toStoredFinding);
    const commentUrl = reviewCommentUrl(hub.db.conn, c.repo, c.prNumber, prKey(c.prUrl));
    ctx.councils.set(
      c.changeId,
      buildCouncil({
        round: 1,
        extraRounds: 0,
        lanes,
        rounds: [{ round: 1, patchId: c.patchId ?? "", headSha: newestSha, findings: stored, atMs: 0 }],
        settled: true,
        followups: [],
        ...(commentUrl !== undefined ? { commentUrl } : {}),
        repo: c.repo,
        headSha: newestSha,
      }),
    );
  }
}

/**
 * What holds each open Change's current change in review: the council's open must-fix count (else raw blocking
 * bindings) and people's open reviews on GitHub.
 */
export function fillHolds(hub: Hub, ctx: RowCtx, changes: Change[]): void {
  const findings = hub.db.conn.query<{ n: number | null }, [string, string, string]>(
    `SELECT SUM(b.blocking) AS n FROM review_bindings b JOIN review_tasks t ON t.task_id = b.task_id
       WHERE t.change_id = ?1 AND t.role != 'resolved' AND b.blocking > 0 AND (b.patch_id = ?2 OR (?2 = '' AND b.pr_head_sha = ?3))`,
  );
  for (const c of changes) {
    if (TERMINAL_STATES.includes(c.state) || ctx.holds.has(c.changeId)) continue;
    const council = ctx.councils.get(c.changeId);
    let blocking = 0;
    if (council !== undefined) {
      blocking = council.findings.filter((f) => f.bucket === "must" && f.state === "open").length;
    } else {
      try {
        blocking = findings.get(c.changeId, c.patchId ?? "", c.headSha)?.n ?? 0;
      } catch (error) {
        console.warn(`prs: review findings not read: ${error}`);
      }
    }
    const people = openOf(hub.db.conn, c.prUrl).length;
    if (blocking > 0 || people > 0) ctx.holds.set(c.changeId, { blocking, people });
  }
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

/** An agent verdict as a review entry. `current`: it reviewed the PR's current change. */
export function agentReview(verdict: ReviewVerdict, at: string, reviewer: Task | undefined, current: boolean): PrReviewEntry {
  return {
    verdict: verdict.blocking > 0 ? "changes_requested" : "approved",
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
