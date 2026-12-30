// "Merge, then verify"'s line (the hub's hub/train/lanes.ts): no batches. Each ready PR goes on the base it took in
// before its review and the checks that ran beside that (./base_in.ts), or is rebased onto its base as the base is then,
// and it merges the moment its own fast set is green, while others do the same beside it: up to `ciAtOnce` PRs of a
// repo in CI at once (`.fleetd/train.json`, 4 by default). A PR that merges after another merged meanwhile lands if
// GitHub sees no conflict; what the two break only together, the base's own CI finds after the merge (./verify.ts). A
// revert the train opened goes before any other PR, then a PR that fixes the red base (./red_fix.ts), which takes a
// place in CI even when the others are all taken, so a red base's fix never waits behind PRs merging onto it.
//
// The hub keeps the PRs in CI side by side in memory, each in a promise of its own. Here every Change in CI or merging
// is one of them, read from its row at each step: the repo's step (./merge.ts `lanes`) looks at each in turn and takes
// ready ones into the free places, so any instance's step goes on from the last. The hub's texts and its `lineOrder`
// aren't in the package (lanes.ts imports the hub's service): they are copied here, each saying so.
import type { Change } from "fleetd/contracts";
import type { Tx } from "../area.ts";
import type { TrainHost } from "./host.ts";
import * as records from "./records.ts";
import { fixesFirst } from "./red_fix.ts";

/** The line's own note on a ready PR it leaves waiting (the hub's `FULL`). */
export const FULL = "waiting for a free place in CI: ";
/** A PR GitHub refused to merge for being behind its base: it goes again, rebased, as no failed try (the hub's `BEHIND`). */
export const BEHIND = "another PR merged during its CI and its base requires it up to date, so it is rebased and tested again on ";
/** The note on a ready PR while the repo's places are full (the hub's `lanesFull`). */
export const lanesFull = (n: number) => `${FULL}${n === 1 ? "1 PR is" : `${n} PRs are`} in CI at once here, the most this repo allows`;

/** Whether the repo's train merges, then verifies: its project's How it merges (the hub's `verifying`). */
export async function verifying(tx: Tx, host: Pick<TrainHost, "mergeMode">, repo: string): Promise<boolean> {
  if (host.mergeMode === undefined) return false;
  const train = await records.train(tx, repo);
  return train !== undefined && (await host.mergeMode(tx, train.projectRef)) === "verify_after";
}

/**
 * The ready Changes in the order the line takes them: the train's reverts, then urgent PRs, then red-base fixes, the rest as
 * they stand (the hub's).
 */
export async function lineOrder<T extends { change: Change }>(tx: Tx, host: Pick<TrainHost, "workstream">, repo: string, ready: T[]): Promise<T[]> {
  const reverts = new Set(await records.revertPrs(tx, repo));
  const first = ready.filter((c) => reverts.has(c.change.prNumber));
  return [...first, ...(await fixesFirst(tx, host, repo, ready.filter((c) => !first.includes(c))))];
}
