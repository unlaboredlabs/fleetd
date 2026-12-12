// How a completed review carries across a rebase.
import type { Rebase } from "./rebase.ts";

/** How a patch after an approved head is re-reviewed, as `review_rebases` records it. */
export type Rebased = { fromTask: string; fromHead: string; fromBase: string; base: string; outcome: Rebase };

/**
 * A new patch's outcome against its approved head, from the diffs' comparison: conflicts with more commits than the
 * approved head had is a change; with commits dropped, it is unchanged only when `samePatch` says the patch id, context
 * and all, is the approved one (asked only then).
 */
export async function carryOutcome(
  compared: Rebase,
  ownCommits: number,
  revCommits: number,
  dropped: number,
  samePatch: () => Promise<boolean>,
): Promise<Rebase> {
  if (compared.kind === "conflicts" && ownCommits > revCommits) return { kind: "changed" };
  if (compared.kind === "unchanged" && dropped > 0 && !(await samePatch())) return { kind: "changed" };
  return compared;
}

/** Whether the outcome carries the approval to the new patch. */
export const carries = (outcome: Rebase) => outcome.kind === "unchanged";

/** The conflicting files as `review_rebases.files` keeps them: one a line. */
export const filesOf = (outcome: Rebase) => (outcome.kind === "conflicts" ? outcome.files.join("\n") : "");

/** An outcome as `review_rebases` keeps it, read back. */
export const outcomeOfRow = (outcome: string, files: string): Rebase =>
  outcome === "unchanged" ? { kind: "unchanged" } : outcome === "conflicts" ? { kind: "conflicts", files: files.split("\n").filter(Boolean) } : { kind: "changed" };
