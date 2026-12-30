// The pure part of the PR views: GitHub's answers and the hub's records joined
// into rows, checks and reviews rolled up, and a file's patch split into numbered lines.
import { prUrl } from "../../shared/git_host.ts";
import type {
  AgentRole,
  Change,
  ChangeReview,
  ChecksState,
  ChecksSummary,
  DiffLine,
  DiffLineKind,
  PrAuthor,
  PrCheck,
  PrCouncil,
  PrFile,
  PrFileStatus,
  PrQueue,
  PrRow,
  PrState,
  ReviewState,
  ReviewSummary,
  Task,
} from "../../shared/contracts.ts";
import { redact } from "../../shared/redact.ts";
import type { Run } from "../reviews/plan.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { askedToMerge, BLOCKED_PREFIX, heldFor, RULES_HELD } from "../train/notes.ts";
import { TERMINAL_STATES } from "../train/states.ts";
import { clip, TRAIN_CONTEXT } from "../train/text.ts";
import type { GhCheck, GhFile, GhPull } from "./shapes.ts";

/** One file's diff line is cut past this many characters (contracts `PR_DIFF_LINE_MAX`). */
export const PR_DIFF_LINE_MAX = 400;

/** What the rows need from the hub's records, read once per answer. */
export type RowCtx = {
  tasksById: Map<string, Task>;
  /** Write tasks by their branch, for PRs opened from a task's branch before it was queued. */
  tasksByBranch: Map<string, Task>;
  /** Per repo (lowercase): how many PRs wait in its queue. */
  queues: Map<string, number>;
  /** Per Change id: what holds its current change in review, for `ReviewSummary`. Absent when nothing does. */
  holds: Map<string, ReviewHold>;
  recovery: Map<string, string>;
  /** Per Change id: one unified review council verdict (`PrRow.council`). Absent before fleetd reviews it. */
  councils: Map<string, PrCouncil>;
  /** The Changes a person may merge now (`PrQueue.canMerge`): ready, and they were told. */
  mergeReady?: Set<string>;
};

/** What holds a Change's current change in review: an agent review's blocking findings, people's reviews on GitHub. */
export type ReviewHold = { blocking: number; people: number };

export function rowCtx(tasks: Task[]): RowCtx {
  const tasksById = new Map<string, Task>();
  const tasksByBranch = new Map<string, Task>();
  for (const t of tasks) {
    if (!tasksById.has(t.taskId)) tasksById.set(t.taskId, t);
    if (t.branch !== undefined) tasksByBranch.set(t.branch, t);
  }
  return { tasksById, tasksByBranch, queues: new Map(), holds: new Map(), recovery: new Map(), councils: new Map() };
}

/** `normalize_iso`: an RFC 3339 time in the hub's own form, anything else as it came. */
export function normalizeIso(text: string): string {
  const ms = parseMs(text);
  return ms === undefined ? text : isoMs(ms);
}

/** The first `max` UTF-16 units, never splitting a character (`js_take`). */
export const jsTake = clip;

/** A task's role on a board (orders/phase.rs `role`). */
export function roleOf(task: Task): AgentRole {
  if (task.kind === "write") return "implementer";
  if (task.kind === "read") return "reader";
  return task.qa === true ? "qa" : "reviewer";
}

/** A check's state, or undefined for fleetd's own statuses. */
export function checkState(c: GhCheck): [string, ChecksState] | undefined {
  const name = (c.name ?? c.context ?? "").trim();
  if (name === "" || name === TRAIN_CONTEXT) return undefined;
  let state: ChecksState;
  if (c.__typename === "StatusContext" || (c.state != null && c.status == null)) {
    const s = (c.state ?? "").toUpperCase();
    state = s === "SUCCESS" ? "passing" : s === "FAILURE" || s === "ERROR" ? "failing" : "pending";
  } else if ((c.status ?? "").toLowerCase() !== "completed") {
    state = "pending";
  } else {
    const s = (c.conclusion ?? "").toUpperCase();
    state = s === "SUCCESS" || s === "NEUTRAL" || s === "SKIPPED" ? "passing" : s === "" ? "pending" : "failing";
  }
  return [name, state];
}

/** True when a completed check run didn't run (skipped or never started) rather than passing or failing. */
const isDidntRun = (c: GhCheck): boolean => {
  if (c.__typename === "StatusContext" || (c.state != null && c.status == null)) return false;
  if ((c.status ?? "").toLowerCase() !== "completed") return false;
  const s = (c.conclusion ?? "").toUpperCase();
  return s === "SKIPPED" || s === "NOT_STARTED";
};

export function checksSummary(checks: GhCheck[]): ChecksSummary {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let notRun = 0;
  for (const c of checks) {
    const s = checkState(c)?.[1];
    if (s === undefined) continue;
    if (isDidntRun(c)) notRun++;
    else if (s === "passing") passed++;
    else if (s === "failing") failed++;
    else pending++;
  }
  const state: ChecksState = failed > 0 ? "failing" : pending > 0 ? "pending" : passed > 0 ? "passing" : "none";
  return notRun > 0 ? { state, passed, failed, pending, notRun } : { state, passed, failed, pending };
}

const optText = (s: string | null | undefined, max: number) =>
  s != null && s.trim() !== "" ? jsTake(s, max) : undefined;

export function check(c: GhCheck): PrCheck | undefined {
  const cs = checkState(c);
  if (!cs) return undefined;
  const [name, state] = cs;
  const out: PrCheck = { name: jsTake(name, 200), state };
  const conclusion = optText((c.conclusion ?? c.state)?.toLowerCase(), 200);
  if (conclusion !== undefined) out.conclusion = conclusion;
  const url = optText(c.detailsUrl ?? c.targetUrl, 2000);
  if (url !== undefined) out.url = url;
  if (c.startedAt) out.startedAt = normalizeIso(c.startedAt);
  if (c.completedAt && !c.completedAt.startsWith("0001")) out.completedAt = normalizeIso(c.completedAt);
  return out;
}

/** A patch id alone can survive a change of head. A carried review is bound to the new head too. */
const ofCurrentPatch = (change: Change, r: ChangeReview) =>
  r.prHeadSha === change.headSha && (change.patchId === undefined || r.patchId === change.patchId);

/** A verdict counts for the PR's current change: as the Change records it when it does, else of the current head. */
export function isCurrent(change: Change, taskId: string, sha: string): boolean {
  const r = change.reviews.find((r) => r.taskId === taskId && r.prHeadSha === sha);
  return r ? ofCurrentPatch(change, r) : change.headSha === sha;
}

/** Join the stored snapshot and its ordered assignments, never individual reports as a substitute for a
 * decision. The two hosts read both columns together. This projection does not make a gate decision. */
export function councilFor(
  change: Change,
  snapshot: PrCouncil,
  run: Run | undefined,
  reports?: ReadonlyMap<string, { sha: string; blocking: boolean }>,
): PrCouncil | undefined {
  const { current: _current, ...view } = snapshot;
  if (run && (run.headSha !== change.headSha || run.patchId !== change.patchId)) {
    // The limit (and the hub's refreshed choices) survives a new revision. The old votes do not.
    return view.verdict === "needs-you" ? { ...view, lanes: [] } : undefined;
  }
  const slots = run?.slots;
  if (slots && slots.length !== view.lanes.length) {
    view.lanes = [];
  } else if (slots) {
    view.lanes = view.lanes.map((lane, i) => {
      const slot = slots[i]!;
      // A failure can pause the gate before a sibling reports. Its report is progress, never a decision.
      const report = slot.taskId ? reports?.get(slot.taskId) : undefined;
      let verdict = lane.verdict;
      if (slot.failure) verdict = "unavailable";
      else if (!slot.reportId) verdict = report?.sha !== change.headSha ? "reviewing" : report.blocking ? "blocked" : "reported";
      return { ...lane, verdict, effort: slot.effort, ...(slot.taskId ? { taskId: slot.taskId } : {}) };
    });
  }
  if (view.verdict !== "approved") return view;
  if (change.reviews.some((r) => r.taskId === "merge-as-is" && ofCurrentPatch(change, r))) {
    return { ...view, verdict: "override", short: "Merge as is", line: "A person chose Merge as is." };
  }
  if (
    run?.settled && !run.pending && !run.settled.some((f) => f.bucket === "must") &&
    !view.findings.some((f) => f.bucket === "must" && f.state !== "fixed") &&
    slots?.length && slots.length === view.lanes.length &&
    slots.every((s, i) => s.taskId && s.reportId && !s.failure && view.lanes[i]?.verdict === "approved")
  ) {
    return { ...view, current: true };
  }
  return { ...view, verdict: "unknown", short: "Review not confirmed", line: "Review outcome not confirmed." };
}

export function reviewSummary(
  change: Change | undefined,
  council: PrCouncil | undefined,
  decision: string | null | undefined,
  hold: ReviewHold | undefined = undefined,
): ReviewSummary {
  const fromGithub = () => {
    switch (decision ?? "") {
      case "APPROVED":
        return "approved";
      case "CHANGES_REQUESTED":
        return "changes_requested";
      case "REVIEW_REQUIRED":
        return "pending";
      default:
        return "none";
    }
  };
  if (!change) return { state: fromGithub(), done: 0, needed: 0 };
  const lanes = council?.lanes ?? [];
  const done = lanes.filter((l) => l.verdict === "approved" || l.verdict === "blocked" || l.verdict === "reported").length;
  const open = council?.findings.filter((f) => f.bucket === "must" && f.state !== "fixed").length ?? 0;
  const blocking = Math.max(open, hold?.blocking ?? 0, ...change.reviews.filter((r) => ofCurrentPatch(change, r)).map((r) => r.blocking));
  const people = hold?.people ?? 0;
  // Progress is independent of the decision (e.g. all reported, waiting on a disagreement).
  let state: ReviewState = "pending";
  if (blocking || people || decision === "CHANGES_REQUESTED" || council?.verdict === "fixing") state = "changes_requested";
  else if (council?.current && council.verdict === "approved" && decision !== "REVIEW_REQUIRED") state = "approved";
  const github = fromGithub();
  return { state, done, needed: lanes.length, ...(github !== "none" ? { github } : {}), ...(blocking > 0 ? { blocking } : {}), ...(people > 0 ? { people } : {}) };
}

/** The agent behind a task, as the PR views name it. */
export function agentOf(task: Task, role: AgentRole): PrAuthor {
  const out: PrAuthor = { laneId: task.taskId, taskId: task.taskId, role, title: jsTake(task.title, 80), profile: task.profile };
  if (task.threadRef !== undefined) out.threadRef = task.threadRef;
  return out;
}

export function author(task: Task | undefined, login: string | undefined): PrAuthor {
  const out: PrAuthor = task ? agentOf(task, roleOf(task)) : {};
  const l = optText(login, 100000);
  if (l !== undefined) out.login = l;
  return out;
}

/** How a ready Change's `lastError` starts while the train holds it back (train/batch.ts). */
const HELD = "held: ";
/** The start of a reviewing Change's `lastError` while its check on screens found something to fix (reviews/screens.ts). */
const SCREENS = `${BLOCKED_PREFIX}checked on screens: `;

export function queue(change: Change, length: number, canMerge = false): PrQueue {
  const held = change.state === "needs_rebase" || change.state === "ci_failed" || change.state === "refused";
  const out: PrQueue = { changeId: change.changeId, state: change.state, length };
  const waits = heldFor(change);
  if (change.position !== undefined && waits !== "rules") out.position = change.position;
  if (change.mergeRule !== undefined) out.mergeRule = clip(change.mergeRule, 500);
  if (waits !== undefined) out.heldFor = waits;
  if (canMerge) out.canMerge = true;
  if (askedToMerge(change) && !TERMINAL_STATES.includes(change.state)) out.askedBy = change.mergeAsked!.by;
  if (held && change.lastError !== undefined) out.reason = clip(redact(change.lastError), 2000);
  else if (waits === "rules") out.reason = clip(redact(change.lastError!.slice(RULES_HELD.length)), 2000);
  // A PR the train holds back says why: its label, a person's approval, or a review limit choice.
  else if ((change.state === "ready" || waits === "review") && change.lastError?.startsWith(HELD)) {
    out.reason = clip(redact(change.lastError.slice(HELD.length)), 2000);
  } else if (change.state === "reviewing" && change.lastError?.startsWith(SCREENS)) {
    // Its reviews can all have approved: what its screens showed is the only word on why it goes no further.
    out.reason = clip(redact(change.lastError.slice(BLOCKED_PREFIX.length)), 2000);
  }
  return out;
}

function ghState(pull: GhPull): PrState {
  const s = pull.state.toUpperCase();
  if (s === "MERGED" || pull.mergedAt) return "merged";
  if (s === "CLOSED") return "closed";
  return pull.isDraft ? "draft" : "open";
}

function changeState(change: Change): PrState {
  if (change.state === "merged") return "merged";
  if (change.state === "refused" || change.state === "abandoned") return "closed";
  return "open";
}

export const isOpen = (state: PrState) => state === "open" || state === "draft";

/** Changes of one PR, newest first. A later refusal does not undo a landing of the same revision. */
export function changeFor(pull: GhPull | undefined, changes: readonly Change[]): Change | undefined {
  const newest = changes[0];
  const head = pull?.headRefOid || newest?.headSha;
  const landing = changes.find((c) => c.state === "merged" && c.headSha === head);
  return landing ?? (newest?.state === "merged" ? undefined : newest);
}

/** One row from GitHub's PR (when GitHub was reached) and fleetd's Change for it (when fleetd lands it). */
export function row(repo: string, pull: GhPull | undefined, change: Change | undefined, ctx: RowCtx): PrRow | undefined {
  if (change?.state === "merged" && pull?.headRefOid && change.headSha !== pull.headRefOid) change = undefined;
  const number = pull?.number ?? change?.prNumber;
  if (number === undefined || number < 1) return undefined;
  const url = change?.prUrl ?? prUrl(repo, number);
  let task = change?.taskId !== undefined ? ctx.tasksById.get(change.taskId) : undefined;
  if (!task) {
    const branch = pull?.headRefName ?? change?.branch;
    if (branch !== undefined) task = ctx.tasksByBranch.get(branch);
  }
  const title = pull && pull.title.trim() !== "" ? pull.title : (task?.title ?? `PR #${number}`);
  const sameHead = !pull?.headRefOid || pull.headRefOid === change?.headSha;
  const council = change && sameHead ? ctx.councils.get(change.changeId) : undefined;
  const length = ctx.queues.get(repo.toLowerCase()) ?? 0;
  const stamp = (gh: string | undefined, ours: string | undefined) => (gh ? normalizeIso(gh) : (ours ?? ""));
  const out: PrRow = {
    repo,
    number,
    url,
    title: jsTake(title, 300),
    state: change?.state === "merged" ? "merged" : pull ? ghState(pull) : change ? changeState(change) : "open",
    review: reviewSummary(change, council, pull?.reviewDecision, change ? ctx.holds.get(change.changeId) : undefined),
    author: author(task, pull?.author?.login),
    createdAt: stamp(pull?.createdAt, change?.createdAt),
    updatedAt: stamp(pull?.updatedAt, change?.updatedAt),
  };
  if (pull) out.checks = checksSummary(pull.statusCheckRollup);
  if (pull?.reviewFallback) out.review.github = pull.reviewFallback;
  if (council !== undefined) out.council = council;
  if (change) out.queue = queue(change, length, sameHead && ctx.mergeReady?.has(change.changeId));
  const recovery = change && sameHead && out.state === "open" ? ctx.recovery.get(change.changeId) : undefined;
  if (out.queue && recovery) out.queue.reason = clip(recovery, 2000);
  if (change?.urgent === true && !TERMINAL_STATES.includes(change.state)) out.urgent = true;
  const branch = pull && pull.headRefName !== "" ? pull.headRefName : change?.branch;
  if (branch !== undefined && branch !== "") out.branch = branch;
  const ws = change?.workstreamId ?? task?.workstreamId;
  if (ws !== undefined) out.workstreamId = ws;
  const merged = pull?.mergedAt ? normalizeIso(pull.mergedAt) : change?.state === "merged" ? change.updatedAt : undefined;
  if (merged !== undefined) out.mergedAt = merged;
  return out;
}

/** Where a row sorts in the list, the greater first: open, then most recently updated, then by number and repo. */
export type RowKey = [boolean, string, number, string];

export const rowKey = (r: PrRow): RowKey => [isOpen(r.state), r.updatedAt, r.number, r.repo.toLowerCase()];

/** The key GitHub's PR would sort at, as far as its list says. */
export const pullKey = (repo: string, pull: GhPull): RowKey => [isOpen(ghState(pull)), normalizeIso(pull.updatedAt), pull.number, repo.toLowerCase()];

/** Rust's tuple order: negative when `a` sorts before `b`. */
export function compareKeys(a: RowKey, b: RowKey): number {
  if (a[0] !== b[0]) return a[0] ? 1 : -1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] - b[2];
  if (a[3] !== b[3]) return a[3] < b[3] ? -1 : 1;
  return 0;
}

export type PageLanding = Pick<Change, "repo" | "prNumber" | "headSha" | "changeId" | "updatedAt">;

/**
 * A project's rows: GitHub's open PRs and those closed since `closedSince` on its repos, joined with fleetd's Changes
 * (newest first), plus Changes GitHub's lists didn't carry that are still open or recently ended. Open first, then
 * most recently updated; at most `max`.
 */
export function rows(
  pulls: [string, GhPull][], changes: Change[], closedSince: string, ctx: RowCtx, max: number,
  landed?: ReadonlyMap<string, PageLanding>,
): { rows: PrRow[]; truncated: boolean } {
  const byPr = new Map<string, Change[]>();
  for (const c of changes) {
    const k = `${c.repo.toLowerCase()}#${c.prNumber}`;
    const list = byPr.get(k);
    if (list) list.push(c);
    else byPr.set(k, [c]);
  }
  const seen = new Set<string>();
  const out: PrRow[] = [];
  for (const [repo, pull] of pulls) {
    const k = `${repo.toLowerCase()}#${pull.number}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const ended = pull.mergedAt ?? pull.closedAt ?? pull.updatedAt;
    if (!isOpen(ghState(pull)) && normalizeIso(ended) < closedSince) continue;
    const change = changeFor(pull, byPr.get(k) ?? []);
    const landing = landed?.get(`${k}@${pull.headRefOid}`);
    const outside = landing && change?.state !== "merged";
    const r = row(repo, pull, outside ? undefined : change, ctx);
    if (!r) continue;
    if (outside) {
      r.state = "merged";
      r.mergedAt ??= landing.updatedAt;
      r.queue = { changeId: landing.changeId, state: "merged", length: ctx.queues.get(repo.toLowerCase()) ?? 0 };
    }
    out.push(r);
  }
  for (const [k, group] of byPr) {
    if (seen.has(k)) continue;
    const change = changeFor(undefined, group)!;
    const open = !TERMINAL_STATES.includes(change.state);
    if (open || change.updatedAt >= closedSince) {
      const r = row(change.repo, undefined, change, ctx);
      if (r) out.push(r);
    }
  }
  const keyed = out.map((r): [PrRow, RowKey] => [r, rowKey(r)]);
  keyed.sort((a, b) => compareKeys(b[1], a[1]));
  const limit = Math.min(keyed.length, max);
  const sliced: PrRow[] = new Array(limit);
  for (let i = 0; i < limit; i++) sliced[i] = keyed[i]![0];
  return { rows: sliced, truncated: out.length > max };
}

/** A `pr_list` cursor: the key of the last row of its page. */
export const cursorOf = (k: RowKey) => `${k[0] ? "o" : "c"}|${k[1]}|${k[2]}|${k[3]}`;

export function keyOfCursor(cursor: string): RowKey | undefined {
  const parts = cursor.split("|");
  if (parts.length < 4) return undefined;
  const [open, at, n] = parts as [string, string, string];
  const rest = parts.slice(3).join("|");
  if (open !== "o" && open !== "c") return undefined;
  if (!/^[+-]?\d+$/.test(n)) return undefined;
  return [open === "o", at, Number(n), rest];
}

export function fileStatus(status: string): PrFileStatus {
  return (["added", "removed", "renamed", "copied", "unchanged", "changed"] as string[]).includes(status)
    ? (status as PrFileStatus)
    : "modified";
}

export function file(f: GhFile): PrFile | undefined {
  if (f.filename === "") return undefined;
  const out: PrFile = {
    path: jsTake(f.filename, 1000),
    status: fileStatus(f.status),
    additions: Math.max(f.additions, 0),
    deletions: Math.max(f.deletions, 0),
  };
  const prev = optText(f.previous_filename, 1000);
  if (prev !== undefined) out.previousPath = prev;
  if (f.patch != null) out.diffLines = diffLines(f.patch).length;
  return out;
}

/** "@@ -12,7 +14,9 @@ fn main": the old and new start lines and the trailing context. */
function hunk(line: string): [number, number, string] | undefined {
  if (!line.startsWith("@@ -")) return undefined;
  const rest = line.slice(4);
  const at = rest.indexOf(" @@");
  const [ranges, context] = at < 0 ? [rest, ""] : [rest.slice(0, at), rest.slice(at + 3)];
  const plus = ranges.indexOf(" +");
  if (plus < 0) return undefined;
  const start = (r: string) => {
    const s = r.split(",")[0] ?? "";
    return /^[+-]?\d+$/.test(s) ? Number(s) : undefined;
  };
  const o = start(ranges.slice(0, plus));
  const n = start(ranges.slice(plus + 2));
  return o === undefined || n === undefined ? undefined : [o, n, context.trimStart()];
}

/** A unified patch as numbered lines, secrets replaced and long lines cut. */
export function diffLines(patch: string): DiffLine[] {
  let old = 0;
  let next = 0;
  const out: DiffLine[] = [];
  const push = (kind: DiffLineKind, raw: string, o?: number, n?: number) => {
    const text = redact(raw);
    const cut = jsTake(text, PR_DIFF_LINE_MAX);
    const line: DiffLine = { kind, text: cut };
    if (cut.length < text.length) line.cut = true;
    if (o !== undefined) line.old = Math.max(o, 0);
    if (n !== undefined) line.new = Math.max(n, 0);
    out.push(line);
  };
  // Rust's `str::lines`: split on \n, a trailing \r dropped, no last empty line.
  const lines = patch.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const h = hunk(line);
    if (h) {
      [old, next] = h;
      push("hunk", h[2], h[0], h[1]);
    } else if (line.startsWith("+")) {
      push("add", line.slice(1), undefined, next);
      next++;
    } else if (line.startsWith("-")) {
      push("del", line.slice(1), old, undefined);
      old++;
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file" describes the line before it.
    } else {
      push("context", line.startsWith(" ") ? line.slice(1) : line, old, next);
      old++;
      next++;
    }
  }
  return out;
}
