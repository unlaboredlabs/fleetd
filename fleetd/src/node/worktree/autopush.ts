// Periodic backup push of a writer's own task branch so a machine dropping offline never loses committed work.
// Only pushes the task's own branch, never main/master or any other branch, and never force-pushes over someone
// else's push. Pushing a branch never opens a PR, so the merge train's flow is unchanged.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { git, gitRemote, refSha, remote } from "./index.ts";

/** How often the node checks active writer worktrees for unpushed commits. */
export const AUTOPUSH_EVERY_MS = 30_000;

const PUSH_TIMEOUT_MS = 20_000;
const PROTECTED_BRANCHES = new Set(["main", "master"]);

export type PushOutcome = "pushed" | "up_to_date" | "skipped" | "failed";

const tryGit = (dir: string, args: string[]) => git(dir, args).catch(() => undefined);

async function inProgressOp(cwd: string): Promise<boolean> {
  const gitDir = (await tryGit(cwd, ["rev-parse", "--absolute-git-dir"]))?.trim();
  if (!gitDir) return true;
  return (
    existsSync(join(gitDir, "rebase-merge")) ||
    existsSync(join(gitDir, "rebase-apply")) ||
    existsSync(join(gitDir, "MERGE_HEAD")) ||
    existsSync(join(gitDir, "CHERRY_PICK_HEAD"))
  );
}

/**
 * Pushes `taskBranch` in `cwd` to its remote if it has unpushed commits.
 * - Never pushes `main`, `master`, or any branch other than `taskBranch`.
 * - Never pushes while detached or mid-rebase/merge/cherry-pick.
 * - Never force-pushes; if the remote moved ahead or diverged, skips or lets non-force push refuse.
 */
export async function pushTaskBranch(cwd: string, taskBranch: string, token?: string): Promise<PushOutcome> {
  if (!taskBranch || PROTECTED_BRANCHES.has(taskBranch) || !existsSync(cwd)) return "skipped";
  const cur = (await tryGit(cwd, ["symbolic-ref", "--short", "HEAD"]))?.trim();
  if (cur !== taskBranch) return "skipped";
  if (await inProgressOp(cwd)) return "skipped";
  const remoteName = await remote(cwd);
  if (!remoteName) return "skipped";

  const remoteRef = await refSha(cwd, `refs/remotes/${remoteName}/${taskBranch}`);
  if (remoteRef) {
    const headSha = await refSha(cwd, "HEAD");
    if (!headSha || headSha === remoteRef) return "up_to_date";
    // Never force over a diverged remote branch.
    const fastForward = (await tryGit(cwd, ["merge-base", "--is-ancestor", remoteRef, "HEAD"])) !== undefined;
    if (!fastForward) return "skipped";
  } else {
    const count = (await tryGit(cwd, ["rev-list", "--count", "HEAD", "--not", "--remotes"]))?.trim();
    if (!count || count === "0") return "up_to_date";
  }

  try {
    await gitRemote(cwd, ["push", "--no-verify", remoteName, `refs/heads/${taskBranch}:refs/heads/${taskBranch}`], PUSH_TIMEOUT_MS, token);
    return "pushed";
  } catch {
    return "failed";
  }
}
