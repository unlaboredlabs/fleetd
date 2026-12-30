// Undo always makes another change. No ref on the base is ever written here.
import { randomUUID } from "node:crypto";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { changeLabel, isOwn, prUrl } from "fleetd/shared/git_host";
import type { Call } from "../area.ts";
import { supported } from "../github/unsupported.ts";
import type { Action } from "./actions.ts";
import { anyVerify } from "./any_host.ts";
import { enqueue, type TrainDeps } from "./changes.ts";
import { entries, remember } from "./history.ts";
import { openBriefed, UNDO_DONE } from "./label.ts";
import * as records from "./records.ts";
import * as own from "./own.ts";
import { ownGit, type OwnGit } from "./own_git.ts";
import type { AfterDeps } from "./watched.ts";

type Outside = Omit<Call, "tx">;

/** GitHub's revertPullRequest can't revert a member of a squash batch (closed on GitHub).
 * Apply only that member's inverse to today's base in a three-way merge. The two
 * temporary commits share the reviewed head as parent. Only the result's tree goes
 * on the new branch, as one commit on today's base, keeping the other members. */
export async function reverse(deps: TrainDeps, git: Pick<OwnGit, "make" | "drop">, { service, team }: Outside, repo: string, base: string, sha: string, title: string, member?: string) {
  const g = deps.github;
  const args = [service, team, repo] as const;
  const [parent] = (await g.commit(...args, sha)).parents;
  if (!parent) throw new ToolError("failed", "The merged commit has no parent to restore.");
  const make = (tree: string, parent: string) => git.make(...args, { tree, parent, message: title });
  if (!member) return make((await g.commit(...args, parent)).tree, sha);
  const from = (await g.range(...args, parent, member))?.base;
  if (!from) throw new ToolError("failed", "GitHub couldn't identify the changes in that batch member.");
  const tip = await g.branchSha(...args, base);
  const inverse = await make((await g.commit(...args, from)).tree, member);
  const currentTree = (await g.commit(...args, tip)).tree;
  const current = await make(currentTree, member);
  const scratch = `fleetd/scratch/undo-${randomUUID()}`;
  supported(await g.createBranch(...args, scratch, current), "create a temporary branch");
  let at = current;
  try {
    const merged = supported(await g.mergeInto(...args, scratch, inverse, title), "revert a batch member");
    if (merged.kind !== "merged") throw new ToolError("failed", "That change can't be undone cleanly on the current base.");
    at = merged.sha;
    const tree = (await g.commit(...args, at)).tree;
    if (tree === currentTree) throw new ToolError("invalid", "That change has already been undone.");
    return await make(tree, tip);
  } finally {
    await git.drop(...args, scratch, at);
  }
}

export async function undo(deps: TrainDeps, after: AfterDeps, call: Outside, { repo, number, project, person, change }: Action) {
  const { service, team, clock } = call;
  const { github } = deps;
  const args = [service, team, repo] as const;
  const label = changeLabel(number);
  const title = `Revert ${label}`;
  const body = `Undo ${prUrl(repo, number)}. Keep all other changes intact.`;
  const previous = await service.db.transaction(team, async (tx) => (await entries(tx, repo, number)).findLast((e) => e.undo)?.undo);
  if (previous && await service.db.transaction(team, (tx) => records.latestFor(tx, repo, previous))) return { repo, number: previous };
  let made = previous;
  if (!made) {
    const pull = await github.pull(...args, number);
    if (!isOwn(number) && pull.merged) {
      made = supported(await (after.verify ?? anyVerify()).revertPull(...args, number, body), "revert a pull request").number;
    } else {
      const sha = change?.mergedSha ?? pull.merge_commit_sha;
      if (!sha || (change?.state !== "merged" && !pull.merged)) throw new ToolError("invalid", "Only a merged change can be undone.");
      const base = pull.base.ref;
      const branch = `fleetd/undo/${label.replace("#", "pr-")}-${randomUUID()}`;
      const head = await reverse(deps, deps.undoGit ?? ownGit(after.github.defaultBranch), call, repo, base, sha, title, isOwn(number) ? undefined : change!.headSha);
      supported(await github.createBranch(...args, branch, head), "create a revert branch");
      made = isOwn(number)
        ? await service.db.transaction(team, async (tx) => (await own.handIn(tx, { repo, branch, base, title, body, draft: false }, clock.now())).change.number)
        : await github.openPull(...args, branch, base, title, body);
    }
    const undo = made;
    await service.db.transaction(team, (tx) => remember(tx, repo, number, {
      at: isoMs(clock.now()), what: "undo", who: { person }, text: `Opened ${changeLabel(undo)} to undo this change`, undo,
    }));
  }
  // An order may already be closed. The undo has its own brief and enters the normal review queue.
  const url = prUrl(repo, made);
  const order = await service.db.transaction(team, (tx) => openBriefed(tx, clock, project, title, `undo:${url}`, {
    goal: title, why: body, constraints: ["Preserve unrelated work."], pointers: [url], doneWhen: [UNDO_DONE],
  }));
  if (order.stopped) throw new ToolError("failed", "The order to undo this change was stopped.");
  await enqueue(deps, service, team, project, { prUrl: url, workstreamId: order.workstreamId });
  return { repo, number: made };
}
