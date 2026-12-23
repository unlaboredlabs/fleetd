// A merge that landed, but not as checked: another head, base or parent than the train asked for (host_rules.ts
// `UNEXPECTED_LANDING`). It is never counted as merged and never tried again. The line of its repo stops, the merges
// already on their way too, until its lead has looked and enqueued that PR again, or it leaves the train.
import type { Change } from "../../shared/contracts.ts";
import { prNote } from "./events.ts";
import { readsMergeBack } from "./host_rules.ts";
import { LINE_STOPPED } from "./notes.ts";
import { errorText, WAIT_LANDING, WAITING } from "./records.ts";
import type { Train } from "./service.ts";

/** Whether the Change landed not as checked, and its lead hasn't enqueued it again. */
export const strayed = (t: Train, change: Change): boolean => t.records.wait(change.changeId, WAIT_LANDING) !== undefined;

/** Why nothing of `repo` merges now, as each Change in its line says it; undefined while its line goes on. */
export function lineStopped(t: Train, repo: string): string | undefined {
  if (!readsMergeBack(repo)) return undefined;
  const by = t.records.inTrain(repo, ["ci_failed"]).find((c) => strayed(t, c));
  return by && `${LINE_STOPPED}${by.changeId} (#${by.prNumber}) landed, but not as checked, and its lead has to look at it first`;
}

/** The Change, in `merging`, landed not as checked, as `message` says it: its repo's line stops, and its lead hears. */
export async function stray(t: Train, change: Change, message: string): Promise<void> {
  console.warn(`train: ${change.changeId}: ${message}`);
  t.records.startWait(change, WAIT_LANDING, change.headSha, t.nowMs(), WAITING);
  t.update(change.changeId, ["merging"], (c) => ({ ...c, state: "ci_failed", lastError: errorText(message) }));
  await strayTold(t, change, message);
}

/** The lead hears of it once, after a restart in between too. */
export async function strayTold(t: Train, change: Change, message = change.lastError ?? "it landed, but not as checked"): Promise<void> {
  if (t.records.wait(change.changeId, WAIT_LANDING)?.state !== WAITING) return;
  const text =
    `${message}. The train doesn't count it as merged, and merges nothing else of ${change.repo} until you have looked at what landed: ` +
    "check its commit on the base, and have it reverted if it shouldn't stand. Then call `change_enqueue` for this PR, and the line goes on. Tell the human, this once";
  await t.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text), change.workstreamId);
  t.records.setWait(change.changeId, WAIT_LANDING, change.headSha, "told");
}
