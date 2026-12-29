// A new patch after an approved head (the hub's reviews/service.ts `classify` and `onBase`): read from GitHub's
// diffs, it is the approved patch rebased cleanly (the approval carries, no reviewer starts), a rebase that only
// resolved conflicts with the base (a short review of those files), or something else (a full review). How the diffs
// compare and what each outcome means are the hub's (`fleetd/hub/reviews/rebase`, `carry`), imported. All of it is
// GitHub's API, read with no transaction open (the spawn job asks it, ./reviews.ts).
import type { Change } from "fleetd/contracts";
import { carryOutcome, type Rebased } from "fleetd/hub/reviews/carry";
import { compare, type Rebase } from "fleetd/hub/reviews/rebase";
import type { Service } from "../area.ts";
import type { TrainDeps } from "./changes.ts";
import { reviewPatchId } from "./patch_id.ts";

/** How many commits the base may have gained before a dropped commit is no longer looked for among them (the hub's). */
const LANDED_MAX = 100;

/** The approved head a new patch is held against: its reviewer's clean verdict, on another patch. */
export type Approved = { taskId: string; head: string; patchId: string };

/** The patch id of the commit `sha` alone: its diff against its first parent. Undefined for a commit with no diff. */
async function commitPatchId(deps: TrainDeps, service: Service, team: string, repo: string, sha: string): Promise<string | undefined> {
  return reviewPatchId(await deps.github.commitDiff(service, team, repo, sha));
}

/** Whether the approved head's commits the new head dropped are on the base now (the hub's `onBase`). */
async function onBase(deps: TrainDeps, service: Service, team: string, repo: string, base: string, from: string, dropped: string[]): Promise<boolean> {
  const last = dropped.at(-1);
  if (last === undefined) return true;
  const missing = await deps.github.range(service, team, repo, base, last);
  if (missing && missing.commits.length === 0) return true;
  const landed = await deps.github.range(service, team, repo, from, base);
  if (!landed || landed.commits.length === 0 || landed.commits.length > LANDED_MAX) return false;
  const patches = new Set<string>();
  for (const sha of landed.commits) {
    // A commit with no diff of its own lands nothing.
    const id = await commitPatchId(deps, service, team, repo, sha).catch(() => undefined);
    if (id !== undefined) patches.add(id);
  }
  const whole = reviewPatchId(await deps.github.diff(service, team, repo, from, last));
  if (whole !== undefined && patches.has(whole)) return true;
  for (const sha of dropped) {
    const id = await commitPatchId(deps, service, team, repo, sha);
    if (id === undefined || !patches.has(id)) return false;
  }
  return true;
}

/** How the Change's new patch `patchId` stands against `approved`; undefined when GitHub can't say (a full review). */
export async function classify(deps: TrainDeps, service: Service, team: string, change: Change, patchId: string, approved: Approved): Promise<Rebased | undefined> {
  const repo = change.repo;
  const pull = await deps.github.pull(service, team, repo, change.prNumber);
  const base = await deps.github.branchSha(service, team, repo, pull.base.ref);
  const own = await deps.github.range(service, team, repo, base, change.headSha);
  const rev = await deps.github.range(service, team, repo, base, approved.head);
  if (!own || !rev || own.commits.length === 0) return undefined;
  const rebased = (outcome: Rebase): Rebased => ({ fromTask: approved.taskId, fromHead: approved.head, fromBase: rev.base, base: own.base, outcome });
  const dropped = rev.commits.slice(0, Math.max(rev.commits.length - own.commits.length, 0));
  if (dropped.length > 0 && !(await onBase(deps, service, team, repo, base, rev.base, dropped))) return rebased({ kind: "changed" });
  const below = dropped.at(-1) ?? rev.base;
  const approvedDiff = await deps.github.diff(service, team, repo, below, approved.head);
  const now = await deps.github.diff(service, team, repo, own.base, change.headSha);
  const moved = await deps.github.diff(service, team, repo, rev.base, own.base);
  // The comparison must cover the exact diffs the gate saw. A base that moved between
  // the reads, or a truncated/empty compare, cannot lend another head an approval.
  if (reviewPatchId(now) !== patchId || (!dropped.length && reviewPatchId(approvedDiff) !== approved.patchId)) return rebased({ kind: "changed" });
  const outcome = await carryOutcome(compare(approvedDiff, now, moved), own.commits.length, rev.commits.length, dropped.length, async () => reviewPatchId(approvedDiff) === patchId);
  return rebased(outcome);
}
