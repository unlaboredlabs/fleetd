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
import { defaultBase } from "./next.ts";
import { needsPrLabels } from "./pr_workflows.ts";
import { WAIT_BASE_IN } from "./records.ts";
import { regenerateConfig, updateWithGit } from "./regen.ts";
import { BASE_IN_MS } from "./states.ts";
import type { Train } from "./service.ts";
import { repoVerifying } from "./verify.ts";

export { BASE_IN_MS };
const TRIES = 3;

/** A PR as it goes to review: `since`, when its base was taken in, or none where it may be behind. */
export type Admitted = { pull: Pull; since?: number };

/** Unknown workflows or PR files keep the normal label-then-update order. */
async function labelFirst(t: Train, change: Change, base: string, tip: string): Promise<boolean> {
  try {
    return needsPrLabels(await t.workflowFilesAt(change.repo, tip), await t.changeFiles(change), { base, head: change.branch });
  } catch {
    return true;
  }
}

/**
 * The Change's PR brought up to date with its base. It stays as it is where a person merges it, it is held, its
 * approval would go, or its host refuses: it is reviewed and goes on as it did before. Its base counts as taken in only
 * once its host finds nothing more to take in at the very head read: a push by its writer meanwhile wins, and the base
 * is taken into that one instead.
 */
export async function takeBaseIn(t: Train, change: Change, pull: Pull): Promise<Admitted> {
  const { repo, prNumber } = change;
  const host = hostApi(t, repo);
  for (let tries = 0; tries < TRIES; tries++) {
    const base = pull.base.ref;
    const head = { ...change, headSha: pull.head.sha.toLowerCase() };
    if (pull.state !== "open" || pull.draft || held(pull) || base !== (await defaultBase(t, repo, pull))) return { pull };
    const tip = await host.branchSha(repo, base);
    if (await labelFirst(t, head, base, tip)) return { pull };
    const since = baseIn(t, head);
    if (since !== undefined) return { pull, since };
    if ((await t.mergeDecision(head)).by === "person") return { pull };
    const now = t.nowMs();
    // An up-to-date branch needs no update request, even while its own checks are running.
    if (await host.contains(repo, tip, head.headSha)) return { pull, since: now };
    const rules = await t.rules(repo, base);
    // Admission needs the approval policy. Read the required checks again when the PR is ready.
    t.ciConfigs.delete(`${repo}\u0000${base}`);
    const merge = rules.approval && rules.dismissStale;
    if (rules.unread.length > 0 || (merge && rebasesWithGit(repo))) return { pull };
    let update: Awaited<ReturnType<typeof updateWithGit>>;
    try {
      // Regeneration compares migrations against the original fork point. Leave it intact until that check.
      const config = await regenerateConfig(t, repo, base);
      if (config === null) return { pull };
      const dir = config?.migrations;
      if (dir && (await host.addedFiles(repo, prNumber)).some((path) => path.startsWith(dir.replace(/\/?$/, "/")))) return { pull };
      update = rebasesWithGit(repo) ? await updateWithGit(t, head, pull) : supported(await host.updateBranch(repo, prNumber, !merge && pull.rebaseable !== false), "bring a PR's branch up to date");
    } catch (error) {
      update = { why: (error as Error).message };
    }
    if (typeof update === "object") console.info(`train: ${change.changeId} goes to review as it is, not brought up to date with ${base}: ${update.why}`);
    const seen = update === "rebased" ? await t.rebasedPull(head) : await host.pull(repo, prNumber);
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
 * label is what runs some of its checks.
 */
export async function goesAsItIs(t: Train, change: Change, pull: Pull): Promise<boolean | "unknown"> {
  const { repo, changeId, headSha } = change;
  if (repoVerifying(t, repo, change.projectRef) && pull.mergeable_state !== "behind" && !conflicts(pull) && baseIn(t, change) !== undefined) {
    const tip = await hostApi(t, repo).branchSha(repo, pull.base.ref);
    if (!(await labelFirst(t, change, pull.base.ref, tip))) {
      if (pull.mergeable_state === "unknown") return "unknown";
      t.records.setWait(changeId, WAIT_BASE_IN, headSha, "used");
      return true;
    }
  }
  return false;
}

/** Once the pre-review update expires, only a head that still contains the base can use those checks. */
export function baseTooOld(t: Train, change: Change): boolean {
  const wait = t.records.wait(change.changeId, WAIT_BASE_IN);
  return wait?.head === change.headSha && t.nowMs() - wait.sinceMs >= BASE_IN_MS;
}
