// A review's verdict as the contract checks it and as it is stored, and one key per PR (verdicts.ts records them).
import type { AiCompany, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { onePrUrl } from "../../shared/git_host.ts";
import type { BenchReport } from "../lead_calls/types.ts";

/** How a reproduction proves a finding: the command run at the reviewed head, what it printed, and the test it ran. */
export type Repro = { command: string; output: string; test?: string };

/** One finding of a review (LeadCall.json `ReviewFinding`): where, what breaks, and what shows it. */
export type ReviewFinding = {
  severity: "blocking" | "nonBlocking";
  path?: string;
  line?: number;
  endLine?: number;
  /** What breaks, and the input or state that triggers it. */
  claim: string;
  evidence?: string;
  /** True when the finding is a real bug outside the brief's goal (becomes a follow-up task, never blocks). */
  outOfScope?: boolean;
  /** A test or command that fails at the reviewed head, run by the reviewer. */
  repro?: Repro;
};

/** One round 2+ answer on an earlier must-fix finding, keyed by its stable id (e.g. "M1"). */
export type MustFixAnswer = {
  id: string;
  status: "fixed" | "open" | "note";
  why?: string;
};

/** One checker verdict on a round's finding, keyed by its prompt id (e.g. "F1"). */
export type CheckVerdict = {
  id: string;
  verdict: "upheld" | "refuted";
  /** Whether an upheld finding blocks the PR (default true when upheld, false when refuted). */
  blocking?: boolean;
  /** Evidence or reason for upholding or refuting this finding. */
  evidence?: string;
  /** Earlier finding id in the same list when this finding is the same bug (e.g. "F1"). */
  duplicateOf?: string;
  /** True when the finding is real but outside the brief's goal (becomes a follow-up, never blocks). */
  outOfScope?: boolean;
  /** A failing test or command run at this head that proves the finding. */
  repro?: Repro;
};

/** A review task's verdict (LeadCall.json `ReviewVerdict`). With `findings` or `checks`, the counts are derived. */
export type ReviewVerdict = {
  taskId?: string;
  prHeadSha?: string;
  /** Company that ran the review lane ("claude" | "google" | "openai"); stamped by the hub from the task when omitted. */
  company?: AiCompany;
  /** Model id that ran the review lane (e.g. "claude-opus-5-5"); stamped by the hub from the task when omitted. */
  model?: string;
  blocking: number;
  nonBlocking: number;
  summary: string;
  findings?: ReviewFinding[];
  /** Round 2+ fixed/open answers for each earlier must-fix id listed in the prompt. */
  resolved?: MustFixAnswer[];
  /** Round checker per-id verdicts (upheld/refuted, blocking or not, evidence, duplicateOf, outOfScope, repro). */
  checks?: CheckVerdict[];
};

/** The most findings one verdict lists, and the longest of each text. */
export const FINDINGS_MAX = 50;
export const CLAIM_MAX = 1000;
export const EVIDENCE_MAX = 4000;
export const TEST_MAX = 8000;

/** The shortest summary a verdict records: a placeholder ("placeholder", "", "tbd") is shorter, a real one isn't. */
export const SUMMARY_MIN = 40;
export const SUMMARY_MAX = 4000;

/** The fewest words a summary that opens as a stand-in ("Placeholder verdict, the real review follows.") needs to be
 * taken as a real one: a real summary that names placeholders, TODOs or WIP in the code says more than this. */
export const STAND_IN_WORDS = 8;

// Words that stand in for a verdict: at a summary's start, or a phrase saying the real one comes later.
const STAND_IN = /^\W*(?:placeholders?|tbd|todo|wip|dummy|stub|lorem ipsum)\b|\bplaceholder (?:verdict|summary|review|report|finding)s?\b|\b(?:real|actual|full|final) (?:verdict|summary|review|report) (?:follows|to follow|comes? later|coming)\b/i;
// A claim that is nothing but stand-in words ("PLACEHOLDER", "TODO: finding").
const ONLY_STAND_IN = /^\W*(?:(?:placeholders?|tbd|todo|wip|dummy|stub|lorem|ipsum|n\/a|finding|claim)\W*)+$/i;

const words = (s: string) => s.split(/\s+/).filter((w) => /\w/.test(w)).length;

/** The words that make `text` a stand-in, when they do: a summary that opens as one and is under STAND_IN_WORDS words,
 * or a claim that is only such words. A real verdict that mentions placeholders, TODOs or WIP records. */
export function standIn(text: string, kind: "summary" | "claim"): string | undefined {
  const t = text.trim();
  if (kind === "claim") return ONLY_STAND_IN.test(t) ? t : undefined;
  const m = STAND_IN.exec(t);
  return m && words(t) < STAND_IN_WORDS ? m[0].replace(/^\W+/, "") : undefined;
}

/** What to send instead, in the refusal of a placeholder verdict. */
const REAL_VERDICT =
  `Call report once, when the review is done: summary in ${SUMMARY_MIN} to ${SUMMARY_MAX} characters saying what you checked and what you ` +
  "found, and findings listing every finding with its severity and claim ([] when there are none). Nothing is recorded until then.";

/**
 * Refuses a verdict that stands in for the real one: an empty summary, one under SUMMARY_MIN characters or a few words
 * of stand-in ("Placeholder verdict, the real review follows."), or a finding whose claim is only a stand-in. Recorded, it would read as a clean pass whenever it blocks nothing, and stand when the
 * real verdict never came.
 */
export function refusePlaceholder(v: ReviewVerdict): void {
  const summary = v.summary.trim();
  if (summary === "") throw new ToolError("invalid", "summary: empty, so this verdict was not recorded.", REAL_VERDICT);
  const matched = standIn(summary, "summary");
  if (matched !== undefined) {
    throw new ToolError(
      "invalid",
      `summary: ${JSON.stringify(headChars(summary, 60))} reads as a stand-in for the verdict: ${JSON.stringify(matched)} in ${words(summary) === 1 ? "a single word" : `only ${words(summary)} words`}, so it was not recorded.`,
      REAL_VERDICT,
    );
  }
  if ([...summary].length < SUMMARY_MIN) {
    throw new ToolError(
      "invalid",
      `summary: ${[...summary].length} characters (${JSON.stringify(summary)}), under the ${SUMMARY_MIN} a verdict needs, so it was not recorded.`,
      REAL_VERDICT,
    );
  }
  const stub = v.findings?.findIndex((f) => standIn(f.claim, "claim") !== undefined) ?? -1;
  if (stub >= 0) {
    throw new ToolError(
      "invalid",
      `findings[${stub}].claim: ${JSON.stringify(headChars(v.findings![stub]!.claim.trim(), 60))} is only a stand-in, so this verdict was not recorded.`,
      REAL_VERDICT,
    );
  }
}

const headChars = (s: string, n: number) => ([...s].length > n ? `${[...s].slice(0, n).join("")}…` : s);

/** Who is recording: the lead's project and its `by`, and the task when the call comes from a task's session. */
export type VerdictCaller = { projectRef: ProjectRef; by: string; task?: string; threadId?: string; via?: string; benchReport?: BenchReport };

/**
 * One key per PR however its URL is written: host and path, lowercased, `/pulls/` as `/pull/`, no trailing slash, and
 * the host's other page as the one fleetd stores.
 */
export function prKey(url: string): string {
  const trimmed = url.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return trimmed.toLowerCase();
  }
  if (u.host === "") return trimmed.toLowerCase();
  const key = `${u.host}${u.pathname}`.toLowerCase().replace("/pulls/", "/pull/").replace(/\/+$/, "");
  return onePrUrl(`https://${key}`).slice("https://".length);
}

const SHA = /^[0-9a-f]{40}$/;

/** The verdict's fields as the contract checks them; refused as `invalid` otherwise. */
export function readVerdict(raw: Record<string, unknown>): ReviewVerdict {
  const count = (k: string) => {
    const v = raw[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new ToolError("invalid", `${k}: expected a count`);
    return v;
  };
  const summary = raw.summary;
  if (typeof summary !== "string" || [...summary].length < 1) throw new ToolError("invalid", `summary: expected text of 1 to ${SUMMARY_MAX} characters`);
  if ([...summary].length > SUMMARY_MAX) {
    throw new ToolError(
      "invalid",
      `summary: ${[...summary].length} characters, over the ${SUMMARY_MAX} a verdict takes`,
      "Shorten summary to what you checked and what you found; each finding's detail goes in its own claim and evidence.",
    );
  }
  const findings = raw.findings == null ? undefined : readFindings(raw.findings);
  const checks = raw.checks == null ? undefined : readChecks(raw.checks);
  if (findings === undefined && checks === undefined && (raw.blocking == null || raw.nonBlocking == null)) {
    throw new ToolError("invalid", "findings: expected the list of findings (or the blocking and nonBlocking counts)", "List each finding in findings, an empty list when there are none.");
  }
  // A list's counts are its own, and counts given with it must be the list's: a verdict that says it blocks while its
  // list holds no blocking finding (an empty placeholder list, say) is refused, never recorded as clean.
  if (findings) {
    const listed = countsOf(findings);
    for (const k of ["blocking", "nonBlocking"] as const) {
      if (raw[k] != null && count(k) !== listed[k]) {
        throw new ToolError(
          "invalid",
          `${k}: ${count(k)}, but findings lists ${listed[k]}`,
          "List every finding in findings, each with its severity; leave the counts out, as they come from the list.",
        );
      }
    }
  }
  const derivedCounts =
    findings !== undefined && (findings.length > 0 || checks === undefined || checks.length === 0 || raw.blocking != null || raw.nonBlocking != null)
      ? countsOf(findings)
      : raw.blocking != null && raw.nonBlocking != null
        ? { blocking: count("blocking"), nonBlocking: count("nonBlocking") }
        : countsOfChecks(checks!);
  const out: ReviewVerdict = {
    ...derivedCounts,
    summary,
    ...(findings !== undefined ? { findings } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };
  if (raw.taskId != null) {
    if (typeof raw.taskId !== "string" || !/^T[1-9]\d*$/.test(raw.taskId)) throw new ToolError("invalid", "taskId: expected a task id");
    out.taskId = raw.taskId;
  }
  if (raw.prHeadSha != null) {
    if (typeof raw.prHeadSha !== "string" || !SHA.test(raw.prHeadSha)) {
      throw new ToolError("invalid", "prHeadSha: expected a full lowercase commit SHA");
    }
    out.prHeadSha = raw.prHeadSha;
  }
  if (raw.company != null) {
    if (raw.company !== "claude" && raw.company !== "google" && raw.company !== "openai" && raw.company !== "xai") {
      throw new ToolError("invalid", "company: expected claude, google, openai or xai");
    }
    out.company = raw.company;
  }
  if (raw.model != null) {
    out.model = text(raw.model, "model", 1, 210);
  }
  if (raw.resolved != null) {
    out.resolved = readResolved(raw.resolved);
  }
  return out;
}

/** The counts a list of findings makes. */
export const countsOf = (findings: ReviewFinding[]) => ({
  blocking: findings.filter((f) => f.severity === "blocking").length,
  nonBlocking: findings.filter((f) => f.severity !== "blocking").length,
});

/** The counts a checker's per-id `checks` list makes (deduplicating items linked via `duplicateOf`). */
export const countsOfChecks = (checks: readonly CheckVerdict[]) => ({
  blocking: checks.filter((c) => c.verdict === "upheld" && c.blocking !== false && c.outOfScope !== true && c.duplicateOf === undefined).length,
  nonBlocking: checks.filter((c) => c.verdict === "upheld" && (c.blocking === false || c.outOfScope === true) && c.duplicateOf === undefined).length,
});

function text(v: unknown, at: string, min: number, max: number): string {
  if (typeof v !== "string" || [...v].length < min || [...v].length > max) throw new ToolError("invalid", `${at}: expected text of ${min} to ${max} characters`);
  return v;
}

function lineNo(v: unknown, at: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new ToolError("invalid", `${at}: expected a line number from 1`);
  return v;
}

/** A verdict's `findings` as the contract checks them; refused as `invalid` otherwise. */
export function readFindings(raw: unknown): ReviewFinding[] {
  if (!Array.isArray(raw)) throw new ToolError("invalid", "findings: expected a list");
  if (raw.length > FINDINGS_MAX) throw new ToolError("invalid", `findings: at most ${FINDINGS_MAX}`, "Merge findings of one cause into one.");
  return raw.map((item, i) => {
    const at = `findings[${i}]`;
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new ToolError("invalid", `${at}: expected a finding`);
    const f = item as Record<string, unknown>;
    if (f.severity !== "blocking" && f.severity !== "nonBlocking") throw new ToolError("invalid", `${at}.severity: expected blocking or nonBlocking`);
    const out: ReviewFinding = { severity: f.severity, claim: text(f.claim, `${at}.claim`, 1, CLAIM_MAX) };
    if (f.path != null) out.path = text(f.path, `${at}.path`, 1, 500);
    if (f.line != null) out.line = lineNo(f.line, `${at}.line`);
    if (f.endLine != null) out.endLine = lineNo(f.endLine, `${at}.endLine`);
    if (f.evidence != null) out.evidence = text(f.evidence, `${at}.evidence`, 1, EVIDENCE_MAX);
    if (f.outOfScope != null) {
      if (typeof f.outOfScope !== "boolean") throw new ToolError("invalid", `${at}.outOfScope: expected a boolean`);
      if (f.outOfScope) out.outOfScope = true;
    }
    if (f.repro != null) {
      const r = f.repro as Record<string, unknown>;
      if (typeof r !== "object" || Array.isArray(r)) throw new ToolError("invalid", `${at}.repro: expected a command and its output`);
      out.repro = { command: text(r.command, `${at}.repro.command`, 1, 2000), output: text(r.output, `${at}.repro.output`, 1, EVIDENCE_MAX) };
      if (r.test != null) out.repro.test = text(r.test, `${at}.repro.test`, 1, TEST_MAX);
    }
    return out;
  });
}

/** A verdict's `resolved` list (round 2+ fixed/open answers keyed by must-fix id); refused as `invalid` otherwise. */
export function readResolved(raw: unknown): MustFixAnswer[] {
  if (!Array.isArray(raw)) throw new ToolError("invalid", "resolved: expected a list");
  // A recheck answers all reviewers’ claims, not just one report’s fifty.
  if (raw.length > 5000) throw new ToolError("invalid", "resolved: at most 5000");
  return raw.map((item, i) => {
    const at = `resolved[${i}]`;
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new ToolError("invalid", `${at}: expected an object`);
    const r = item as Record<string, unknown>;
    const id = text(r.id, `${at}.id`, 1, 40).trim();
    if (id === "") throw new ToolError("invalid", `${at}.id: expected a non-empty id`);
    if (r.status !== "fixed" && r.status !== "open" && r.status !== "note") throw new ToolError("invalid", `${at}.status: expected fixed, open or note`);
    const out: MustFixAnswer = { id, status: r.status };
    if (r.why != null) out.why = text(r.why, `${at}.why`, 1, CLAIM_MAX);
    return out;
  });
}

/** A checker verdict's `checks` list (per-finding upheld/refuted verdicts keyed by prompt id); refused as `invalid` otherwise. */
export function readChecks(raw: unknown): CheckVerdict[] {
  if (!Array.isArray(raw)) throw new ToolError("invalid", "checks: expected a list");
  if (raw.length > FINDINGS_MAX) throw new ToolError("invalid", `checks: at most ${FINDINGS_MAX}`);
  return raw.map((item, i) => {
    const at = `checks[${i}]`;
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new ToolError("invalid", `${at}: expected an object`);
    const c = item as Record<string, unknown>;
    const id = text(c.id, `${at}.id`, 1, 40).trim();
    if (id === "") throw new ToolError("invalid", `${at}.id: expected a non-empty id`);
    if (c.verdict !== "upheld" && c.verdict !== "refuted") throw new ToolError("invalid", `${at}.verdict: expected upheld or refuted`);
    const out: CheckVerdict = { id, verdict: c.verdict };
    if (c.blocking != null) {
      if (typeof c.blocking !== "boolean") throw new ToolError("invalid", `${at}.blocking: expected a boolean`);
      out.blocking = c.blocking;
    }
    if (c.evidence != null) out.evidence = text(c.evidence, `${at}.evidence`, 1, EVIDENCE_MAX);
    if (c.duplicateOf != null) {
      const dup = text(c.duplicateOf, `${at}.duplicateOf`, 1, 40).trim();
      if (dup === "") throw new ToolError("invalid", `${at}.duplicateOf: expected a non-empty id`);
      out.duplicateOf = dup;
    }
    if (c.outOfScope != null) {
      if (typeof c.outOfScope !== "boolean") throw new ToolError("invalid", `${at}.outOfScope: expected a boolean`);
      if (c.outOfScope) out.outOfScope = true;
    }
    if (c.repro != null) {
      const r = c.repro as Record<string, unknown>;
      if (typeof r !== "object" || Array.isArray(r)) throw new ToolError("invalid", `${at}.repro: expected a command and its output`);
      out.repro = { command: text(r.command, `${at}.repro.command`, 1, 2000), output: text(r.output, `${at}.repro.output`, 1, EVIDENCE_MAX) };
      if (r.test != null) out.repro.test = text(r.test, `${at}.repro.test`, 1, TEST_MAX);
    }
    return out;
  });
}

/** In the contract's field order, its absent fields left out. */
export const encode = (v: ReviewVerdict) =>
  JSON.stringify({
    ...(v.taskId !== undefined ? { taskId: v.taskId } : {}),
    ...(v.prHeadSha !== undefined ? { prHeadSha: v.prHeadSha } : {}),
    ...(v.company !== undefined ? { company: v.company } : {}),
    ...(v.model !== undefined ? { model: v.model } : {}),
    blocking: v.blocking,
    nonBlocking: v.nonBlocking,
    summary: v.summary,
    ...(v.findings !== undefined ? { findings: v.findings } : {}),
    ...(v.resolved !== undefined ? { resolved: v.resolved } : {}),
    ...(v.checks !== undefined ? { checks: v.checks } : {}),
  });
