// Builds the PR's one `PrCouncil` object (verdict, line, short, round, lanes, findings, size, ask) from merged round
// records and council state. Pure, so the hub and fleetd cloud render identical verdicts and wording.
import type {
  AiCompany,
  PrCouncil,
  PrCouncilAsk,
  PrCouncilChoice,
  PrCouncilFinding,
  PrCouncilLane,
  PrCouncilLimit,
  PrCouncilProof,
  PrCouncilSize,
  PrCouncilVerdict,
  TaskId,
} from "../../shared/contracts.ts";
import { shortName } from "../../shared/ai_models.ts";
import { redact } from "../../shared/redact.ts";
import { clip } from "../train/text.ts";
import { where } from "./finding_text.ts";
import {
  allowedGrowth,
  attributionOf,
  companyDisplay,
  findingFingerprint,
  MAX_ROUNDS,
  type Merged,
  priorMustFixRounds,
  sameFinding,
  sameMustFix,
} from "./panel_rules.ts";
import type { Repro, ReviewFinding } from "./verdict_input.ts";

/** The three choices offered when a review hits a limit (index 0 is primary/recommended). */
export const COUNCIL_CHOICES: readonly PrCouncilChoice[] = [
  { id: "split", label: "Split off the extra" },
  { id: "round", label: "One more round" },
  { id: "merge", label: "Merge as is", personOnly: true },
];

/** Stored summary of one merged finding from a settled review round. */
export type StoredFinding = {
  /** Stable cross-round id for must-fix findings (e.g. "M1", "M2"). */
  id?: string;
  bucket: "must" | "followup" | "note";
  claim: string;
  path?: string;
  line?: number;
  endLine?: number;
  by: string;
  why: string;
  repro?: Repro;
  proofKind?: "test" | "check";
};

/** Stored needs-you hold state on a Change's council record. */
export type NeedsYouState = {
  limit: "rounds" | "repeat" | "size";
  why: string;
  patchId: string;
  headSha: string;
  atMs: number;
  leadAsked?: boolean;
};

/** Stored record of a settled round (for cross-round history, fixed must-fixes, and repeat detection). */
export type StoredRound = {
  round: number;
  patchId: string;
  headSha: string;
  diffSize?: number;
  findings: StoredFinding[];
  atMs: number;
};

/** One follow-up task tracked on the Change. */
export type StoredFollowup = {
  fingerprint: string;
  title: string;
  taskId?: TaskId;
};

/** Inputs needed to build the PR's `PrCouncil` record. */
export type BuildCouncilInput = {
  round: number;
  extraRounds: number;
  lanes: readonly { company: AiCompany; model: string; verdict: "approved" | "blocked" | "reviewing" }[];
  /** Settled rounds, oldest first. */
  rounds: readonly StoredRound[];
  /** Current round's live merged findings (when not yet stored in `rounds`, or overriding the latest round). */
  currentFindings?: readonly StoredFinding[];
  /** Whether the current round has settled (all lanes reported and proofs answered). */
  settled: boolean;
  /** Whether a person chose "Merge as is" (turns open must-fixes into follow-ups and clears needs-you). */
  mergedAsIs?: boolean;
  size?: PrCouncilSize;
  needsYou?: NeedsYouState;
  followups: readonly StoredFollowup[];
  /** GitHub URL of the review comment carrying failing tests, when posted. */
  commentUrl?: string;
  /** Repo + headSha for linking test files when no comment URL exists. */
  repo?: string;
  headSha?: string;
};

/** Converts a live `Merged` finding from `mergeCouncil` into a `StoredFinding`. */
export function toStoredFinding(m: Merged): StoredFinding {
  const repro = m.proof?.repro ?? m.finding.repro;
  const proofKind = m.why === "repro" ? "test" : m.why === "upheld" ? "check" : undefined;
  return {
    ...(m.mustFixId !== undefined ? { id: m.mustFixId } : {}),
    bucket: m.bucket,
    claim: clip(redact(m.finding.claim.trim()), 1000),
    ...(m.finding.path !== undefined ? { path: m.finding.path } : {}),
    ...(m.finding.line !== undefined ? { line: m.finding.line } : {}),
    ...(m.finding.endLine !== undefined ? { endLine: m.finding.endLine } : {}),
    by: attributionOf(m),
    why: m.why,
    ...(repro !== undefined ? { repro: { command: redact(repro.command), output: redact(repro.output), ...(repro.test !== undefined ? { test: redact(repro.test) } : {}) } } : {}),
    ...(proofKind !== undefined ? { proofKind } : {}),
  };
}

/**
 * Assigns stable sequential ids (`M1`, `M2`, ...) to every `must` finding in `findings`, preserving ids already set
 * by `mergeCouncil` (or matching an unused prior round's id when a legacy caller didn't answer by id).
 */
export function assignMustFixIds(findings: readonly StoredFinding[], priorRounds: readonly StoredRound[]): StoredFinding[] {
  let maxN = 0;
  const scan = (id: string | undefined) => {
    const m = /^M([1-9]\d*)$/.exec(id ?? "");
    if (m?.[1]) maxN = Math.max(maxN, Number(m[1]));
  };
  for (const r of priorRounds) for (const f of r.findings) scan(f.id);
  for (const f of findings) scan(f.id);

  const used = new Set<string>();
  for (const f of findings) {
    if (f.bucket === "must" && f.id !== undefined) used.add(f.id);
  }
  const priorNewestFirst = [...priorRounds].reverse();

  return findings.map((f): StoredFinding => {
    if (f.bucket !== "must") return f;
    if (f.id !== undefined) return f;
    for (const r of priorNewestFirst) {
      const prev = r.findings.find(
        (p) => p.bucket === "must" && p.id !== undefined && !used.has(p.id) && sameFinding(p, f),
      );
      if (prev?.id !== undefined) {
        used.add(prev.id);
        return { ...f, id: prev.id };
      }
    }
    const id = `M${++maxN}`;
    used.add(id);
    return { ...f, id };
  });
}

/** Extracts a repo-relative test file path from a repro command, if one looks present. */
export function testPathFromCommand(command: string): string | undefined {
  const m = /\b([\w./-]+\.(?:test|spec)\.[a-z0-9]+|[\w./-]+_test\.[a-z0-9]+)\b/i.exec(command);
  return m?.[1];
}

/** Builds a `PrCouncilProof` for a proven finding, linking to the review comment or test file when available. */
function proofOf(f: StoredFinding, commentUrl?: string, repo?: string, headSha?: string): PrCouncilProof | undefined {
  if (f.proofKind === "test" || f.repro !== undefined) {
    const testPath = f.repro ? testPathFromCommand(f.repro.command) : undefined;
    const blobUrl = testPath && repo && headSha ? `https://github.com/${repo}/blob/${headSha}/${testPath}` : undefined;
    const url = commentUrl ?? blobUrl;
    return {
      kind: "test",
      ...(url !== undefined ? { url } : {}),
      ...(f.repro?.command !== undefined ? { command: clip(redact(f.repro.command), 500) } : {}),
      ...(f.repro?.test !== undefined ? { test: clip(redact(f.repro.test), 4000) } : {}),
    };
  }
  if (f.proofKind === "check") return { kind: "check" };
  return undefined;
}

/** Short title for a follow-up task derived from a finding's claim. */
export function followupTitle(claim: string): string {
  const clean = redact(claim)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.]+$/, "");
  const chars = [...clean];
  return chars.length > 80 ? `${chars.slice(0, 79).join("")}…` : clean;
}

/** Builds the `ask` block and top verdict/short lines when a review hits a limit. */
export function limitCopy(
  limit: "rounds" | "repeat" | "size",
  opts: { rounds: number; openMust: number; size?: PrCouncilSize; customWhy?: string },
): { line: string; short: string; ask: PrCouncilAsk } {
  const s = opts.size;
  const overSize = s !== undefined && s.now > s.budget;
  const sizeWhy =
    s !== undefined ? `It grew from ${s.first} to ${s.now} lines; fixes may add ${allowedGrowth(s.first)}.` : undefined;
  let line: string;
  let short: string;
  let why: string;
  if (limit === "repeat") {
    line = "Needs you: the same finding is back after two fixes.";
    short = "Needs you · same finding twice";
    why = opts.customWhy ?? (overSize && sizeWhy ? sizeWhy : "The same must-fix is back after two fixes.");
  } else if (limit === "size") {
    line = "Needs you: fix rounds grew the PR past its size budget.";
    short = "Needs you · over size budget";
    why = opts.customWhy ?? sizeWhy ?? "Fix rounds grew the PR past its size budget.";
  } else {
    line = `Needs you: review reached ${opts.rounds} rounds.`;
    short = `Needs you · ${opts.rounds} rounds`;
    why =
      opts.customWhy ??
      (opts.openMust > 0
        ? `${opts.openMust} must-fix ${opts.openMust === 1 ? "finding is" : "findings are"} still open after ${opts.rounds} rounds.`
        : `Review reached ${opts.rounds} rounds.`);
  }
  return {
    line,
    short,
    ask: {
      limit: limit as PrCouncilLimit,
      why,
      choices: COUNCIL_CHOICES.map((c) => ({ ...c })),
    },
  };
}

function toCouncilFinding(
  f: StoredFinding,
  extra: { state?: "open" | "fixed"; after?: string; taskId?: TaskId; bucket?: "must" | "followup" | "note" },
  commentUrl?: string,
  repo?: string,
  headSha?: string,
): PrCouncilFinding {
  const at = where(f);
  const proof = proofOf(f, commentUrl, repo, headSha);
  return {
    bucket: extra.bucket ?? f.bucket,
    claim: clip(redact(f.claim), 1000),
    ...(at !== undefined ? { at } : {}),
    ...(f.path !== undefined ? { path: f.path } : {}),
    ...(f.line !== undefined ? { line: f.line } : {}),
    ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
    by: f.by,
    ...(extra.state !== undefined ? { state: extra.state } : {}),
    ...(extra.after !== undefined ? { after: extra.after } : {}),
    ...(extra.taskId !== undefined ? { taskId: extra.taskId } : {}),
    ...(proof !== undefined ? { proof } : {}),
  };
}

/** Builds the PR's unified `PrCouncil` object for apps (`pr_list` and `pr_get`). */
export function buildCouncil(input: BuildCouncilInput): PrCouncil {
  const roundsLimit = MAX_ROUNDS + Math.max(input.extraRounds, 0);
  const round = Math.max(input.round, input.rounds.length, 1);

  const lanes: PrCouncilLane[] = input.lanes.map((l) => ({
    company: companyDisplay(l.company),
    model: shortName(l.model),
    verdict: l.verdict,
  }));

  // Determine current round's findings and earlier rounds' findings.
  const latestStored = input.rounds.at(-1);
  const current = input.currentFindings ?? latestStored?.findings ?? [];
  const earlierRounds = input.currentFindings !== undefined ? input.rounds : input.rounds.slice(0, -1);
  const earlierMustsByRound = earlierRounds.map((r) => r.findings.filter((f) => f.bucket === "must"));

  const followupMap = new Map<string, StoredFollowup>();
  for (const fu of input.followups) followupMap.set(fu.fingerprint, fu);

  const findings: PrCouncilFinding[] = [];
  const currentMusts = current.filter((f) => f.bucket === "must");

  // 1. Open must-fixes from the current round (or converted to follow-ups if a person chose Merge as is).
  for (const f of currentMusts) {
    if (input.mergedAsIs) {
      const fp = findingFingerprint(f);
      const fu = followupMap.get(fp);
      findings.push(
        toCouncilFinding(
          f,
          { bucket: "followup", after: fu?.title ?? followupTitle(f.claim), ...(fu?.taskId ? { taskId: fu.taskId } : {}) },
          input.commentUrl,
          input.repo,
          input.headSha,
        ),
      );
      continue;
    }
    const repeats = priorMustFixRounds(f, earlierMustsByRound);
    const after = repeats >= 2 ? `Back after ${repeats} fixes` : repeats === 1 ? "Back after 1 fix" : undefined;
    findings.push(toCouncilFinding(f, { state: "open", ...(after !== undefined ? { after } : {}) }, input.commentUrl, input.repo, input.headSha));
  }

  // 2. Previously open must-fixes that are fixed in the current round (kept on the PR, marked fixed).
  const fixedSeen: StoredFinding[] = [];
  for (const r of earlierRounds) {
    for (const prev of r.findings) {
      if (prev.bucket !== "must") continue;
      if (currentMusts.some((c) => sameMustFix(c, prev))) continue;
      if (fixedSeen.some((x) => sameMustFix(x, prev))) continue;
      fixedSeen.push(prev);
      findings.push(toCouncilFinding(prev, { state: "fixed", after: "Fixed" }, input.commentUrl, input.repo, input.headSha));
    }
  }

  // 3. Follow-ups across rounds (deduped by fingerprint; each shows its task title and taskId when filed).
  const fuSeen = new Set<string>();
  const allFollowups = [...earlierRounds.flatMap((r) => r.findings), ...current].filter((f) => f.bucket === "followup" && f.why !== "checking");
  for (const f of allFollowups) {
    const fp = findingFingerprint(f);
    if (fuSeen.has(fp)) continue;
    fuSeen.add(fp);
    const fu = followupMap.get(fp);
    findings.push(
      toCouncilFinding(
        f,
        { after: fu?.title ?? followupTitle(f.claim), ...(fu?.taskId ? { taskId: fu.taskId } : {}) },
        input.commentUrl,
        input.repo,
        input.headSha,
      ),
    );
  }

  // 4. Notes from the current/latest round only (never carried from earlier rounds).
  for (const f of current) {
    if (f.bucket !== "note") continue;
    findings.push(toCouncilFinding(f, {}, input.commentUrl, input.repo, input.headSha));
  }

  const openMust = findings.filter((f) => f.bucket === "must" && f.state === "open").length;
  const followupCount = findings.filter((f) => f.bucket === "followup").length;

  let verdict: PrCouncilVerdict;
  let line: string;
  let short: string;
  let ask: PrCouncilAsk | undefined;

  if (input.needsYou !== undefined && !input.mergedAsIs) {
    verdict = "needs-you";
    const copy = limitCopy(input.needsYou.limit, {
      rounds: roundsLimit,
      openMust,
      ...(input.size ? { size: input.size } : {}),
      customWhy: input.needsYou.why,
    });
    line = copy.line;
    short = copy.short;
    ask = copy.ask;
  } else if ((!input.settled || lanes.length === 0 || lanes.some((l) => l.verdict === "reviewing")) && !input.mergedAsIs) {
    verdict = "reviewing";
    line = `Reviewing round ${round} of ${roundsLimit}.`;
    short = "Reviewing";
  } else if (openMust > 0 && !input.mergedAsIs) {
    verdict = "fixing";
    line = `${openMust} must-fix ${openMust === 1 ? "finding" : "findings"} back with the writer.`;
    short = `${openMust} must-fix`;
  } else {
    verdict = "approved";
    if (lanes.length === 3) line = "Approved by all three.";
    else if (lanes.length > 3) line = `Approved by all ${lanes.length}.`;
    else if (lanes.length === 2) line = `Approved by ${lanes[0]!.model} and ${lanes[1]!.model}.`;
    else if (lanes.length === 1) line = `Approved by ${lanes[0]!.model}.`;
    else line = "Approved.";
    const baseShort = lanes.length > 1 ? `Approved by ${lanes.length}` : "Approved";
    short = followupCount > 0 ? `${baseShort} · ${followupCount} follow-up${followupCount === 1 ? "" : "s"}` : baseShort;
  }

  return {
    verdict,
    line,
    short,
    round,
    rounds: roundsLimit,
    lanes,
    findings,
    ...(input.size !== undefined ? { size: input.size } : {}),
    ...(ask !== undefined ? { ask } : {}),
  };
}
