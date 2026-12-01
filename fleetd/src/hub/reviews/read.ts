// `review_read`: an author reads every finding of its PRs' latest reviews,
// whole, and people's reviews on GitHub still open on them (people.ts), and of any other PR of its project it names (one it builds on), a reviewer those of the one PR it reviews, and
// a lead its project's. Read-only; another project's PR is refused, and so is any PR but its own for a reviewer.
import type { Task } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { redact } from "../../shared/redact.ts";
import type { Hub } from "../api/hub.ts";
import type { LeadCaller } from "../lead_calls/index.ts";
import type { HubDb } from "../store/db.ts";
import { projectChanges, projectTasks } from "../prs/index.ts";
import { clip, isoMs, task as readTask } from "../train/seams.ts";
import { openOf } from "./people.ts";
import { prKey, type ReviewVerdict } from "./verdicts.ts";
import { at, names, type PeopleFinding, peopleFinding, type ReviewFindings } from "./findings.ts";
import { findingsText } from "./finding_text.ts";
import type { ReviewFinding } from "./verdict_input.ts";
import type { ReviewItem } from "./findings.ts";
import { type CheckAnswer, type Lane, type LaneVerdict, mergeFindings, samePlace } from "./panel_rules.ts";

export { names, type PeopleFinding, peopleFinding, type ReviewFindings } from "./findings.ts";

const short = (sha: string) => sha.slice(0, 12);

type PrReviews = { pr: string; reviews: ReviewFindings[]; people?: PeopleFinding[] };

export function reviewRead(hub: Hub, caller: LeadCaller, call: { pr?: unknown }): { prs: PrReviews[]; next?: string } {
  const task = caller.agent.kind === "task" ? caller.agent.taskId : undefined;
  const picked = typeof call.pr === "string" ? call.pr.trim() : undefined;
  const { prs: mine, reviewer } = callerPrs(hub, caller, task, picked !== undefined);
  let prs = mine;
  if (picked !== undefined) {
    prs = mine.filter((pr) => names(picked, pr));
    if (prs.length === 0) {
      const whose = task !== undefined && reviewer ? `${task}'s` : "this bot's";
      throw new ToolError(
        "forbidden",
        `PR ${picked} is not one of ${whose} PRs; another bot's reviews are not yours to read.`,
        "Leave out pr to list the PRs you can read.",
      );
    }
  }
  const out: { prs: PrReviews[]; next?: string } = {
    prs: prs.map((pr) => {
      const people = openOf(hub.db.conn, pr).map(peopleFinding);
      return { pr, reviews: latest(hub.db, pr), ...(people.length > 0 ? { people } : {}) };
    }),
  };
  if (prs.length === 0) {
    out.next =
      task !== undefined
        ? "You have no PR yet: open it and the train reviews it."
        : "No PR of this bot is in the merge queue: pass pr to read an earlier one.";
  }
  return out;
}

/**
 * The caller's PRs, newest first, and whether it is a reviewer: a task's own, a review task's one PR, a lead's
 * project's in the merge queue. With `all`, a lead and an author get every PR the project knows too, after an author's
 * own; a reviewer still gets only the PR it reviews.
 */
function callerPrs(hub: Hub, caller: LeadCaller, task: string | undefined, all: boolean): { prs: string[]; reviewer: boolean } {
  const project = caller.projectRef;
  const changes = projectChanges(hub, project);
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
export function openBlocking(db: HubDb, pr: string): string {
  const closed = (task: string) => {
    try {
      return db.conn.query("SELECT 1 FROM review_tasks WHERE task_id = ?1 AND role IN ('resolved', 'superseded')").get(task) !== null;
    } catch {
      return false;
    }
  };
  const open = latest(db, pr)
    .filter((r) => r.blocking > 0 && !closed(r.taskId))
    .map((r) => `${r.taskId} at ${short(r.prHeadSha ?? "")} (${r.blocking} blocking, ${r.nonBlocking} non-blocking):\n${r.items ? `${findingsText(r.items)}\n\n` : ""}${r.findings}`);
  for (const f of openOf(db.conn, pr)) {
    const what = f.kind === "changes" ? `@${f.by} requested changes on GitHub` : `@${f.by}'s unresolved thread on GitHub at ${at(f)}`;
    open.push(`${what} (blocking) ${f.url}${f.said.map((s) => `\n@${s.by}: ${s.text}`).join("")}`);
  }
  if (open.length === 0) return "";
  return (
    "Its latest review's blocking findings are still open: fix them too, unless your head already does " +
    `(\`review_read\` reads them whole).\n\n${open.join("\n\n")}`
  );
}

/** The PR's latest reviews: each review task's newest verdict on the newest head reviewed, newest first. */
export function latest(db: HubDb, pr: string): ReviewFindings[] {
  let rows: { task_id: string; sha: string; at_ms: number; data: string }[];
  try {
    rows = db.conn
      .query<{ task_id: string; sha: string; at_ms: number; data: string }, [string]>(
        "SELECT task_id, sha, at_ms, data FROM review_verdicts WHERE pr_key = ?1 ORDER BY n DESC",
      )
      .all(prKey(pr));
  } catch (error) {
    console.warn(`review_read: verdicts not read: ${error}`);
    return [];
  }
  const head = rows[0]?.sha;
  if (head === undefined) return [];
  const seen = new Set<string>();
  const kept: { r: (typeof rows)[number]; v: ReviewVerdict; lane: Lane }[] = [];
  for (const r of rows) {
    if (r.sha !== head || seen.has(r.task_id)) continue;
    seen.add(r.task_id);
    try {
      kept.push({ r, v: JSON.parse(r.data) as ReviewVerdict, lane: laneOf(db, r.task_id) });
    } catch {
      continue;
    }
  }
  // A panel's lanes on this head, merged as the gate merges them: each extra lane's blocking finding says if it counts.
  const verdicts: LaneVerdict[] = kept.map(({ r, v, lane }) => ({ taskId: r.task_id, lane, findings: Array.isArray(v.findings) ? v.findings : [] }));
  const merged = kept.some((k) => k.lane !== "reviewer") ? mergeFindings(verdicts, checksOf(db, kept.map((k) => k.r.task_id))) : [];
  return kept.map(({ r, v, lane }) => {
    const items: ReviewItem[] | undefined = Array.isArray(v.findings) && v.findings.length > 0
      ? v.findings.map((f, i) => {
          const item: ReviewItem = redactFinding(f);
          const m = lane !== "reviewer" && f.severity === "blocking" ? (merged.find((x) => x.id === `${r.task_id}#${i + 1}`) ?? merged.find((x) => x.foundBy.includes(lane) && samePlace(x.finding, f))) : undefined;
          return m ? { ...item, counts: m.counts, why: m.why } : item;
        })
      : undefined;
    return {
      taskId: r.task_id,
      ...(lane !== "reviewer" ? { lane } : {}),
      ...(v.prHeadSha !== undefined ? { prHeadSha: v.prHeadSha } : {}),
      blocking: v.blocking,
      nonBlocking: v.nonBlocking,
      findings: clip(redact(v.summary), 4000),
      ...(items !== undefined ? { items: sorted(items) } : {}),
      at: isoMs(r.at_ms),
    };
  });
}

/** A review task's lane: the reviewer's unless the panel's. */
function laneOf(db: HubDb, taskId: string): Lane {
  try {
    const v = db.conn.query<{ lane: string | null }, [string]>("SELECT lane FROM review_tasks WHERE task_id = ?1").get(taskId)?.lane;
    return v === "breaker" || v === "second" || v === "check" ? v : "reviewer";
  } catch {
    return "reviewer";
  }
}

/** The checks' answers on these tasks' findings. */
function checksOf(db: HubDb, tasks: string[]): CheckAnswer[] {
  try {
    return db.conn
      .query<{ task_id: string; n: number; outcome: string | null; why: string | null }, []>("SELECT task_id, n, outcome, why FROM review_checks")
      .all()
      .filter((c) => tasks.includes(c.task_id))
      .map((c) => ({ taskId: c.task_id, n: c.n, ...(c.outcome === "upheld" || c.outcome === "refuted" ? { outcome: c.outcome } : {}), ...(c.why !== null ? { why: c.why } : {}) }));
  } catch {
    return [];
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
