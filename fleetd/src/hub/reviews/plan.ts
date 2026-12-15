// Shared by the two trains. A slot is a lead assignment, not a provider, a vote or a suggestion.
import type { AiModel, ReviewSlot } from "../../shared/contracts.ts";
import { companyOf, shortName, tierOf } from "../../shared/ai_models.ts";
import { changedLines } from "../../shared/diff.ts";
import type { StoredFinding } from "./council_view.ts";
import { type LaneVerdict, type Merged, sameFinding } from "./panel_rules.ts";
import type { ReviewFinding, ReviewVerdict } from "./verdict_input.ts";

/** Only the person can mandate reviewers. An exact mandate on any slot fixes the whole roster. */
export type Reviewer = ReviewSlot;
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
    if (pick?.mandate !== undefined && pick.mandate !== "required" && pick.mandate !== "exact") return "Invalid reviewer mandate.";
    const model = offered.find(m => m.id === pick?.model && !m.fast && m.refused === undefined);
    if (!model || !model.efforts.includes(pick.effort)) return `Unavailable reviewer or effort: ${pick?.model} (${pick?.effort}).`;
  }
  return undefined;
}

/** Validate a lead replacement, never a waiver. Consume one match per required session, including duplicates. */
export function replanError(current: readonly Reviewer[], proposed: readonly Reviewer[]): string | undefined {
  const exact = current.some(s => s.mandate === "exact");
  const nextExact = proposed.some(s => s.mandate === "exact");
  if (exact && (!nextExact || current.length !== proposed.length)) return "The person's exact reviewer mandate must be preserved.";
  const available = proposed.filter(s => nextExact || s.mandate === "required");
  for (const slot of current) {
    if (!exact && !slot.mandate) continue;
    const match = available.findIndex(s => s.model === slot.model && s.effort === slot.effort);
    if (match < 0) return `The person mandated ${slot.model} at ${slot.effort} effort. Restore that choice. Edits to instructions apply only to future assignments.`;
    available.splice(match, 1);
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

function downgradedIds(verdict: LaneVerdict, open: StoredFinding[], answers: Map<string, string>) {
  const ids = new Set<string>();
  for (const note of verdict.findings) {
    const named = /^Downgraded from (M\d+)\b/i.exec(note.claim);
    if (named) {
      ids.add(named[1]!.toUpperCase());
      continue;
    }
    const exact = open.filter(finding => sameFinding(note, finding));
    if (exact.length === 1) ids.add(exact[0]!.id!);
    else if (!exact.length && note.path && note.line) {
      const location = open.filter(finding => finding.path === note.path && finding.line === note.line && finding.endLine === note.endLine);
      if (location.length === 1 && answers.get(location[0]!.id!) === "fixed") ids.add(location[0]!.id!);
    }
  }
  return ids;
}

/** Caller checks the full roster and head. Missing or contradictory answers never resolve an earlier defect. */
export function evaluateRound(verdicts: readonly LaneVerdict[], earlier: readonly StoredFinding[], run?: Run) {
  const merged: Merged[] = [];
  const open = earlier.filter(f => f.bucket === "must");
  const answers = verdicts.map(v => new Map(v.resolved?.map(a => [a.id, a.status])));
  const incomplete = verdicts.filter((v, i) => (v.resolved?.length ?? 0) !== open.length || open.some(f => {
    const status = f.id && answers[i]!.get(f.id);
    return status !== "open" && status !== "fixed";
  })).map(v => v.taskId);
  const canDowngrade = run && run.previous === run.headSha && !incomplete.length && verdicts.length === run.slots.length &&
    !run.slots.some(slot => slot.scope?.notes.length) && verdicts.every(verdict => verdict.findings.every(note => note.severity === "nonBlocking"));
  const notes = canDowngrade ? verdicts.map((verdict, index) => downgradedIds(verdict, open, answers[index]!)) : undefined;
  let disputed = false;
  for (const f of open) {
    const fixed = answers.filter(a => a.get(f.id!) === "fixed");
    if (verdicts.length && !incomplete.length && fixed.length === verdicts.length) continue;
    if (notes && answers.every((answer, index) => answer.get(f.id!) === "fixed" || notes[index]!.has(f.id!))) {
      const raisers = verdicts.flatMap(({ model }, index) => model && (f.raisedBy ? model === f.raisedBy : shortName(model) === f.by) ? [index] : []);
      if (run?.recheckId === f.id || (raisers.length === 1 && notes[raisers[0]!]!.has(f.id!))) continue;
    }
    if (fixed.length && fixed.length < verdicts.length) disputed = true;
    merged.push({ id: f.id!, mustFixId: f.id, taskId: "", n: 0, lane: "reviewer", finding: asFinding(f), by: f.by,
      raisedBy: f.raisedBy, members: [], bucket: "must", counts: true, why: "still_open" });
  }
  for (const v of verdicts) {
    const { taskId, lane, model } = v;
    const company = v.company ?? (model && companyOf(model));
    v.findings.forEach((finding, i) => {
      const counts = finding.severity === "blocking" && !finding.outOfScope;
      merged.push({ id: `${taskId}#${i + 1}`, taskId, n: i + 1, lane, finding, raisedBy: counts ? model : undefined,
        members: company ? [{ taskId, lane, model, company }] : [], bucket: counts ? "must" : "note", counts,
        why: finding.outOfScope ? "out_of_scope" : !counts ? "non_blocking" : finding.repro ? "repro" : "reviewer" });
    });
  }
  return { merged, incomplete, disputed };
}

/** `waiting`: its assigned task resumes automatically. `failure`: it can no longer report. */
export type Slot = Reviewer & {
  taskId?: string;
  reportId?: number;
  failure?: string;
  waiting?: string;
  scope?: { reportId: number; notes: number[] };
  substitutedFor?: string;
};
export type Pending = { request: string; kind: "plan" | "failure" | "dispute"; why: string; notified?: number };
export type Run = {
  generation?: string;
  amended?: true;
  retained?: StoredFinding[];
  retiring?: string[];
  exhausted?: string[];
  patchId: string;
  headSha: string;
  slots: Slot[];
  earlier: StoredFinding[];
  previous?: string;
  recheckId?: string;
  pending?: Pending;
  reason?: string;
  settled?: StoredFinding[];
  writer?: string | null;
  delivered?: string[];
  deliveryError?: string;
  sent?: boolean;
  groups?: ReviewDecision["groups"];
  answered?: string;
};

export const roster = (slots: readonly Slot[]): Reviewer[] => slots.map(({ model, effort, mandate }) => ({ model, effort, ...(mandate ? { mandate } : {}) }));
export const openFindings = (run: Run) => (run.settled ?? run.earlier).filter(f => f.bucket === "must");

export function reviewRequestKind(run: Run, input: ReviewDecision, pending = run.pending): Pending["kind"] | undefined {
  if (pending && pending.request === input.request) return pending.kind;
  if (input.action === "recheck" && run.settled && (!pending || pending.kind === "dispute") &&
      openFindings(run).some(finding => finding.id === input.request)) return "dispute";
}

export function replacementModel(slot: Slot, slots: readonly Slot[], picks: readonly string[], offered: readonly AiModel[], unavailable: ReadonlySet<string>) {
  if (slot.mandate || slots.some(other => other.mandate === "exact")) return;
  const eligible = offered.filter(model => !model.fast && !model.off && model.refused === undefined && model.efforts.includes(slot.effort) &&
    model.id !== slot.model && !unavailable.has(model.id));
  const preferred = [...slots.map(other => other.model), ...picks].find(id => eligible.some(model => model.id === id));
  if (preferred) return preferred;
  const exhausted = new Set([slot.model, ...unavailable].map(id => companyOf(id)));
  const tiers = ["strongest", "strong", "fast", "fastest"];
  return eligible.filter(model => !exhausted.has(model.company))
    .sort((left, right) => tiers.indexOf(tierOf(left.id)) - tiers.indexOf(tierOf(right.id)))[0]?.id;
}

export async function unchangedFindings(findings: ReviewFinding[], previous: string, head: string,
  file: (path: string, sha: string) => Promise<string | undefined | null>) {
  const byPath = new Map<string, ReturnType<typeof changedLines>>();
  const notes: number[] = [];
  for (const [index, finding] of findings.entries()) {
    if (finding.severity !== "blocking" || finding.outOfScope) continue;
    const { line, endLine = line } = finding;
    const path = finding.path?.replace(/^\.\//, "");
    if (previous !== head && line && endLine && path && !path.split("/").some(part => !part || part === ".." || part === ".")) {
      let ranges = byPath.get(path);
      if (!ranges) {
        const [before, after] = await Promise.all([file(path, previous), file(path, head)]);
        ranges = before === null || after === null || after === before ? [] : changedLines(before ?? "", after ?? "");
        byPath.set(path, ranges);
      }
      if (ranges.some(({ first, last }) => first <= endLine && last >= line)) continue;
    }
    notes.push(index);
  }
  return notes;
}

export function scopedVerdict(verdict: ReviewVerdict, reportId: number, slot?: Slot): ReviewVerdict {
  const notes = slot?.scope?.reportId === reportId ? slot.scope.notes : undefined;
  if (!notes?.length || !verdict.findings) return verdict;
  return { ...verdict, blocking: verdict.blocking - notes.length, nonBlocking: verdict.nonBlocking + notes.length,
    findings: verdict.findings.map((finding, index) => notes.includes(index) ? { ...finding, severity: "nonBlocking" } : finding) };
}
