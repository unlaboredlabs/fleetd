import { findingText } from "./finding_text.ts";
import type { LaneVerdict } from "./panel_rules.ts";
import { asFinding, type Run } from "./plan.ts";
import type { ReviewFinding } from "./verdict_input.ts";

export type Candidate = { tree: string; base: string; baseRef: string; announced?: string[]; waitingSince?: number };

export function frozenCandidate(setting: string | undefined, repo: string, number: number): boolean {
  const target = `${repo.toLowerCase()}#${number}`;
  return !!setting?.split(",").some(value => value.trim() === "1" || value.trim().toLowerCase() === target);
}

/** Use the actual PR base, including for a stack. Never put untrusted ref text in a shell command. */
export function gitReviewPrompt(prompt: string, head: string, base?: string): string {
  const diff = base && /^[a-f0-9]{40,64}$/i.test(base)
    ? `fetch the base with \`git fetch origin ${base}\` if needed, then \`git diff ${base}...${head}\``
    : `get the PR base with pull_request view, fetch that branch, then \`git diff FETCH_HEAD...${head}\``;
  return prompt.replace(/`gh pr diff [^`]+`/g, () => diff);
}

export function candidatePrompt(prompt: string, head: string, candidate: Candidate): string {
  const diff = `git diff ${candidate.base}...${head}`;
  return [
    prompt.replace(/`gh pr diff [^`]+`/g, `\`${diff}\``),
    `Frozen tree ${candidate.tree}. Use only this checkout and the pinned diff (\`git fetch origin ${candidate.base}\` if needed), never the moving PR.`,
    'For every blocker use this evidence format: "<proof>\\nProposed edit: <smallest concrete change>". Do not apply it.',
  ].join("\n");
}

export function candidateFindingError(findings: readonly ReviewFinding[]): string | undefined {
  for (const [index, finding] of findings.entries()) {
    if (finding.severity !== "blocking" || finding.outOfScope) continue;
    const parts = finding.evidence?.split(/proposed edit\s*:/iu);
    if (!parts?.[1]?.trim() || (!parts[0]?.trim() && !finding.repro)) {
      return `Finding ${index + 1} needs evidence and a proposed edit. Nothing was filed. Resubmit the whole report with evidence: "<proof>\\nProposed edit: <smallest concrete change>".`;
    }
  }
}

export function previewBlockers(run: Run, reports: readonly LaneVerdict[]): { ids: string[]; text: string } | undefined {
  const fresh = new Map<string, string>();
  const announced = new Set(run.candidate?.announced);
  for (const report of reports) {
    for (const [index, finding] of report.findings.entries()) {
      const key = `${report.taskId}:${index}`;
      if (!announced.has(key) && finding.severity === "blocking" && !finding.outOfScope) fresh.set(key, findingText(finding, undefined));
    }
    for (const answer of report.resolved ?? []) {
      if (answer.status !== "open" || announced.has(answer.id)) continue;
      const earlier = run.earlier.find(finding => finding.id === answer.id);
      if (earlier) fresh.set(answer.id, `${answer.id}: ${findingText(asFinding(earlier), undefined)}\n${answer.why ?? ""}`);
    }
  }
  if (!fresh.size) return;
  return {
    ids: [...fresh.keys()],
    text: `Early blocker at ${run.headSha}. Review is still running. Investigate now, but do not push until the full repair packet arrives. End your turn rather than waiting.\n\n${[...fresh.values()].join("\n\n")}`,
  };
}

export function packetHeader(head: string, candidate: Candidate): string {
  return `Repair packet for ${head} (tree ${candidate.tree}). Check the evidence, fix all must-fixes together, then push one checked revision. Proposed edits are suggestions, not approvals.`;
}
