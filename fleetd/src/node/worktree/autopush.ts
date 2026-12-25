// Back up a writer's commits only until the branch has a PR. Later pushes belong to the writer.
import { parseRepo, hostOf, withoutHttpUsername } from "../../shared/git_host.ts";
import type { GitTools } from "../../shared/git_agent.ts";
import { isGithubToken } from "../repos/github.ts";
import { ghAt } from "../runner/gh_first.ts";
import { existsSync, statSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { ANSWER_MS } from "../sandbox/box.ts";
import { type BoxFs, noRecentGh, q, sh } from "../sandbox/remote/box_files.ts";
import { isAbsolute, join } from "node:path";
import { git, gitRemote, refSha, remote } from "./index.ts";

/** How often the node checks active writer worktrees for unpushed commits. */
export const AUTOPUSH_EVERY_MS = 30_000;

const MARK_TIMEOUT_SEC = 10;
const LOOKUP_TIMEOUT_MS = 10_000;
const PUSH_TIMEOUT_MS = 20_000;
export const AUTOPUSH_TIMEOUT_MS = MARK_TIMEOUT_SEC * 1000 + ANSWER_MS + LOOKUP_TIMEOUT_MS + PUSH_TIMEOUT_MS;
const PROTECTED_BRANCHES = new Set(["main", "master"]);

export type PushOutcome = "pushed" | "up_to_date" | "skipped" | "failed";

const tryGit = (dir: string, args: string[]) => git(dir, args).catch(() => undefined);

// A fresh or moved checkout may have no local evidence of an earlier PR. Ask only when
// there's something to push. A failed lookup isn't permission to publish the commit.
async function beforePr(cwd: string, remote: string, branch: string, token?: string, tools?: GitTools) {
  const urls = await tryGit(cwd, ["config", "--get-all", `remote.${remote}.pushurl`]) ??
    await git(cwd, ["config", "--get-all", `remote.${remote}.url`]);
  const url = withoutHttpUsername(urls.trim());
  if (url.includes("\n")) return false;
  if (isAbsolute(url) || url.startsWith("file://")) return true;
  const repo = parseRepo(url);
  if (!repo) return false;
  // GitCafe and Origin give writers contents-only tokens. The hub checks their PRs.
  if (hostOf(repo).id !== "github") return tools?.host === hostOf(repo).id;
  const gh = ghAt();
  if (!gh) return false;
  const head = encodeURIComponent(repo.split("/")[0] + ":" + branch);
  const proc = Bun.spawn([gh, "api", "--hostname", "github.com", `repos/${repo}/pulls?head=${head}&state=all&per_page=1`], {
    cwd, env: { ...process.env, ...(isGithubToken(token) && { GH_TOKEN: token }) },
    stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: LOOKUP_TIMEOUT_MS,
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 && /^\[\s*\]$/.test(out.trim());
}

function inProgressOp(gitDir: string): boolean {
  return (
    (statSync(join(gitDir, "fleetd-pr"), { throwIfNoEntry: false })?.mtimeMs ?? 0) > Date.now() - 120_000 ||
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
export async function pushTaskBranch(cwd: string, taskBranch: string, token?: string, tools?: GitTools,
  { stopAutoPush, box }: { stopAutoPush?: boolean; box?: BoxFs } = {}): Promise<PushOutcome> {
  if (stopAutoPush || (tools && stopAutoPush !== false)) return "skipped";
  if (!taskBranch || PROTECTED_BRANCHES.has(taskBranch) || !existsSync(cwd)) return "skipped";
  const cur = (await tryGit(cwd, ["symbolic-ref", "--short", "HEAD"]))?.trim();
  if (cur !== taskBranch) return "skipped";
  const gitDir = (await tryGit(cwd, ["rev-parse", "--absolute-git-dir"]))?.trim();
  if (!gitDir || inProgressOp(gitDir)) return "skipped";
  const remoteName = await remote(cwd);
  if (!remoteName) return "skipped";

  // Snapshot before checking the host. A commit made during the lookup must wait for its own check.
  const headSha = await refSha(cwd, `refs/heads/${taskBranch}`);
  if (!headSha) return "skipped";
  const remoteRef = await refSha(cwd, `refs/remotes/${remoteName}/${taskBranch}`);
  if (remoteRef) {
    if (headSha === remoteRef) return "up_to_date";
    // Never force over a diverged remote branch.
    const fastForward = (await tryGit(cwd, ["merge-base", "--is-ancestor", remoteRef, headSha])) !== undefined;
    if (!fastForward) return "skipped";
  } else {
    const count = (await tryGit(cwd, ["rev-list", "--count", headSha, "--not", "--remotes"]))?.trim();
    if (!count || count === "0") return "up_to_date";
  }

  try {
    // Either gh sees this push and waits, or we see its mark and skip.
    const name = `fleetd-pushing-${crypto.randomUUID()}`;
    const mark = join(gitDir, name);
    const inBox = `g=$(git -C ${q(cwd)} rev-parse --absolute-git-dir) || exit 1\n`;
    try {
      if (box) await sh(box, "marking a push", inBox + `: > "$g/${name}" && ${noRecentGh}`, {}, MARK_TIMEOUT_SEC);
      else await writeFile(mark, "");
      if (inProgressOp(gitDir) || !await beforePr(cwd, remoteName, taskBranch, token, tools)) return "skipped";
      await gitRemote(cwd, ["push", "--no-verify", remoteName, `${headSha}:refs/heads/${taskBranch}`], PUSH_TIMEOUT_MS, token);
      return "pushed";
    } finally {
      if (box) await sh(box, "clearing a push", inBox + `rm -f "$g/${name}"`, {}, MARK_TIMEOUT_SEC);
      else await rm(mark, { force: true });
    }
  } catch {
    return "failed";
  }
}
