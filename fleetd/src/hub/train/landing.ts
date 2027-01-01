// A merge that landed, but not as checked: another head, base or parent than the train asked for (host_rules.ts
// `UNEXPECTED_LANDING`). It is never counted as merged and never tried again. The line of its repo stops, the merges
// already on their way too, until its lead has looked and enqueued that PR again, or it leaves the train.
import type { Change, ChangeState } from "../../shared/contracts.ts";
import { prNote } from "./events.ts";
import { hostApi } from "./host_api.ts";
import { readsMergeBack } from "./host_rules.ts";
import type { CheckedBase } from "./host_types.ts";
import { LINE_STOPPED } from "./notes.ts";
import { errorText, WAIT_LANDING, WAIT_MERGE, WAITING } from "./records.ts";
import type { Train } from "./service.ts";
import { watchFinished } from "./watch.ts";

/** Where a Change stands once its PR may have merged with no answer the train could use. */
const AFTER: ChangeState[] = ["queued", "reviewing", "ready", "needs_rebase", "ci_failed"];

/** Whether the Change landed not as checked, and its lead hasn't enqueued it again. */
export const strayed = (t: Train, change: Change): boolean => t.records.wait(change.changeId, WAIT_LANDING) !== undefined;

/** How long after a merge got no clear answer its PR must still read open for the merge not to have gone through. */
const MERGE_SETTLE_MS = 60_000;

/**
 * Why nothing of `repo` merges now, as each Change in its line says it; undefined while its line goes on. `merging`: as
 * the one Change whose turn it is to merge asks it, so another's merge has ended, its answer known or not.
 */
export function lineStopped(t: Train, repo: string, merging = false): string | undefined {
  if (!readsMergeBack(repo)) return undefined;
  const by = t.records.inTrain(repo, ["ci_failed"]).find((c) => strayed(t, c));
  if (by) return `${LINE_STOPPED}${by.changeId} (#${by.prNumber}) landed, but not as checked, and its lead has to look at it first`;
  const unread = t.records.inTrain(repo, merging ? ["merging", ...AFTER] : AFTER).find((c) => asked(t, c)?.open === false);
  return unread && `${LINE_STOPPED}${unread.changeId} (#${unread.prNumber}) may have merged, and the train couldn't read yet whether as checked`;
}

/** `open`: its PR was read as open long enough after (`stillOpen`), so the line goes on. */
type Asked = CheckedBase & { open: boolean };

/**
 * The merge of the Change is asked for now, on the base it was checked on. Kept until the host's answer is known, after
 * a restart too, so a PR found merged later still counts only by what landed (`proven`).
 */
export function asking(t: Train, change: Change, base: CheckedBase): void {
  t.records.endWait(change.changeId, WAIT_MERGE);
  t.records.startWait(change, WAIT_MERGE, change.headSha, t.nowMs(), JSON.stringify({ ...base, open: false } satisfies Asked));
}

/** Whether the line waits to know if the merge asked for the Change went through. */
export const unsettled = (t: Train, change: Change): boolean => asked(t, change)?.open === false;

/**
 * The Change's PR was read at `readAt` and isn't merged. Past `MERGE_SETTLE_MS` the merge asked for didn't go through,
 * and the line goes on; what was asked is kept, so one that lands later still counts only by what landed.
 */
export function stillOpen(t: Train, change: Change, readAt: number): void {
  const was = asked(t, change);
  if (!was || was.open || readAt - t.records.wait(change.changeId, WAIT_MERGE)!.sinceMs < MERGE_SETTLE_MS) return;
  t.records.setWait(change.changeId, WAIT_MERGE, change.headSha, JSON.stringify({ ...was, open: true } satisfies Asked));
}

/** The host has answered it: the merge landed, or didn't. */
export const answered = (t: Train, change: Change): void => t.records.endWait(change.changeId, WAIT_MERGE);

/** The merge asked for the Change with no clear answer; none once its PR was seen open at another head since. */
function asked(t: Train, change: Change): Asked | undefined {
  const wait = t.records.wait(change.changeId, WAIT_MERGE);
  return wait?.head === change.headSha ? (JSON.parse(wait.state) as Asked) : undefined;
}

/**
 * The Change's PR has merged. Where the train had asked for that merge without a clear answer, what landed says whether
 * it is the train's own: merged as checked, or not (`stray`). `unread` while that can't be told: it counts as neither,
 * and nothing else of its repo merges. `none`: the train had asked for no merge at this head.
 */
export async function proven(t: Train, change: Change, body: string | null | undefined): Promise<"none" | "settled" | "unread"> {
  const base = asked(t, change);
  if (!base) return "none";
  const { changeId, repo, prNumber, headSha } = change;
  let landing;
  let why = "it names no landing";
  try {
    landing = await hostApi(t, repo).landed?.(repo, prNumber, headSha, { ref: base.ref, sha: base.sha });
  } catch (error) {
    why = (error as Error).message;
  }
  if (!landing) {
    t.records.setWait(changeId, WAIT_MERGE, headSha, JSON.stringify({ ...base, open: false } satisfies Asked));
    t.warnHourly([`train: landing of ${changeId} not read`], why, `train: whether ${changeId} landed as checked not read: ${why}`);
    return "unread";
  }
  if (landing.kind === "refused") await stray(t, change, landing.message);
  else {
    // The train's own merge, its watch not begun.
    await watchFinished(t, repo, base.ref, landing.sha, change.prUrl, headSha);
    await t.finishMerged(change, landing.sha, body);
    answered(t, change);
  }
  return "settled";
}

/** The Change landed not as checked, as `message` says it: its repo's line stops, and its lead hears. */
export async function stray(t: Train, change: Change, message: string): Promise<void> {
  console.warn(`train: ${change.changeId}: ${message}`);
  t.records.startWait(change, WAIT_LANDING, change.headSha, t.nowMs(), WAITING);
  answered(t, change);
  t.update(change.changeId, ["merging", ...AFTER], (c) => ({ ...c, state: "ci_failed", lastError: errorText(message) }));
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
