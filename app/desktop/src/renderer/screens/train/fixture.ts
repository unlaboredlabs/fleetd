import type { Change, ChangesListInput, ChangesListOutput, ProjectRef } from "../../../shared/contracts";
import { lineReads } from "./model.ts";

/** changes_list's answer to each of the card's reads (model.ts lineReads), as the hub would give it. */
export const changesAnswers = (project: ProjectRef, changes: readonly Change[]): Array<{ readonly input: ChangesListInput; readonly output: ChangesListOutput }> =>
  lineReads(project).map((input) => {
    const of = changes.filter((c) => c.state === input.state);
    const limit = input.limit ?? 50;
    return { input, output: { changes: of.slice(0, limit), ...(of.length > limit ? { truncated: true } : {}) } };
  });
