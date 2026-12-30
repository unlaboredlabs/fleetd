// The base taken into a PR before its review, so that its review and its final checks run side by side: a PR behind
// its base is brought up to date as it is admitted (./reviews.ts `admitJob`), when it joins and at each push by its
// writer, and its reviewer reads the very commit whose checks run. The base moving on during the review starts nothing
// again. After the review the PR goes through CI as it stands: in "Merge, then verify" with those checks, unless its
// base was taken in BASE_IN_MS ago by the time it merges, or its host says it conflicts or must be up to date; in
// "Test, then merge" only while its base hasn't moved, as any PR there. What may merge is no different: a clean review
// of the very patch (`gateReady`) and green checks on the very commit are asked for right before every merge.
import { needsPrLabels } from "fleetd/hub/train/pr_workflows";
import { rebasesWithGit } from "fleetd/hub/train/host_rules";
import { BASE_IN_MS, WAIT_BASE_IN as BASE_IN } from "fleetd/hub/train/states";
import type { Change } from "fleetd/contracts";
import { hostOf, isOwn } from "fleetd/shared/git_host";
import { pullNow } from "../github/told.ts";
import { supported } from "../github/unsupported.ts";
import type { Service, Tx } from "../area.ts";
import type { TrainDeps } from "./changes.ts";
import { GithubUnavailable, type Pull } from "./host.ts";
import { isHeld, rulesOf } from "./merge.ts";
import { regenerateConfig } from "./regen.ts";
import { baseHold } from "./restack.ts";
import { filesOf, mergeDecision } from "./who_merges.ts";

export { BASE_IN_MS, BASE_IN };

/** A head as it goes to review: `since`, when its base was taken in, or none where it may be behind. */
export type Admitted = { sha: string; since?: number; conflict?: true };

/** Unknown workflows or PR files keep the normal label-then-update order. */
export async function labelFirst(deps: TrainDeps, service: Service, team: string, change: Change, base: string): Promise<boolean> {
  // A push to the landing branch has no PR labels. Its commit can go to review straight away.
  if (isOwn(change.prNumber)) return false;
  try {
    return needsPrLabels(await deps.github.workflowFiles(service, team, change.repo, base), await filesOf(deps, service, team, change), { base, head: change.branch });
  } catch {
    return true;
  }
}

/**
 * The queued Change's PR brought up to date with its base. Its head stays as it is where nothing is to be taken in, a
 * person merges it, it is held, its approval would go, or its host refuses: it is reviewed and goes on as it did
 * before. Undefined when the head moved meanwhile: a push by its writer wins, and the new head is admitted instead.
 */
export async function takeBaseIn(deps: TrainDeps, service: Service, team: string, change: Change, pull: Pull): Promise<Admitted | undefined> {
  const { repo } = change;
  const sha = pull.head.sha.toLowerCase();
  // Only the landing push starts checks for a change without a PR, including one held for a person.
  const own = isOwn(change.prNumber);
  if (pull.state !== "open" || pull.merged || (!own && isHeld(pull)) || baseHold(pull) !== undefined) return { sha };
  const read = <T>(work: (tx: Tx) => Promise<T>) => service.db.transaction(team, work);
  const head = { ...change, headSha: sha };
  if (await labelFirst(deps, service, team, head, pull.base.ref)) return { sha };
  const now = service.clock.now();
  const since = await read((tx) => baseIn(tx, head, now));
  if (since !== undefined) return { sha, since };
  const rules = await rulesOf(deps, service, team, repo, pull.base.ref);
  // Where a push drops an approval the base is merged in, as a rebase would drop it: git only rebases.
  const merge = rules.approval && rules.dismissStale;
  if (own && rules.unread) throw new GithubUnavailable("Waiting to read the base branch rules before preparing the landing");
  if (rules.unread || (merge && rebasesWithGit(repo))) return { sha };
  if (!own && (await mergeDecision(deps, service, team, read, head)).by === "person") return { sha };
  try {
    // A migration must be checked against the original fork point before any rebase (./regen.ts).
    const config = own ? undefined : await regenerateConfig(deps, service, team, repo, pull.base.ref);
    if (config === null) return { sha };
    const dir = config?.migrations;
    if (dir && (await deps.github.addedFiles(service, team, repo, change.prNumber)).some((path) => path.startsWith(dir.replace(/\/?$/, "/")))) return { sha };
    const update = supported(await deps.github.rebase(service, team, repo, pull, merge), "bring a branch up to date");
    if (update.kind === "current") return { sha, since: now };
    if (update.kind === "rebased") {
      const after = await pullNow(deps.github, service, team, repo, change.prNumber);
      if (after.head.sha.toLowerCase() !== update.sha || after.base.ref !== pull.base.ref) return undefined;
      return { sha: update.sha, since: now };
    }
    // No landing push means no checks. Send conflicts back and retry a busy or unconfirmed preparation.
    if (own && update.kind === "conflict") return { sha, conflict: true };
    if (own) throw new GithubUnavailable("The landing commit is not ready yet");
  } catch (error) {
    if (own || error instanceof GithubUnavailable) throw error;
    console.info(`train: ${change.changeId} goes to review as it is, ${hostOf(repo).name} not bringing it up to date: ${(error as Error).message}`);
  }
  return (await pullNow(deps.github, service, team, repo, change.prNumber)).head.sha.toLowerCase() === sha ? { sha } : undefined;
}

/** When the Change's head took its base in, if it hasn't gone to CI with it yet and may still. */
export async function baseIn(tx: Tx, change: Change, now: number): Promise<number | undefined> {
  const [row] = await tx<{ since_ms: string }[]>`select since_ms from train_waits
    where change_id = ${change.changeId} and kind = ${BASE_IN} and head = ${change.headSha} and state = 'in' and since_ms > ${now - BASE_IN_MS}`;
  return row && Number(row.since_ms);
}

/** Keeps when the head admitted took its base in; none, and what an earlier head had goes. */
export async function keepBaseIn(tx: Tx, change: Change, { sha, since }: Admitted, state: "in" | "used" = "in"): Promise<void> {
  await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${BASE_IN}`;
  if (since !== undefined) await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${BASE_IN}, ${change.repo}, ${sha}, ${since}, ${state})`;
}
