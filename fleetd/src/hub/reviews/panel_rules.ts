// The review panel's rules, without the database or GitHub (panel.ts runs them): which PRs get the panel, and how its
// lanes' findings merge into one verdict (D839).
//
// A panel is the PR's reviewer, with its full power as before, plus extra lanes side by side: a breaker, which tries to
// break the change and proves each bug with a failing test it wrote and ran, and a second opinion from another
// provider's model. An extra lane can only add blocking findings, and one of its blocking findings counts only when:
// - it carries a reproduction that fails at the head (the breaker's only way: one it couldn't reproduce is advisory);
// - two lanes found it on their own;
// - or a check, a fresh small reviewer given just that finding, upheld it.
// The merge is deterministic: no model judges the reviewers.
import type { ReviewLevel } from "../../shared/contracts.ts";
import { matches, type MergeFile, PERSON_KINDS } from "../train/merge_rules.ts";
import type { ReviewFinding } from "./verdict_input.ts";

/** A review task's lane: the reviewer, which every PR gets, or one of the panel's. */
export type Lane = "reviewer" | "breaker" | "second" | "check";

export const EXTRA_LANES = ["breaker", "second"] as const;
export type ExtraLane = (typeof EXTRA_LANES)[number];

/** How a lane is named to the writer, the lead and on the PR. */
export const LANE_WORDS: Record<Lane, string> = { reviewer: "the reviewer", breaker: "the breaker", second: "the second opinion", check: "the check" };

/** A PR touching an always-a-person kind gets the panel on Auto past this many changed lines. */
export const RISKY_KIND_LINES = 50;
/** Any PR gets the panel on Auto past this many changed lines. */
export const RISKY_LINES = 400;
/** How long a revert marks the files it touched as risky. */
export const REVERT_DAYS = 30;

/** What the train knows of a PR when its full review starts. */
export type RiskInput = {
  files: MergeFile[];
  /** Lines added plus lines deleted; undefined when GitHub didn't say. */
  changedLines?: number;
  /** The author's `Unsure:` line, when it names a doubt. */
  unsure?: string;
  /** Its writer's profile, and the one the bot's Agents pick runs on. */
  writerProfile?: string;
  defaultProfile?: string;
  /** Files reverted on its base in the last REVERT_DAYS days. */
  revertedFiles: string[];
};

/** Why Auto gives this PR the panel, in a few words; undefined when it doesn't look risky. */
export function riskOf(input: RiskInput): string | undefined {
  const lines = input.changedLines ?? 0;
  const kind = PERSON_KINDS.find((k) => input.files.some((f) => matches(k, f)));
  if (kind !== undefined && lines > RISKY_KIND_LINES) return `it changes ${lines} lines and touches ${kind}`;
  if (lines > RISKY_LINES) return `it changes ${lines} lines`;
  if (input.unsure !== undefined) return "its author named a doubt";
  if (input.writerProfile !== undefined && input.defaultProfile !== undefined && input.writerProfile !== input.defaultProfile) {
    return "its writer ran on another model than the bot's Agents pick";
  }
  const reverted = new Set(input.revertedFiles);
  const hit = input.files.find((f) => reverted.has(f.path) || (f.previousPath !== undefined && reverted.has(f.previousPath)));
  if (hit) return `${hit.path} was part of a revert in the last ${REVERT_DAYS} days`;
  return undefined;
}

/** Whether a PR's first full review gets the panel, and why: always on Thorough, never on Standard, when risky on Auto. */
export function panelWhy(level: ReviewLevel, risk: () => string | undefined): string | undefined {
  if (level === "standard") return undefined;
  if (level === "thorough") return "the bot's review is Thorough";
  return risk();
}

/** One lane's verdict on the patch, its findings as listed (an older verdict without a list has none). */
export type LaneVerdict = { taskId: string; lane: Lane; findings: ReviewFinding[] };

/** A check's answer on one extra-lane finding, `n` 1-based in its lane's list. */
export type CheckAnswer = { taskId: string; n: number; outcome?: "upheld" | "refuted"; why?: string };

/** Why a merged finding blocks or doesn't. */
export type Why =
  | "reviewer" // the reviewer raised it: blocking exactly as before
  | "repro" // an extra lane reproduced it at the head
  | "two" // two lanes found it on their own
  | "upheld" // a check upheld it
  | "checking" // its check still runs: it holds the verdict until it answers
  | "refuted" // a check refuted it: advisory, with the reason
  | "advisory" // an extra lane's blocking finding with no proof: shown, never blocks
  | "non_blocking"; // non-blocking as raised

/** One finding of the merged verdict: who found it (the first lane, then any other that found it too) and if it counts. */
export type Merged = {
  /** `<taskId>#<n>`, n 1-based in its lane's list. */
  id: string;
  taskId: string;
  n: number;
  lane: Lane;
  finding: ReviewFinding;
  /** Every lane that found it, its own first. */
  foundBy: Lane[];
  /** It blocks the PR. */
  counts: boolean;
  why: Why;
  /** A refuting check's reason. */
  refutedWhy?: string;
};

/** Lines either side two lanes' findings may differ by and still be one finding. */
const SLACK = 3;

/** Whether two findings name the same place: one file, line spans within SLACK of each other. */
export function samePlace(a: ReviewFinding, b: ReviewFinding): boolean {
  if (a.path === undefined || b.path === undefined || a.line === undefined || b.line === undefined) return false;
  if (a.path !== b.path) return false;
  const [a0, a1] = [a.line, a.endLine ?? a.line];
  const [b0, b1] = [b.line, b.endLine ?? b.line];
  return a0 <= b1 + SLACK && b0 <= a1 + SLACK;
}

/**
 * The patch's findings, merged: each lane's in its order, the reviewer's first; a blocking one another lane also found
 * is one finding, found by both. `checks` are the checks' answers on extra lanes' findings.
 */
export function mergeFindings(verdicts: LaneVerdict[], checks: CheckAnswer[]): Merged[] {
  const order: Lane[] = ["reviewer", "breaker", "second"];
  const sorted = [...verdicts].filter((v) => v.lane !== "check").sort((a, b) => order.indexOf(a.lane) - order.indexOf(b.lane));
  const out: Merged[] = [];
  for (const v of sorted) {
    v.findings.forEach((finding, i) => {
      const n = i + 1;
      const blocking = finding.severity === "blocking";
      // A blocking finding an earlier lane already raised is that one, found by two.
      const same = blocking ? out.find((m) => m.finding.severity === "blocking" && m.lane !== v.lane && samePlace(m.finding, finding)) : undefined;
      if (same) {
        if (!same.foundBy.includes(v.lane)) same.foundBy.push(v.lane);
        if (!same.counts) {
          same.counts = true;
          same.why = "two";
        }
        return;
      }
      out.push({ id: `${v.taskId}#${n}`, taskId: v.taskId, n, lane: v.lane, finding, foundBy: [v.lane], ...judge(v.lane, finding, checks.find((c) => c.taskId === v.taskId && c.n === n)) });
    });
  }
  return out;
}

function judge(lane: Lane, f: ReviewFinding, check: CheckAnswer | undefined): Pick<Merged, "counts" | "why" | "refutedWhy"> {
  if (f.severity !== "blocking") return { counts: false, why: "non_blocking" };
  if (lane === "reviewer") return { counts: true, why: "reviewer" };
  if (f.repro !== undefined) return { counts: true, why: "repro" };
  // The breaker proves its bugs or they don't block: no check for it.
  if (lane === "breaker") return { counts: false, why: "advisory" };
  if (check?.outcome === "upheld") return { counts: true, why: "upheld" };
  if (check?.outcome === "refuted") return { counts: false, why: "refuted", ...(check.why !== undefined ? { refutedWhy: check.why } : {}) };
  return { counts: false, why: "checking" };
}

/** The second opinion's blocking findings that wait on a check: no proof and no other lane found them. */
export const needsCheck = (merged: Merged[]) => merged.filter((m) => m.why === "checking");

/** The extra lanes whose own finding blocked: they review the next head's delta. */
export const blockedLanes = (merged: Merged[]): ExtraLane[] =>
  EXTRA_LANES.filter((lane) => merged.some((m) => m.counts && m.foundBy.includes(lane) && m.why !== "reviewer"));

/** The merged findings as one list for the writer: counting blockers first, then the rest as non-blocking. */
export function forWriter(merged: Merged[]): { finding: ReviewFinding; by: string }[] {
  const by = (m: Merged) => {
    const who = m.foundBy.map((l) => LANE_WORDS[l]).join(" and ");
    if (m.why === "refuted") return `${who}; a check found it not reachable${m.refutedWhy ? `: ${m.refutedWhy}` : ""}`;
    if (m.why === "advisory") return `${who}, not reproduced`;
    if (m.why === "upheld") return `${who}, upheld by a check`;
    return who;
  };
  const blocking = merged.filter((m) => m.counts);
  const rest = merged.filter((m) => !m.counts);
  return [
    ...blocking.map((m) => ({ finding: m.finding, by: by(m) })),
    ...rest.map((m) => ({ finding: { ...m.finding, severity: "nonBlocking" as const }, by: by(m) })),
  ];
}
