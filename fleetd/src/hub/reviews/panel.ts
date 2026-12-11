// The review council on a Change's patch (rules in panel_rules.ts; member selection in second.ts).
//
// - Which patches get the council: fleetd's risk check (`councilRiskOf` / `panel_rules.riskOf`) triggers on person
//   paths (money/billing, auth, data deletion, migrations — with no 50-line floor), >400 lines changed, a real doubt
//   on the author's `Unsure:` line, files reverted in the last 30 days, or the bot's instructions asking for it.
//   Low-risk PRs get a single reviewer (the first model the person picked).
// - Council members: one per company from the models the person picked in Settings › AI (the bot's Agents pick, then
//   its Leads pick; `second.ts`), grouped by `familyOf`; a company no pick names gets no lane. Two companies picked = two
//   members; one = that model plus a breaker lane.
// - A lane that can't run (its sign-in is gone, it's parked on a usage limit, or it was stopped) is dropped with a note
//   while another company's lane is in the council, never started again on its model; the other lanes' verdicts decide.
// - Independence: every member runs with the repo checked out and reports findings through the same MCP `report` tool,
//   tagged with company and model. Members never see each other's findings or the PR description — only the brief's goal
//   and the author's `Unsure:` line.
// - Proof step: single-company blockers without a reproduction go to a cross-company `check` lane (a different
//   company's model when one is connected) or a `breaker` lane when only one company is connected.
// - Keeps the legacy `start`/`advance`/`state` panel methods working beside `startCouncil`/`advanceCouncil`/
//   `stateCouncil` so existing callers continue to work until the review gate switches over.
import type { Database } from "bun:sqlite";
import type { AiCompany, AiModel, Change, ProjectRef } from "../../shared/contracts.ts";
import { companyOf, type RunsOn } from "../../shared/ai_models.ts";
import { profileFor } from "../projects/picks.ts";
import { isoMs } from "../store/time.ts";
import { checkAfterMs } from "../usage/state.ts";
import type { ReviewSpawn, TaskView, TrainHost } from "../train/host.ts";
import { globRegex, matches, type MergeFile, PERSON_KINDS } from "../train/merge_rules.ts";
import type { PromptSetLike } from "../train/prompts.ts";
import type { Train } from "../train/service.ts";
import { limitStop, type LimitStop, providerUnavailable } from "./endings.ts";
import { checkFindingsText, findingText } from "./finding_text.ts";
import * as panelRules from "./panel_rules.ts";
import {
  type CheckAnswer,
  checkBatchTitle,
  type CheckTarget,
  EXTRA_LANES,
  type ExtraLane,
  type Lane,
  LANE_WORDS,
  type LaneVerdict,
  type Merged,
  mergeFindings,
  needsCheck,
  panelWhy,
  planChecks,
  type ProofAnswer,
  type ProofNeed,
  resolveCheckVerdicts,
  REVERT_DAYS,
  RISKY_LINES,
  samePlace,
  UNCHECKED,
} from "./panel_rules.ts";
import { oneLine, revertBar, type RevertOf, reviewPrompt, reviewTitle, stepsPart, unsureLine } from "./rules.ts";
import { chosenMembers, COMPANY_DISPLAY, type CouncilMember, councilPlan, familyOf } from "./second.ts";
import type { CheckVerdict, MustFixAnswer, Repro, ReviewFinding } from "./verdict_input.ts";

/** How often a lane starts on one patch, limits aside, before it holds the PR. */
export const LANE_TRIES = 2;
const DAY_MS = 24 * 60 * 60_000;
/** The most reverts whose files are read for one decision. */
const REVERTS_READ = 20;

const LANE_ROLES = ["panel", "panel_limited", "unrun", "dropped"];
const HELD_ROLES = ["unrun", "dropped"];
/** Why a PR has no reviewer: nothing picked in Settings › AI can review it. */
const NO_PICK = "no model picked in Settings › AI can review it";
/** The Change's line while a lane that couldn't run holds it. */
export const HELD_PREFIX = "held: ";

export const COMPANY_LANES = ["claude", "google", "openai"] as const;
export type CompanyLane = (typeof COMPANY_LANES)[number];
/** Every lane a council or legacy panel task may run as. */
export type CouncilLane = Lane | CompanyLane;

const ALL_LANE_WORDS: Record<CouncilLane, string> = {
  ...LANE_WORDS,
  claude: COMPANY_DISPLAY.claude,
  google: COMPANY_DISPLAY.google,
  openai: COMPANY_DISPLAY.openai,
};

const laneWord = (lane: CouncilLane): string => ALL_LANE_WORDS[lane] ?? lane;

/** Host extensions the council reads when available on `TrainHost`. */
export type CouncilHost = TrainHost & {
  offeredModels?(r?: ProjectRef, workstreamId?: string): AiModel[];
  profileFor?(on: RunsOn): string;
  instructions?(r: ProjectRef): string[];
  workstreamGoal?(id: string): string | undefined;
  workstreamSteps?(id: string): string[];
};

type CouncilTaskView = TaskView & { model?: string; company?: AiCompany };

type CouncilReviewSpawn = ReviewSpawn & {
  model?: string;
  reasoning?: string;
  company?: AiCompany;
  lane?: CouncilLane;
};

/** What the gate gives the panel. */
export type PanelGate = {
  db: Database;
  host: CouncilHost;
  train: Train;
  by: string;
  note(changeId: string, text: string): void;
  /** The Change's line now. */
  lastError(changeId: string): string | undefined;
  wakeLead(change: Change, text: string): Promise<void>;
};

/** A lane of the panel that didn't report and can't now: why, in words. */
export type Missing = { lane: ExtraLane; why: string };

/** A patch's panel as decided: its extra lanes, why it runs, and what it runs without. */
export type PanelRow = { lanes: ExtraLane[]; why: string; note?: string };

/** Where a patch's panel stands. */
export type PanelState = {
  /** Every lane reported or is held, and every check answered: its verdict is posted. */
  settled: boolean;
  /** Every lane reported, and every check answered: only then may the PR merge. */
  complete: boolean;
  /** The lanes held: they couldn't run. */
  missing: Missing[];
  merged: Merged[];
  /** A merged finding that counts blocks the patch. */
  blocks: boolean;
};

/** One council member lane's live status on a patch (matches `panel_rules.ts` seam). */
export type CouncilLaneStatus = {
  lane: CouncilLane;
  company: AiCompany;
  model: string;
  taskId?: string;
  verdict: "approved" | "blocked" | "reviewing";
};

/** Inputs to `Panel.startCouncil` (matches `panel_rules.ts` seam). */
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

/** Options passed through to `mergeCouncil` (matches `panel_rules.ts` seam). */
export type MergeCouncilOptions = panelRules.MergeCouncilOptions;

/** Where a patch's council (or single low-risk reviewer) stands (matches `panel_rules.ts` seam). */
export type CouncilState = {
  mode: "council" | "single";
  settled: boolean;
  complete: boolean;
  missing: { lane: CouncilLane; why: string }[];
  lanes: CouncilLaneStatus[];
  merged: Merged[];
  blocks: boolean;
  why?: string;
  note?: string;
};

/** Council risk inputs (writerProfile / defaultProfile dropped: profiles are gone). */
export type CouncilRiskInput = {
  files: MergeFile[];
  changedLines?: number;
  unsure?: string;
  revertedFiles: string[];
  instructions?: readonly string[];
};

type CouncilVerdict = {
  taskId: string;
  lane: CouncilLane;
  company?: AiCompany;
  model?: string;
  findings: ReviewFinding[];
  resolved?: MustFixAnswer[];
};

type CouncilMerged = Merged & {
  companies?: AiCompany[];
  needsProof?: { kind: "breaker" | "check"; excludeCompany: AiCompany };
  proof?: ProofAnswer;
};

type CouncilRow = {
  lanes: CouncilLane[];
  mode: "council" | "single";
  why: string;
  note?: string;
};

type RoundContext = {
  mode: "council" | "single";
  connectedCompanies: number;
  body?: string | null;
  goal?: string;
  reviewedSha?: string;
  earlierMustFixes: readonly Merged[];
  repros: readonly Merged[];
  members: Map<CouncilLane, CouncilMember>;
};

const isCompanyLane = (v: string | null | undefined): v is CompanyLane => v === "claude" || v === "google" || v === "openai";
const isCouncilLane = (v: string | null | undefined): v is CouncilLane =>
  isCompanyLane(v) || v === "reviewer" || v === "breaker" || v === "second" || v === "check";
const laneOf = (v: string | null | undefined): Lane => (v === "breaker" || v === "second" || v === "check" ? v : "reviewer");
const councilLaneOf = (v: string | null | undefined): CouncilLane => (isCouncilLane(v) ? v : "reviewer");
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Who runs a lane, as a person reads it: "OpenAI's reviewer", "the failing-test check". */
/**
 * The companies that can't run on the patch: their lane was dropped as it couldn't run (`dropLane`), or `markOut` says
 * so. They no longer count among the council's companies, and no proof of the patch goes to them.
 */
export function droppedCompanies(db: Database, changeId: string, patchId: string): Set<AiCompany> {
  const rows = db
    .query<{ lane: string | null; company: string | null }, [string, string]>(
      "SELECT DISTINCT lane, company FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role = 'dropped'",
    )
    .all(changeId, patchId);
  const out = new Set<AiCompany>();
  for (const r of rows) {
    if (isCompanyLane(r.lane)) out.add(r.lane);
    else if (isCompanyLane(r.company) && r.lane !== "check" && r.lane !== "breaker") out.add(r.company);
  }
  return out;
}

/**
 * Records that `company` can't run on the patch (a reviewer of it couldn't start, or a reviewer or proof of it stopped or
 * lost its sign-in) when no lane of its own was dropped for it: `droppedCompanies` then leaves it out too. The row is no
 * task and no lane of the patch's council.
 */
export function markOut(db: Database, changeId: string, patchId: string, company: AiCompany): void {
  db.query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'dropped', ?3, ?4)").run(
    `out:${changeId}:${patchId}:${company}`,
    changeId,
    patchId,
    company,
  );
}

const whose = (lane: CouncilLane): string => (isCompanyLane(lane) ? `${laneWord(lane)}'s reviewer` : laneWord(lane));
/** Why a lane has no model to run on. */
const unpicked = (lane: CouncilLane): string =>
  isCompanyLane(lane) ? `no ${laneWord(lane)} model is picked and connected in Settings › AI` : `no model picked in Settings › AI can run ${laneWord(lane)}`;
const isTask = (id: string) => /^T\d+$/.test(id);

/** Paths touching money (beyond `billing` kind) or data deletion. */
const MONEY_PATH = /(^|\/)(money|ledger|payout|refund|charge|price|pricing|wallet|credit|debit|tax|currency|subscription)s?([._/-]|$)/i;
const DELETION_PATH = /(^|\/)(delete|deletion|purge|prune|wipe|cleanup|retention|destroy|erasure|gdpr)s?([._/-]|$)/i;
const DESTRUCTIVE_SQL = /^\+.*\b(DROP\s+(TABLE|DATABASE|SCHEMA|INDEX|COLUMN)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/im;

const REQUIRE_COUNCIL = /\b(?:always\s+(?:use\s+|run\s+)?(?:the\s+)?(?:review\s+)?council|every\s+model\s+reviews|council\s+reviews|(?:use|run)\s+(?:the\s+)?(?:review\s+)?council)\b/i;
const SKIP_COUNCIL = /\b(?:no\s+(?:review\s+)?council|skip\s+(?:the\s+)?(?:review\s+)?council|don'?t\s+(?:use|run)\s+(?:the\s+)?(?:review\s+)?council)\b/i;
const SCOPE_TAIL = /\b(?:touches|touching|on|for|in)\s+([a-z0-9_./*{}-]+)/i;

function matchesScope(scope: string, file: MergeFile): boolean {
  const clean = scope.trim().replace(/[.,;:!?)]+$/, "");
  if (!clean) return false;
  const paths = file.previousPath !== undefined ? [file.path, file.previousPath] : [file.path];
  if (matches(clean, file)) return true;
  if (/[*?/[\]{}]/.test(clean)) {
    try {
      const re = globRegex(clean);
      return paths.some((p) => re.test(p));
    } catch {
      return false;
    }
  }
  const needle = clean.toLowerCase();
  return paths.some((p) => p.toLowerCase().includes(needle));
}

function touchesKind(kind: string, file: MergeFile): boolean {
  if (file.previousPath === undefined) return matches(kind, file);
  return matches(kind, { ...file, previousPath: undefined }) || matches(kind, { ...file, path: file.previousPath, previousPath: undefined });
}

function touchesPattern(re: RegExp, file: MergeFile): boolean {
  return re.test(file.path) || (file.previousPath !== undefined && re.test(file.previousPath));
}

/**
 * Why fleetd calls the review council on a PR; undefined when it is low-risk and gets a single reviewer.
 * Triggers on person paths (money/billing, auth, data deletion, migrations — no line floor), >400 lines changed,
 * a real doubt on `Unsure:`, files reverted in the last 30 days, or bot instructions asking for it.
 * Never triggers on writer profile differences (profiles are gone).
 */
export function councilRiskOf(input: CouncilRiskInput): string | undefined {
  const instructions = input.instructions ?? [];
  let skipReason = false;
  for (const raw of instructions) {
    for (const line of raw.split(/\r?\n/)) {
      const req = REQUIRE_COUNCIL.exec(line);
      if (req && !SKIP_COUNCIL.test(line)) {
        const after = line.slice(req.index + req[0].length);
        const scope = SCOPE_TAIL.exec(after)?.[1];
        if (!scope || /^(every|all|any)$/i.test(scope)) return "bot instructions ask for the council";
        if (input.files.some((f) => matchesScope(scope, f))) return `bot instructions ask for the council on ${scope}`;
      }
      const skip = SKIP_COUNCIL.exec(line);
      if (skip) {
        const after = line.slice(skip.index + skip[0].length);
        const scope = SCOPE_TAIL.exec(after)?.[1];
        if (!scope || (input.files.length > 0 && input.files.every((f) => matchesScope(scope, f)))) skipReason = true;
      }
    }
  }
  if (skipReason) return undefined;

  const kind = PERSON_KINDS.find((k) => input.files.some((f) => touchesKind(k, f)));
  if (kind !== undefined) return `it touches ${kind}`;
  if (input.files.some((f) => touchesPattern(MONEY_PATH, f))) return "it touches money";
  if (input.files.some((f) => touchesPattern(DELETION_PATH, f) || (f.patch !== undefined && DESTRUCTIVE_SQL.test(f.patch)))) {
    return "it touches data deletion";
  }

  const lines = input.changedLines ?? 0;
  if (lines > RISKY_LINES) return `it changes ${lines} lines`;
  if (input.unsure !== undefined) return "its author named a doubt";
  const reverted = new Set(input.revertedFiles);
  const hit = input.files.find((f) => reverted.has(f.path) || (f.previousPath !== undefined && reverted.has(f.previousPath)));
  if (hit) return `${hit.path} was part of a revert in the last ${REVERT_DAYS} days`;
  return undefined;
}

/**
 * The prompt a council member (or low-risk single reviewer) gets: the repo/diff ref, brief's goal, and the author's
 * `Unsure:` line ONLY — never the rest of the PR description or sibling members' findings.
 */
export function memberPrompt(
  set: PromptSetLike,
  change: Change,
  opts: {
    mode: "council" | "single";
    goal?: string;
    /** The brief's visible user steps. */
    steps?: readonly string[];
    body?: string | null;
    reviewedSha?: string;
    earlierMustFixes?: readonly Merged[];
    repros?: readonly Merged[];
    revert?: RevertOf;
  },
): string {
  const parts = [set.render("review.reviewer", { prUrl: change.prUrl, repo: change.repo, prNumber: change.prNumber, headSha: change.headSha }), ...revertBar(set, opts.revert)];
  if (opts.mode === "council") {
    parts.push("You are reviewing independently on a multi-model council. Do not read the PR description, PR comments, or other reviewers' findings on this round.");
  }
  if (opts.goal) {
    parts.push(`The order's goal (judge scope against this; work outside it is a follow-up, not a blocker): ${oneLine(opts.goal, 600)}`);
  }
  if (opts.revert === undefined) parts.push(...stepsPart(opts.steps));
  const unsure = unsureLine(opts.body);
  if (unsure !== undefined) parts.push(set.render("review.unsure", { unsure }));
  if (opts.reviewedSha !== undefined && opts.reviewedSha !== change.headSha) {
    parts.push(set.render("review.delta", { reviewedSha: opts.reviewedSha, headSha: change.headSha }));
  }
  if (opts.earlierMustFixes && opts.earlierMustFixes.length > 0) {
    const items = opts.earlierMustFixes
      .map((m, idx) => `${m.mustFixId ?? `M${idx + 1}`}: ${findingText(m.finding, undefined)}`)
      .join("\n");
    parts.push(
      `Earlier must-fix findings to confirm fixed — answer each id in \`report\`'s \`resolved\` list as \`fixed\` or \`open\` (do not raise new blockers on unchanged round-1 code):\n${items}`,
    );
  }
  if (opts.repros && opts.repros.length > 0) {
    parts.push(Panel.reprosPrompt(set, [...opts.repros]));
  }
  return parts.join("\n\n");
}

/** The Change's line while `lane` holds it. */
export const heldLine = (lane: CouncilLane, why: string) =>
  `${HELD_PREFIX}${laneWord(lane)} couldn't run (${why}), so this PR doesn't merge until it reports; enqueue it again to start it again`;

/** The panel's lanes that reported, and each that didn't named with why, for its comment's head. */
export function panelHead(lanes: ExtraLane[], missing: Missing[], why: string, note: string | undefined): string {
  const listed = ["the reviewer", ...lanes.filter((l) => !missing.some((m) => m.lane === l)).map((l) => LANE_WORDS[l])].join(", ");
  const unrun = missing.map((m) => `${capital(LANE_WORDS[m.lane])} didn't report (${m.why}): this PR doesn't merge until it does.`);
  return [`Review panel (${listed}), as ${why}${note ? `. ${note}` : ""}.`, ...unrun].join(" ");
}

type RulesExt = typeof panelRules & {
  mergeCouncil?: (verdicts: CouncilVerdict[], proofs: ProofAnswer[], opts?: MergeCouncilOptions) => CouncilMerged[];
  needsProof?: (merged: CouncilMerged[]) => CouncilMerged[];
  riskOf: (input: CouncilRiskInput) => string | undefined;
};

export class Panel {
  /** Each culprit commit's files, read once. */
  private readonly culpritFiles = new Map<string, string[]>();
  /** When each lane task a usage or rate limit stopped may start again. */
  private readonly limitedUntil = new Map<string, number>();
  /** Per-task company/model metadata fallback when `review_tasks` predates the council migration. */
  private readonly taskMeta = new Map<string, { company: AiCompany; model: string }>();
  /** Per-check proof metadata fallback when `review_checks` predates the council/batch migrations. */
  private readonly checkMeta = new Map<
    string,
    { kind: "breaker" | "check"; company?: AiCompany; model?: string; repro?: Repro; checkId?: string; blocking?: boolean; outOfScope?: boolean; duplicateOf?: string }
  >();
  /** Saved round context per patch for retries/respawns. */
  private readonly contexts = new Map<string, RoundContext>();
  private hasTaskMetaCache: boolean | undefined;
  private hasTaskHeadCache: boolean | undefined;
  private hasCheckMetaCache: boolean | undefined;
  private hasCheckBatchMetaCache: boolean | undefined;
  private hasProfilesTableCache: boolean | undefined;

  constructor(private readonly g: PanelGate) {}

  private get db(): Database {
    return this.g.db;
  }

  private get host(): CouncilHost {
    return this.g.host;
  }

  private hasTaskMeta(): boolean {
    if (this.hasTaskMetaCache === undefined) {
      const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(review_tasks)").all().map((c) => c.name);
      this.hasTaskMetaCache = cols.includes("company") && cols.includes("model");
    }
    return this.hasTaskMetaCache;
  }

  private hasTaskHead(): boolean {
    if (this.hasTaskHeadCache === undefined) {
      const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(review_tasks)").all().map((c) => c.name);
      this.hasTaskHeadCache = cols.includes("head_sha");
    }
    return this.hasTaskHeadCache;
  }

  private hasCheckMeta(): boolean {
    if (this.hasCheckMetaCache === undefined) {
      const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(review_checks)").all().map((c) => c.name);
      this.hasCheckMetaCache = cols.includes("kind") && cols.includes("company") && cols.includes("model") && cols.includes("repro");
    }
    return this.hasCheckMetaCache;
  }

  private hasCheckBatchMeta(): boolean {
    if (this.hasCheckBatchMetaCache === undefined) {
      const cols = this.db.query<{ name: string }, []>("PRAGMA table_info(review_checks)").all().map((c) => c.name);
      this.hasCheckBatchMetaCache =
        cols.includes("check_id") && cols.includes("blocking") && cols.includes("out_of_scope") && cols.includes("duplicate_of");
    }
    return this.hasCheckBatchMetaCache;
  }

  private hasProfilesTable(): boolean {
    if (this.hasProfilesTableCache === undefined) {
      this.hasProfilesTableCache = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profiles'").get() !== null;
    }
    return this.hasProfilesTableCache;
  }

  /** The reviewers the person picked for `change`'s bot, one per company: never a model nobody picked. */
  private reviewers(change: Change): CouncilMember[] {
    return chosenMembers(this.host.reviewModels?.(change.projectRef, change.workstreamId) ?? []);
  }

  private resolveProfile(member: CouncilMember): string | undefined {
    const on: RunsOn = { model: member.model, fast: false, effort: member.effort };
    if (this.host.profileFor) return this.host.profileFor(on);
    if (this.hasProfilesTable()) {
      try {
        return profileFor(this.db, on, isoMs(this.g.train.nowMs()));
      } catch {}
    }
    return undefined;
  }

  private metaForTask(taskId: string, lane: CouncilLane, rowCompany?: string | null, rowModel?: string | null): { company: AiCompany; model: string } {
    const cached = this.taskMeta.get(taskId);
    const view = this.host.task(taskId) as CouncilTaskView | undefined;
    const model = rowModel ?? cached?.model ?? view?.model ?? "";
    const company: AiCompany =
      (rowCompany === "claude" || rowCompany === "google" || rowCompany === "openai" ? rowCompany : undefined) ??
      cached?.company ??
      view?.company ??
      (isCompanyLane(lane) ? lane : model ? familyOf(model) : "claude");
    return { company, model };
  }

  /** The patch's panel, once decided (legacy ExtraLane view); undefined for a patch that has none. */
  row(changeId: string, patchId: string): PanelRow | undefined {
    const r = this.db
      .query<{ lanes: string; why: string; note: string | null }, [string, string]>("SELECT lanes, why, note FROM review_panels WHERE change_id = ?1 AND patch_id = ?2")
      .get(changeId, patchId);
    if (!r) return undefined;
    const lanes = r.lanes.split(",").filter((l): l is ExtraLane => (EXTRA_LANES as readonly string[]).includes(l));
    return { lanes, why: r.why, ...(r.note !== null ? { note: r.note } : {}) };
  }

  /** The patch's council (or single low-risk reviewer) row; undefined for a patch with none (or a legacy panel). */
  councilRow(changeId: string, patchId: string): CouncilRow | undefined {
    const r = this.db
      .query<{ lanes: string; why: string; note: string | null }, [string, string]>("SELECT lanes, why, note FROM review_panels WHERE change_id = ?1 AND patch_id = ?2")
      .get(changeId, patchId);
    if (!r) return undefined;
    const lanes = r.lanes.split(",").filter((l): l is CouncilLane => isCouncilLane(l));
    const isSingle = r.why === "" && lanes.length === 1 && (lanes[0] === "reviewer" || isCompanyLane(lanes[0]));
    if (!isSingle && !lanes.some((l) => isCompanyLane(l))) return undefined;
    const mode: "council" | "single" = isSingle ? "single" : "council";
    return { lanes, mode, why: r.why, ...(r.note !== null ? { note: r.note } : {}) };
  }

  /** The patch's lane tasks (including retry reviewers when `lane === "reviewer"`), oldest first, excluding proof tasks. */
  private tasks(changeId: string, patchId: string, lane: CouncilLane): { taskId: string; role: string; company?: string | null; model?: string | null }[] {
    const laneCond = lane === "reviewer" ? "(lane = ?3 OR lane IS NULL)" : "lane = ?3";
    const notProof = lane === "check" ? "" : " AND task_id NOT IN (SELECT check_task FROM review_checks WHERE check_task IS NOT NULL)";
    if (this.hasTaskMeta()) {
      return this.db
        .query<{ task_id: string; role: string; company: string | null; model: string | null }, [string, string, string]>(
          `SELECT task_id, role, company, model FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND ${laneCond}${notProof} ORDER BY rowid`,
        )
        .all(changeId, patchId, lane)
        .map((r) => ({ taskId: r.task_id, role: r.role, company: r.company, model: r.model }));
    }
    return this.db
      .query<{ task_id: string; role: string }, [string, string, string]>(
        `SELECT task_id, role FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND ${laneCond}${notProof} ORDER BY rowid`,
      )
      .all(changeId, patchId, lane)
      .map((r) => ({ taskId: r.task_id, role: r.role }));
  }

  private bound(taskId: string, patchId: string): boolean {
    return this.db.query("SELECT 1 FROM review_bindings WHERE task_id = ?1 AND patch_id = ?2 LIMIT 1").get(taskId, patchId) !== null;
  }

  private live(taskId: string): boolean {
    const t = this.g.host.task(taskId);
    return t === undefined || !["done", "failed", "cancelled"].includes(t.state);
  }

  /** The newest verdict `taskId` bound to the patch, its findings, resolved answers, and optional company/model metadata. */
  private verdictDetails(taskId: string, patchId: string): { findings: ReviewFinding[]; resolved?: MustFixAnswer[]; company?: AiCompany; model?: string } | undefined {
    const b = this.db
      .query<{ pr_head_sha: string }, [string, string]>("SELECT pr_head_sha FROM review_bindings WHERE task_id = ?1 AND patch_id = ?2 ORDER BY rowid DESC LIMIT 1")
      .get(taskId, patchId);
    if (!b) return undefined;
    const row = this.db
      .query<{ data: string }, [string, string]>("SELECT data FROM review_verdicts WHERE task_id = ?1 AND sha = ?2 ORDER BY n DESC LIMIT 1")
      .get(taskId, b.pr_head_sha);
    try {
      const v = row
        ? (JSON.parse(row.data) as { findings?: ReviewFinding[]; resolved?: MustFixAnswer[]; blocking?: number; summary?: string; company?: unknown; model?: unknown })
        : undefined;
      const company = v?.company === "claude" || v?.company === "google" || v?.company === "openai" ? v.company : undefined;
      const model = typeof v?.model === "string" && v.model ? v.model : undefined;
      const resolved = Array.isArray(v?.resolved) && v.resolved.length > 0 ? v.resolved : undefined;
      if (Array.isArray(v?.findings)) {
        return {
          findings: v.findings,
          ...(resolved ? { resolved } : {}),
          ...(company ? { company } : {}),
          ...(model ? { model } : {}),
        };
      }
      if ((v?.blocking ?? 0) > 0) {
        return {
          findings: [{ severity: "blocking", claim: oneLine(v?.summary ?? "", 1000) || "(no summary)" }],
          ...(resolved ? { resolved } : {}),
          ...(company ? { company } : {}),
          ...(model ? { model } : {}),
        };
      }
      return { findings: [], ...(resolved ? { resolved } : {}), ...(company ? { company } : {}), ...(model ? { model } : {}) };
    } catch {}
    return { findings: [] };
  }

  private verdictOf(taskId: string, patchId: string): ReviewFinding[] | undefined {
    return this.verdictDetails(taskId, patchId)?.findings;
  }

  /** Every lane's verdict on the patch (legacy LaneVerdict list). */
  private verdicts(changeId: string, patchId: string): LaneVerdict[] {
    const rows = this.db
      .query<{ task_id: string; lane: string | null }, [string, string]>(
        `SELECT DISTINCT t.task_id, t.lane FROM review_tasks t JOIN review_bindings b ON b.task_id = t.task_id
           WHERE t.change_id = ?1 AND b.patch_id = ?2 AND t.role NOT IN ('resolved', 'superseded') AND COALESCE(t.lane, 'reviewer') != 'check'
           ORDER BY t.rowid`,
      )
      .all(changeId, patchId);
    return rows.map((r) => ({ taskId: r.task_id, lane: laneOf(r.lane), findings: this.verdictOf(r.task_id, patchId) ?? [] }));
  }

  /** Every council member/breaker lane's verdict on the patch, tagged with company and model (excluding proof tasks). */
  private councilVerdicts(changeId: string, patchId: string): CouncilVerdict[] {
    const notProof = "AND t.task_id NOT IN (SELECT check_task FROM review_checks WHERE check_task IS NOT NULL)";
    const rows = this.hasTaskMeta()
      ? this.db
          .query<{ task_id: string; lane: string | null; company: string | null; model: string | null }, [string, string]>(
            `SELECT DISTINCT t.task_id, t.lane, t.company, t.model FROM review_tasks t JOIN review_bindings b ON b.task_id = t.task_id
               WHERE t.change_id = ?1 AND b.patch_id = ?2 AND t.role NOT IN ('resolved', 'superseded') AND COALESCE(t.lane, 'reviewer') != 'check' ${notProof}
               ORDER BY t.rowid`,
          )
          .all(changeId, patchId)
      : this.db
          .query<{ task_id: string; lane: string | null }, [string, string]>(
            `SELECT DISTINCT t.task_id, t.lane FROM review_tasks t JOIN review_bindings b ON b.task_id = t.task_id
               WHERE t.change_id = ?1 AND b.patch_id = ?2 AND t.role NOT IN ('resolved', 'superseded') AND COALESCE(t.lane, 'reviewer') != 'check' ${notProof}
               ORDER BY t.rowid`,
          )
          .all(changeId, patchId)
          .map((r) => ({ ...r, company: null as string | null, model: null as string | null }));
    return rows.map((r) => {
      const lane = councilLaneOf(r.lane);
      const details = this.verdictDetails(r.task_id, patchId);
      const meta = this.metaForTask(r.task_id, lane, r.company, r.model);
      const company = details?.company ?? meta.company;
      const model = details?.model ?? (meta.model || undefined);
      return {
        taskId: r.task_id,
        lane,
        company,
        ...(model ? { model } : {}),
        findings: details?.findings ?? [],
        ...(details?.resolved ? { resolved: details.resolved } : {}),
      };
    });
  }

  private checks(): CheckAnswer[] {
    return this.db
      .query<{ task_id: string; n: number; outcome: string | null; why: string | null }, []>("SELECT task_id, n, outcome, why FROM review_checks")
      .all()
      .map((r) => ({
        taskId: r.task_id,
        n: r.n,
        ...(r.outcome === "upheld" || r.outcome === "refuted" ? { outcome: r.outcome } : {}),
        ...(r.why !== null ? { why: r.why } : {}),
      }));
  }

  private proofAnswers(): ProofAnswer[] {
    if (this.hasCheckMeta() && this.hasCheckBatchMeta()) {
      return this.db
        .query<
          {
            task_id: string;
            n: number;
            kind: string | null;
            company: string | null;
            model: string | null;
            outcome: string | null;
            blocking: number | null;
            out_of_scope: number | null;
            duplicate_of: string | null;
            why: string | null;
            repro: string | null;
          },
          []
        >("SELECT task_id, n, kind, company, model, outcome, blocking, out_of_scope, duplicate_of, why, repro FROM review_checks")
        .all()
        .map((r) => {
          let repro: Repro | undefined;
          if (r.repro) {
            try {
              repro = JSON.parse(r.repro) as Repro;
            } catch {}
          }
          const company = r.company === "claude" || r.company === "google" || r.company === "openai" ? r.company : undefined;
          return {
            taskId: r.task_id,
            n: r.n,
            ...(r.kind === "breaker" || r.kind === "check" ? { kind: r.kind } : {}),
            ...(company ? { company } : {}),
            ...(r.model ? { model: r.model } : {}),
            ...(r.outcome === "upheld" || r.outcome === "refuted" ? { outcome: r.outcome } : {}),
            ...(r.blocking !== null ? { blocking: r.blocking !== 0 } : {}),
            ...(r.out_of_scope === 1 ? { outOfScope: true } : {}),
            ...(r.duplicate_of !== null ? { duplicateOf: r.duplicate_of } : {}),
            ...(r.why !== null ? { why: r.why } : {}),
            ...(repro ? { repro } : {}),
          };
        });
    }
    if (this.hasCheckMeta()) {
      return this.db
        .query<
          { task_id: string; n: number; kind: string | null; company: string | null; model: string | null; outcome: string | null; why: string | null; repro: string | null },
          []
        >("SELECT task_id, n, kind, company, model, outcome, why, repro FROM review_checks")
        .all()
        .map((r) => {
          let repro: Repro | undefined;
          if (r.repro) {
            try {
              repro = JSON.parse(r.repro) as Repro;
            } catch {}
          }
          const company = r.company === "claude" || r.company === "google" || r.company === "openai" ? r.company : undefined;
          const meta = this.checkMeta.get(`${r.task_id}#${r.n}`);
          return {
            taskId: r.task_id,
            n: r.n,
            ...(r.kind === "breaker" || r.kind === "check" ? { kind: r.kind } : {}),
            ...(company ? { company } : {}),
            ...(r.model ? { model: r.model } : {}),
            ...(r.outcome === "upheld" || r.outcome === "refuted" ? { outcome: r.outcome } : {}),
            ...(meta?.blocking !== undefined ? { blocking: meta.blocking } : {}),
            ...(meta?.outOfScope === true ? { outOfScope: true } : {}),
            ...(meta?.duplicateOf !== undefined ? { duplicateOf: meta.duplicateOf } : {}),
            ...(r.why !== null ? { why: r.why } : {}),
            ...(repro ? { repro } : {}),
          };
        });
    }
    return this.checks().map((c) => {
      const meta = this.checkMeta.get(`${c.taskId}#${c.n}`);
      return {
        ...c,
        ...(meta?.kind ? { kind: meta.kind } : {}),
        ...(meta?.company ? { company: meta.company } : {}),
        ...(meta?.model ? { model: meta.model } : {}),
        ...(meta?.blocking !== undefined ? { blocking: meta.blocking } : {}),
        ...(meta?.outOfScope === true ? { outOfScope: true } : {}),
        ...(meta?.duplicateOf !== undefined ? { duplicateOf: meta.duplicateOf } : {}),
        ...(meta?.repro ? { repro: meta.repro } : {}),
      };
    });
  }

  /** The patch's findings merged (legacy). */
  merged(changeId: string, patchId: string): Merged[] {
    return mergeFindings(this.verdicts(changeId, patchId), this.checks());
  }

  /** Merges council verdicts using `panel_rules.mergeCouncil` when present, else a compatible local fallback. */
  private mergeCouncilVerdicts(
    verdicts: CouncilVerdict[],
    proofs: ProofAnswer[],
    opts?: MergeCouncilOptions,
  ): CouncilMerged[] {
    const ext = panelRules as RulesExt;
    if (typeof ext.mergeCouncil === "function") {
      return ext.mergeCouncil(verdicts, proofs, opts);
    }
    return fallbackMergeCouncil(verdicts, proofs, opts);
  }

  private proofPending(merged: CouncilMerged[]): CouncilMerged[] {
    const ext = panelRules as RulesExt;
    if (typeof ext.needsProof === "function") return ext.needsProof(merged);
    return merged.filter((m) => m.why === "checking");
  }

  /** One lane's rows on the patch, oldest first: its tasks, and the row that holds it. */
  private laneRows(changeId: string, patchId: string, lane: CouncilLane): { taskId: string; role: string; company?: string | null; model?: string | null }[] {
    return this.tasks(changeId, patchId, lane).filter((t) => LANE_ROLES.includes(t.role) || (lane === "reviewer" && t.role === "reviewer"));
  }

  /**
   * How a lane stands on the patch: reported (its newest task bound a verdict, or an earlier task bound a verdict
   * after the newest task ended without one), held (why), or neither yet.
   */
  private standing(changeId: string, patchId: string, lane: CouncilLane): { reported: boolean; held?: string } {
    const rows = this.laneRows(changeId, patchId, lane);
    const tasks = rows.filter((t) => isTask(t.taskId));
    const newest = tasks.at(-1);
    if (newest !== undefined) {
      if (this.bound(newest.taskId, patchId)) return { reported: true };
      if (this.live(newest.taskId)) {
        if (!rows.some((t) => HELD_ROLES.includes(t.role))) return { reported: false };
        return { reported: false, held: this.heldWhy(rows.filter((t) => t.role === "panel" || t.role === "dropped")) };
      }
      // Newest try ended without a verdict: if an earlier try already bound a verdict, resolve with it (no deadlock).
      if (tasks.some((t) => this.bound(t.taskId, patchId))) return { reported: true };
    }
    if (!rows.some((t) => HELD_ROLES.includes(t.role))) return { reported: false };
    return { reported: false, held: this.heldWhy(rows.filter((t) => t.role === "panel" || t.role === "dropped")) };
  }

  /** Whether any live started non-check council/panel task on `patchId` outside `knownLanes` has not bound a verdict. */
  private hasUnreportedStartedTask(changeId: string, patchId: string, knownLanes: readonly string[]): boolean {
    const started = this.db
      .query<{ task_id: string; lane: string | null }, [string, string]>(
        `SELECT task_id, lane FROM review_tasks
           WHERE change_id = ?1 AND patch_id = ?2
             AND role IN ('panel', 'panel_limited')
             AND COALESCE(lane, 'reviewer') != 'check'
             AND task_id NOT IN (SELECT check_task FROM review_checks WHERE check_task IS NOT NULL)`,
      )
      .all(changeId, patchId);
    for (const t of started) {
      if (!isTask(t.task_id)) continue;
      if (t.lane !== null && knownLanes.includes(t.lane)) continue;
      if (!this.bound(t.task_id, patchId) && this.live(t.task_id)) return true;
    }
    return false;
  }

  /** Why a held lane couldn't run, from its last task's end; a lane that never had one couldn't start. */
  private heldWhy(tasks: { taskId: string }[]): string {
    const last = tasks.filter((t) => isTask(t.taskId)).at(-1);
    if (last === undefined) return "it couldn't start";
    const t = this.g.host.task(last.taskId);
    const tries = `${tasks.length} ${tasks.length === 1 ? "try" : "tries"}`;
    if (t?.state !== "failed") return `${last.taskId} ended without a verdict, ${tries}`;
    const said = oneLine((t.resultTail ?? "").replace(/^\[[a-z_]+\] /gm, "").trim().split("\n").filter(Boolean).at(-1) ?? "", 200);
    return said ? `${last.taskId} failed: ${said}` : `${last.taskId} failed, ${tries}`;
  }

  /** Why a lane that just failed to start holds the PR: its last task's end, or that it couldn't start at all. */
  private notStarted(changeId: string, patchId: string, lane: CouncilLane): string {
    const tasks = this.laneRows(changeId, patchId, lane).filter((t) => t.role === "panel" && isTask(t.taskId));
    return tasks.length > 0 ? this.heldWhy(tasks) : "it couldn't start";
  }

  /** Whether each lane of the patch's panel bound a verdict to it; a held lane didn't. */
  private reported(changeId: string, patchId: string): boolean {
    const row = this.row(changeId, patchId);
    if (!row) return false;
    return row.lanes.every((lane) => this.standing(changeId, patchId, lane).reported) && !this.hasUnreportedStartedTask(changeId, patchId, row.lanes);
  }

  /** Where the patch's legacy panel stands; undefined for a patch with none. */
  state(changeId: string, patchId: string): PanelState | undefined {
    const row = this.row(changeId, patchId);
    if (!row) return undefined;
    const merged = this.merged(changeId, patchId);
    const missing: Missing[] = [];
    let concluded = true;
    for (const lane of row.lanes) {
      const s = this.standing(changeId, patchId, lane);
      if (s.reported) continue;
      if (s.held !== undefined) missing.push({ lane, why: s.held });
      else concluded = false;
    }
    if (this.hasUnreportedStartedTask(changeId, patchId, row.lanes)) concluded = false;
    const checked = needsCheck(merged).length === 0;
    return { settled: concluded && checked, complete: concluded && missing.length === 0 && checked, missing, merged, blocks: merged.some((m) => m.counts) };
  }

  /** Where the patch's council (or low-risk single reviewer) stands; undefined when none started on `patchId`. */
  stateCouncil(changeId: string, patchId: string, opts?: MergeCouncilOptions): CouncilState | undefined {
    const row = this.councilRow(changeId, patchId);
    if (!row) return undefined;
    const verdicts = this.councilVerdicts(changeId, patchId);
    const proofs = this.proofAnswers();
    const ctx = this.contexts.get(this.contextKey(changeId, patchId));
    const companyCount = row.lanes.filter((l) => isCompanyLane(l)).length;
    const merged = this.mergeCouncilVerdicts(verdicts, proofs, {
      connectedCompanies:
        opts?.connectedCompanies ??
        (ctx !== undefined ? Math.max(ctx.connectedCompanies - droppedCompanies(this.db, changeId, patchId).size, 1) : Math.max(companyCount, 1)),
      ...opts,
    });
    const missing: { lane: CouncilLane; why: string }[] = [];
    const lanes: CouncilLaneStatus[] = [];
    let concluded = true;
    for (const lane of row.lanes) {
      const s = this.standing(changeId, patchId, lane);
      const rows = this.laneRows(changeId, patchId, lane).filter((t) => isTask(t.taskId));
      const boundRow = [...rows].reverse().find((t) => this.bound(t.taskId, patchId));
      const latest = boundRow ?? rows.at(-1);
      const planned = ctx?.members.get(lane);
      const meta = latest ? this.metaForTask(latest.taskId, lane, latest.company, latest.model) : undefined;
      const company: AiCompany = meta?.company ?? planned?.company ?? (isCompanyLane(lane) ? lane : "claude");
      const model = meta?.model || planned?.model || "";
      let verdict: "approved" | "blocked" | "reviewing" = "reviewing";
      if (s.reported && boundRow) {
        const v = verdicts.find((x) => x.taskId === boundRow.taskId);
        verdict =
          v?.findings.some((f) => f.severity === "blocking") || v?.resolved?.some((r) => r.status === "open")
            ? "blocked"
            : "approved";
      } else if (s.held !== undefined) {
        missing.push({ lane, why: s.held });
      } else {
        concluded = false;
      }
      lanes.push({
        lane,
        company,
        model,
        ...(latest ? { taskId: latest.taskId } : {}),
        verdict,
      });
    }
    if (this.hasUnreportedStartedTask(changeId, patchId, row.lanes)) concluded = false;
    const checked = this.proofPending(merged).length === 0;
    return {
      mode: row.mode,
      settled: concluded && checked,
      complete: concluded && missing.length === 0 && checked,
      missing,
      lanes,
      merged,
      blocks: merged.some((m) => m.counts),
      ...(row.why ? { why: row.why } : {}),
      ...(row.note ? { note: row.note } : {}),
    };
  }

  /**
   * Starts the review council (or single strongest reviewer on a low-risk PR) on `patchId`.
   * Returns `true` when it spawned the round's member(s), `false` if this patch already started.
   */
  async startCouncil(change: Change, patchId: string, opts: CouncilStartOpts): Promise<boolean> {
    if (this.councilRow(change.changeId, patchId)) return false;
    const picked = this.reviewers(change);
    const pull = await this.pull(change);
    const body = opts.body !== undefined ? opts.body : pull?.body;
    const goal = opts.goal ?? this.host.workstreamGoal?.(change.workstreamId);

    let mode: "council" | "single";
    let why = "";
    let members: CouncilMember[] = [];
    let withBreaker = false;
    let reviewedSha = opts.reviewedSha;

    const earlier = this.db
      .query<{ patch_id: string; why: string }, [string, string]>(
        "SELECT patch_id, why FROM review_panels WHERE change_id = ?1 AND patch_id != ?2 ORDER BY rowid DESC LIMIT 1",
      )
      .get(change.changeId, patchId);

    if (change.urgent === true) {
      mode = "single";
      why = "";
      members = [lowRiskReviewer(models)];
      withBreaker = false;
      reviewedSha = opts.round > 1 && !opts.fresh ? (reviewedSha ?? this.reviewedBefore(change.changeId, patchId)) : undefined;
    } else if (opts.round > 1 && !opts.fresh) {
      const blockedCompanies = opts.blockedCompanies ?? (earlier ? this.blockedCompaniesOf(change.changeId, earlier.patch_id) : []);
      if (blockedCompanies.length > 0 && (earlier === null || earlier.why !== "")) {
        mode = "council";
        why = earlier?.why || "blocking findings from the previous round";
        members = picked.filter((m) => blockedCompanies.includes(m.company));
        if (members.length === 0) members = picked.slice(0, 1);
      } else {
        mode = earlier && earlier.why !== "" ? "council" : "single";
        why = mode === "council" ? earlier!.why : "";
        members = picked.slice(0, 1);
      }
      reviewedSha = reviewedSha ?? this.reviewedBefore(change.changeId, patchId);
    } else {
      const risky = await this.risk(change, body);
      const plan = councilPlan(picked, risky !== undefined);
      mode = risky !== undefined ? "council" : "single";
      why = risky ?? "";
      members = plan.members;
      withBreaker = plan.breaker;
      reviewedSha = undefined;
    }

    const memberLane = (m: CouncilMember): CouncilLane => (mode === "single" ? "reviewer" : m.company);
    const plannedLanes: CouncilLane[] =
      members.length === 0 ? ["reviewer"] : [...members.map(memberLane), ...(withBreaker ? (["breaker"] as const) : [])];
    const memberByLane = new Map<CouncilLane, CouncilMember>();
    for (const m of members) memberByLane.set(memberLane(m), m);
    if (withBreaker && members[0]) memberByLane.set("breaker", members[0]);

    const ctx: RoundContext = {
      mode,
      connectedCompanies: picked.length,
      body,
      ...(goal !== undefined ? { goal } : {}),
      ...(reviewedSha !== undefined ? { reviewedSha } : {}),
      earlierMustFixes: opts.earlierMustFixes,
      repros: opts.repros,
      members: memberByLane,
    };
    this.contexts.set(this.contextKey(change.changeId, patchId), ctx);

    this.db
      .query("INSERT OR IGNORE INTO review_panels (change_id, patch_id, lanes, why, note) VALUES (?1, ?2, ?3, ?4, ?5)")
      .run(change.changeId, patchId, plannedLanes.join(","), mode === "single" || members.length === 0 ? "" : why, null);
    if (members.length === 0) {
      await this.hold(change, patchId, "reviewer", NO_PICK);
      return true;
    }

    const activeLanes: CouncilLane[] = [...plannedLanes];
    const notes: string[] = [];
    const set = this.g.train.prompts.current(change.projectRef);
    const revert = this.g.train.records.revertIn(change.repo, change.prNumber);

    for (const member of members) {
      const lane = memberLane(member);
      const prompt = memberPrompt(set, change, {
        mode,
        ...(goal !== undefined ? { goal } : {}),
        steps: this.host.workstreamSteps?.(change.workstreamId) ?? [],
        body,
        ...(reviewedSha !== undefined ? { reviewedSha } : {}),
        earlierMustFixes: opts.earlierMustFixes,
        repros: opts.repros,
        ...(revert !== undefined ? { revert } : {}),
      });
      const title = mode === "single" ? reviewTitle(pull?.title, change.prNumber) : councilTitle(pull?.title, change.prNumber, member.companyName);
      const first = await this.spawnCouncilTask(change, patchId, lane, title, prompt, member);
      if (first.ok) continue;
      if (first.unavailable) markOut(this.db, change.changeId, patchId, member.company);
      if (first.unavailable && activeLanes.filter((l) => isCompanyLane(l)).length > 1) {
        const idx = activeLanes.indexOf(lane);
        if (idx >= 0) activeLanes.splice(idx, 1);
        notes.push(`${member.companyName} wasn't available, so the council ran without it.`);
        continue;
      }
      if (first.unavailable) {
        // The only reviewer can't sign in: another picked model reviews instead, never the same one again.
        let instead: CouncilMember | undefined;
        for (const other of mode === "single" ? picked.filter((m) => m.model !== member.model) : []) {
          const res = await this.spawnCouncilTask(change, patchId, lane, title, prompt, other);
          if (res.ok) {
            instead = other;
            break;
          }
          if (res.unavailable) markOut(this.db, change.changeId, patchId, other.company);
        }
        if (instead !== undefined) {
          memberByLane.set(lane, instead);
          notes.push(`${member.companyName} wasn't available, so ${instead.modelName} reviewed instead.`);
        } else await this.hold(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
        continue;
      }
      const second = await this.spawnCouncilTask(change, patchId, lane, title, prompt, member);
      if (second.ok) continue;
      if (second.unavailable) markOut(this.db, change.changeId, patchId, member.company);
      if (second.unavailable && activeLanes.filter((l) => isCompanyLane(l)).length > 1) {
        const idx = activeLanes.indexOf(lane);
        if (idx >= 0) activeLanes.splice(idx, 1);
        notes.push(`${member.companyName} wasn't available, so the council ran without it.`);
        continue;
      }
      await this.hold(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
    }

    // If a multi-company council shrank down to 1 connected company at spawn time, add the breaker lane.
    const activeCompanies = activeLanes.filter((l) => isCompanyLane(l));
    if (mode === "council" && members.length > 1 && activeCompanies.length === 1 && !activeLanes.includes("breaker")) {
      activeLanes.push("breaker");
      const fallback = memberByLane.get(activeCompanies[0]!) ?? members[0];
      if (fallback) memberByLane.set("breaker", fallback);
      withBreaker = true;
    }

    if (withBreaker && activeLanes.includes("breaker")) {
      const breakerMember = memberByLane.get("breaker") ?? members[0]!;
      const prompt = this.breakerPrompt(set, change, {
        ...(goal !== undefined ? { goal } : {}),
        body,
        ...(reviewedSha !== undefined ? { reviewedSha } : {}),
        ...(revert !== undefined ? { revert } : {}),
      });
      const title = testingTitle(pull?.title, change.prNumber);
      const first = await this.spawnCouncilTask(change, patchId, "breaker", title, prompt, breakerMember);
      if (!first.ok) {
        const second = await this.spawnCouncilTask(change, patchId, "breaker", title, prompt, breakerMember);
        if (!second.ok) await this.hold(change, patchId, "breaker", this.notStarted(change.changeId, patchId, "breaker"));
      }
    }

    const note = notes.length > 0 ? notes.join(" ") : undefined;
    if (activeLanes.join(",") !== plannedLanes.join(",") || note !== undefined) {
      this.db
        .query("UPDATE review_panels SET lanes = ?3, note = ?4 WHERE change_id = ?1 AND patch_id = ?2")
        .run(change.changeId, patchId, activeLanes.join(","), note ?? null);
    }

    if (mode === "council") {
      this.g.note(
        change.changeId,
        `review council: ${activeLanes.map((l) => laneWord(l)).join(", ")}, as ${why}${note ? `; ${note}` : ""}`,
      );
    }
    return true;
  }

  /**
   * Advances the council on `patchId`: retries failed/limited member lanes, and once member lanes conclude,
   * spawns proof lanes (a different company's model for `check`, or a `breaker` when only one company is connected)
   * for any single-company blocker returned by `needsProof`.
   */
  async advanceCouncil(change: Change, patchId: string, opts?: MergeCouncilOptions): Promise<void> {
    const row = this.councilRow(change.changeId, patchId);
    if (!row) return;
    const picked = this.reviewers(change);
    const ctx = this.contexts.get(this.contextKey(change.changeId, patchId));
    const pull = await this.pull(change);
    const set = this.g.train.prompts.current(change.projectRef);

    for (const lane of row.lanes) {
      const rows = this.laneRows(change.changeId, patchId, lane);
      if (rows.some((t) => HELD_ROLES.includes(t.role))) continue;
      const tasks = rows.filter((t) => t.role === "panel" || t.role === "panel_limited");
      if (tasks.some((t) => this.bound(t.taskId, patchId))) continue;
      const last = tasks.at(-1);
      if (last === undefined) continue;
      const cant = this.cantRun(last);
      let member: CouncilMember | undefined;
      let reset: string | undefined;
      if (cant === undefined) {
        if (tasks.some((t) => this.live(t.taskId))) continue;
        if (tasks.filter((t) => t.role === "panel").length >= LANE_TRIES) {
          await this.giveUp(change, patchId, lane, this.heldWhy(tasks.filter((t) => t.role === "panel")));
          continue;
        }
        member = this.memberFor(lane, picked, ctx);
        if (member === undefined) {
          const why = unpicked(lane);
          if (!(await this.dropLane(change, patchId, lane, why, tasks))) await this.hold(change, patchId, lane, why);
          continue;
        }
      } else {
        const why = `${whose(lane)} ${last.taskId} ${cant.why}`;
        // A lane that can't run never holds the PR while another company's lane can decide it.
        if (await this.dropLane(change, patchId, lane, why, tasks)) continue;
        // The only lane left: another picked model takes it, never the one that couldn't run.
        const tried = new Set(tasks.map((t) => t.model).filter((m): m is string => typeof m === "string" && m !== ""));
        member = lane === "reviewer" ? picked.find((m) => !tried.has(m.model)) : undefined;
        if (member !== undefined) {
          // The company that couldn't run is out of the patch: no proof of the next pick's findings goes to it.
          const was = last.company ?? (last.model ? companyOf(last.model) : undefined);
          if (isCompanyLane(was) && was !== member.company) markOut(this.db, change.changeId, patchId, was);
          if (this.live(last.taskId)) await this.stop(change, last.taskId, `${capital(why)}, so ${member.modelName} reviews instead.`);
          this.g.note(change.changeId, `review: ${why}, so ${member.modelName} reviews instead`);
        } else if (cant.kind === "parked") {
          continue; // it goes on by itself once the limit resets
        } else if (cant.kind === "limited") {
          // Nothing else can review it: once the limit resets, its own pick again.
          if (this.g.train.nowMs() < (this.limitedUntil.get(last.taskId) ?? 0)) continue;
          member = this.memberFor(lane, picked, ctx);
          reset = why;
        }
        if (member === undefined) {
          await this.hold(change, patchId, lane, why);
          continue;
        }
      }
      const reviewed = ctx?.reviewedSha ?? this.reviewedBefore(change.changeId, patchId);
      const goal = ctx?.goal ?? this.host.workstreamGoal?.(change.workstreamId);
      const body = ctx?.body !== undefined ? ctx.body : pull?.body;
      const revert = this.g.train.records.revertIn(change.repo, change.prNumber);
      const prompt =
        lane === "breaker"
          ? this.breakerPrompt(set, change, { ...(goal !== undefined ? { goal } : {}), body, ...(reviewed !== undefined ? { reviewedSha: reviewed } : {}), ...(revert !== undefined ? { revert } : {}) })
          : memberPrompt(set, change, {
              mode: row.mode,
              ...(goal !== undefined ? { goal } : {}),
              steps: this.host.workstreamSteps?.(change.workstreamId) ?? [],
              body,
              ...(reviewed !== undefined ? { reviewedSha: reviewed } : {}),
              earlierMustFixes: ctx?.earlierMustFixes ?? [],
              repros: ctx?.repros ?? [],
              ...(revert !== undefined ? { revert } : {}),
            });
      const title =
        lane === "breaker"
          ? testingTitle(pull?.title, change.prNumber)
          : row.mode === "single"
            ? reviewTitle(pull?.title, change.prNumber)
            : councilTitle(pull?.title, change.prNumber, member.companyName);
      const res = await this.spawnCouncilTask(change, patchId, lane, title, prompt, member);
      if (!res.ok) await this.giveUp(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
      else if (reset !== undefined && res.taskId !== undefined) this.g.note(change.changeId, `review: ${reset}; it has reset: ${res.taskId} reviews it now`);
    }

    // Wait until every member lane has reported (or been held) so cross-company agreement resolves before spawning proofs.
    const lanesConcluded = (this.councilRow(change.changeId, patchId) ?? row).lanes.every((lane) => {
      const s = this.standing(change.changeId, patchId, lane);
      return s.reported || s.held !== undefined;
    });
    if (lanesConcluded) {
      const state = this.stateCouncil(change.changeId, patchId, opts);
      if (state) {
        const pending = this.proofPending(state.merged as CouncilMerged[]);
        // Never a company whose lane was dropped as it couldn't run: its proof would wait on it as long.
        const out = droppedCompanies(this.db, change.changeId, patchId);
        const checkers = (picked.length > 0 ? picked : [...new Set(ctx?.members.values() ?? [])]).filter((m) => !out.has(m.company));
        if (pending.length > 0) await this.proofBatch(change, patchId, pending, checkers, ctx);
      }
    }

    const held = this.stateCouncil(change.changeId, patchId, opts)?.missing[0];
    if (held !== undefined && this.g.lastError(change.changeId)?.startsWith("review ")) {
      this.g.note(change.changeId, heldLine(held.lane, held.why));
    }
  }

  /**
   * Decides the patch's legacy panel when its reviewer starts a full review: a row, and its lanes started.
   * Kept for callers still on the legacy `Panel.start` path.
   */
  async start(change: Change, patchId: string, body: string | null | undefined, reviewedSha: string | undefined): Promise<void> {
    if (this.row(change.changeId, patchId)) return;
    const earlier = this.db
      .query<{ patch_id: string }, [string, string]>("SELECT patch_id FROM review_panels WHERE change_id = ?1 AND patch_id != ?2 ORDER BY rowid DESC LIMIT 1")
      .get(change.changeId, patchId);
    let lanes: ExtraLane[];
    let why: string | undefined;
    const resolvedHere = this.db.query("SELECT 1 FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role = 'resolved' LIMIT 1").get(change.changeId, patchId) !== null;
    const later = earlier !== undefined && earlier !== null && !resolvedHere && this.reported(change.changeId, earlier.patch_id);
    if (later) {
      const merged = this.merged(change.changeId, earlier.patch_id);
      lanes = EXTRA_LANES.filter((lane) => merged.some((m) => m.counts && m.why !== "reviewer" && m.foundBy.includes(lane)));
      why = lanes.length > 0 ? "its own finding blocked the last head" : undefined;
    } else {
      const level = this.g.host.reviewLevel?.(change.projectRef) ?? "standard";
      const risky = level === "auto" ? await this.risk(change, body) : undefined;
      why = panelWhy(level, () => risky);
      lanes = [...EXTRA_LANES];
      reviewedSha = undefined;
    }
    if (why === undefined || lanes.length === 0) return;
    const second = this.g.host.secondOpinion?.(change.projectRef);
    let note: string | undefined;
    if (lanes.includes("second") && second?.profile === undefined) {
      lanes = lanes.filter((l) => l !== "second");
      note = second?.line ?? "No model can give one, so no second opinion.";
    }
    if (lanes.length === 0) return;
    this.db
      .query("INSERT OR IGNORE INTO review_panels (change_id, patch_id, lanes, why, note) VALUES (?1, ?2, ?3, ?4, ?5)")
      .run(change.changeId, patchId, lanes.join(","), why, note ?? null);
    this.g.note(change.changeId, `review panel: ${lanes.map((l) => LANE_WORDS[l]).join(" and ")} beside the reviewer, as ${why}${note ? `; ${note}` : ""}`);
    for (const lane of lanes) {
      if (await this.spawn(change, patchId, lane, reviewedSha, second?.profile)) continue;
      if (await this.spawn(change, patchId, lane, reviewedSha, second?.profile)) continue;
      await this.hold(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
    }
  }

  /** Why fleetd calls the council on this PR, from GitHub and bot instructions; undefined when low-risk. */
  async risk(change: Change, body: string | null | undefined): Promise<string | undefined> {
    const github = this.g.train.github;
    let files: MergeFile[] = [];
    let changedLines: number | undefined;
    try {
      files = (await github.pullFiles(change.repo, change.prNumber)) ?? [];
      const pull = (await github.pull(change.repo, change.prNumber)) as { additions?: unknown; deletions?: unknown };
      if (typeof pull.additions === "number" && typeof pull.deletions === "number") changedLines = pull.additions + pull.deletions;
    } catch (error) {
      console.warn(`reviews: the panel's risk of ${change.changeId} not read: ${(error as Error).message}`);
    }
    const unsure = unsureLine(body);
    const instructions = this.host.instructions?.(change.projectRef) ?? [];
    const input: CouncilRiskInput = {
      files,
      ...(changedLines !== undefined ? { changedLines } : {}),
      ...(unsure !== undefined ? { unsure } : {}),
      revertedFiles: await this.revertedFiles(change.repo),
      ...(instructions.length > 0 ? { instructions } : {}),
    };
    const ext = panelRules as RulesExt;
    return typeof ext.mergeCouncil === "function" ? ext.riskOf(input) : councilRiskOf(input);
  }

  /** The files of the commits the train reverted on `repo` in the last REVERT_DAYS days. */
  private async revertedFiles(repo: string): Promise<string[]> {
    let culprits: string[];
    try {
      culprits = this.db
        .query<{ culprit_sha: string }, [string, number]>("SELECT culprit_sha FROM train_reverts WHERE repo = ?1 AND at_ms >= ?2 ORDER BY at_ms DESC LIMIT " + REVERTS_READ)
        .all(repo, this.g.train.nowMs() - REVERT_DAYS * DAY_MS)
        .map((r) => r.culprit_sha);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const sha of culprits) {
      let files = this.culpritFiles.get(sha);
      if (files === undefined) {
        try {
          const r = await this.g.train.github.exchange("GET", `repos/${repo}/commits/${sha}`, "Accept: application/vnd.github+json");
          files = r.ok ? ((JSON.parse(r.text) as { files?: { filename?: unknown }[] }).files ?? []).flatMap((f) => (typeof f.filename === "string" ? [f.filename] : [])) : [];
        } catch {
          files = [];
        }
        this.culpritFiles.set(sha, files);
      }
      out.push(...files);
    }
    return out;
  }

  private breakerPrompt(
    set: PromptSetLike,
    change: Change,
    opts: {
      goal?: string;
      body?: string | null;
      reviewedSha?: string;
      finding?: ReviewFinding;
      findings?: readonly { id: string; finding: ReviewFinding }[];
      revert?: RevertOf;
    },
  ): string {
    const vars = { prUrl: change.prUrl, repo: change.repo, prNumber: change.prNumber, headSha: change.headSha };
    const parts = [set.render("review.breaker", vars), ...revertBar(set, opts.revert)];
    if (opts.goal) parts.push(`The order's goal: ${oneLine(opts.goal, 600)}`);
    if (opts.findings && opts.findings.length > 0) {
      parts.push(
        `Focus on proving whether each of these single-reviewer findings is a real bug at this head by writing and running a failing test (\`repro\`). Finish with the \`report\` tool passing one entry per finding id in \`checks\` (\`id\`, \`verdict\`: \`"upheld"\` or \`"refuted"\`, \`blocking\`: true or false, \`evidence\`, \`repro\` when reproduced, \`duplicateOf\` when two findings are the same bug, and \`outOfScope: true\` if real but outside the brief's goal). A finding blocks only when reproduced with a failing test.\n\n${checkFindingsText(opts.findings)}`,
      );
    } else if (opts.finding) {
      parts.push(
        `Focus on proving whether this single-reviewer finding is a real bug at this head by writing and running a failing test (\`repro\`). If you reproduce it, report it as blocking with its \`repro\`; if it is not reachable or cannot be reproduced, report 0 blocking findings and explain why.\n\n${findingText(opts.finding, undefined)}`,
      );
    }
    const unsure = unsureLine(opts.body);
    if (unsure !== undefined) parts.push(set.render("review.unsure", { unsure }));
    if (opts.reviewedSha !== undefined && opts.reviewedSha !== change.headSha) {
      parts.push(set.render("review.delta", { reviewedSha: opts.reviewedSha, headSha: change.headSha }));
    }
    return parts.join("\n\n");
  }

  /** Starts one legacy lane's task on the patch; false when it couldn't start. */
  private async spawn(change: Change, patchId: string, lane: ExtraLane, reviewedSha: string | undefined, secondProfile: string | undefined): Promise<boolean> {
    const set = this.g.train.prompts.current(change.projectRef);
    const pull = await this.pull(change);
    const body = pull?.body;
    const vars = { prUrl: change.prUrl, repo: change.repo, prNumber: change.prNumber, headSha: change.headSha };
    const revert = this.g.train.records.revertIn(change.repo, change.prNumber);
    let prompt: string;
    if (lane === "breaker") {
      const parts = [set.render("review.breaker", vars), ...revertBar(set, revert)];
      const unsure = unsureLine(body);
      if (unsure !== undefined) parts.push(set.render("review.unsure", { unsure }));
      if (reviewedSha !== undefined && reviewedSha !== change.headSha) parts.push(set.render("review.delta", { reviewedSha, headSha: change.headSha }));
      prompt = parts.join("\n\n");
    } else {
      prompt = `${reviewPrompt(set, change, reviewedSha, body, revert)}\n\n${set.render("review.second", {})}`;
    }
    const title = lane === "breaker" ? breakingTitle(pull?.title, change.prNumber) : secondTitle(pull?.title, change.prNumber);
    return this.start1(change, patchId, lane, title, prompt, lane === "second" ? secondProfile : undefined);
  }

  private async pull(change: Change): Promise<{ title: string; body?: string | null } | undefined> {
    try {
      return await this.g.train.github.pull(change.repo, change.prNumber);
    } catch {
      return undefined;
    }
  }

  private insertTask(
    taskId: string,
    changeId: string,
    patchId: string,
    lane: CouncilLane,
    company?: AiCompany,
    model?: string,
    headSha?: string,
  ): void {
    if (company && model) this.taskMeta.set(taskId, { company, model });
    if (this.hasTaskMeta() && this.hasTaskHead()) {
      this.db
        .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane, company, model, head_sha) VALUES (?1, ?2, 'panel', ?3, ?4, ?5, ?6, ?7)")
        .run(taskId, changeId, patchId, lane, company ?? null, model ?? null, headSha ?? null);
    } else if (this.hasTaskMeta()) {
      this.db
        .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane, company, model) VALUES (?1, ?2, 'panel', ?3, ?4, ?5, ?6)")
        .run(taskId, changeId, patchId, lane, company ?? null, model ?? null);
    } else if (this.hasTaskHead()) {
      this.db
        .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane, head_sha) VALUES (?1, ?2, 'panel', ?3, ?4, ?5)")
        .run(taskId, changeId, patchId, lane, headSha ?? null);
    } else {
      this.db
        .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'panel', ?3, ?4)")
        .run(taskId, changeId, patchId, lane);
    }
  }

  private async spawnCouncilTask(
    change: Change,
    patchId: string,
    lane: CouncilLane,
    title: string,
    prompt: string,
    member: CouncilMember,
  ): Promise<{ ok: boolean; taskId?: string; unavailable?: boolean }> {
    const profile = this.resolveProfile(member);
    const spawn: CouncilReviewSpawn = {
      projectRef: change.projectRef,
      by: this.g.by,
      workstreamId: change.workstreamId,
      title,
      prompt,
      pr: change.prUrl,
      ...(profile !== undefined ? { profile } : {}),
      model: member.model,
      reasoning: member.effort,
      company: member.company,
      lane,
    };
    let task: TaskView;
    try {
      task = await this.g.host.spawnReview(spawn);
    } catch (error) {
      const msg = (error as Error).message;
      this.g.note(change.changeId, `review council: ${laneWord(lane)} didn't start: ${msg}`);
      return { ok: false, unavailable: providerUnavailable(msg) };
    }
    if (task.state === "failed") {
      const tail = task.resultTail ?? "";
      this.g.note(change.changeId, `review council: ${laneWord(lane)} ${task.taskId} failed to start: ${tail}`);
      if (lane !== "check" && task.taskId !== "") this.insertTask(task.taskId, change.changeId, patchId, lane, member.company, member.model, change.headSha);
      return { ok: false, taskId: task.taskId || undefined, unavailable: providerUnavailable(tail) };
    }
    if (task.taskId !== "") this.insertTask(task.taskId, change.changeId, patchId, lane, member.company, member.model, change.headSha);
    return { ok: task.taskId !== "", taskId: task.taskId || undefined };
  }

  private async start1(change: Change, patchId: string, lane: Lane, title: string, prompt: string, profile: string | undefined): Promise<boolean> {
    let task;
    try {
      task = await this.g.host.spawnReview({
        projectRef: change.projectRef,
        by: this.g.by,
        workstreamId: change.workstreamId,
        title,
        prompt,
        pr: change.prUrl,
        ...(profile !== undefined ? { profile } : {}),
      });
    } catch (error) {
      this.g.note(change.changeId, `review panel: ${LANE_WORDS[lane]} didn't start: ${(error as Error).message}`);
      return false;
    }
    if (task.state === "failed") {
      this.g.note(change.changeId, `review panel: ${LANE_WORDS[lane]} ${task.taskId} failed to start: ${task.resultTail ?? ""}`);
      if (lane !== "check" && task.taskId !== "") this.insertTask(task.taskId, change.changeId, patchId, lane, undefined, undefined, change.headSha);
      return false;
    }
    this.insertTask(task.taskId, change.changeId, patchId, lane, undefined, undefined, change.headSha);
    return task.taskId !== "";
  }

  /**
   * Moves the patch's legacy panel on: retries failed/limited lanes and checks unproved second-opinion findings.
   */
  async advance(change: Change, patchId: string): Promise<void> {
    const row = this.row(change.changeId, patchId);
    if (!row) return;
    for (const lane of row.lanes) {
      const rows = this.laneRows(change.changeId, patchId, lane);
      if (rows.some((t) => HELD_ROLES.includes(t.role))) continue;
      const tasks = rows.filter((t) => t.role === "panel" || t.role === "panel_limited");
      if (tasks.some((t) => this.bound(t.taskId, patchId) || this.live(t.taskId))) continue;
      const last = tasks.at(-1);
      if (last === undefined) continue;
      if (last.role === "panel_limited") {
        if (this.g.train.nowMs() < (this.limitedUntil.get(last.taskId) ?? 0)) continue;
      } else if (tasks.filter((t) => t.role === "panel").length >= LANE_TRIES) {
        await this.hold(change, patchId, lane, this.heldWhy(tasks.filter((t) => t.role === "panel")));
        continue;
      }
      const reviewed = this.reviewedBefore(change.changeId, patchId);
      const started = await this.spawn(change, patchId, lane, reviewed, this.g.host.secondOpinion?.(change.projectRef)?.profile);
      if (!started) await this.hold(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
    }
    const pendingChecks = needsCheck(this.merged(change.changeId, patchId));
    if (pendingChecks.length > 0) await this.checkBatch(change, patchId, pendingChecks);
    const held = this.state(change.changeId, patchId)?.missing[0];
    if (held !== undefined && this.g.lastError(change.changeId)?.startsWith("review panel: ")) this.g.note(change.changeId, heldLine(held.lane, held.why));
  }

  /** The head the Change's last review before this patch reviewed, for a delta. */
  private reviewedBefore(changeId: string, patchId: string): string | undefined {
    return this.db
      .query<{ pr_head_sha: string }, [string, string]>(
        `SELECT b.pr_head_sha FROM review_bindings b JOIN review_tasks t ON t.task_id = b.task_id
           WHERE t.change_id = ?1 AND b.patch_id != ?2 ORDER BY b.rowid DESC LIMIT 1`,
      )
      .get(changeId, patchId)?.pr_head_sha;
  }

  /** Returns the retry timestamp if an ended proof task was stopped by a usage/rate limit, else undefined. */
  private proofLimitUntil(checkTask: string): number | undefined {
    const known = this.limitedUntil.get(checkTask);
    if (known !== undefined) return known;
    const role = this.db
      .query<{ role: string }, [string]>("SELECT role FROM review_tasks WHERE task_id = ?1")
      .get(checkTask)?.role;
    if (role === "panel_limited") return 0;
    const tail = this.g.host.task(checkTask)?.resultTail ?? "";
    const stop = limitStop(tail, this.g.train.nowMs());
    if (stop === undefined) return undefined;
    const until = stop.resetMs ?? 0;
    this.limitedUntil.set(checkTask, until);
    return until;
  }

  /**
   * Starts ONE checker agent (or breaker when only one company is connected) for all pending single-company
   * blockers of a round, returning per-finding verdicts by id and merging duplicates. A blocker no picked model can
   * check, or whose proof can't start, stands: it is never refuted unchecked.
   */
  private async proofBatch(
    change: Change,
    patchId: string,
    pending: readonly CouncilMerged[],
    members: readonly CouncilMember[],
    ctx?: RoundContext,
  ): Promise<void> {
    const fresh: (Merged & { needsProof: ProofNeed })[] = [];
    for (const m of pending) {
      const existing = this.db
        .query<{ check_task: string | null; outcome: string | null }, [string, number]>(
          "SELECT check_task, outcome FROM review_checks WHERE task_id = ?1 AND n = ?2",
        )
        .get(m.taskId, m.n);
      if (existing) {
        if (existing.outcome === null && existing.check_task !== null && !this.live(existing.check_task) && !this.bound(existing.check_task, patchId)) {
          const until = this.proofLimitUntil(existing.check_task);
          if (until !== undefined) {
            if (this.g.train.nowMs() < until) continue;
            // Usage limit has reset: drop the stale unanswered row so a fresh checker retries the batch.
            this.db
              .query("DELETE FROM review_checks WHERE task_id = ?1 AND n = ?2 AND outcome IS NULL AND check_task = ?3")
              .run(m.taskId, m.n, existing.check_task);
            this.checkMeta.delete(`${m.taskId}#${m.n}`);
          } else {
            this.answer(m.taskId, m.n, "refuted", "its proof step ended without an answer");
            continue;
          }
        } else {
          continue;
        }
      }
      const need: ProofNeed = m.needsProof ?? {
        kind: "check",
        excludeCompany: m.companies?.[0] ?? this.metaForTask(m.taskId, councilLaneOf(m.lane)).company,
      };
      fresh.push({ ...m, needsProof: need });
    }
    if (fresh.length === 0) return;
    if (members.length === 0) {
      for (const m of fresh) {
        this.db.query("INSERT OR IGNORE INTO review_checks (task_id, n) VALUES (?1, ?2)").run(m.taskId, m.n);
        this.answer(m.taskId, m.n, "upheld", UNCHECKED, { blocking: true });
      }
      return;
    }

    const batches = planChecks(fresh, members);
    const set = this.g.train.prompts.current(change.projectRef);
    const revert = this.g.train.records.revertIn(change.repo, change.prNumber);
    const goal = ctx?.goal ?? this.host.workstreamGoal?.(change.workstreamId);

    for (const batch of batches) {
      const inserted: typeof batch.items = [];
      for (const item of batch.items) {
        const ok = this.hasCheckMeta() && this.hasCheckBatchMeta()
          ? this.db
              .query("INSERT OR IGNORE INTO review_checks (task_id, n, kind, company, model, check_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
              .run(item.taskId, item.n, batch.kind, batch.member.company, batch.member.model, item.checkId).changes === 1
          : this.hasCheckMeta()
            ? this.db
                .query("INSERT OR IGNORE INTO review_checks (task_id, n, kind, company, model) VALUES (?1, ?2, ?3, ?4, ?5)")
                .run(item.taskId, item.n, batch.kind, batch.member.company, batch.member.model).changes === 1
            : this.db.query("INSERT OR IGNORE INTO review_checks (task_id, n) VALUES (?1, ?2)").run(item.taskId, item.n).changes === 1;
        if (!ok) continue;
        this.checkMeta.set(`${item.taskId}#${item.n}`, {
          kind: batch.kind,
          company: batch.member.company,
          model: batch.member.model,
          checkId: item.checkId,
        });
        inserted.push(item);
      }
      if (inserted.length === 0) continue;

      const batchFindings = inserted.map((item) => ({ id: item.checkId, finding: item.finding }));
      const prompt =
        batch.kind === "breaker"
          ? this.breakerPrompt(set, change, {
              ...(goal !== undefined ? { goal } : {}),
              findings: batchFindings,
              ...(revert !== undefined ? { revert } : {}),
            })
          : [
              set.render("review.check", {
                prUrl: change.prUrl,
                repo: change.repo,
                prNumber: change.prNumber,
                headSha: change.headSha,
                finding: checkFindingsText(batchFindings),
              }),
              ...(goal !== undefined
                ? [`The order's goal (judge scope against this; real bugs outside it are outOfScope: true, not blockers): ${oneLine(goal, 600)}`]
                : []),
              ...revertBar(set, revert),
            ].join("\n\n");
      const title = checkBatchTitle(batch.kind, inserted.length, change.prNumber);

      const res = await this.spawnCouncilTask(change, patchId, batch.kind, title, prompt, batch.member);
      if (!res.ok || res.taskId === undefined) {
        for (const item of inserted) this.answer(item.taskId, item.n, "upheld", UNCHECKED, { blocking: true });
        continue;
      }
      for (const item of inserted) {
        this.db.query("UPDATE review_checks SET check_task = ?3 WHERE task_id = ?1 AND n = ?2").run(item.taskId, item.n, res.taskId);
      }
    }
  }

  /** Starts one legacy check for all extra-lane findings needing confirmation; if it can't start, they stand. */
  private async checkBatch(change: Change, patchId: string, pending: readonly Merged[]): Promise<void> {
    const inserted: (Merged & { checkId: string })[] = [];
    for (const m of pending) {
      const existing = this.db
        .query<{ check_task: string | null; outcome: string | null }, [string, number]>(
          "SELECT check_task, outcome FROM review_checks WHERE task_id = ?1 AND n = ?2",
        )
        .get(m.taskId, m.n);
      if (existing) {
        if (existing.outcome === null && existing.check_task !== null && !this.live(existing.check_task) && !this.bound(existing.check_task, patchId)) {
          const until = this.proofLimitUntil(existing.check_task);
          if (until !== undefined) {
            if (this.g.train.nowMs() < until) continue;
            this.db
              .query("DELETE FROM review_checks WHERE task_id = ?1 AND n = ?2 AND outcome IS NULL AND check_task = ?3")
              .run(m.taskId, m.n, existing.check_task);
            this.checkMeta.delete(`${m.taskId}#${m.n}`);
          } else {
            this.answer(m.taskId, m.n, "refuted", "its check ended without an answer");
            continue;
          }
        } else {
          continue;
        }
      }
      const checkId = `F${inserted.length + 1}`;
      const ok = this.hasCheckBatchMeta()
        ? this.db.query("INSERT OR IGNORE INTO review_checks (task_id, n, check_id) VALUES (?1, ?2, ?3)").run(m.taskId, m.n, checkId).changes === 1
        : this.db.query("INSERT OR IGNORE INTO review_checks (task_id, n) VALUES (?1, ?2)").run(m.taskId, m.n).changes === 1;
      if (!ok) continue;
      this.checkMeta.set(`${m.taskId}#${m.n}`, { kind: "check", checkId });
      inserted.push({ ...m, checkId });
    }
    if (inserted.length === 0) return;

    const set = this.g.train.prompts.current(change.projectRef);
    const batchFindings = inserted.map((item) => ({ id: item.checkId, finding: item.finding }));
    const checked = set.render("review.check", {
      prUrl: change.prUrl,
      repo: change.repo,
      prNumber: change.prNumber,
      headSha: change.headSha,
      finding: checkFindingsText(batchFindings),
    });
    // A train revert's findings are checked against its own bar too, never the reverted PR's brief.
    const prompt = [checked, ...revertBar(set, this.g.train.records.revertIn(change.repo, change.prNumber))].join("\n\n");
    const title = checkBatchTitle("check", inserted.length, change.prNumber);
    const before = this.tasks(change.changeId, patchId, "check").map((t) => t.taskId);
    const started = await this.start1(change, patchId, "check", title, prompt, undefined);
    const task = this.tasks(change.changeId, patchId, "check").find((t) => !before.includes(t.taskId))?.taskId;
    if (!started || task === undefined) {
      for (const item of inserted) this.answer(item.taskId, item.n, "upheld", UNCHECKED, { blocking: true });
      return;
    }
    for (const item of inserted) {
      this.db.query("UPDATE review_checks SET check_task = ?3 WHERE task_id = ?1 AND n = ?2").run(item.taskId, item.n, task);
    }
  }

  private answer(
    taskId: string,
    n: number,
    outcome: "upheld" | "refuted",
    why: string,
    extra?: { repro?: Repro; blocking?: boolean; outOfScope?: boolean; duplicateOf?: string },
  ): void {
    const key = `${taskId}#${n}`;
    const existing = this.checkMeta.get(key) ?? { kind: "check" as const };
    if (extra?.repro !== undefined) existing.repro = extra.repro;
    if (extra?.blocking !== undefined) existing.blocking = extra.blocking;
    if (extra?.outOfScope !== undefined) existing.outOfScope = extra.outOfScope;
    if (extra?.duplicateOf !== undefined) existing.duplicateOf = extra.duplicateOf;
    this.checkMeta.set(key, existing);

    if (this.hasCheckMeta() && this.hasCheckBatchMeta()) {
      this.db
        .query(
          `UPDATE review_checks SET
             outcome = ?3,
             why = ?4,
             at_ms = ?5,
             repro = COALESCE(?6, repro),
             blocking = COALESCE(?7, blocking),
             out_of_scope = COALESCE(?8, out_of_scope),
             duplicate_of = COALESCE(?9, duplicate_of)
           WHERE task_id = ?1 AND n = ?2 AND outcome IS NULL`,
        )
        .run(
          taskId,
          n,
          outcome,
          why,
          this.g.train.nowMs(),
          extra?.repro ? JSON.stringify(extra.repro) : null,
          extra?.blocking !== undefined ? (extra.blocking ? 1 : 0) : null,
          extra?.outOfScope !== undefined ? (extra.outOfScope ? 1 : 0) : null,
          extra?.duplicateOf ?? null,
        );
    } else if (this.hasCheckMeta()) {
      this.db
        .query("UPDATE review_checks SET outcome = ?3, why = ?4, at_ms = ?5, repro = COALESCE(?6, repro) WHERE task_id = ?1 AND n = ?2 AND outcome IS NULL")
        .run(taskId, n, outcome, why, this.g.train.nowMs(), extra?.repro ? JSON.stringify(extra.repro) : null);
    } else {
      this.db
        .query("UPDATE review_checks SET outcome = ?3, why = ?4, at_ms = ?5 WHERE task_id = ?1 AND n = ?2 AND outcome IS NULL")
        .run(taskId, n, outcome, why, this.g.train.nowMs());
    }
  }

  /**
   * Records a check or breaker proof's verdict across every finding in its batch (1 or N findings).
   * Uses `checks` from the stored verdict (or `opts.checks` when passed directly), falling back to legacy
   * single-finding semantics when `checks` is absent.
   */
  answered(
    checkTask: string,
    blocking: number,
    summary: string,
    repro?: Repro,
    checks?: readonly CheckVerdict[],
  ): void {
    const rows = this.hasCheckMeta() && this.hasCheckBatchMeta()
      ? this.db
          .query<{ task_id: string; n: number; kind: string | null; check_id: string | null }, [string]>(
            "SELECT task_id, n, kind, check_id FROM review_checks WHERE check_task = ?1 ORDER BY rowid",
          )
          .all(checkTask)
      : this.hasCheckMeta()
        ? this.db
            .query<{ task_id: string; n: number; kind: string | null }, [string]>(
              "SELECT task_id, n, kind FROM review_checks WHERE check_task = ?1 ORDER BY rowid",
            )
            .all(checkTask)
            .map((r) => ({ ...r, check_id: this.checkMeta.get(`${r.task_id}#${r.n}`)?.checkId ?? null }))
        : this.db
            .query<{ task_id: string; n: number }, [string]>("SELECT task_id, n FROM review_checks WHERE check_task = ?1 ORDER BY rowid")
            .all(checkTask)
            .map((r) => ({
              ...r,
              kind: this.checkMeta.get(`${r.task_id}#${r.n}`)?.kind ?? null,
              check_id: this.checkMeta.get(`${r.task_id}#${r.n}`)?.checkId ?? null,
            }));
    if (rows.length === 0) return;

    const stored = this.storedVerdict(checkTask);
    const effectiveChecks = checks ?? stored?.checks;
    const effectiveFindings =
      stored?.findings ?? (repro !== undefined ? [{ severity: "blocking" as const, claim: summary, repro }] : undefined);
    const targets: CheckTarget[] = rows.map((r) => ({
      taskId: r.task_id,
      n: r.n,
      ...(r.kind === "breaker" || r.kind === "check" ? { kind: r.kind } : {}),
      ...(r.check_id !== null ? { checkId: r.check_id } : {}),
      ...(effectiveChecks === undefined && rows.length > 1 ? { finding: this.findingOf(r.task_id, r.n) } : {}),
    }));

    const resolved = resolveCheckVerdicts(targets, {
      blocking,
      summary,
      ...(effectiveFindings !== undefined ? { findings: effectiveFindings } : {}),
      ...(effectiveChecks !== undefined ? { checks: effectiveChecks } : {}),
    });
    for (const ans of resolved) {
      this.answer(ans.taskId, ans.n, ans.outcome, ans.why, {
        blocking: ans.blocking,
        outOfScope: ans.outOfScope,
        ...(ans.duplicateOf !== undefined ? { duplicateOf: ans.duplicateOf } : {}),
        ...(ans.repro !== undefined ? { repro: ans.repro } : {}),
      });
    }
  }

  private storedVerdict(taskId: string): { findings?: ReviewFinding[]; checks?: CheckVerdict[] } | undefined {
    const row = this.db.query<{ data: string }, [string]>("SELECT data FROM review_verdicts WHERE task_id = ?1 ORDER BY n DESC LIMIT 1").get(taskId);
    if (!row) return undefined;
    try {
      const v = JSON.parse(row.data) as { findings?: ReviewFinding[]; checks?: CheckVerdict[] };
      return {
        ...(Array.isArray(v.findings) ? { findings: v.findings } : {}),
        ...(Array.isArray(v.checks) ? { checks: v.checks } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private findingOf(taskId: string, n: number): ReviewFinding | undefined {
    const v = this.storedVerdict(taskId);
    return v?.findings?.[n - 1];
  }

  /**
   * A lane task ended without a verdict: one a usage or rate limit stopped starts again once it has reset, and is no
   * try; else `advance` / `advanceCouncil` starts it again or holds the PR. A proof task ending without a verdict
   * refutes every unanswered finding in its batch ONLY when not stopped by a usage limit — a usage-limited proof
   * leaves its findings unresolved and retries after the reset so real must-fixes are never dropped.
   */
  ended(change: Change, patchId: string, taskId: string, lane: CouncilLane, limit: LimitStop | undefined): void {
    const proofRows = this.db
      .query<{ task_id: string; n: number; outcome: string | null }, [string]>(
        "SELECT task_id, n, outcome FROM review_checks WHERE check_task = ?1",
      )
      .all(taskId);
    if (lane === "check" || proofRows.length > 0) {
      if (limit) {
        this.db.query("UPDATE review_tasks SET role = 'panel_limited' WHERE task_id = ?1 AND role = 'panel'").run(taskId);
        const limited = this.db
          .query<{ c: number }, [string, string, string]>(
            "SELECT COUNT(*) AS c FROM review_tasks WHERE change_id = ?1 AND patch_id = ?2 AND role = 'panel_limited' AND lane = ?3",
          )
          .get(change.changeId, patchId, lane)?.c ?? 1;
        const at = limit.resetMs ?? this.g.train.nowMs() + checkAfterMs(Math.max(limited - 1, 0));
        this.limitedUntil.set(taskId, at);
        this.g.note(
          change.changeId,
          `review panel: ${laneWord(lane)} ${taskId} was stopped by a usage or rate limit; it starts again at ${new Date(at).toISOString()}, and the PR waits for it`,
        );
        return;
      }
      for (const row of proofRows) {
        if (row.outcome === null) {
          this.answer(row.task_id, row.n, "refuted", "its check ended without an answer");
        }
      }
      return;
    }
    if (!limit) return;
    this.db.query("UPDATE review_tasks SET role = 'panel_limited' WHERE task_id = ?1 AND role = 'panel'").run(taskId);
    const limited = this.tasks(change.changeId, patchId, lane).filter((t) => t.role === "panel_limited").length;
    const at = limit.resetMs ?? this.g.train.nowMs() + checkAfterMs(limited - 1);
    this.limitedUntil.set(taskId, at);
    this.g.note(change.changeId, `review panel: ${laneWord(lane)} ${taskId} was stopped by a usage or rate limit; it starts again at ${new Date(at).toISOString()}`);
  }

  /**
   * Why a lane's newest task can't go on, if it can't: it was stopped, it's parked on a usage limit (it goes on by itself
   * once the limit resets), a usage limit ended it, or its sign-in is gone.
   */
  private cantRun(last: { taskId: string; role: string }): { kind: "stopped" | "parked" | "limited" | "signin"; why: string } | undefined {
    const t = this.g.host.task(last.taskId);
    if (t?.state === "cancelled") return { kind: "stopped", why: "was stopped" };
    if (last.role === "panel_limited") return { kind: "limited", why: "was stopped by a usage limit" };
    if (t?.parked === true && this.live(last.taskId)) return { kind: "parked", why: "is parked on a usage limit" };
    if (t?.state === "failed" && providerUnavailable(t.resultTail ?? "")) return { kind: "signin", why: "couldn't sign in" };
    return undefined;
  }

  /** The picked model a lane runs on now: its company's pick for a company lane, else the one it ran on while still
   * picked, else the first pick. Undefined when nobody picked one for it. */
  private memberFor(lane: CouncilLane, picked: readonly CouncilMember[], ctx: RoundContext | undefined): CouncilMember | undefined {
    if (isCompanyLane(lane)) return picked.find((m) => m.company === lane);
    const was = ctx?.members.get(lane);
    return picked.find((m) => m.model === was?.model) ?? picked[0];
  }

  /**
   * Drops `lane` from the patch's council while another company's lane is in it to decide: its tasks no longer count, a
   * live one is stopped, and the PR's comment and line say why. False, and nothing done, when no other company's lane is.
   */
  private async dropLane(change: Change, patchId: string, lane: CouncilLane, why: string, tasks: readonly { taskId: string }[]): Promise<boolean> {
    const row = this.councilRow(change.changeId, patchId);
    if (!row || !row.lanes.includes(lane) || !row.lanes.some((l) => l !== lane && isCompanyLane(l))) return false;
    const said = `${capital(why)}, so the review went on without ${laneWord(lane)}.`;
    this.db
      .query("UPDATE review_panels SET lanes = ?3, note = ?4 WHERE change_id = ?1 AND patch_id = ?2")
      .run(change.changeId, patchId, row.lanes.filter((l) => l !== lane).join(","), [row.note, said].filter((n) => n !== undefined).join(" "));
    for (const t of tasks) {
      this.db.query("UPDATE review_tasks SET role = 'dropped' WHERE task_id = ?1").run(t.taskId);
      if (this.live(t.taskId)) await this.stop(change, t.taskId, said);
    }
    this.g.note(change.changeId, `review council: ${said}`);
    return true;
  }

  /** Stops a lane's task fleetd no longer waits on, so it doesn't run on (a parked one would at the limit's reset). */
  private async stop(change: Change, taskId: string, reason: string): Promise<void> {
    if (this.g.host.task(taskId) === undefined) return;
    try {
      await this.g.host.cancelTask(change.projectRef, this.g.by, taskId, reason);
    } catch (error) {
      console.warn(`reviews: ${taskId} not stopped: ${(error as Error).message}`);
    }
  }

  /**
   * A lane that started and can't run again (out of tries, or it can't start): dropped while another company's lane
   * can decide, saying why; else it holds the PR.
   */
  private async giveUp(change: Change, patchId: string, lane: CouncilLane, why: string): Promise<void> {
    const tasks = this.laneRows(change.changeId, patchId, lane).filter((t) => isTask(t.taskId) && (t.role === "panel" || t.role === "panel_limited"));
    const said = why === "it couldn't start" ? `${whose(lane)} couldn't start` : `${whose(lane)} ${why}`;
    if (!(await this.dropLane(change, patchId, lane, said, tasks))) await this.hold(change, patchId, lane, why);
  }

  /** A lane that can't run holds the PR, by a row of its own: its line once on the Change, and its lead woken once. */
  private async hold(change: Change, patchId: string, lane: CouncilLane, why: string): Promise<void> {
    const id = `unrun:${change.changeId}:${patchId}:${lane}`;
    const first = (
      this.hasTaskHead()
        ? this.db
            .query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane, head_sha) VALUES (?1, ?2, 'unrun', ?3, ?4, ?5)")
            .run(id, change.changeId, patchId, lane, change.headSha)
        : this.db.query("INSERT OR IGNORE INTO review_tasks (task_id, change_id, role, patch_id, lane) VALUES (?1, ?2, 'unrun', ?3, ?4)").run(id, change.changeId, patchId, lane)
    ).changes === 1;
    if (!first) return;
    const line = heldLine(lane, why);
    this.g.note(change.changeId, line);
    try {
      await this.g.wakeLead(change, line);
    } catch (error) {
      console.warn(`reviews: the lead of ${change.changeId} not woken for its held panel: ${(error as Error).message}`);
    }
  }

  /**
   * Its lead enqueued the Change again while a lane of the patch's panel/council holds it: each held lane starts again,
   * as a new task, with its tries counted afresh. False when no lane holds it.
   */
  async retryHeld(change: Change, patchId: string): Promise<boolean> {
    const council = this.councilRow(change.changeId, patchId);
    const legacy = council ? undefined : this.row(change.changeId, patchId);
    const lanes: CouncilLane[] | undefined = council?.lanes ?? legacy?.lanes;
    if (!lanes) return false;
    const held = lanes.filter((lane) => {
      const s = this.standing(change.changeId, patchId, lane);
      return !s.reported && s.held !== undefined;
    });
    if (held.length === 0) return false;
    const isCouncil = council !== undefined;
    const picked = isCouncil ? this.reviewers(change) : [];
    const ctx = this.contexts.get(this.contextKey(change.changeId, patchId));
    const pull = isCouncil ? await this.pull(change) : undefined;
    const set = this.g.train.prompts.current(change.projectRef);

    for (const lane of held) {
      for (const t of this.laneRows(change.changeId, patchId, lane)) {
        if (t.role === "unrun") this.db.query("DELETE FROM review_tasks WHERE task_id = ?1").run(t.taskId);
        else this.db.query("UPDATE review_tasks SET role = 'resolved' WHERE task_id = ?1").run(t.taskId);
      }
      const reviewed = ctx?.reviewedSha ?? this.reviewedBefore(change.changeId, patchId);
      if (isCouncil) {
        const member = this.memberFor(lane, picked, ctx);
        if (member === undefined) {
          const why = unpicked(lane);
          if (!(await this.dropLane(change, patchId, lane, why, []))) await this.hold(change, patchId, lane, why);
          continue;
        }
        const goal = ctx?.goal ?? this.host.workstreamGoal?.(change.workstreamId);
        const body = ctx?.body !== undefined ? ctx.body : pull?.body;
        const revert = this.g.train.records.revertIn(change.repo, change.prNumber);
        const prompt =
          lane === "breaker"
            ? this.breakerPrompt(set, change, { ...(goal !== undefined ? { goal } : {}), body, ...(reviewed !== undefined ? { reviewedSha: reviewed } : {}), ...(revert !== undefined ? { revert } : {}) })
            : memberPrompt(set, change, {
                mode: council.mode,
                ...(goal !== undefined ? { goal } : {}),
                steps: this.host.workstreamSteps?.(change.workstreamId) ?? [],
                body,
                ...(reviewed !== undefined ? { reviewedSha: reviewed } : {}),
                earlierMustFixes: ctx?.earlierMustFixes ?? [],
                repros: ctx?.repros ?? [],
                ...(revert !== undefined ? { revert } : {}),
              });
        const title =
          lane === "breaker"
            ? testingTitle(pull?.title, change.prNumber)
            : council.mode === "single"
              ? reviewTitle(pull?.title, change.prNumber)
              : councilTitle(pull?.title, change.prNumber, member.companyName);
        const res = await this.spawnCouncilTask(change, patchId, lane, title, prompt, member);
        if (!res.ok) await this.giveUp(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
      } else {
        const started = await this.spawn(change, patchId, lane as ExtraLane, reviewed, this.g.host.secondOpinion?.(change.projectRef)?.profile);
        if (!started) await this.hold(change, patchId, lane, this.notStarted(change.changeId, patchId, lane));
      }
    }
    return true;
  }

  /** The lead resolved the patch's findings: its panel/council starts afresh with the next round. */
  reset(changeId: string, patchId: string): void {
    this.contexts.delete(this.contextKey(changeId, patchId));
    this.db.transaction(() => {
      this.db.query("UPDATE review_tasks SET role = 'resolved' WHERE change_id = ?1 AND patch_id = ?2 AND lane IS NOT NULL").run(changeId, patchId);
      this.db.query("DELETE FROM review_panels WHERE change_id = ?1 AND patch_id = ?2").run(changeId, patchId);
    })();
  }

  /** The earlier rounds' reproductions that blocked: the next round runs each again. */
  reprosBefore(changeId: string, patchId: string): Merged[] {
    const earlier = this.db
      .query<{ patch_id: string }, [string, string]>("SELECT patch_id FROM review_panels WHERE change_id = ?1 AND patch_id != ?2 ORDER BY rowid DESC LIMIT 1")
      .get(changeId, patchId);
    if (!earlier) return [];
    const council = this.stateCouncil(changeId, earlier.patch_id);
    const list = council ? council.merged : this.merged(changeId, earlier.patch_id);
    return list.filter((m) => m.counts && m.finding.repro !== undefined);
  }

  private blockedCompaniesOf(changeId: string, patchId: string): AiCompany[] {
    const state = this.stateCouncil(changeId, patchId);
    if (!state) return [];
    const out: AiCompany[] = [];
    for (const m of state.merged as CouncilMerged[]) {
      if (!m.counts) continue;
      const companies = m.companies ?? [this.metaForTask(m.taskId, councilLaneOf(m.lane)).company];
      for (const c of companies) if (!out.includes(c)) out.push(c);
    }
    return out;
  }

  private contextKey(changeId: string, patchId: string): string {
    return `${changeId}\u0000${patchId}`;
  }

  /** The reviewer's part that runs `repros` again. */
  static reprosPrompt(set: PromptSetLike, repros: Merged[]): string {
    return set.render("review.repros", { repros: repros.map((m) => findingText(m.finding, undefined)).join("\n") });
  }
}

/**
 * Fallback council merge pass used when running against `panel_rules.ts` before `mergeCouncil` lands:
 * 2+ companies agreeing => must fix (`why: "two"`); single-company blocker with `repro` => must fix (`why: "repro"`);
 * single-company blocker without `repro` => proof step (`why: "checking"`, `needsProof: { kind, excludeCompany }`).
 * Applies uniformly across single-reviewer and council PRs per `reviews-redesign` section 3.
 */
function fallbackMergeCouncil(
  verdicts: CouncilVerdict[],
  proofs: ProofAnswer[],
  opts?: MergeCouncilOptions,
): CouncilMerged[] {
  const connected = opts?.connectedCompanies ?? 1;
  const order: CouncilLane[] = ["claude", "google", "openai", "reviewer", "breaker", "second"];
  const sorted = [...verdicts]
    .filter((v) => v.lane !== "check")
    .sort((a, b) => order.indexOf(a.lane) - order.indexOf(b.lane));
  const out: CouncilMerged[] = [];
  for (const v of sorted) {
    const company: AiCompany = v.company ?? (isCompanyLane(v.lane) ? v.lane : v.model ? companyOf(v.model) : "claude");
    v.findings.forEach((finding, i) => {
      const n = i + 1;
      const blocking = finding.severity === "blocking";
      const same = blocking
        ? out.find((m) => m.finding.severity === "blocking" && samePlace(m.finding, finding) && (v.lane === "breaker" || !(m.companies ?? []).includes(company)))
        : undefined;
      if (same) {
        const lane = v.lane as Lane;
        if (!same.foundBy.includes(lane)) same.foundBy.push(lane);
        same.members.push({ lane, company, ...(v.model !== undefined ? { model: v.model } : {}), taskId: v.taskId });
        if (!(same.companies ?? []).includes(company)) same.companies = [...(same.companies ?? []), company];
        if (finding.repro !== undefined && same.finding.repro === undefined) {
          same.finding = { ...same.finding, repro: finding.repro };
          same.bucket = "must";
          same.counts = true;
          same.why = "repro";
          delete same.needsProof;
        } else if ((same.companies ?? []).length >= 2 && !same.counts) {
          same.bucket = "must";
          same.counts = true;
          same.why = "two";
          delete same.needsProof;
        }
        return;
      }
      const proof = proofs.find((p) => p.taskId === v.taskId && p.n === n);
      let judged: Pick<CouncilMerged, "bucket" | "counts" | "why" | "refutedWhy" | "needsProof" | "proof">;
      if (!blocking) {
        judged = { bucket: "note", counts: false, why: "non_blocking" };
      } else if (finding.repro !== undefined) {
        judged = { bucket: "must", counts: true, why: "repro" };
      } else if (v.lane === "breaker") {
        judged = { bucket: "followup", counts: false, why: "advisory" };
      } else if (proof?.outcome === "upheld") {
        judged = { bucket: "must", counts: true, why: "upheld", proof };
      } else if (proof?.outcome === "refuted") {
        judged = { bucket: "followup", counts: false, why: "refuted", proof, ...(proof.why !== undefined ? { refutedWhy: proof.why } : {}) };
      } else {
        judged = {
          bucket: "followup",
          counts: false,
          why: "checking",
          needsProof: { kind: connected <= 1 ? "breaker" : "check", excludeCompany: company },
        };
      }
      out.push({
        id: `${v.taskId}#${n}`,
        taskId: v.taskId,
        n,
        lane: v.lane as Lane,
        finding,
        foundBy: [v.lane as Lane],
        members: [{ lane: v.lane as Lane, company, ...(v.model !== undefined ? { model: v.model } : {}), taskId: v.taskId }],
        companies: [company],
        ...judged,
      });
    });
  }
  return out;
}

const breakingTitle = (prTitle: string | undefined, n: number) => reviewTitle(prTitle, n).replace(/^Checking/, "Breaking");
const secondTitle = (prTitle: string | undefined, n: number) => reviewTitle(prTitle, n).replace(/^Checking/, "Second opinion on");
const testingTitle = (prTitle: string | undefined, n: number) => oneLine(reviewTitle(prTitle, n).replace(/^Checking/, "Testing"), 80);
const councilTitle = (prTitle: string | undefined, n: number, companyName: string) =>
  oneLine(reviewTitle(prTitle, n).replace(/^Checking/, `Reviewing (${companyName})`), 80);
