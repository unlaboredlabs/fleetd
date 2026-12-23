// `review_read`: an author reads every finding of its PRs' latest reviews,
// whole, and people's reviews on GitHub still open on them (people.ts), and of any other PR of its project it names (one it builds on), a reviewer those of the one PR it reviews, and
// a lead its project's. Read-only; another project's PR is refused, and so is any PR but its own for a reviewer.
import type { Change, Task } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { redact } from "../../shared/redact.ts";
import type { Hub } from "../api/hub.ts";
import type { LeadCaller } from "../lead_calls/index.ts";
import type { HubDb } from "../store/db.ts";
import { projectChanges, projectTasks } from "../prs/index.ts";
import { clip, isoMs, task as readTask } from "../train/seams.ts";
import { openOf } from "./people.ts";
import { prKey, type ReviewVerdict } from "./verdicts.ts";
import { at, names, peopleFinding, type ReviewFindings } from "./findings.ts";
import { findingText, findingsText } from "./finding_text.ts";
import type { ReviewFinding } from "./verdict_input.ts";
import type { ReviewItem } from "./findings.ts";
import type { Lane } from "./panel_rules.ts";
import { runOf } from "./run.ts";
import { asFinding, openFindings, readRoster, scopedVerdict, type Run } from "./plan.ts";
import { parsePrUrl, hostOf } from "../../shared/git_host.ts";
import { ChangeRecords } from "../train/records.ts";
import { type BenchTrain, offlineBench } from "../train/bench.ts";
import { getCouncil } from "./council_store.ts";
import { reviewPages, type PrReviews, type ReviewReadCall, type ReviewRound } from "./pages.ts";

export { names, type PeopleFinding, peopleFinding, type ReviewFindings } from "./findings.ts";

const short = (sha: string) => sha.slice(0, 12);

export function reviewRead(hub: Hub, caller: LeadCaller, call: ReviewReadCall) {
  const task = caller.agent.kind === "task" ? caller.agent.taskId : undefined;
  const picked = typeof call.pr === "string" ? call.pr.trim() : undefined;
  // The PR list is paged; an old pending decision must still be readable by URL, number, or in the queue.
  const bench = offlineBench(hub);
  const parsed = picked && (bench?.privateGit ? bench.parsePrivatePr(picked) : parsePrUrl(`https://${prKey(picked)}`));
  const number = parsed ? parsed.number : picked && /^#?\d+$/.test(picked) ? Number(picked.replace("#", "")) : undefined;
  const changes = Number.isSafeInteger(number) || (picked === undefined && !task)
    ? new ChangeRecords(hub.db).forReview(caller.projectRef, number, parsed ? parsed.repo : undefined)
    : projectChanges(hub, caller.projectRef);
  const { prs: mine, reviewer } = callerPrs(hub, caller, task, picked !== undefined, changes);
  let prs = bench?.privateGit ? mine.filter(pr => pr === bench.privatePr) : mine;
  if (picked !== undefined) {
    prs = prs.filter((pr) => (!bench?.privateGit || parsed || /^#?\d+$/.test(picked)) && names(picked, pr));
    if (prs.length === 0) {
      const whose = task !== undefined && reviewer ? `${task}'s` : "this bot's";
      throw new ToolError(
        "forbidden",
        `PR ${picked} is not one of ${whose} PRs; another bot's reviews are not yours to read.`,
        "Leave out pr to list the PRs you can read.",
      );
    }
  }
  const rounds: ReviewRound[] = [];
  const out: { prs: PrReviews[]; next?: string } = {
    prs: prs.map((pr) => {
      const people = openOf(hub.db.conn, pr).map(peopleFinding);
      // A council reviewer on a patch must never read sibling council members' findings on the same patch
      // (and never carries notes from earlier rounds into the next round).
      const blindPatch = task !== undefined && reviewer ? patchOfReviewTask(hub.db, task) : undefined;
      const change = changes.find(c => prKey(c.prUrl) === prKey(pr));
      const run = change && runOf(hub.db.conn, change.changeId);
      rounds.push({ run, changeId: change?.changeId, headSha: change?.headSha, patchId: change?.patchId });
      if (run && change) {
        const choice = getCouncil(hub.db.conn, change.changeId)?.choice;
        const waived = choice?.choice === "merge" && choice.isPerson && choice.headSha === run.headSha && choice.patchId === run.patchId;
        const open = reviewer ? run.earlier : waived ? [] : openFindings(run);
        const decision = !task && run.pending && run.headSha === change.headSha ? {
          repo: change.repo, number: change.prNumber, headSha: run.headSha, ...run.pending, reviewers: readRoster(run.slots),
        } : undefined;
        const reviews = reviewer ? [] : latest(hub.db, pr, { run });
        return { pr, reviews, open, ...(decision ? { decision } : {}), ...(people.length ? { people } : {}) };
      }
      return { pr, reviews: latest(hub.db, pr, blindPatch ? { excludePatchId: blindPatch, blockingOnly: true } : undefined), ...(people.length > 0 ? { people } : {}) };
    }),
  };
  if (prs.length === 0) {
    out.next =
      task !== undefined
        ? "You have no PR yet: open it and the train reviews it."
        : "No PR of this bot is in the merge queue: pass pr to read an earlier one.";
  }
  return reviewPages(call, out, rounds, reviewer);
}

/**
 * The caller's PRs, newest first, and whether it is a reviewer: a task's own, a review task's one PR, a lead's
 * project's in the merge queue. With `all`, a lead and an author get every PR the project knows too, after an author's
 * own; a reviewer still gets only the PR it reviews.
 */
function callerPrs(hub: Hub, caller: LeadCaller, task: string | undefined, all: boolean, changes: Change[]): { prs: string[]; reviewer: boolean } {
  const project = caller.projectRef;
  const prs: string[] = [];
  if (task !== undefined) {
    const own = readTask<Task>(hub.db.conn, task);
    if (!own || own.projectRef.machineId !== project.machineId || own.projectRef.projectId !== project.projectId) {
      throw new ToolError("not_found", `No task ${task} in this bot.`);
    }
    // A reviewer reads the earlier reviews of the one PR it reviews, and no other PR's.
    if (own.kind === "review") return { prs: own.pr !== undefined ? [own.pr] : [], reviewer: true };
    prs.push(...changes.filter((c) => c.taskId === task).map((c) => c.prUrl));
    if (own.pr !== undefined) prs.push(own.pr);
  } else if (!all) {
    const queued = (s: string) => s !== "merged" && s !== "refused" && s !== "abandoned";
    prs.push(...changes.filter((c) => queued(c.state)).map((c) => c.prUrl));
  }
  // A PR named, the lead and an author may read any of the project's: an author the one it is stacked on, say.
  if (all) {
    prs.push(...changes.map((c) => c.prUrl));
    for (const t of projectTasks(hub, project)) if (t.pr !== undefined) prs.push(t.pr);
  }
  const seen = new Set<string>();
  const unique = prs.filter((pr) => {
    const k = prKey(pr);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { prs: unique, reviewer: false };
}

/**
 * The PR's still-open blocking findings, for a message about it: each blocking verdict of its latest review, under its
 * reviewer and head. Empty when its latest review blocks nothing.
 */
export function openBlocking(db: HubDb, pr: string, bench?: BenchTrain): string {
  const closed = (task: string) => {
    try {
      return db.conn.query("SELECT 1 FROM review_tasks WHERE task_id = ?1 AND role IN ('resolved', 'superseded')").get(task) !== null;
    } catch {
      return false;
    }
  };
  const parsed = bench?.privateGit ? bench.parsePrivatePr(pr) : parsePrUrl(pr);
  const change = parsed && new ChangeRecords(db).openFor(parsed.repo, parsed.number);
  const run = change && runOf(db.conn, change.changeId);
  const choice = change && getCouncil(db.conn, change.changeId)?.choice;
  const waived = choice?.choice === "merge" && choice.isPerson && choice.headSha === run?.headSha && choice.patchId === run?.patchId;
  const open = run ? (waived ? [] : openFindings(run).map(f => `${f.id}: ${findingText(asFinding(f), undefined, f.by)}`)) : latest(db, pr)
    .filter((r) => r.blocking > 0 && !closed(r.taskId))
    .map((r) => `${r.taskId} at ${short(r.prHeadSha ?? "")} (${r.blocking} blocking, ${r.nonBlocking} non-blocking):\n${r.items ? `${findingsText(r.items)}\n\n` : ""}${r.findings}`);
  for (const f of openOf(db.conn, pr)) {
    const name = hostOf(parsed?.repo ?? "").name;
    const what = f.kind === "changes" ? `@${f.by} requested changes on ${name}` : `@${f.by}'s unresolved thread on ${name} at ${at(f)}`;
    open.push(`${what} (blocking) ${f.url}${f.said.map((s) => `\n@${s.by}: ${s.text}`).join("")}`);
  }
  if (open.length === 0) return "";
  return (
    "Its latest review's blocking findings are still open: fix them too, unless your head already does " +
    `(\`review_read\` reads them whole).\n\n${open.join("\n\n")}`
  );
}

/** The PR's latest reviews: each review task's newest verdict on the newest head reviewed, newest first. */
export function latest(db: HubDb, pr: string, opts?: { run?: Run; excludePatchId?: string; blockingOnly?: boolean }): ReviewFindings[] {
  let rows: { n: number; task_id: string; sha: string; at_ms: number; data: string }[];
  try {
    rows = db.conn
      .query<{ n: number; task_id: string; sha: string; at_ms: number; data: string }, [string]>(
        "SELECT n, task_id, sha, at_ms, data FROM review_verdicts WHERE pr_key = ?1 ORDER BY n DESC",
      )
      .all(prKey(pr));
  } catch (error) {
    console.warn(`review_read: verdicts not read: ${error}`);
    return [];
  }
  if (opts?.run) {
    // Select the assigned reports before considering arrival order. After an unchanged rebase
    // their original SHA may differ from the current head; the bound report ids still match.
    const { slots, headSha } = opts.run;
    rows = rows.filter(r => slots.some(slot => slot.taskId === r.task_id &&
      (slot.reportId !== undefined ? slot.reportId === r.n : r.sha === headSha)));
  }
  if (opts?.excludePatchId !== undefined) {
    // Only blind active same-round tasks on this patch: resolved/superseded tasks belong to a prior round whose
    // blocking findings the fresh reviewer on the new head (even with the same patch id) needs to read.
    const excluded = new Set(
      db.conn
        .query<{ task_id: string }, [string]>(
          "SELECT task_id FROM review_tasks WHERE patch_id = ?1 AND role NOT IN ('resolved', 'superseded')",
        )
        .all(opts.excludePatchId)
        .map((r) => r.task_id),
    );
    rows = rows.filter((r) => !excluded.has(r.task_id));
  }
  const head = rows[0]?.sha;
  if (head === undefined) return [];
  const seen = new Set<string>();
  const kept: { r: (typeof rows)[number]; v: ReviewVerdict; lane: Lane }[] = [];
  for (const r of rows) {
    if ((!opts?.run && r.sha !== head) || seen.has(r.task_id)) continue;
    seen.add(r.task_id);
    try {
      const slot = opts?.run?.slots.find(s => s.taskId === r.task_id);
      kept.push({ r, v: scopedVerdict(JSON.parse(r.data), r.n, slot), lane: laneOf(db, r.task_id) });
    } catch {
      continue;
    }
  }
  return kept.map(({ r, v, lane }) => {
    const rawFindings = Array.isArray(v.findings) ? v.findings : [];
    const filtered = opts?.blockingOnly ? rawFindings.filter((f) => f.severity === "blocking") : rawFindings;
    const items: ReviewItem[] | undefined =
      filtered.length > 0
        ? filtered.map((f) => {
            const item: ReviewItem = redactFinding(f);
            return f.severity === "blocking" ? { ...item, counts: !f.outOfScope, why: f.outOfScope ? "out_of_scope" : "reviewer" } : item;
          })
        : undefined;
    return {
      taskId: r.task_id,
      ...(lane !== "reviewer" ? { lane } : {}),
      ...(v.prHeadSha !== undefined ? { prHeadSha: v.prHeadSha } : {}),
      ...(v.resolved ? { resolved: v.resolved.map(a => ({ ...a, why: a.why && redact(a.why) })) } : {}),
      blocking: v.blocking,
      nonBlocking: opts?.blockingOnly ? 0 : v.nonBlocking,
      findings: clip(redact(v.summary), 4000),
      ...(items !== undefined ? { items: sorted(items) } : {}),
      at: isoMs(r.at_ms),
    };
  });
}

/** The patch id a train/council review task is reviewing; undefined for a manual review task. */
function patchOfReviewTask(db: HubDb, taskId: string): string | undefined {
  try {
    return db.conn.query<{ patch_id: string }, [string]>("SELECT patch_id FROM review_tasks WHERE task_id = ?1").get(taskId)?.patch_id ?? undefined;
  } catch {
    return undefined;
  }
}

/** A review task's lane: the reviewer's unless a council or proof lane. */
function laneOf(db: HubDb, taskId: string): Lane {
  try {
    const v = db.conn.query<{ lane: string | null }, [string]>("SELECT lane FROM review_tasks WHERE task_id = ?1").get(taskId)?.lane;
    return v === "breaker" || v === "second" || v === "check" || v === "claude" || v === "google" || v === "openai" || v === "xai" ? v : "reviewer";
  } catch {
    return "reviewer";
  }
}

/** Blocking findings first, each kind in the reviewer's order. */
const sorted = <T extends ReviewFinding>(findings: T[]) => [...findings.filter((f) => f.severity === "blocking"), ...findings.filter((f) => f.severity !== "blocking")];

/** A finding with any secret in its text replaced. */
function redactFinding(f: ReviewFinding): ReviewFinding {
  const out: ReviewFinding = { ...f, claim: redact(f.claim) };
  if (f.evidence !== undefined) out.evidence = redact(f.evidence);
  if (f.repro !== undefined) {
    out.repro = { command: redact(f.repro.command), output: redact(f.repro.output) };
    if (f.repro.test !== undefined) out.repro.test = redact(f.repro.test);
  }
  return out;
}
