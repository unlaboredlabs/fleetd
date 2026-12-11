// The review council's rules, without the database or GitHub (panel.ts and service.ts run them): which PRs get the
// council (`riskOf`), how findings dedupe and vote (`mergeCouncil`), CI-owned and unchanged-code enforcement, and the
// round, repeat and size limits. Pure, so the hub and fleetd cloud share one deterministic pass.
import type { AiCompany, ReviewLevel } from "../../shared/contracts.ts";
import { companyOf, shortName } from "../../shared/ai_models.ts";
import { matches, type MergeFile, PERSON_KINDS } from "../train/merge_rules.ts";
import { oneLine } from "./rules.ts";
import { checkModelFor, type CouncilMember } from "./second.ts";
import type { CheckVerdict, MustFixAnswer, Repro, ReviewFinding } from "./verdict_input.ts";

/** A review task's lane: a company council member, the single low-risk reviewer, or a proof lane (breaker / check). */
export type Lane = "reviewer" | "claude" | "google" | "openai" | "breaker" | "second" | "check";

export const COMPANY_LANES = ["claude", "google", "openai"] as const;
export type CompanyLane = (typeof COMPANY_LANES)[number];

/** Legacy extra-lane list kept for backward compatibility while panel.ts moves to per-company lanes. */
export const EXTRA_LANES = ["breaker", "second"] as const;
export type ExtraLane = (typeof EXTRA_LANES)[number];

/** Plain company display names (never internal harness names). */
export const COMPANY_NAMES: Record<AiCompany, string> = {
  claude: "Claude",
  google: "Google Antigravity",
  openai: "OpenAI",
};

export const companyDisplay = (company: AiCompany): string => COMPANY_NAMES[company] ?? company;

/** How a lane is named in internal notes/logs. */
export const LANE_WORDS: Record<Lane, string> = {
  reviewer: "the reviewer",
  claude: "Claude",
  google: "Google Antigravity",
  openai: "OpenAI",
  breaker: "the failing-test check",
  second: "the second model",
  check: "the model check",
};

/** Hard round limit before stopping and waking the bot's lead. */
export const MAX_ROUNDS = 3;

/** A blocker's proof answer when no model could check it (its proof couldn't start, or no picked model can run one):
 * the blocker stands as a must-fix, never refuted unchecked. */
export const UNCHECKED = "no model could check it, so it stands";

/** Legacy constant kept for imports; person paths now trigger the council at any size. */
export const RISKY_KIND_LINES = 50;
/** Any PR gets the council past this many changed lines. */
export const RISKY_LINES = 400;
/** How long a revert marks the files it touched as risky. */
export const REVERT_DAYS = 30;

/** What the train knows of a PR when deciding single reviewer vs council. */
export type RiskInput = {
  files: MergeFile[];
  /** Lines added plus lines deleted; undefined when GitHub didn't say. */
  changedLines?: number;
  /** The author's `Unsure:` line, when it names a doubt. */
  unsure?: string;
  /** Files reverted on its base in the last REVERT_DAYS days. */
  revertedFiles: string[];
  /** Custom instructions (global + bot) to check for council steering lines. */
  instructions?: string[];
  /** Deprecated: profiles are gone (#2578); accepted and ignored so older callers compile cleanly. */
  writerProfile?: string;
  defaultProfile?: string;
};

const DATA_DELETION_PATH = /(?:^|\/)(?:.*(?:delete|deletion|purge|erase|wipe|destroy|retention|gdpr|forget|drop[-_]data).*)/i;
const DATA_DELETION_PATCH = /^\+.*\b(?:DROP\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/im;

function touchesDataDeletion(file: MergeFile): boolean {
  if (DATA_DELETION_PATH.test(file.path)) return true;
  if (file.previousPath !== undefined && DATA_DELETION_PATH.test(file.previousPath)) return true;
  if (file.patch !== undefined && DATA_DELETION_PATCH.test(file.patch)) return true;
  return false;
}

const STEER_NO_COUNCIL = /\b(?:no|skip|never|don't|do\s+not)\s+(?:use\s+|run\s+|call\s+)?(?:the\s+)?council\b[^.\n]*?\b(?:on|for|when\s+touching|touching|touches)\s+([a-z0-9_./*-]+)/i;
const STEER_USE_COUNCIL = /\b(?:every\s+model|all\s+models|the\s+council|council)\b[^.\n]*?\b(?:reviews?|checks?|on|for)\b[^.\n]*?\b(?:touches?|touching|in|on|for)\s+([a-z0-9_./*-]+)/i;
const STEER_USE_COUNCIL_ALT = /\b(?:use|run|call)\s+(?:the\s+)?council\s+(?:on|for)\s+([a-z0-9_./*-]+)/i;
/** The council on every PR, whatever it touches: "Every model reviews every pull request." (the line Settings offers). */
const STEER_EVERY_PR =
  /\b(?:(?:every\s+model|all\s+models|the\s+council|council)\s+reviews?|(?:use|run|call)\s+(?:the\s+)?council\s+(?:on|for))\s+(?:every|all|each|any)\s+(?:pull\s+requests?|prs?|changes?)\b/i;

function topicMatchesFile(topic: string, file: MergeFile): boolean {
  const t = topic.trim().toLowerCase().replace(/[.,;:!?]+$/, "");
  if (t === "") return false;
  if (t === "docs" || t === "documentation") return matches("docs", file);
  if (t === "tests" || t === "test") return matches("tests", file);
  if (t.endsWith("/")) return matches(`${t}**`, file);
  if (t.includes("*") || t.includes("/")) return matches(t, file);
  const paths = [file.path.toLowerCase(), ...(file.previousPath !== undefined ? [file.previousPath.toLowerCase()] : [])];
  const re = new RegExp(`(?:^|[/._-])${t.replace(/[.+^$()|\\[\]{}?]/g, "\\$&")}(?:$|[/._-])`, "i");
  return paths.some((p) => re.test(p) || p.includes(t));
}

/** Evaluates council steering lines in custom instructions ("every model reviews anything that touches tax", "no council on docs"). */
export function instructionCouncil(instructions: readonly string[] | undefined, files: readonly MergeFile[]): { force?: string; skip?: boolean } {
  if (!instructions || instructions.length === 0 || files.length === 0) return {};
  const lines = instructions.flatMap((text) => text.split(/\r?\n/));
  let skip = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    const noMatch = STEER_NO_COUNCIL.exec(line);
    if (noMatch?.[1]) {
      const topic = noMatch[1].replace(/[.,;:!?]+$/, "");
      if (files.every((f) => topicMatchesFile(topic, f))) skip = true;
      continue;
    }
    if (STEER_EVERY_PR.test(line)) return { force: "the bot's instructions ask for the council on every PR" };
    const yesMatch = STEER_USE_COUNCIL.exec(line) ?? STEER_USE_COUNCIL_ALT.exec(line);
    if (yesMatch?.[1]) {
      const topic = yesMatch[1].replace(/[.,;:!?]+$/, "");
      if (files.some((f) => topicMatchesFile(topic, f))) {
        return { force: `the bot's instructions ask for the council on ${topic}` };
      }
    }
  }
  return skip ? { skip: true } : {};
}

/** Why fleetd calls the council on this PR, in a few words; undefined when one reviewer suffices. */
export function riskOf(input: RiskInput): string | undefined {
  const steer = instructionCouncil(input.instructions, input.files);
  if (steer.force !== undefined) return steer.force;
  if (steer.skip) return undefined;

  const kind = PERSON_KINDS.find((k) => input.files.some((f) => matches(k, f)));
  if (kind !== undefined) return `it touches ${kind}`;
  const del = input.files.find(touchesDataDeletion);
  if (del !== undefined) return `it touches data deletion (${del.path})`;

  const lines = input.changedLines ?? 0;
  if (lines > RISKY_LINES) return `it changes ${lines} lines`;
  if (input.unsure !== undefined) return "its author named a doubt";

  const reverted = new Set(input.revertedFiles);
  const hit = input.files.find((f) => reverted.has(f.path) || (f.previousPath !== undefined && reverted.has(f.previousPath)));
  if (hit) return `${hit.path} was part of a revert in the last ${REVERT_DAYS} days`;
  return undefined;
}

/** Council by risk only (Review level is removed; kept as a thin wrapper while panel.ts transitions). */
/** Legacy helper for panel.ts (real HubHost always passes "auto" now, so council runs by risk only). */
export function panelWhy(level: ReviewLevel, risk: () => string | undefined): string | undefined {
  if (level === "thorough") return "the bot's review is Thorough";
  return risk();
}

/** One lane's verdict on the patch, tagged with company and model. */
export type LaneVerdict = {
  taskId: string;
  lane: Lane;
  company?: AiCompany;
  model?: string;
  findings: ReviewFinding[];
  /** Round 2+ fixed/open answers for earlier must-fix ids. */
  resolved?: MustFixAnswer[];
};

/** How a single-company blocker was checked (breaker failing test or cross-company model check). */
export type ProofAnswer = {
  taskId: string;
  /** 1-based index in `taskId`'s findings list. */
  n: number;
  kind?: "breaker" | "check";
  company?: AiCompany;
  model?: string;
  outcome?: "upheld" | "refuted";
  /** False when the checker upheld the finding as real but non-blocking (default true when upheld). */
  blocking?: boolean;
  /** True when the checker confirmed the finding is real but outside the brief's goal (follow-up, never blocks). */
  outOfScope?: boolean;
  /** Canonical target finding id (`<taskId>#<n>`) when the checker identified this finding as the same bug as another. */
  duplicateOf?: string;
  why?: string;
  /** Failing test reproduction when a breaker proved the finding. */
  repro?: Repro;
};

/** Alias kept for backward compatibility. */
export type CheckAnswer = ProofAnswer;

/** What happens to a finding after the deterministic merge pass. */
export type Bucket = "must" | "followup" | "note";

/** One reviewer member that raised a finding. */
export type FoundBy = {
  lane: Lane;
  company: AiCompany;
  model?: string;
  taskId: string;
};

/** Proof required before a single-company blocker can become a Must fix. */
export type ProofNeed = {
  /** "breaker" when only one company is connected; "check" (on another company) or "breaker" when 2+ are connected. */
  kind: "breaker" | "check";
  /** Company that raised the finding; a cross-company check must not use this company. */
  excludeCompany: AiCompany;
};

/** Why a merged finding landed in its bucket. */
export type Why =
  | "two" // 2+ distinct companies agreed -> must
  | "repro" // proven by a failing test reproduction -> must
  | "upheld" // confirmed by another company's model check -> must
  | "still_open" // earlier must-fix kept open by id (or on unchanged lines without a fixed answer) -> must
  | "checking" // single-company blocker waiting for proof (holds verdict until settled)
  | "unproven" // single-company blocker not proven (breaker couldn't reproduce or check refuted) -> followup
  | "out_of_scope" // real bug outside the brief's goal -> followup
  | "unchanged" // new blocker in round 2+ on code unchanged since round 1 -> note (never blocks)
  | "ci_owned" // types, lint, tests or build failure checked by CI -> note (never blocks)
  | "non_blocking" // non-blocking style/consider/nit -> note
  // Legacy tags kept for union compatibility:
  | "reviewer"
  | "refuted"
  | "advisory";

/** One finding after the deterministic merge pass. */
export type Merged = {
  /** `<taskId>#<n>`, n 1-based in the first lane's findings list. */
  id: string;
  /** Stable cross-round must-fix id (e.g. "M1"), carried by id rather than wording. */
  mustFixId?: string;
  taskId: string;
  n: number;
  lane: Lane;
  finding: ReviewFinding;
  /** Every distinct member claim merged into this finding (a merge never drops a member's wording). */
  claims?: string[];
  /** Every lane that found it, first first. */
  foundBy: Lane[];
  /** Every member (lane, company, model, taskId) that found it. */
  members: FoundBy[];
  /** Distinct companies that found it (breaker alone does not add a company vote). */
  companies: AiCompany[];
  /** Deterministic bucket: must (blocks PR), followup (task for lead), note (folded on PR). */
  bucket: Bucket;
  /** True iff bucket === "must" (blocks the PR). */
  counts: boolean;
  why: Why;
  /** Present when why === "checking": tells the runner what proof to run next. */
  needsProof?: ProofNeed;
  /** Proof answer that settled this finding, if any. */
  proof?: ProofAnswer;
  /** Refuting check's reason, when refuted. */
  refutedWhy?: string;
  /** Other finding ids (`<taskId>#<n>`) merged into this finding as duplicates by the checker. */
  duplicateIds?: string[];
};

/** An open must-fix carried from an earlier round, identified by its stable id (e.g. "M1"). */
export type EarlierMustFix = Pick<ReviewFinding, "path" | "line" | "endLine" | "claim" | "repro"> & {
  id?: string;
  by?: string;
};

/** Options for the deterministic council merge pass (`mergeCouncil`). */
export type MergeCouncilOptions = {
  /** 1-based review round for this PR. Default 1. */
  round?: number;
  /** Distinct AI companies connected on the workspace (>= 1). Default: inferred from verdicts (at least 1). */
  connectedCompanies?: number;
  /**
   * Line ranges changed since round 1, keyed by repo-relative file path (`[startLine, endLine]` 1-based inclusive).
   * In round 2+, any new blocking finding outside these ranges (and not an earlier open must-fix) cannot block.
   */
  changedSinceRound1?: ReadonlyMap<string, readonly (readonly [number, number])[]>;
  /** Earlier round's open must-fix findings (carried by stable id across rounds). */
  earlierMustFixes?: readonly EarlierMustFix[];
};

/** Per-lane status reported by the council (`panel.ts` `stateCouncil`). */
export type CouncilLaneStatus = {
  lane: Lane;
  company: AiCompany;
  /** Model id (e.g. "claude-opus-5-5", "gemini-4-neon", "gpt-6.2-sol"). */
  model: string;
  taskId?: string;
  verdict: "approved" | "blocked" | "reviewing";
};

/** Options `service.ts` passes to `panel.startCouncil` for both low-risk and risky reviews. */
export type CouncilStartOpts = {
  body?: string | null;
  reviewedSha?: string;
  round: number;
  goal?: string;
  earlierMustFixes: readonly Merged[];
  repros: readonly Merged[];
  changedSinceRound1?: ReadonlyMap<string, readonly (readonly [number, number])[]>;
  blockedCompanies?: readonly AiCompany[];
  fresh?: boolean;
};

/** Where a patch's council stands (`panel.stateCouncil`). */
export type CouncilState = {
  mode: "council" | "single";
  settled: boolean;
  complete: boolean;
  missing: { lane: Lane; why: string }[];
  lanes: CouncilLaneStatus[];
  merged: Merged[];
  blocks: boolean;
  why?: string;
  note?: string;
};

/** Lines either side two findings may differ by and still be the same place. */
const SLACK = 3;

/** Whether two findings name the same place: one file, line spans within ±3 lines. */
export function samePlace(
  a: Pick<ReviewFinding, "path" | "line" | "endLine">,
  b: Pick<ReviewFinding, "path" | "line" | "endLine">,
): boolean {
  if (a.path === undefined || b.path === undefined || a.line === undefined || b.line === undefined) return false;
  if (a.path !== b.path) return false;
  const [a0, a1] = [a.line, a.endLine ?? a.line];
  const [b0, b1] = [b.line, b.endLine ?? b.line];
  return a0 <= b1 + SLACK && b0 <= a1 + SLACK;
}

const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being", "of", "to", "in", "on", "at", "for", "with",
  "by", "from", "that", "this", "these", "those", "it", "its", "when", "if", "then", "than", "can", "may", "might",
  "will", "would", "could", "should", "does", "do", "did", "not", "no", "or", "and", "as", "into", "after", "before",
  "here", "there", "also", "only", "still", "line", "file", "code", "function", "method", "bug", "issue", "error",
  "fails", "fail", "breaks", "break", "causes", "cause", "makes", "make", "produces", "produce", "leaves", "leave",
  "gets", "get", "has", "have", "had", "but", "about", "while", "where", "which", "who", "what", "why", "how",
]);

function stem(word: string): string {
  if (word.length >= 6 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length >= 5 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length >= 5 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length >= 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** Normalized claim text for exact comparisons (strips inline `:line` numbers so `a.ts:10` and `a.ts:12` match). */
export function normalizeClaim(claim: string): string {
  return claim
    .toLowerCase()
    .replace(/:\d+(?:-\d+)?\b/g, "")
    .replace(/[`'"’“”.,;:!?()[\]{}<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function claimTokens(claim: string): Set<string> {
  const words = normalizeClaim(claim).split(" ").filter(Boolean);
  const out = new Set<string>();
  for (const w of words) {
    if (STOP_WORDS.has(w)) continue;
    if (w.length >= 3 || /^\d+$/.test(w)) out.add(stem(w));
  }
  return out;
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function extractSet(text: string, re: RegExp, lower = false): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(re)) {
    const raw = m[1] ?? m[0];
    if (raw) out.add(lower ? raw.toLowerCase() : raw);
  }
  return out;
}

/**
 * Returns true if both claims name specific technical tokens of the same kind (HTTP verb, route path,
 * camelCase/snake_case/backticked code identifier, or standalone number) and disagree on them.
 * Prevents merging parallel bugs like "DELETE /bots" vs "POST /bots" or "tenantId" vs "userId" at any length.
 */
function specificTokensConflict(a: string, b: string): boolean {
  const cleanA = a.replace(/:\d+(?:-\d+)?\b/g, "");
  const cleanB = b.replace(/:\d+(?:-\d+)?\b/g, "");
  const pairs: [Set<string>, Set<string>][] = [
    [extractSet(cleanA, /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g), extractSet(cleanB, /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)],
    [extractSet(cleanA, /(?:^|[\s`'"(])(\/[A-Za-z0-9_.:/-]+)/g, true), extractSet(cleanB, /(?:^|[\s`'"(])(\/[A-Za-z0-9_.:/-]+)/g, true)],
    [
      extractSet(cleanA, /`([A-Za-z_][A-Za-z0-9_.-]*)`|\b([a-z]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g),
      extractSet(cleanB, /`([A-Za-z_][A-Za-z0-9_.-]*)`|\b([a-z]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g),
    ],
    [extractSet(cleanA, /\b(\d+)\b/g), extractSet(cleanB, /\b(\d+)\b/g)],
  ];
  for (const [sa, sb] of pairs) {
    if (sa.size > 0 && sb.size > 0 && !setsEqual(sa, sb)) return true;
  }
  return false;
}

function sameSingleClaim(a: string, b: string): boolean {
  const na = normalizeClaim(a);
  const nb = normalizeClaim(b);
  if (na === "" || nb === "") return false;
  if (na === nb) return true;
  if (specificTokensConflict(a, b)) return false;
  const ta = claimTokens(a);
  const tb = claimTokens(b);
  if (ta.size === 0 || tb.size === 0) return na === nb;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const onlyA = ta.size - inter;
  const onlyB = tb.size - inter;
  if (onlyA === 0 && onlyB === 0) return inter > 0;
  const minLen = Math.min(ta.size, tb.size);
  const union = ta.size + tb.size - inter;
  const jaccard = inter / union;
  // Short claims (<= 6 content tokens): refuse to merge whenever BOTH sides have differing content tokens,
  // and require near-identical containment (Jaccard >= 0.75, >= 4 shared tokens).
  if (minLen <= 6) {
    if (onlyA > 0 && onlyB > 0) return false;
    return inter >= 4 && jaccard >= 0.75;
  }
  // Longer claims: refuse 1-for-1 parallel substitutions (e.g. discount vs tax) and require Jaccard >= 0.75.
  if (ta.size === tb.size && onlyA === 1 && onlyB === 1) return false;
  return inter >= 4 && jaccard >= 0.75;
}

/**
 * Whether two findings make the same claim (fail-safe: when in doubt, do not merge).
 * Merges only when normalized text is identical, stemmed token sets are identical, or claims are near-identical
 * (Jaccard >= 0.75 with >= 4 shared tokens, no conflicting HTTP verbs/paths/identifiers/numbers, and for short
 * claims <= 6 tokens no differing content tokens on both sides). Handles merged multi-member claims joined with " / ".
 */
export function sameClaim(a: Pick<ReviewFinding, "claim">, b: Pick<ReviewFinding, "claim">): boolean {
  const pa = a.claim.split(" / ");
  const pb = b.claim.split(" / ");
  for (const xa of pa) {
    for (const xb of pb) {
      if (sameSingleClaim(xa, xb)) return true;
    }
  }
  return false;
}

/** Whether two findings refer to the same defect (within ±3 lines and same claim, or identical claim when pathless). */
export function sameFinding(
  a: Pick<ReviewFinding, "path" | "line" | "endLine" | "claim">,
  b: Pick<ReviewFinding, "path" | "line" | "endLine" | "claim">,
): boolean {
  if (a.path !== undefined && b.path !== undefined) {
    if (a.line !== undefined && b.line !== undefined) return samePlace(a, b) && sameClaim(a, b);
    return a.path === b.path && sameClaim(a, b);
  }
  return a.path === undefined && b.path === undefined && sameClaim(a, b);
}

/** Whether two must-fix records represent the same defect: matches by stable id when both have one, else `sameFinding`. */
export function sameMustFix(
  a: Pick<ReviewFinding, "path" | "line" | "endLine" | "claim"> & { id?: string; mustFixId?: string },
  b: Pick<ReviewFinding, "path" | "line" | "endLine" | "claim"> & { id?: string; mustFixId?: string },
): boolean {
  const idA = a.mustFixId ?? a.id;
  const idB = b.mustFixId ?? b.id;
  if (idA !== undefined && idB !== undefined) return idA === idB;
  return sameFinding(a, b);
}

/** Stable fingerprint for deduplicating follow-ups across rounds. */
export function findingFingerprint(f: Pick<ReviewFinding, "path" | "line" | "claim">): string {
  const tokens = [...claimTokens(f.claim)].sort().slice(0, 8).join("-");
  const place = f.path ? `${f.path}:${f.line !== undefined ? Math.floor(f.line / 4) : ""}` : "nopath";
  return `${place}#${tokens || normalizeClaim(f.claim).slice(0, 40)}`;
}

// CI-owned failures (fail-safe): matches ONLY explicit CI tools, commands failing, error codes, or CI job names.
// No generic English phrases at all — a wrong "not CI" only costs a proof step, whereas a wrong "CI" drops a real bug.
const CI_TOOL =
  /\b(?:tsc(?:-rs)?|eslint|oxlint|biome|clippy|ruff|flake8|pylint|rubocop|golangci-lint|prettier|rustfmt|gofmt|mypy|pyright)\b/i;
const CI_CODE = /\bTS\d{4}\b|\berror\[E\d{4}\]/i;
const CI_CMD_NAME =
  "(?:scripts\\/check\\.sh|cargo\\s+(?:check|clippy|build|test)|(?:bun|pnpm|npm|yarn)\\s+(?:run\\s+)?(?:check|build|typecheck|lint|fmt|format|test)|vite\\s+build|webpack\\s+build|pytest|vitest|jest)";
const CI_CMD_FAIL = "(?:fails?|failed|failing|errors?|breaks?|broken|red)";
const CI_COMMAND = new RegExp(`\\b${CI_CMD_NAME}\\b[^.\\n]{0,40}\\b${CI_CMD_FAIL}\\b|\\b${CI_CMD_FAIL}\\b[^.\\n]{0,40}\\b${CI_CMD_NAME}\\b`, "i");
const CI_JOB =
  /\b(?:ci\s+(?:check|job|build|lint|typecheck|tests?|pipeline|workflow)|(?:fails?|failed|failing|red)\s+(?:in|on)\s+ci)\b/i;

/** Whether a finding explicitly names a CI tool, failing CI command, error code, or CI job (models never block on what CI checks). */
export function isCiOwned(finding: Pick<ReviewFinding, "claim">): boolean {
  const claim = finding.claim;
  return CI_TOOL.test(claim) || CI_CODE.test(claim) || CI_COMMAND.test(claim) || CI_JOB.test(claim);
}

const OUT_OF_SCOPE_RE =
  /\b(?:outside (?:the )?(?:brief|goal|scope)|out of scope|beyond (?:the )?(?:brief|goal|scope)|unrelated to (?:the )?(?:brief|goal|pr|task))\b/i;

/** Whether a finding is outside the brief's goal (becomes a Follow-up, never a Must fix). */
export function isOutOfScope(finding: Pick<ReviewFinding, "outOfScope" | "claim" | "evidence">): boolean {
  if (finding.outOfScope === true) return true;
  if (OUT_OF_SCOPE_RE.test(finding.claim)) return true;
  if (finding.evidence !== undefined && OUT_OF_SCOPE_RE.test(finding.evidence)) return true;
  return false;
}

/**
 * Parses a unified diff (`git diff <round1Head>..<currentHead>`) into repo-relative file paths mapped to sorted,
 * coalesced `[startLine, endLine]` (1-based inclusive) ranges of lines added, modified, or deleted in the new tree.
 */
export function parseDiffRanges(diff: string): Map<string, [number, number][]> {
  const raw = new Map<string, number[]>();
  let file: string | undefined;
  let oldFile: string | undefined;
  let deletedFile = false;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  const mark = (line: number) => {
    if (file === undefined || line < 1) return;
    let list = raw.get(file);
    if (!list) {
      list = [];
      raw.set(file, list);
    }
    list.push(line);
  };
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      file = undefined;
      oldFile = undefined;
      deletedFile = false;
      inHunk = false;
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (m?.[1]) oldFile = m[1];
      if (m?.[2]) file = m[2];
      continue;
    }
    if (line.startsWith("--- ")) {
      const src = line.slice(4).trim();
      oldFile = src === "/dev/null" ? undefined : src.startsWith("a/") ? src.slice(2) : src;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      deletedFile = target === "/dev/null";
      file = deletedFile ? oldFile : target.startsWith("b/") ? target.slice(2) : target;
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m?.[1] && m?.[2]) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
        inHunk = true;
      }
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      mark(newLine);
      newLine++;
    } else if (line.startsWith("-")) {
      // Deletion marks the spot as changed (entire file when deleted, else new position).
      if (deletedFile) {
        if (file !== undefined) raw.set(file, [1, Number.MAX_SAFE_INTEGER]);
      } else {
        mark(Math.max(newLine, 1));
      }
      oldLine++;
    } else if (line.startsWith(" ")) {
      oldLine++;
      newLine++;
    }
  }
  const out = new Map<string, [number, number][]>();
  for (const [path, nums] of raw) {
    if (nums.length === 0) continue;
    if (nums.includes(Number.MAX_SAFE_INTEGER)) {
      out.set(path, [[1, Number.MAX_SAFE_INTEGER]]);
      continue;
    }
    nums.sort((a, b) => a - b);
    const ranges: [number, number][] = [];
    for (const n of nums) {
      const last = ranges.at(-1);
      if (last && n <= last[1] + 1) last[1] = Math.max(last[1], n);
      else ranges.push([n, n]);
    }
    out.set(path, ranges);
  }
  return out;
}

type ParsedFileDiff = {
  raw: string;
  added: Map<number, string>;
  deleted: Set<number>;
  deletedFile: boolean;
};

function parseDiffFiles(diff: string): Map<string, ParsedFileDiff> {
  const files = new Map<string, ParsedFileDiff>();
  let path: string | undefined;
  let oldPath: string | undefined;
  let deletedFile = false;
  let newLine = 0;
  let inHunk = false;
  let rawLines: string[] = [];
  let added = new Map<number, string>();
  let deleted = new Set<number>();

  const flush = () => {
    if (path !== undefined) {
      files.set(path, { raw: rawLines.join("\n"), added, deleted, deletedFile });
    }
  };

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flush();
      path = undefined;
      oldPath = undefined;
      deletedFile = false;
      inHunk = false;
      rawLines = [];
      added = new Map();
      deleted = new Set();
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (m?.[1]) oldPath = m[1];
      if (m?.[2]) path = m[2];
      continue;
    }
    if (line.startsWith("index ") || line.startsWith("old mode ") || line.startsWith("new mode ")) continue;
    if (line.startsWith("--- ")) {
      const src = line.slice(4).trim();
      oldPath = src === "/dev/null" ? undefined : src.startsWith("a/") ? src.slice(2) : src;
      rawLines.push(line);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      deletedFile = target === "/dev/null";
      path = deletedFile ? oldPath : target.startsWith("b/") ? target.slice(2) : target;
      inHunk = false;
      rawLines.push(line);
      continue;
    }
    if (line.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m?.[1]) {
        newLine = Number(m[1]);
        inHunk = true;
      }
      rawLines.push(line);
      continue;
    }
    if (!inHunk) continue;
    rawLines.push(line);
    if (line.startsWith("+")) {
      added.set(newLine, line.slice(1));
      newLine++;
    } else if (line.startsWith("-")) {
      deleted.add(Math.max(newLine, 1));
    } else if (line.startsWith(" ")) {
      newLine++;
    }
  }
  flush();
  return files;
}

/**
 * Computes changed line ranges between two PR-vs-base diffs (`beforeDiff` at round 1, `afterDiff` at round 2+).
 * Works across regular commits, amends, force-pushes, rebases onto a moved base, and reverted/deleted files.
 */
export function changedLinesBetweenDiffs(beforeDiff: string, afterDiff: string): Map<string, [number, number][]> {
  const before = parseDiffFiles(beforeDiff);
  const after = parseDiffFiles(afterDiff);
  const paths = new Set([...before.keys(), ...after.keys()]);
  const out = new Map<string, [number, number][]>();

  const toRanges = (nums: number[]): [number, number][] => {
    if (nums.length === 0) return [];
    nums.sort((a, b) => a - b);
    const ranges: [number, number][] = [];
    for (const n of nums) {
      const last = ranges.at(-1);
      if (last && n <= last[1] + 1) last[1] = Math.max(last[1], n);
      else ranges.push([n, n]);
    }
    return ranges;
  };

  for (const path of paths) {
    const b = before.get(path);
    const a = after.get(path);
    if (b !== undefined && a === undefined) {
      // File's changes were reverted back to base (or deleted).
      out.set(path, [[1, Number.MAX_SAFE_INTEGER]]);
      continue;
    }
    if (b === undefined && a !== undefined) {
      if (a.deletedFile) {
        out.set(path, [[1, Number.MAX_SAFE_INTEGER]]);
      } else {
        const ranges = toRanges([...a.added.keys(), ...a.deleted]);
        if (ranges.length > 0) out.set(path, ranges);
      }
      continue;
    }
    if (!b || !a || b.raw === a.raw) continue;
    if (a.deletedFile !== b.deletedFile) {
      out.set(path, [[1, Number.MAX_SAFE_INTEGER]]);
      continue;
    }
    const changed: number[] = [];
    for (const [line, text] of a.added) if (b.added.get(line) !== text) changed.push(line);
    for (const [line, text] of b.added) if (a.added.get(line) !== text) changed.push(line);
    for (const line of a.deleted) if (!b.deleted.has(line)) changed.push(line);
    for (const line of b.deleted) if (!a.deleted.has(line)) changed.push(line);
    const ranges = toRanges(changed);
    if (ranges.length > 0) out.set(path, ranges);
  }
  return out;
}

/** Whether `finding`'s location overlaps any changed line range (within ±3 lines). */
export function onChangedLines(
  finding: Pick<ReviewFinding, "path" | "line" | "endLine">,
  changed: ReadonlyMap<string, readonly (readonly [number, number])[]>,
): boolean {
  if (finding.path === undefined) return true;
  const ranges = changed.get(finding.path);
  if (!ranges || ranges.length === 0) return false;
  if (finding.line === undefined) return true;
  const lo = finding.line - SLACK;
  const hi = (finding.endLine ?? finding.line) + SLACK;
  return ranges.some(([s, e]) => s <= hi && lo <= e);
}

/** Infers the AI company for a lane verdict. */
export function verdictCompany(v: Pick<LaneVerdict, "lane" | "company" | "model">): AiCompany {
  if (v.company === "claude" || v.company === "google" || v.company === "openai") return v.company;
  if (v.lane === "claude" || v.lane === "google" || v.lane === "openai") return v.lane;
  if (v.model !== undefined) return companyOf(v.model);
  return "claude";
}

const LANE_ORDER: Record<Lane, number> = {
  reviewer: 0,
  claude: 1,
  google: 2,
  openai: 3,
  second: 4,
  breaker: 5,
  check: 6,
};

type EarlierAnswer = {
  verdict: LaneVerdict;
  company: AiCompany;
  member: FoundBy;
  answer: MustFixAnswer;
};

type EarlierState = {
  em: EarlierMustFix;
  openAnswers: EarlierAnswer[];
  fixedAnswers: EarlierAnswer[];
  explicitOpen: boolean;
  explicitFixed: boolean;
  status: "open" | "fixed";
};

type Candidate = {
  id: string;
  taskId: string;
  n: number;
  lane: Lane;
  finding: ReviewFinding;
  claims: string[];
  foundBy: Lane[];
  members: FoundBy[];
  companies: AiCompany[];
  refs: { taskId: string; n: number }[];
  duplicateIds: string[];
  earlier?: EarlierState;
};

function addDistinctClaim(claims: string[], raw: string): void {
  const trimmed = raw.trim();
  if (trimmed === "") return;
  const norm = normalizeClaim(trimmed);
  if (!claims.some((c) => normalizeClaim(c) === norm)) claims.push(trimmed);
}

/**
 * The deterministic merge pass (`reviews-redesign` sections 3 & 6):
 * 1. Dedupe findings within ±3 lines and making the same claim, listing every model/company that found it.
 * 2. Enforce in code: earlier must-fixes are resolved by stable id (any "open" answer keeps them must-fix whatever
 *    the wording; Fixed only when reviewers explicitly answer "fixed" by id — omitting an earlier must-fix or only
 *    mentioning it in prose keeps it open);
 *    CI-owned findings (types, lint, tests, build) never block; round 2+ new blockers on code unchanged since round 1
 *    never block.
 * 3. Vote into three buckets:
 *    - Outside the brief's goal -> Follow-up
 *    - 2+ distinct companies -> Must fix
 *    - 1 company -> proven (breaker failing test, or a check by another company's model; with 1 company connected,
 *      the breaker) -> Must fix; waiting for proof -> checking; unproven/refuted -> Follow-up
 *    - Everything else -> Note.
 */
export function mergeCouncil(
  verdicts: readonly LaneVerdict[],
  proofs: readonly ProofAnswer[],
  opts: MergeCouncilOptions = {},
): Merged[] {
  const round = opts.round ?? 1;
  const sorted = [...verdicts]
    .filter((v) => v.lane !== "check")
    .sort((a, b) => (LANE_ORDER[a.lane] ?? 9) - (LANE_ORDER[b.lane] ?? 9));

  if (sorted.length === 0) return [];

  const seenCompanies = new Set<AiCompany>();
  for (const v of sorted) {
    if (v.lane !== "breaker") seenCompanies.add(verdictCompany(v));
  }
  const connectedCompanies = Math.max(opts.connectedCompanies ?? seenCompanies.size, 1);

  // Collect explicit fixed/open answers keyed by stable must-fix id (rounds 2+, or lead-resolved round 1).
  const normalizeMustFixId = (id: string) => id.trim().toUpperCase();
  const answersById = new Map<string, EarlierAnswer[]>();
  for (const v of sorted) {
    if (!v.resolved || v.resolved.length === 0) continue;
    const company = verdictCompany(v);
    const member: FoundBy = { lane: v.lane, company, ...(v.model !== undefined ? { model: v.model } : {}), taskId: v.taskId };
    for (const answer of v.resolved) {
      const id = normalizeMustFixId(answer.id);
      let list = answersById.get(id);
      if (!list) {
        list = [];
        answersById.set(id, list);
      }
      list.push({ verdict: v, company, member, answer });
    }
  }

  const earlierStates: EarlierState[] = (opts.earlierMustFixes ?? []).map((em) => {
    const answers = em.id !== undefined ? (answersById.get(normalizeMustFixId(em.id)) ?? []) : [];
    const openAnswers = answers.filter((a) => a.answer.status === "open");
    const fixedAnswers = answers.filter((a) => a.answer.status === "fixed");
    const explicitOpen = openAnswers.length > 0;
    const explicitFixed = fixedAnswers.length > 0 && !explicitOpen;
    const status: "open" | "fixed" = explicitFixed ? "fixed" : "open";
    return { em, openAnswers, fixedAnswers, explicitOpen, explicitFixed, status };
  });

  const matchEarlierForFinding = (v: LaneVerdict, finding: ReviewFinding): EarlierState | undefined => {
    if (finding.severity !== "blocking" || earlierStates.length === 0) return undefined;
    const near = (em: EarlierMustFix): boolean => {
      if (em.path !== undefined && em.line !== undefined && finding.path !== undefined && finding.line !== undefined) {
        return samePlace(em, finding);
      }
      if (em.path !== undefined && finding.path !== undefined) return em.path === finding.path;
      return sameFinding(em, finding);
    };
    // 1. This reviewer explicitly answered `open` for an earlier must-fix at the same place -> match regardless of wording.
    const ownOpen = earlierStates.find(
      (es) => es.explicitOpen && es.openAnswers.some((a) => a.verdict.taskId === v.taskId) && near(es.em),
    );
    if (ownOpen) return ownOpen;
    // 2. Another reviewer in this round explicitly answered `open` for an earlier must-fix at the same place.
    const anyOpen = earlierStates.find((es) => es.explicitOpen && near(es.em));
    if (anyOpen) return anyOpen;
    // 3. Fallback when no explicit id answer was given: match an open earlier must-fix by sameFinding.
    return earlierStates.find((es) => es.status === "open" && sameFinding(es.em, finding));
  };

  const candidates: Candidate[] = [];
  for (const v of sorted) {
    const company = verdictCompany(v);
    const member: FoundBy = { lane: v.lane, company, ...(v.model !== undefined ? { model: v.model } : {}), taskId: v.taskId };
    v.findings.forEach((finding, i) => {
      const n = i + 1;
      const blocking = finding.severity === "blocking";
      const matchedEarlier = matchEarlierForFinding(v, finding);
      const dup = candidates.find(
        (c) =>
          (c.finding.severity === "blocking") === blocking &&
          !c.members.some((m) => m.taskId === v.taskId) &&
          ((matchedEarlier !== undefined && c.earlier === matchedEarlier) || sameFinding(c.finding, finding)),
      );
      if (dup) {
        if (dup.earlier === undefined && matchedEarlier !== undefined) dup.earlier = matchedEarlier;
        if (!dup.foundBy.includes(v.lane)) dup.foundBy.push(v.lane);
        dup.members.push(member);
        if (v.lane !== "breaker" && !dup.companies.includes(company)) dup.companies.push(company);
        dup.refs.push({ taskId: v.taskId, n });
        // Never drop a merged member's own claim wording.
        addDistinctClaim(dup.claims, finding.claim);
        if (finding.repro !== undefined && dup.finding.repro === undefined) {
          dup.finding = { ...dup.finding, repro: finding.repro };
        }
        if (finding.outOfScope === true && dup.finding.outOfScope !== true) {
          dup.finding = { ...dup.finding, outOfScope: true };
        }
        return;
      }
      const claims: string[] = [];
      addDistinctClaim(claims, finding.claim);
      candidates.push({
        id: `${v.taskId}#${n}`,
        taskId: v.taskId,
        n,
        lane: v.lane,
        finding,
        claims,
        foundBy: [v.lane],
        members: [member],
        companies: v.lane === "breaker" ? [] : [company],
        refs: [{ taskId: v.taskId, n }],
        duplicateIds: [],
        ...(matchedEarlier !== undefined ? { earlier: matchedEarlier } : {}),
      });
    });
  }

  // Merge candidates that a round checker identified as the same bug via `duplicateOf` (before bucket voting).
  const primaryProofOf = (c: Candidate): ProofAnswer | undefined =>
    proofs.find((p) => p.taskId === c.taskId && p.n === c.n) ??
    proofs.find((p) => p.duplicateOf === undefined && c.refs.some((r) => r.taskId === p.taskId && r.n === p.n)) ??
    proofs.find((p) => c.refs.some((r) => r.taskId === p.taskId && r.n === p.n));

  const candidateIdxByRef = new Map<string, number>();
  candidates.forEach((c, idx) => {
    candidateIdxByRef.set(c.id, idx);
    for (const r of c.refs) candidateIdxByRef.set(`${r.taskId}#${r.n}`, idx);
  });

  const isUpheldBlocker = (p: ProofAnswer | undefined): boolean =>
    p?.outcome === "upheld" && p.blocking !== false && p.outOfScope !== true;

  const mergeTargetOf = (startIdx: number): number | undefined => {
    const start = candidates[startIdx]!;
    const startProof = primaryProofOf(start);
    if (startProof?.duplicateOf === undefined) return undefined;
    let cur = startIdx;
    const visited = new Set<number>([cur]);
    for (;;) {
      const p = primaryProofOf(candidates[cur]!);
      if (p?.duplicateOf === undefined) break;
      const next = candidateIdxByRef.get(p.duplicateOf);
      if (next === undefined || next === cur) break;
      if (visited.has(next)) {
        cur = Math.min(...visited);
        break;
      }
      visited.add(next);
      cur = next;
    }
    if (cur === startIdx) return undefined;
    const targetProof = primaryProofOf(candidates[cur]!);
    if (isUpheldBlocker(startProof) && targetProof !== undefined && !isUpheldBlocker(targetProof)) {
      return undefined;
    }
    return cur;
  };

  const mergedAway = new Set<number>();
  for (let i = 0; i < candidates.length; i++) {
    const targetIdx = mergeTargetOf(i);
    if (targetIdx === undefined) continue;
    const child = candidates[i]!;
    const target = candidates[targetIdx]!;
    const targetProof = primaryProofOf(target);
    mergedAway.add(i);
    if (target.earlier === undefined && child.earlier !== undefined) target.earlier = child.earlier;
    for (const lane of child.foundBy) if (!target.foundBy.includes(lane)) target.foundBy.push(lane);
    for (const mem of child.members) {
      if (!target.members.some((m) => m.taskId === mem.taskId)) target.members.push(mem);
    }
    // Only add the duplicate's company vote when the target was upheld as a blocker (or had no proof yet);
    // merging two refuted/non-blocking/out-of-scope duplicates from different companies must never trigger "two".
    if (targetProof === undefined || isUpheldBlocker(targetProof)) {
      for (const co of child.companies) if (!target.companies.includes(co)) target.companies.push(co);
    }
    for (const ref of child.refs) {
      if (!target.refs.some((r) => r.taskId === ref.taskId && r.n === ref.n)) target.refs.push(ref);
    }
    if (!target.duplicateIds.includes(child.id)) target.duplicateIds.push(child.id);
    for (const d of child.duplicateIds) if (!target.duplicateIds.includes(d)) target.duplicateIds.push(d);
    for (const cl of child.claims) addDistinctClaim(target.claims, cl);
    const childProof = primaryProofOf(child);
    const childRepro =
      child.finding.repro ?? (isUpheldBlocker(childProof) ? childProof?.repro : undefined);
    if (childRepro !== undefined && target.finding.repro === undefined) {
      target.finding = { ...target.finding, repro: childRepro };
    }
  }

  const activeCandidates = candidates.filter((_, idx) => !mergedAway.has(idx));
  const coveredEarlier = new Set<EarlierState>();

  const out: Merged[] = activeCandidates.map((c): Merged => {
    const proof = primaryProofOf(c);
    const combinedClaim = c.claims.length > 1 ? c.claims.join(" / ") : c.finding.claim;
    const mergedFinding: ReviewFinding = {
      ...c.finding,
      claim: combinedClaim,
      ...(proof?.repro !== undefined && c.finding.repro === undefined ? { repro: proof.repro } : {}),
      ...(proof?.outcome === "upheld" && proof.why !== undefined && c.finding.evidence === undefined ? { evidence: proof.why } : {}),
    };
    const base = {
      id: c.id,
      taskId: c.taskId,
      n: c.n,
      lane: c.lane,
      finding: mergedFinding,
      claims: c.claims,
      foundBy: c.foundBy,
      members: c.members,
      companies: c.companies,
      ...(c.duplicateIds.length > 0 ? { duplicateIds: c.duplicateIds } : {}),
    };

    // 0. Earlier must-fix still open (answered `open` by id, or unchanged lines without a `fixed` answer):
    // stays Must fix whatever the wording, never dropped by unchanged-code or rewording heuristics.
    if (c.earlier !== undefined && c.earlier.status === "open") {
      coveredEarlier.add(c.earlier);
      const foundBy = [...c.foundBy];
      const members = [...c.members];
      const companies = [...c.companies];
      for (const a of c.earlier.openAnswers) {
        if (!members.some((m) => m.taskId === a.member.taskId)) members.push(a.member);
        if (!foundBy.includes(a.verdict.lane)) foundBy.push(a.verdict.lane);
        if (a.verdict.lane !== "breaker" && !companies.includes(a.company)) companies.push(a.company);
      }
      const hasRepro = mergedFinding.repro !== undefined || (proof?.outcome === "upheld" && proof.repro !== undefined);
      const why: Why = companies.length >= 2 ? "two" : hasRepro ? "repro" : "still_open";
      return {
        ...base,
        ...(c.earlier.em.id !== undefined ? { mustFixId: c.earlier.em.id } : {}),
        foundBy,
        members,
        companies,
        bucket: "must",
        counts: true,
        why,
        ...(proof ? { proof } : {}),
      };
    }

    // 1. Non-blocking findings: outside the brief -> Follow-up; the rest -> Note.
    if (c.finding.severity !== "blocking") {
      if (isOutOfScope(c.finding)) return { ...base, bucket: "followup", counts: false, why: "out_of_scope" };
      return { ...base, bucket: "note", counts: false, why: "non_blocking" };
    }

    // 2. Models never block on what CI checks (explicit static typecheckers, linters, compilers, CI test suites).
    if (isCiOwned(base.finding)) {
      return { ...base, bucket: "note", counts: false, why: "ci_owned" };
    }

    // 3. Outside the brief's goal -> Follow-up, never blocks even if 2+ companies found it.
    if (isOutOfScope(c.finding)) {
      return { ...base, bucket: "followup", counts: false, why: "out_of_scope" };
    }

    // 4. Round 2+: no new blocker on code unchanged since round 1 (open earlier must-fixes already handled in step 0).
    if (round >= 2 && opts.changedSinceRound1 !== undefined) {
      if (!onChangedLines(c.finding, opts.changedSinceRound1)) {
        return { ...base, bucket: "note", counts: false, why: "unchanged" };
      }
    }

    const inheritEarlierId = (): string | undefined => {
      const legacy = earlierStates.find(
        (es) => !es.explicitFixed && es.em.id !== undefined && !coveredEarlier.has(es) && sameFinding(es.em, mergedFinding),
      );
      if (!legacy) return undefined;
      coveredEarlier.add(legacy);
      return legacy.em.id;
    };

    // 5. Two or more distinct companies agreed -> Must fix.
    if (c.companies.length >= 2) {
      const mustFixId = inheritEarlierId();
      return { ...base, ...(mustFixId !== undefined ? { mustFixId } : {}), bucket: "must", counts: true, why: "two", ...(proof ? { proof } : {}) };
    }

    // 6. Proven by a failing test reproduction (from a reviewer or breaker) -> Must fix.
    if (
      c.finding.repro !== undefined ||
      (proof?.outcome === "upheld" && proof.outOfScope !== true && proof.blocking !== false && proof.repro !== undefined)
    ) {
      const mustFixId = inheritEarlierId();
      return { ...base, ...(mustFixId !== undefined ? { mustFixId } : {}), bucket: "must", counts: true, why: "repro", ...(proof ? { proof } : {}) };
    }

    // 7. Breaker-only finding with no failing test never blocks and gets no second check -> Follow-up.
    if (c.companies.length === 0) {
      return { ...base, bucket: "followup", counts: false, why: "unproven" };
    }

    // 8. Single-company blocker: must be proven by a breaker failing test, or (when 2+ companies are connected)
    // a check by another company's model; else Follow-up (or Note when upheld as non-blocking).
    const finderCompany = c.companies[0]!;
    const need: ProofNeed = { kind: connectedCompanies > 1 ? "check" : "breaker", excludeCompany: finderCompany };

    if (proof?.outcome === "upheld") {
      if (proof.why === UNCHECKED) {
        const mustFixId = inheritEarlierId();
        return { ...base, ...(mustFixId !== undefined ? { mustFixId } : {}), bucket: "must", counts: true, why: "upheld", proof };
      }
      if (proof.outOfScope === true) {
        return { ...base, bucket: "followup", counts: false, why: "out_of_scope", proof };
      }
      if (proof.blocking === false) {
        return { ...base, bucket: "note", counts: false, why: "non_blocking", proof };
      }
      // With 1 company connected, only a failing test (handled in step 6) proves a blocker.
      // With 2+ companies connected, another company's check upholds it.
      const crossCompany = connectedCompanies > 1 && proof.kind !== "breaker" && (proof.company === undefined || proof.company !== finderCompany);
      if (crossCompany) {
        const mustFixId = inheritEarlierId();
        return { ...base, ...(mustFixId !== undefined ? { mustFixId } : {}), bucket: "must", counts: true, why: "upheld", proof };
      }
      return { ...base, bucket: "followup", counts: false, why: "unproven", proof };
    }
    if (proof?.outcome === "refuted") {
      return {
        ...base,
        bucket: "followup",
        counts: false,
        why: "unproven",
        proof,
        ...(proof.why !== undefined ? { refutedWhy: proof.why } : {}),
      };
    }

    // Proof has not answered yet: holds the verdict until it settles.
    return { ...base, bucket: "followup", counts: false, why: "checking", needsProof: need };
  });

  // Synthesize any earlier must-fix that stayed open (explicit `open` answer without a matching finding,
  // or omitted from `resolved` without an explicit `fixed` answer) so it is never silently dropped.
  for (const es of earlierStates) {
    if (es.status !== "open" || coveredEarlier.has(es)) continue;
    const firstOpen = es.openAnswers[0];
    const openMembers: FoundBy[] =
      es.openAnswers.length > 0
        ? es.openAnswers.map((a) => a.member)
        : sorted
            .filter((v) => v.lane !== "breaker")
            .slice(0, 1)
            .map((v) => ({
              lane: v.lane,
              company: verdictCompany(v),
              ...(v.model !== undefined ? { model: v.model } : {}),
              taskId: v.taskId,
            }));
    const openCompanies: AiCompany[] = [];
    const openLanes: Lane[] = [];
    for (const mem of openMembers) {
      if (!openLanes.includes(mem.lane)) openLanes.push(mem.lane);
      if (mem.lane !== "breaker" && !openCompanies.includes(mem.company)) openCompanies.push(mem.company);
    }
    const openWhy = es.openAnswers
      .map((a) => a.answer.why?.trim())
      .filter((w): w is string => Boolean(w))
      .join(" / ");
    const primaryTaskId = firstOpen?.verdict.taskId ?? sorted[0]!.taskId;
    const primaryLane = firstOpen?.verdict.lane ?? sorted[0]!.lane;
    const finding: ReviewFinding = {
      severity: "blocking",
      ...(es.em.path !== undefined ? { path: es.em.path } : {}),
      ...(es.em.line !== undefined ? { line: es.em.line } : {}),
      ...(es.em.endLine !== undefined ? { endLine: es.em.endLine } : {}),
      claim: es.em.claim,
      ...(openWhy !== "" ? { evidence: openWhy } : {}),
      ...(es.em.repro !== undefined ? { repro: es.em.repro } : {}),
    };
    out.push({
      id: `${primaryTaskId}#${es.em.id ?? "earlier"}`,
      ...(es.em.id !== undefined ? { mustFixId: es.em.id } : {}),
      taskId: primaryTaskId,
      n: 0,
      lane: primaryLane,
      finding,
      claims: [es.em.claim],
      foundBy: openLanes,
      members: openMembers,
      companies: openCompanies,
      bucket: "must",
      counts: true,
      why: "still_open",
    });
  }

  return out;
}

/** Backward-compatible entry point calling the deterministic council merge pass. */
export function mergeFindings(verdicts: LaneVerdict[], checks: CheckAnswer[], opts?: MergeCouncilOptions): Merged[] {
  return mergeCouncil(verdicts, checks, opts);
}

/** Single-company blockers that still need a breaker failing test or cross-company check. */
export const needsProof = (merged: readonly Merged[]): (Merged & { needsProof: ProofNeed })[] =>
  merged.filter((m): m is Merged & { needsProof: ProofNeed } => m.why === "checking" && m.needsProof !== undefined);

/** Alias of `needsProof` kept for existing callers. */
export const needsCheck = (merged: readonly Merged[]) => merged.filter((m) => m.why === "checking");

/** One planned checker agent for a round's pending single-company findings. */
export type CheckBatch = {
  kind: "breaker" | "check";
  member: CouncilMember;
  items: (Merged & { needsProof: ProofNeed; checkId: string })[];
};

/**
 * Plans checker agent(s) for a round's pending single-company findings (`needsProof`):
 * - Assigns short prompt ids (`F1`, `F2`, ...) within each batch.
 * - Prefers ONE checker for the whole round on the same model per-finding checks use, from the picked `members`:
 *   - 1 company picked (breaker mode): one breaker on the first member.
 *   - 2+ companies picked with a company disjoint from all finders: one cross-company checker on
 *     `checkModelFor(members, allFinderCompanies)`.
 *   - Only when every picked company simultaneously raised unproved blockers: groups by each item's
 *     cross-company `checkModelFor` (at most 2 checkers) so every upheld blocker still passes cross-company proof.
 * With no member picked, no checker.
 */
export function planChecks(
  pending: readonly (Merged & { needsProof: ProofNeed })[],
  members: readonly CouncilMember[],
): CheckBatch[] {
  const first = members[0];
  if (pending.length === 0 || first === undefined) return [];
  const withIds = (items: readonly (Merged & { needsProof: ProofNeed })[]) =>
    items.map((m, idx) => ({ ...m, checkId: `F${idx + 1}` }));

  if (pending.every((m) => m.needsProof.kind === "breaker")) {
    return [{ kind: "breaker", member: first, items: withIds(pending) }];
  }

  const allExcluded: AiCompany[] = [];
  for (const m of pending) {
    const cos = m.companies.length > 0 ? m.companies : [m.needsProof.excludeCompany];
    for (const c of cos) if (!allExcluded.includes(c)) allExcluded.push(c);
  }
  const single = checkModelFor(members, allExcluded);
  if (single !== undefined) {
    return [{ kind: "check", member: single, items: withIds(pending) }];
  }

  const groups = new Map<string, { kind: "breaker" | "check"; member: CouncilMember; items: (Merged & { needsProof: ProofNeed })[] }>();
  for (const m of pending) {
    const exclude = m.companies.length > 0 ? m.companies : [m.needsProof.excludeCompany];
    const checker = m.needsProof.kind === "check" ? checkModelFor(members, exclude) : undefined;
    const kind: "breaker" | "check" = checker === undefined ? "breaker" : "check";
    const member = checker ?? first;
    const key = `${kind}:${member.company}:${member.model}`;
    let g = groups.get(key);
    if (!g) {
      g = { kind, member, items: [] };
      groups.set(key, g);
    }
    g.items.push(m);
  }
  return [...groups.values()].map((g) => ({ kind: g.kind, member: g.member, items: withIds(g.items) }));
}

/** Plain-words title for a round's checker agent (e.g. "Checking 11 findings on #2649"). */
export function checkBatchTitle(kind: "breaker" | "check", count: number, prNumber: number): string {
  const verb = kind === "breaker" ? "Proving" : "Checking";
  return oneLine(`${verb} ${count} ${count === 1 ? "finding" : "findings"} on #${prNumber}`, 80);
}

/** One row in a checker batch (`review_checks` rows sharing a `check_task`), in batch order. */
export type CheckTarget = {
  taskId: string;
  n: number;
  kind?: "breaker" | "check";
  /** Prompt id given to the checker (e.g. "F1"); falls back to `F${index + 1}`. */
  checkId?: string;
  /** Original finding, used only if a multi-finding checker omitted `checks` and returned `findings`. */
  finding?: ReviewFinding;
};

/** Resolved per-finding proof outcome to record in `review_checks`. */
export type ResolvedCheckAnswer = {
  taskId: string;
  n: number;
  outcome: "upheld" | "refuted";
  blocking: boolean;
  outOfScope: boolean;
  duplicateOf?: string;
  why: string;
  repro?: Repro;
};

/**
 * Resolves a checker agent's verdict into one `ResolvedCheckAnswer` per finding in its batch:
 * - When `verdict.checks` is present, matches strictly by prompt id (`F1`, `F2`, ... or `<taskId>#<n>`),
 *   resolves `duplicateOf` to `<taskId>#<n>`, honors `blocking` / `outOfScope` / `repro`, enforces failing-test
 *   repro on breaker proofs, and refutes any batch item omitted from `checks` so the round always settles.
 * - When `verdict.checks` is absent (legacy single-finding checkers/tests), preserves single-finding semantics
 *   and gracefully matches `verdict.findings` via `sameFinding` for multi-finding batches.
 */
export function resolveCheckVerdicts(
  targets: readonly CheckTarget[],
  verdict: { blocking: number; summary: string; findings?: readonly ReviewFinding[]; checks?: readonly CheckVerdict[] },
): ResolvedCheckAnswer[] {
  if (targets.length === 0) return [];
  const summaryLine = oneLine(verdict.summary || "(no summary)", 300);

  const canonicalKey = (t: CheckTarget) => `${t.taskId}#${t.n}`;
  const byKey = new Map<string, CheckTarget>();
  targets.forEach((t, idx) => {
    const promptId = (t.checkId?.trim() || `F${idx + 1}`).toLowerCase();
    byKey.set(promptId, t);
    byKey.set(canonicalKey(t).toLowerCase(), t);
  });

  if (Array.isArray(verdict.checks) && verdict.checks.length > 0) {
    const answerByCanonical = new Map<string, CheckVerdict>();
    for (const c of verdict.checks) {
      const target = byKey.get(c.id.trim().toLowerCase());
      if (target) answerByCanonical.set(canonicalKey(target), c);
    }

    const resolveDup = (t: CheckTarget, rawDup: string | undefined): string | undefined => {
      if (rawDup === undefined) return undefined;
      const target = byKey.get(rawDup.trim().toLowerCase());
      if (!target) return undefined;
      const key = canonicalKey(target);
      return key === canonicalKey(t) ? undefined : key;
    };

    const hasReproChain = (startKey: string): boolean => {
      const visited = new Set<string>();
      let cur: string | undefined = startKey;
      while (cur !== undefined && !visited.has(cur)) {
        visited.add(cur);
        const ans = answerByCanonical.get(cur);
        if (!ans) return false;
        if (ans.verdict === "upheld" && ans.blocking !== false && ans.outOfScope !== true && ans.repro !== undefined) {
          return true;
        }
        if (ans.duplicateOf === undefined) return false;
        const nextTarget = byKey.get(ans.duplicateOf.trim().toLowerCase());
        cur = nextTarget ? canonicalKey(nextTarget) : undefined;
      }
      return false;
    };

    return targets.map((t): ResolvedCheckAnswer => {
      const key = canonicalKey(t);
      const ans = answerByCanonical.get(key);
      if (!ans) {
        return {
          taskId: t.taskId,
          n: t.n,
          outcome: "refuted",
          blocking: false,
          outOfScope: false,
          why: "checker did not return a verdict for this finding",
        };
      }
      const duplicateOf = resolveDup(t, ans.duplicateOf);
      const outOfScope = ans.outOfScope === true;
      const why = ans.evidence !== undefined ? oneLine(ans.evidence, 300) : summaryLine;

      if (t.kind === "breaker") {
        if (ans.verdict === "upheld" && outOfScope) {
          return {
            taskId: t.taskId,
            n: t.n,
            outcome: "upheld",
            blocking: false,
            outOfScope: true,
            ...(duplicateOf !== undefined ? { duplicateOf } : {}),
            why,
            ...(ans.repro !== undefined ? { repro: ans.repro } : {}),
          };
        }
        if (ans.verdict === "upheld" && ans.blocking === false) {
          return {
            taskId: t.taskId,
            n: t.n,
            outcome: "upheld",
            blocking: false,
            outOfScope: false,
            ...(duplicateOf !== undefined ? { duplicateOf } : {}),
            why,
            ...(ans.repro !== undefined ? { repro: ans.repro } : {}),
          };
        }
        if (ans.verdict === "upheld") {
          if (ans.repro !== undefined || (duplicateOf !== undefined && hasReproChain(duplicateOf))) {
            return {
              taskId: t.taskId,
              n: t.n,
              outcome: "upheld",
              blocking: true,
              outOfScope: false,
              ...(duplicateOf !== undefined ? { duplicateOf } : {}),
              why,
              ...(ans.repro !== undefined ? { repro: ans.repro } : {}),
            };
          }
          return {
            taskId: t.taskId,
            n: t.n,
            outcome: "refuted",
            blocking: false,
            outOfScope: false,
            ...(duplicateOf !== undefined ? { duplicateOf } : {}),
            why: "couldn't reproduce with a failing test",
          };
        }
        return {
          taskId: t.taskId,
          n: t.n,
          outcome: "refuted",
          blocking: false,
          outOfScope: false,
          ...(duplicateOf !== undefined ? { duplicateOf } : {}),
          why,
        };
      }

      if (ans.verdict === "upheld") {
        const blocking = !outOfScope && ans.blocking !== false;
        return {
          taskId: t.taskId,
          n: t.n,
          outcome: "upheld",
          blocking,
          outOfScope,
          ...(duplicateOf !== undefined ? { duplicateOf } : {}),
          why,
          ...(ans.repro !== undefined ? { repro: ans.repro } : {}),
        };
      }
      return {
        taskId: t.taskId,
        n: t.n,
        outcome: "refuted",
        blocking: false,
        outOfScope: false,
        ...(duplicateOf !== undefined ? { duplicateOf } : {}),
        why,
      };
    });
  }

  // Fallback when `checks` was omitted:
  const findings = verdict.findings ?? [];
  if (targets.length === 1) {
    const t = targets[0]!;
    const blockingFindings = findings.filter((f) => f.severity === "blocking");
    const repro = blockingFindings.find((f) => f.repro !== undefined)?.repro;
    const outOfScope = blockingFindings.length > 0 && blockingFindings.every((f) => f.outOfScope === true);
    const evidence = blockingFindings[0]?.evidence;
    const why = evidence !== undefined ? oneLine(evidence, 300) : summaryLine;
    if (t.kind === "breaker") {
      if (repro !== undefined && !outOfScope) {
        return [{ taskId: t.taskId, n: t.n, outcome: "upheld", blocking: true, outOfScope: false, why, repro }];
      }
      return [{ taskId: t.taskId, n: t.n, outcome: "refuted", blocking: false, outOfScope: false, why: "couldn't reproduce with a failing test" }];
    }
    if (verdict.blocking > 0) {
      return [
        {
          taskId: t.taskId,
          n: t.n,
          outcome: "upheld",
          blocking: !outOfScope,
          outOfScope,
          why,
          ...(repro !== undefined ? { repro } : {}),
        },
      ];
    }
    return [{ taskId: t.taskId, n: t.n, outcome: "refuted", blocking: false, outOfScope: false, why: summaryLine }];
  }

  // Multi-finding batch where checker omitted `checks`: match against `verdict.findings` when present, else refute all.
  if (verdict.blocking === 0 && findings.length === 0) {
    return targets.map((t) => ({
      taskId: t.taskId,
      n: t.n,
      outcome: "refuted",
      blocking: false,
      outOfScope: false,
      why: summaryLine,
    }));
  }
  return targets.map((t) => {
    const match =
      t.finding !== undefined
        ? (findings.find((f) => sameFinding(f, t.finding!)) ?? findings.find((f) => samePlace(f, t.finding!)))
        : undefined;
    if (!match) {
      return { taskId: t.taskId, n: t.n, outcome: "refuted", blocking: false, outOfScope: false, why: summaryLine };
    }
    const outOfScope = match.outOfScope === true;
    const why = match.evidence !== undefined ? oneLine(match.evidence, 300) : summaryLine;
    if (match.severity !== "blocking") {
      return { taskId: t.taskId, n: t.n, outcome: "upheld", blocking: false, outOfScope, why };
    }
    if (t.kind === "breaker") {
      if (match.repro !== undefined && !outOfScope) {
        return { taskId: t.taskId, n: t.n, outcome: "upheld", blocking: true, outOfScope: false, why, repro: match.repro };
      }
      return { taskId: t.taskId, n: t.n, outcome: "refuted", blocking: false, outOfScope: false, why: "couldn't reproduce with a failing test" };
    }
    return {
      taskId: t.taskId,
      n: t.n,
      outcome: "upheld",
      blocking: !outOfScope,
      outOfScope,
      why,
      ...(match.repro !== undefined ? { repro: match.repro } : {}),
    };
  });
}

/** Distinct companies whose findings are in Must fix (for rounds 2-3 delta reviews). */
export const blockedCompanies = (merged: readonly Merged[]): AiCompany[] => {
  const out: AiCompany[] = [];
  for (const m of merged) {
    if (m.bucket !== "must") continue;
    for (const c of m.companies) if (!out.includes(c)) out.push(c);
  }
  return out;
};

/** Legacy helper: extra lanes that blocked. */
export const blockedLanes = (merged: readonly Merged[]): ExtraLane[] =>
  EXTRA_LANES.filter((lane) => merged.some((m) => m.counts && m.foundBy.includes(lane)));

/** Follow-up findings to file as tasks via the bot's lead. */
export const followupsOf = (merged: readonly Merged[]): Merged[] =>
  merged.filter((m) => m.bucket === "followup" && m.why !== "checking");

/** Note findings: stay folded on the PR, never sent to the writer or carried into the next round. */
export const notesOf = (merged: readonly Merged[]): Merged[] => merged.filter((m) => m.bucket === "note");

/** Plain model names for a merged finding ("Opus 5.5, Gemini 4 Neon"), with no internal lane words. */
export function modelNamesOf(m: Pick<Merged, "members" | "proof">): string[] {
  const names: string[] = [];
  const add = (label: string | undefined) => {
    if (label && !names.includes(label)) names.push(label);
  };
  for (const mem of m.members) {
    if (mem.lane === "breaker") continue;
    add(mem.model ? shortName(mem.model) : companyDisplay(mem.company));
  }
  if (m.proof?.outcome === "upheld" && m.proof.kind !== "breaker") {
    add(m.proof.model ? shortName(m.proof.model) : m.proof.company ? companyDisplay(m.proof.company) : undefined);
  }
  return names;
}

/** How a merged finding's attribution reads in plain words (matches UI contract). */
export function attributionOf(m: Merged): string {
  if (m.why === "out_of_scope") return "Outside the brief";
  if (m.why === "repro") return "Proven by a failing test";
  const names = modelNamesOf(m);
  if (names.length > 0) return names.join(", ");
  return companyDisplay(m.members[0]?.company ?? "claude");
}

/**
 * Findings sent to the writer: MUST FIX ONLY. Follow-ups go to the lead as tasks; notes stay folded on the PR and are
 * never sent to the writer or carried into the next round.
 */
export function forWriter(merged: readonly Merged[]): { finding: ReviewFinding; by: string }[] {
  return merged
    .filter((m) => m.bucket === "must")
    .map((m) => ({ finding: m.finding, by: attributionOf(m) }));
}

/** How many earlier rounds already had `finding` as an open must-fix (matches by stable id first, else `sameFinding`). */
export function priorMustFixRounds(
  finding: Pick<ReviewFinding, "path" | "line" | "endLine" | "claim"> & { id?: string; mustFixId?: string },
  priorRounds: readonly (readonly (Pick<ReviewFinding, "path" | "line" | "endLine" | "claim"> & { id?: string; mustFixId?: string })[])[],
): number {
  let count = 0;
  for (const roundFindings of priorRounds) {
    if (roundFindings.some((prev) => sameMustFix(prev, finding))) count++;
  }
  return count;
}
