// A stacked PR whose base landed (the hub's train/restack.ts). A PR based on another PR's branch keeps pointing at that
// branch after the PR under it merges: GitHub moves it only when the merge deletes the branch, and the train's batches
// close their members' PRs without deleting theirs. Merged there, its commits land in a dead branch and never on the
// default one. So before the train reviews, tests or merges a PR on a writer's branch (or the branch of a PR it waits
// on, `after`), it reads that branch's PRs: one open keeps it live; else one that landed the child's fork point
// is where the PR goes now, on to that one's own base, through every landed branch of the stack. The train points it
// there (GitHub's `PATCH` of its base) and it is admitted and reviewed again, as a push is: its patch is read against
// the new base, and CI runs on it there (the train rebases it onto that base first, which a landed branch is always
// behind). A base whose PR was closed without merging, or a move GitHub refuses, holds it with a line saying so, and
// the train merges nothing into that base.
import { changeLabel, hostOf, prUrl, repoKeyOf } from "fleetd/shared/git_host";
import { rebasesWithGit } from "fleetd/hub/train/host_rules";
import type { Change } from "fleetd/contracts";
import { DEFAULT_BRANCH_PREFIX } from "fleetd/hub/tasks/render";
import { oneLine } from "fleetd/hub/train/rules";
import type { Service } from "../area.ts";
import { repos } from "../projects/store.ts";
import type { TrainDeps } from "./changes.ts";
import { GithubUnavailable, type Pull } from "./host.ts";
import * as records from "./records.ts";

/** The start of the note of a Change held for its base: the step writes it, and clears it once it moves on. */
export const BASE_HELD = "held: its base ";
/** The most landed branches of a stack the train follows down to a live one. */
const DEPTH = 8;

/** Where a PR on a landed branch goes: `onto`, the base of the PR `landed` that merged its branch `base`. */
export type Landed = { kind: "landed"; base: string; onto: string; landed: number; why: string };
/** A PR on the branch `base` of the PR `closed`, closed without merging: nowhere to go but by its writer's hand. */
export type Closed = { kind: "closed"; base: string; closed: number; why: string };

/** What came of the train's look at a PR's base: live, pointed at a new one, or held with a line saying why. */
export type Restack = { kind: "live" } | { kind: "moved"; base: string; onto: string; why: string } | { kind: "held"; note: string };

/**
 * The branch prefix of the repo's writers: the policy file of the checkout whose project owns the repo's train sets it
 * (as for the batch's scratch branch), fleetd's own where it sets none or can't be read.
 */
export async function writerPrefix(deps: TrainDeps, service: Service, team: string, repo: string): Promise<string> {
  try {
    const checkout = await service.db.transaction(team, async (tx) => {
      const owner = await records.train(tx, repo);
      if (!owner) return undefined;
      const own = (await repos.of(tx, owner.projectRef)).find((r) => r.repoKey?.toLowerCase() === repoKeyOf(repo.toLowerCase()));
      return own?.checkout ?? owner.projectRef;
    });
    return (checkout ? await deps.host.branchPrefix(service, team, checkout) : undefined) ?? DEFAULT_BRANCH_PREFIX;
  } catch {
    return DEFAULT_BRANCH_PREFIX;
  }
}

/**
 * Whether the PR's base `pull.base.ref` is a branch that landed, and where the PR goes now; or one whose PR was closed
 * without merging. Undefined while it is live: the default branch, a branch with an open PR, one no PR merged, or a
 * long-lived branch (a `develop`) that isn't a writer's or one the Change waits on. Thrown when GitHub doesn't answer.
 */
export async function landedBase(deps: TrainDeps, service: Service, team: string, change: Change, pull: Pull): Promise<Landed | Closed | undefined> {
  const repo = change.repo;
  const main = pull.base.repo?.default_branch;
  const first = pull.base.ref;
  if (!main || first === main) return undefined;
  let prefix: string | undefined;
  let base = first;
  let found: Landed | undefined;
  for (let depth = 0; depth < DEPTH && base !== main; depth++) {
    const from = (await deps.github.pullsFrom(service, team, repo, base)).filter((p) => p.head.ref === base && (p.head.repo?.full_name.toLowerCase() ?? repo) === repo);
    if (from.some((p) => p.state === "open")) break;
    if (!from.length) break;
    prefix ??= await writerPrefix(deps, service, team, repo);
    if (!base.startsWith(prefix) && !from.some((p) => change.after?.includes(prUrl(repo, p.number)))) break;
    const landed: Pull[] = [];
    let closed: Pull | undefined;
    for (const p of from) {
      if (p.merged || p.merged_at) landed.push(p);
      else {
        // A batched PR closes without a GitHub merge. Only its recorded head went into the batch.
        const latest = await service.db.transaction(team, (tx) => records.latestFor(tx, repo, p.number));
        if (latest?.state === "merged") landed.push({ ...p, head: { ...p.head, sha: latest.headSha } });
        else closed = p;
      }
    }
    const parent = closed ?? from[0]!;
    const held = (why: string): Closed => ({ kind: "closed", base, closed: parent.number, why: `its base ${base} ${why}` });
    if (!landed.length) return held(`is the branch of ${changeLabel(parent.number)}, closed without merging`);
    // A reused branch can have moved away from the child's fork, and the time we noticed a merge says
    // nothing about its order. Include the fork with each previous revision as well as today's tip.
    let match: Pull | undefined;
    try {
      const revisions = new Set([await deps.github.branchSha(service, team, repo, base), ...from.map((p) => p.head.sha)]);
      const forks = new Set<string>();
      for (const revision of revisions) {
        const fork = revision && (await deps.github.range(service, team, repo, revision, pull.head.sha))?.base;
        if (!fork) return held("has no confirmed fork point with this change");
        forks.add(fork);
      }
      candidates: for (const p of landed) {
        for (const fork of forks) {
          if (fork !== p.head.sha && !(await deps.github.contains(service, team, repo, fork, p.head.sha))) continue candidates;
        }
        if (match && match.base.ref !== p.base.ref) return held("landed on different branches");
        match = p;
      }
    } catch (error) {
      if (error instanceof GithubUnavailable) throw error;
      return held("has no confirmed fork point with this change");
    }
    if (!match) return held("includes work this change depends on that hasn't landed");
    const onto = match.base.ref;
    found = { kind: "landed", base: first, onto, landed: match.number, why: found?.why ?? `its base ${first} landed in ${changeLabel(match.number)}` };
    base = onto;
  }
  return found;
}

/**
 * The train's look at the PR's base before it reviews, tests or merges it: a landed one and the PR is pointed at where
 * that branch went (`moved`); one closed unmerged, or a move GitHub refused, holds it with a line (`held`). Thrown when
 * GitHub doesn't answer: nothing is moved or merged on a read that didn't come.
 */
export async function restack(deps: TrainDeps, service: Service, team: string, change: Change, pull: Pull): Promise<Restack> {
  const landed = await landedBase(deps, service, team, change, pull);
  if (!landed) return { kind: "live" };
  if (landed.kind === "closed") return { kind: "held", note: `held: ${landed.why}; point the PR at the branch it should land on, or close it` };
  try {
    await deps.github.retarget(service, team, change.repo, change.prNumber, landed.onto);
  } catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    const said = oneLine((error as Error).message.replace(/^GitHub refused \(\d+\): /, ""));
    return { kind: "held", note: `held: ${landed.why}, and ${hostOf(change.repo).name} refused to point it at ${landed.onto}: ${said}. It merges into no landed branch: point it at ${landed.onto} by hand, or close it` };
  }
  console.info(`train: ${change.changeId}'s PR on ${landed.base} pointed at ${landed.onto}: ${landed.why}`);
  return { kind: "moved", base: landed.base, onto: landed.onto, why: landed.why };
}

export function baseHold(pull: Pull, host = "GitHub"): string | undefined {
  const main = pull.base.repo?.default_branch;
  if (!main) return `${BASE_HELD}is ${pull.base.ref}; waiting for ${host} to report the default branch`;
  if (pull.base.ref !== main) return `${BASE_HELD}is ${pull.base.ref}; waiting for the PR to target ${main}`;
  return undefined;
}

/** What the writer of a moved PR hears: where it goes now, and that it is reviewed and tested there again. */
export const movedText = (change: Change, moved: { onto: string; why: string }) =>
  `The merge train pointed your PR ${change.prUrl} at ${moved.onto}: ${moved.why}, so merged where it was its commits would never ` +
  `reach ${moved.onto}. It is reviewed and tested again on ${moved.onto}, and the train rebases it there${rebasesWithGit(change.repo) ? "" : " (GitHub's rebase, as any PR's)"}; ` +
  "if that conflicts, it comes back to you. If you push to it again, first `git fetch origin` and rebase onto " +
  `origin/${moved.onto}.`;
