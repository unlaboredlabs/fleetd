// Display and exact identity only. Older records also name provider and proof lanes.
import type { AiCompany } from "../../shared/contracts.ts";
import { shortName } from "../../shared/ai_models.ts";
import type { MustFixAnswer, ReviewFinding } from "./verdict_input.ts";

export type Lane = "reviewer" | "claude" | "google" | "openai" | "xai" | "breaker" | "second" | "check";

/** Plain company display names (never internal harness names). */
export const COMPANY_NAMES: Record<AiCompany, string> = {
  claude: "Claude",
  google: "Google Antigravity",
  openai: "OpenAI",
  xai: "Grok Build",
};

export const companyDisplay = (company: AiCompany): string => COMPANY_NAMES[company] ?? company;

export const MAX_ROUNDS = 3;

export type LaneVerdict = {
  taskId: string;
  slotId?: string;
  lane: Lane;
  company?: AiCompany;
  model?: string;
  findings: ReviewFinding[];
  /** Round 2+ fixed/open answers for earlier must-fix ids. */
  resolved?: MustFixAnswer[];
};

export type Merged = {
  id: string;
  mustFixId?: string;
  taskId: string;
  n: number;
  lane: Lane;
  finding: ReviewFinding;
  by?: string;
  raisedBy?: string;
  members: { lane: Lane; company: AiCompany; model?: string; taskId: string }[];
  bucket: "must" | "note" | "followup";
  counts: boolean;
  why: "reviewer" | "non_blocking" | "repro" | "out_of_scope" | "still_open";
};

type Identity = Pick<ReviewFinding, "path" | "line" | "endLine" | "claim"> & { id?: string; mustFixId?: string };
export const findingFingerprint = (f: Identity) => JSON.stringify([f.path, f.line, f.endLine, f.claim]);
export const sameFinding = (a: Identity, b: Identity) => findingFingerprint(a) === findingFingerprint(b);
export function sameMustFix(a: Identity, b: Identity): boolean {
  const left = a.mustFixId ?? a.id;
  const right = b.mustFixId ?? b.id;
  return left && right ? left === right : sameFinding(a,b);
}

export const attributionOf = (m: Merged) => m.by ?? (m.members.map(v => v.model ? shortName(v.model) : companyDisplay(v.company)).join(", ") || "Reviewer");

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
