// The base taken into a PR before its review, so that its review and its final checks run side by side: a PR behind
// its base is brought up to date as it is admitted (service.ts `admit`), when it joins and at each push by its writer,
// and its reviewer reads the very commit whose checks run. The base moving on during the review starts nothing again.
// After the review the PR goes through CI as it stands: in "Merge, then verify" with those checks, unless its base was
// taken in BASE_IN_MS ago by the time it merges, or its host says it conflicts or must be up to date; in "Test, then
// merge" only while its base hasn't moved, as any PR there. What may merge is no different: a clean review of the very
// patch and green checks on the very commit are asked for right before every merge.
import type { Change } from "../../shared/contracts.ts";
import { conflicts, held, type Pull } from "./github.ts";
import { hostApi, supported } from "./host_api.ts";
import { rebasesWithGit } from "./host_rules.ts";
import { defaultBase, labelGate } from "./next.ts";
import { WAIT_BASE_IN } from "./records.ts";
import { updateWithGit } from "./regen.ts";
import type { Train } from "./service.ts";
import { repoVerifying } from "./verify.ts";

/** How old the base in a PR may be when it merges: longer, and it is brought up to date and tested again. */
export const BASE_IN_MS = 30 * 60_000;
const TRIES = 3;

/** A PR as it goes to review: `since`, when its base was taken in, or none where it may be behind. */
export type Admitted = { pull: Pull; since?: number };

/**
 * The Change's PR brought up to date with its base. It stays as it is where a person merges it, it is held, its
 * approval would go, or its host refuses: it is reviewed and goes on as it did before. Its base counts as taken in only
 * once its host finds nothing more to take in at the very head read: a push by its writer meanwhile wins, and the base
 * is taken into that one instead.
 */
export async function takeBaseIn(t: Train, change: Change, pull: Pull): Promise<Admitted> {
  const { repo, prNumber } = change;
  const base = pull.base.ref;
  const at = (p: Pull): Change => ({ ...change, headSha: p.head.sha.toLowerCase() });
  if (held(pull) || base !== (await defaultBase(t, repo, pull))) return { pull };
  const since = baseIn(t, at(pull));
  if (since !== undefined) return { pull, since };
  const rules = await t.rules(repo, base);
  // Where a push drops an approval the base is merged in, as a rebase would drop it: git only rebases.
  const merge = rules.approval && rules.dismissStale;
  if (rules.unread.length > 0 || (merge && rebasesWithGit(repo))) return { pull };
  if ((await t.mergeDecision(at(pull))).by === "person") return { pull };
  for (let tries = 0; tries < TRIES; tries++) {
    const now = t.nowMs();
    let update: Awaited<ReturnType<typeof updateWithGit>>;
    try {
      update = rebasesWithGit(repo) ? await updateWithGit(t, at(pull), pull) : supported(await hostApi(t, repo).updateBranch(repo, prNumber, !merge && pull.rebaseable !== false), "bring a PR's branch up to date");
    } catch (error) {
      update = { why: (error as Error).message };
    }
    if (typeof update === "object") console.info(`train: ${change.changeId} goes to review as it is, not brought up to date with ${base}: ${update.why}`);
    const seen = update === "rebased" ? await t.rebasedPull(at(pull)) : await hostApi(t, repo).pull(repo, prNumber);
    if (seen.head.sha === pull.head.sha) return { pull: seen, ...(update === "current" ? { since: now } : {}) };
    if (update === "rebased") t.pushed.set(change.changeId, [seen.head.sha.toLowerCase(), t.nowMs()]);
    pull = seen;
  }
  return { pull };
}

/** When the Change's head took its base in, if it hasn't gone to CI with it yet and may still. */
function baseIn(t: Train, change: Change): number | undefined {
  const wait = t.records.wait(change.changeId, WAIT_BASE_IN);
  return wait?.head === change.headSha && wait.state === "in" && t.nowMs() - wait.sinceMs < BASE_IN_MS ? wait.sinceMs : undefined;
}

/** Keeps when the head admitted took its base in; none, and what an earlier head had goes. */
export function keepBaseIn(t: Train, change: Change, { pull, since }: Admitted): void {
  t.records.endWait(change.changeId, WAIT_BASE_IN);
  if (since !== undefined) t.records.startWait(change, WAIT_BASE_IN, pull.head.sha.toLowerCase(), since, "in");
}

/**
 * Whether the Change goes to CI on the base it took in before its review, and so on the checks that ran beside it: only
 * once, in "Merge, then verify", and not where its base requires it up to date and it is behind, it conflicts, or the
 * label is what runs some of its checks. Any other forgets it: it is brought up to date now.
 */
export async function goesAsItIs(t: Train, change: Change, pull: Pull): Promise<boolean> {
  const { repo, changeId, headSha } = change;
  if (repoVerifying(t, repo, change.projectRef) && pull.mergeable_state !== "behind" && !conflicts(pull) && baseIn(t, change) !== undefined) {
    const gate = await labelGate(t, repo, pull.base.ref);
    if (gate.kind === "checks" && gate.names.length === 0) {
      t.records.setWait(changeId, WAIT_BASE_IN, headSha, "used");
      return true;
    }
  }
  t.records.endWait(changeId, WAIT_BASE_IN);
  return false;
}

/** Whether the base in the Change is too old to merge on: that goes, so it is brought up to date next. */
export function baseTooOld(t: Train, change: Change): boolean {
  const wait = t.records.wait(change.changeId, WAIT_BASE_IN);
  if (!wait || t.nowMs() - wait.sinceMs < BASE_IN_MS) return false;
  t.records.endWait(change.changeId, WAIT_BASE_IN);
  return true;
}
