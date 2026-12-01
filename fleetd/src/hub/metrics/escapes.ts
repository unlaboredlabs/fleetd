// Bugs that slip past review and what became of each reviewer's findings, pure: the rules the hub's fold
// (escapes_store.ts) and the hosted service both run over their own rows.
//
// - An escaped bug is a merged PR found buggy later: the train reverted it (a red main bisected to it), a PR titled
//   "Revert" undid it, a later PR names it in a sentence about a bug (or in a `Fixes a bug from: #N` line), or a fix
//   order for a red check pointed at its merge and the fix changed files it changed.
// - A finding is fixed when the lines it names (with a little context) are no longer in the file at the merged commit,
//   disputed when the lead resolved it or a check step refuted it and the lines stayed, and ignored otherwise.
import type { MetricsEscape, MetricsReviewLevel, MetricsReviewer, MetricsReviews } from "../../shared/contracts.ts";
import { isoMs } from "../store/time.ts";

/** Who looked at a PR: today's reviewer, the panel's breaker and second opinion, and the check step. */
export type Lane = "reviewer" | "breaker" | "second" | "check";
export const LANES: readonly Lane[] = ["reviewer", "breaker", "second", "check"];
export const laneOf = (v: unknown): Lane => (typeof v === "string" && (LANES as readonly string[]).includes(v) ? (v as Lane) : "reviewer");

export type Outcome = "fixed" | "disputed" | "ignored";

/** A bot's Review setting when its PR was reviewed. Before the setting existed every bot was on today's review. */
export type Level = "standard" | "auto" | "thorough";
export const levelOf = (v: unknown, known: boolean): Level =>
  v === "standard" || v === "thorough" ? v : known && (v === null || v === undefined || v === "auto") ? "auto" : "standard";

/** How a merged PR was found buggy. */
export type How = "revert" | "fix" | "fix_order";

/** A bug escape is counted when it shows up this soon after its PR merged (the usual SZZ window). */
export const ESCAPE_WINDOW_MS = 30 * 86_400_000;
/** Lines of context around a finding's lines that must still be there for it to count as left alone. */
const CONTEXT = 2;

/** One finding as a verdict recorded it: a structured list, or read out of the summary of a verdict from before. */
export type Finding = { blocking: boolean; path?: string; line?: number; endLine?: number; source: "list" | "summary" };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const posInt = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);

/** A verdict's findings: its `findings` list, else what its summary names as `path:line` under Blocking/Non-blocking. */
export function findingsOf(data: unknown): Finding[] {
  if (!isObject(data)) return [];
  if (Array.isArray(data.findings)) {
    return data.findings.flatMap((f): Finding[] => {
      if (!isObject(f)) return [];
      const path = typeof f.path === "string" && f.path !== "" ? f.path : undefined;
      const line = posInt(f.line);
      const endLine = posInt(f.endLine);
      return [
        {
          blocking: f.severity === "blocking" || f.blocking === true,
          ...(path === undefined ? {} : { path }),
          ...(line === undefined ? {} : { line }),
          ...(endLine === undefined || line === undefined || endLine < line ? {} : { endLine }),
          source: "list",
        },
      ];
    });
  }
  return typeof data.summary === "string" ? summaryFindings(data.summary) : [];
}

const NON_BLOCKING = /^[\s#>*_-]*(?:\d+[.)]\s*)?[*_]*non[- ]?blocking\b/i;
const BLOCKING = /^[\s#>*_-]*(?:\d+[.)]\s*)?[*_]*blocking\b/i;
const OTHER_HEADING = /^[\s#*_]*(?:tests?(?: run)?|what i ran|ran|verdict|intent|summary|checked|notes?)\b[^.]*:[*_]*\s*$/i;
const ITEM = /^(\s*)(?:[-*•]|\d+[.)])\s+/;
/** `path/to/file.ext:12` or `:12-20`, the path with at least one dot in its last part. */
const PATH_LINE = /(?:^|[\s(`'"[])((?:[\w.@+-]+\/)*[\w@+-][\w.@+-]*\.[A-Za-z0-9]{1,10}):(\d+)(?:[-–](\d+))?/;

/**
 * The findings a free-text summary names: each top-level list item (or line) under a Blocking or Non-blocking heading
 * that names a `path:line`, the first one it names. An item that names none is left out: nothing to check it against.
 */
export function summaryFindings(summary: string): Finding[] {
  const out: Finding[] = [];
  let section: boolean | undefined;
  let indent: number | undefined;
  for (const raw of summary.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const nb = NON_BLOCKING.test(line);
    const b = !nb && BLOCKING.test(line);
    if (nb || b) {
      section = b;
      indent = undefined;
      // "Blocking: src/a.ts:12 …" on the heading's own line is a finding too.
      const rest = line.replace(nb ? NON_BLOCKING : BLOCKING, "");
      const m = PATH_LINE.exec(rest);
      if (m && /^[^A-Za-z]*\(?\s*\d*\)?\s*[:.—-]/.test(rest)) push(out, b, m);
      continue;
    }
    if (OTHER_HEADING.test(line)) {
      section = undefined;
      continue;
    }
    if (section === undefined) continue;
    const item = ITEM.exec(line);
    const depth = item ? (item[1] ?? "").length : line.length - line.trimStart().length;
    if (indent === undefined) indent = depth;
    // Lines below an item (its why, its trigger) belong to it.
    if (depth > indent) continue;
    const m = PATH_LINE.exec(line);
    if (m) push(out, section, m);
  }
  return out;
}

function push(out: Finding[], blocking: boolean, m: RegExpExecArray): void {
  const line = Number(m[2]);
  const end = m[3] === undefined ? undefined : Number(m[3]);
  out.push({
    blocking,
    path: m[1]!.replace(/^\.\//, ""),
    ...(line > 0 ? { line } : {}),
    ...(end !== undefined && line > 0 && end >= line ? { endLine: end } : {}),
    source: "summary",
  });
}

const norm = (l: string) => l.replace(/\s+$/, "");

/**
 * What became of a finding, from its file at the head it was made on (`before`) and at the merged commit (`after`:
 * null when the file is gone there): the lines it names with `CONTEXT` lines around them gone or changed is fixed.
 * Undefined when either side couldn't be read, or a finding names no path.
 */
export function outcomeOf(f: Finding, before: string | undefined, after: string | null | undefined, disputed: boolean): Outcome | undefined {
  if (f.path === undefined || before === undefined || after === undefined) return undefined;
  if (after === null) return "fixed";
  const lines = before.split("\n").map(norm);
  let window: string[];
  if (f.line === undefined) {
    window = lines;
  } else {
    const from = Math.max(0, f.line - 1 - CONTEXT);
    const to = Math.min(lines.length, (f.endLine ?? f.line) + CONTEXT);
    window = lines.slice(from, to);
  }
  // A line past the end of the file at its head: what it named can't be found, so nothing says it stayed.
  if (window.every((l) => l.trim() === "")) return undefined;
  const stayed = `\n${after.split("\n").map(norm).join("\n")}\n`.includes(`\n${window.join("\n")}\n`);
  return !stayed ? "fixed" : disputed ? "disputed" : "ignored";
}

/** A merged PR a later PR names as buggy, by number, merge commit or order. */
export type Ref = { how: "revert" | "fix"; pr?: number; sha?: string; order?: string };

const REVERT_TITLE = /^\s*revert\b/i;
const FIX_TITLE = /^\s*(?:fix|hotfix|bugfix)\b|^\s*\w+\([^)]*\)!?:\s*fix|\b(?:fix(?:es|ed)?|bug|broke|broken|regress\w*|red main)\b/i;
const BUG_WORDS =
  /\b(?:bugs?|broke|broken|breaks|regress\w*|introduced|caused|crash\w*|turned\b[^.]*\bred|red on main|failed on main|went red)\b/i;
const EXPLICIT = /^[\s>*_-]*fixes a bug from\b[*_]*\s*:?[*_]*\s*(.+)$/gim;
const PR_REF = /(^|[^\w/#-])#(\d{1,7})\b/g;
const SHA_REF = /\b([0-9a-f]{7,40})\b/g;
const ORDER_REF = /\b(W[1-9]\d*)\b/g;
/** Another repo's PR: `fleetd-cloud #12`, `cloud #12`, `owner/repo#12`. */
const ELSEWHERE = /(?:cloud|[\w.-]+\/[\w.-]+)\s*$/i;

const isSha = (s: string) => /[a-f]/.test(s) && /\d/.test(s);

function prRefs(text: string): { pr: number; at: number; end: number }[] {
  const out: { pr: number; at: number; end: number }[] = [];
  for (const m of text.matchAll(PR_REF)) {
    const at = m.index + (m[1] ?? "").length;
    if (ELSEWHERE.test(text.slice(0, at))) continue;
    out.push({ pr: Number(m[2]), at, end: m.index + m[0].length });
  }
  return out;
}

const shaRefs = (text: string) =>
  [...text.matchAll(SHA_REF)].filter((m) => isSha(m[1]!)).map((m) => ({ sha: m[1]!, at: m.index, end: m.index + m[0].length }));

/** Sentences, and lines, of a PR's text. */
const sentences = (text: string) => text.split(/\n|(?<=[.!?])\s+/).filter((s) => s.trim() !== "");

/**
 * Words that put the bug on the PR or commit right after them: "since #12", "after #12", "the merge of #12", "caused
 * by #12", "introduced in #12", "reverted #12", "went red at 1a2b3c4 (#12)".
 */
const CAUSE_BEFORE =
  /(?:\b(?:since|after|merge of|reverted|reverts?|revert of|caused by|introduced (?:in|by)|broken (?:in|by)|broke in|regressed (?:in|by|with)|came in with|came from|from|at|on)|\b[0-9a-f]{7,40}\s*\()\s*(?:the merge of\s+|commit\s+|PR\s+)?$/i;
/** …and words that do after it: "#12 caused", "#12 broke", "#12 left it", "#12 merged" (since). */
const CAUSE_AFTER = /^(?:'s\s+\w+\s+)?\)?,?\s*(?:caused|introduced|broke|left\b|turned|regressed|made\b|merged\b)/i;
/** The PR named is the fix, not the bug: "fixed by #12", "#12 fixed", "not caused by #12". */
const FIXER_BEFORE = /\bfixed\b[^#]{0,40}$/i;
const FIXER_AFTER = /^[^.]{0,3}\b(?:fixed|fixes|already fixed)\b/i;
const DENIED = /\bnot\b[^.]{0,30}\b(?:caused|introduced|from|by)\b/i;

/** Whether the reference at [at, end) in sentence `s` names the culprit of the bug the sentence is about. */
function culprit(s: string, at: number, end: number, bug: boolean): boolean {
  const before = s.slice(Math.max(0, at - 60), at);
  const after = s.slice(end, end + 40);
  if (FIXER_BEFORE.test(before) || FIXER_AFTER.test(after) || DENIED.test(s)) return false;
  if (CAUSE_BEFORE.test(before) || CAUSE_AFTER.test(after)) return true;
  // "**Bug:** when …, #12's writer …": a sentence that states the bug names its PR plainly.
  return bug && /^'s\b/.test(after);
}

/**
 * The merged PRs a PR's title and body name as buggy: what a revert reverts, what a `Fixes a bug from:` line names,
 * and, in a PR that fixes something, each PR or commit a sentence about a bug names as its cause.
 */
export function refsOf(title: string, body: string): Ref[] {
  const out: Ref[] = [];
  const seen = new Set<string>();
  const add = (r: Ref) => {
    const key = `${r.how}:${r.pr ?? ""}:${r.sha ?? ""}:${r.order ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };
  if (REVERT_TITLE.test(title)) {
    for (const s of sentences(body).filter((s) => /\breverts?\b/i.test(s))) {
      for (const r of prRefs(s)) add({ how: "revert", pr: r.pr });
      for (const r of shaRefs(s)) add({ how: "revert", sha: r.sha });
    }
  }
  for (const m of body.matchAll(EXPLICIT)) {
    const line = m[1] ?? "";
    for (const r of prRefs(line)) add({ how: "fix", pr: r.pr });
    for (const r of shaRefs(line)) add({ how: "fix", sha: r.sha });
    for (const o of line.matchAll(ORDER_REF)) add({ how: "fix", order: o[1]! });
  }
  const statesBug = /^[\s*_]*bug\b[*_]*:/im;
  if (!REVERT_TITLE.test(title) && (FIX_TITLE.test(title) || statesBug.test(body))) {
    for (const s of sentences(`${title}\n${body}`)) {
      if (!BUG_WORDS.test(s) || /^[\s>*_-]*fixes a bug from\b/i.test(s)) continue;
      const bug = statesBug.test(s);
      for (const r of prRefs(s)) if (culprit(s, r.at, r.end, bug)) add({ how: "fix", pr: r.pr });
      for (const r of shaRefs(s)) if (culprit(s, r.at, r.end, bug)) add({ how: "fix", sha: r.sha });
    }
  }
  return out;
}

// ---- The read: escapes per merged PR by level and by reviewer, each reviewer's fix rate and tokens per review. ----

/** A merged PR the train reviewed, as folded. */
export type ChangeRow = { changeId: string; repo: string; prNumber: number; mergedMs: number; level: Level; panel: boolean };
/** One review task of a merged PR. Tokens are absent when the hub had no usage for its runs. */
export type ReviewRow = {
  taskId: string;
  changeId: string;
  lane: Lane;
  profile?: string;
  outputTokens: number;
  tokens?: number;
};
export type FindingRow = { taskId: string; changeId: string; lane: Lane; profile?: string; blocking: boolean; outcome?: Outcome };
export type EscapeRow = {
  repo: string;
  prNumber: number;
  changeId: string;
  how: How;
  by: string;
  foundMs: number;
  flagged?: boolean;
  url?: string;
  title?: string;
};

const MAX_ESCAPES = 20;

/** The Factory's and `metrics_get`'s reviews figures over the merged PRs in `changes` (the period's). */
export function reviews(changes: ChangeRow[], rows: ReviewRow[], findings: FindingRow[], escapes: EscapeRow[]): MetricsReviews {
  const ids = new Set(changes.map((c) => c.changeId));
  const inScope = escapes.filter((e) => ids.has(e.changeId));
  const escaped = new Set(inScope.map((e) => e.changeId));
  const levels = new Map<string, MetricsReviewLevel>();
  for (const c of changes) {
    const key = `${c.level}/${c.panel}`;
    let l = levels.get(key);
    if (!l) levels.set(key, (l = { level: c.level, panel: c.panel, merged: 0, escaped: 0 }));
    l.merged++;
    if (escaped.has(c.changeId)) l.escaped++;
  }
  type Acc = MetricsReviewer & { prs_: Set<string>; tokenSum: number; tokenN: number; outSum: number; bFixed: number; bJudged: number };
  const by = new Map<string, Acc>();
  const acc = (lane: Lane, profile: string | undefined): Acc => {
    const key = `${lane}/${profile ?? ""}`;
    let a = by.get(key);
    if (!a) {
      a = {
        lane,
        ...(profile === undefined ? {} : { profile }),
        reviews: 0,
        prs: 0,
        escaped: 0,
        findings: 0,
        blocking: 0,
        fixed: 0,
        disputed: 0,
        ignored: 0,
        prs_: new Set(),
        tokenSum: 0,
        tokenN: 0,
        outSum: 0,
        bFixed: 0,
        bJudged: 0,
      };
      by.set(key, a);
    }
    return a;
  };
  for (const r of rows) {
    if (!ids.has(r.changeId)) continue;
    const a = acc(r.lane, r.profile);
    a.reviews++;
    a.prs_.add(r.changeId);
    a.outSum += r.outputTokens;
    if (r.tokens !== undefined) {
      a.tokenSum += r.tokens;
      a.tokenN++;
    }
  }
  for (const f of findings) {
    if (!ids.has(f.changeId)) continue;
    const a = acc(f.lane, f.profile);
    a.findings++;
    if (f.blocking) a.blocking++;
    if (f.outcome !== undefined) a[f.outcome]++;
    if (f.blocking && f.outcome !== undefined) {
      a.bJudged++;
      if (f.outcome === "fixed") a.bFixed++;
    }
  }
  const byReviewer = [...by.values()]
    .map(({ prs_, tokenSum, tokenN, outSum, bFixed, bJudged, ...a }): MetricsReviewer => {
      const judged = a.fixed + a.disputed + a.ignored;
      return {
        ...a,
        prs: prs_.size,
        escaped: [...prs_].filter((c) => escaped.has(c)).length,
        ...(judged > 0 ? { fixRatePct: Math.round((1000 * a.fixed) / judged) / 10 } : {}),
        ...(bJudged > 0 ? { blockingFixRatePct: Math.round((1000 * bFixed) / bJudged) / 10 } : {}),
        ...(a.reviews > 0 ? { outputTokensPerReview: Math.round(outSum / a.reviews) } : {}),
        ...(tokenN > 0 ? { tokensPerReview: Math.round(tokenSum / tokenN) } : {}),
      };
    })
    .sort((x, y) => LANES.indexOf(x.lane as Lane) - LANES.indexOf(y.lane as Lane) || y.reviews - x.reviews);
  const list: MetricsEscape[] = [...inScope]
    .sort((a, b) => b.foundMs - a.foundMs)
    .slice(0, MAX_ESCAPES)
    .map((e) => ({
      repo: e.repo,
      prNumber: e.prNumber,
      ...(e.url === undefined ? {} : { url: e.url }),
      ...(e.title === undefined ? {} : { title: e.title }),
      how: e.how,
      by: e.by,
      foundAt: isoMs(e.foundMs),
      ...(e.flagged === undefined ? {} : { flagged: e.flagged }),
    }));
  return {
    merged: changes.length,
    escaped: escaped.size,
    byLevel: [...levels.values()].sort((a, b) => b.merged - a.merged),
    byReviewer,
    escapes: list,
  };
}
