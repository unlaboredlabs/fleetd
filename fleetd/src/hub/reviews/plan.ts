// Shared by the two trains. A slot is a lead assignment, not a provider, a vote or a suggestion.
import type { AiModel, Effort } from "../../shared/contracts.ts";
import { companyOf } from "../../shared/ai_models.ts";
import type { StoredFinding } from "./council_view.ts";
import type { LaneVerdict, Merged } from "./panel_rules.ts";
import type { ReviewFinding } from "./verdict_input.ts";

export type Reviewer = { model: string; effort: Effort };
export type ReviewDecision = {
  repo: string;
  number: number;
  headSha: string;
  request: string;
  action: "plan" | "retry" | "fix" | "recheck";
  reviewers?: Reviewer[];
  groups?: { ids: string[] }[];
  reason?: string;
};

export function reviewerError(reviewers: readonly Reviewer[] | undefined, offered: readonly AiModel[]): string | undefined {
  if (!Array.isArray(reviewers) || !reviewers.length || reviewers.length > 32) return "Choose 1 to 32 reviewers.";
  for (const pick of reviewers) {
    const model = offered.find(m => m.id === pick?.model && !m.fast && m.refused === undefined);
    if (!model || !model.efforts.includes(pick.effort)) return `Unavailable reviewer or effort: ${pick?.model} (${pick?.effort}).`;
  }
  return undefined;
}

/** Grouping affects presentation only: every id and its evidence survive, and each requires its own answer. */
export function groupError(groups: ReviewDecision["groups"], open: readonly StoredFinding[]): string | undefined {
  const ids = new Set(open.filter(f => f.bucket === "must").map(f => f.id));
  for (const group of groups ?? []) {
    if (group.ids.length < 2 || !group.ids.every(id => ids.delete(id))) return "Group only distinct, open finding ids, each at most once.";
  }
  return undefined;
}

export function asFinding(f: StoredFinding): ReviewFinding {
  const { claim, path, line, endLine, evidence, repro } = f;
  return { severity: f.bucket === "must" ? "blocking" : "nonBlocking", claim, path, line, endLine, evidence, repro };
}

/** Caller checks the full roster and head. Missing or contradictory answers never resolve an earlier defect. */
export function evaluateRound(verdicts: readonly LaneVerdict[], earlier: readonly StoredFinding[]) {
  const merged: Merged[] = [];
  const open = earlier.filter(f => f.bucket === "must");
  const answers = verdicts.map(v => new Map(v.resolved?.map(a => [a.id, a.status])));
  const incomplete = verdicts.filter((v, i) => (v.resolved?.length ?? 0) !== open.length || open.some(f => {
    const status = f.id && answers[i]!.get(f.id);
    return status !== "open" && status !== "fixed";
  })).map(v => v.taskId);
  let disputed = false;
  for (const f of open) {
    const fixed = answers.filter(a => a.get(f.id!) === "fixed");
    if (verdicts.length && !incomplete.length && fixed.length === verdicts.length) continue;
    if (fixed.length && fixed.length < verdicts.length) disputed = true;
    merged.push({ id: f.id!, mustFixId: f.id, taskId: "", n: 0, lane: "reviewer", finding: asFinding(f), by: f.by,
      members: [], bucket: "must", counts: true, why: "still_open" });
  }
  for (const v of verdicts) {
    const { taskId, lane, model } = v;
    const company = v.company ?? (model && companyOf(model));
    v.findings.forEach((finding, i) => {
      const counts = finding.severity === "blocking" && !finding.outOfScope;
      merged.push({ id: `${taskId}#${i + 1}`, taskId, n: i + 1, lane, finding,
        members: company ? [{ taskId, lane, model, company }] : [], bucket: counts ? "must" : "note", counts,
        why: finding.outOfScope ? "out_of_scope" : !counts ? "non_blocking" : finding.repro ? "repro" : "reviewer" });
    });
  }
  return { merged, incomplete, disputed };
}

export type Slot = Reviewer & { taskId?: string; reportId?: number; failure?: string };
export type Pending = { request: string; kind: "plan" | "failure" | "dispute"; why: string; notified?: number };
export type Run = {
  patchId: string;
  headSha: string;
  slots: Slot[];
  earlier: StoredFinding[];
  previous?: string;
  pending?: Pending;
  reason?: string;
  settled?: StoredFinding[];
  sent?: boolean;
  groups?: ReviewDecision["groups"];
  answered?: string;
};

export const roster = (slots: readonly Slot[]): Reviewer[] => slots.map(({ model, effort }) => ({ model, effort }));
export const openFindings = (run: Run) => (run.settled ?? run.earlier).filter(f => f.bucket === "must");
