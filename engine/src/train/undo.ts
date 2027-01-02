// Undo always makes another change. No ref on the base is ever written here.
import { randomUUID } from "node:crypto";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { changeLabel, isOwn, prUrl } from "fleetd/shared/git_host";
import type { Change } from "fleetd/contracts";
import { forRepo } from "../github/index.ts";
import { markedBatch } from "./batch_runs.ts";
import { type Call, requireRole, type Tx } from "../area.ts";
import { supported } from "../github/unsupported.ts";
import type { Action } from "./actions.ts";
import { anyVerify } from "./any_host.ts";
import { enqueue, type TrainDeps } from "./changes.ts";
import { entries, remember } from "./history.ts";
import { openBriefed, UNDO_DONE } from "./label.ts";
import * as own from "./own.ts";
import { ownGit, type OwnGit } from "./own_git.ts";
import type { AfterDeps } from "./watched.ts";

type Outside = Omit<Call, "tx">;

/** GitHub's revertPullRequest can't revert a member of a squash batch (closed on GitHub).
 * Apply only that member's inverse to today's base in a three-way merge. The two
 * temporary commits share the reviewed head as parent. Only the result's tree goes
 * on the new branch, as one commit on today's base, keeping the other members. */
async function reverse(deps: TrainDeps, git: Pick<OwnGit, "make" | "drop" | "files">, { service, team }: Outside, repo: string, base: string, sha: string, title: string, member?: Change) {
  const g = deps.github;
  const args = [service, team, repo] as const;
  const [parent] = (await g.commit(...args, sha)).parents;
  if (!parent) throw new ToolError("failed", "The merged commit has no parent to restore.");
  const make = (tree: string, parent: string) => git.make(...args, { tree, parent, message: title });
  if (!member) return make((await g.commit(...args, parent)).tree, sha);
  // Git treats identical additions as conflict-free. Inverting one would silently
  // delete the other's work. Compare the submitted heads, even after branch deletion.
  const others = await service.db.transaction(team, async (tx) => (await entries(tx, repo, member.prNumber))
    .findLast((e) => e.what === "landed" && e.sha === sha)?.otherHeads);
  if (!others?.length) throw new ToolError("invalid", "The original batch members aren't known. Undo this change by hand.");
  const paths = async (head: string) => {
    const files = await git.files(...args, parent, head);
    if (!files) throw new ToolError("failed", "GitHub couldn't list all files in this batch.");
    return files.flatMap((f) => f.previousPath ? [f.path, f.previousPath] : [f.path]);
  };
  const mine = new Set(await paths(member.headSha));
  for (const other of others) {
    if ((await paths(other)).some((file) => mine.has(file))) {
      throw new ToolError("invalid", "Another change in this batch touched the same files. Undo this change by hand to preserve both authors' work.");
    }
  }
  const from = (await g.range(...args, parent, member.headSha))?.base;
  if (!from) throw new ToolError("failed", "GitHub couldn't identify the changes in that batch member.");
  const tip = await g.branchSha(...args, base);
  const inverse = await make((await g.commit(...args, from)).tree, member.headSha);
  const currentTree = (await g.commit(...args, tip)).tree;
  const current = await make(currentTree, member.headSha);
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

/** A failed or withdrawn undo is no reason to hide Undo. An interrupted hand-in
 * has no train row yet, so resume it with the same branch and order.
 * Only what the asker sees: an undo a hidden bot began isn't found, and another is made.
 */
export async function previousUndo(tx: Tx, repo: string, number: number) {
  const undo = (await entries(tx, repo, number)).findLast((e) => e.undo)?.undo;
  if (!undo) return;
  const rows = await tx<{ state: string }[]>`select state from changes where repo = ${repo.toLowerCase()} and pr_number = ${undo}`;
  if (!rows.length) return { number: undo, queued: false };
  if (rows.some(({ state }) => state !== "abandoned" && state !== "refused")) return { number: undo, queued: true };
}

/** Only what the asker sees: the Change is looked for among those its caller sees. */
export async function undo(deps: TrainDeps, after: AfterDeps, call: Outside, { repo, number, project, person, change }: Action) {
  const { service, team, clock } = call;
  const { github } = deps;
  const args = [service, team, repo] as const;
  const label = changeLabel(number);
  const title = `Revert ${label}`;
  const previous = await service.db.transaction(team, (tx) => previousUndo(tx, repo, number));
  if (previous?.queued) return { repo, number: previous.number };
  const pull = await github.pull(...args, number);
  if (!isOwn(number) && markedBatch(pull.head.ref, pull.body)) throw new ToolError("invalid", "Undo the individual changes in this batch.");
  if (!pull.merged) {
    // A later refusal to re-enqueue the closed PR does not erase its landing.
    const [row] = await service.db.transaction(team, (tx) => tx<{ data: Change }[]>`select data from changes
      where repo = ${repo} and pr_number = ${number} and state = 'merged' and data ->> 'headSha' = ${pull.head.sha.toLowerCase()}
      order by n desc limit 1`);
    if (!row?.data.mergedSha) throw new ToolError("invalid", "Only a merged change can be undone.");
    change = row.data;
    project = change.projectRef;
    requireRole(call.caller, "operate", project.machineId);
  }
  const sha = pull.merged ? pull.merge_commit_sha : change?.mergedSha;
  const body = `Reverts ${label}${sha ? ` (${sha})` : ""}. Keep all other changes intact.\n\n${prUrl(repo, number)}`;
  let made = previous?.number;
  if (!made) {
    if (!isOwn(number) && pull.merged) {
      made = supported(await (after.verify ?? anyVerify()).revertPull(...args, number, body), "revert a pull request").number;
    } else {
      if (!sha) throw new ToolError("invalid", "The merged commit couldn't be identified.");
      const base = pull.base.ref;
      const branch = `fleetd/undo/${label.replace("#", "pr-")}-${randomUUID()}`;
      const head = await reverse(deps, deps.undoGit ?? ownGit(after.github.defaultBranch, forRepo), call, repo, base, sha, title, isOwn(number) ? undefined : change);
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
