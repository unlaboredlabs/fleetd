// A commit's whole diff from a checkout's own git, for a repo whose host gives none: the merge train
// ties a review's credit to the patch id of this text, so it is all of it or an error, never a part, and the same on
// every machine: what the machine's or the repo's git config says of diffs doesn't count.
import { COMMIT_DIFF_MAX_BYTES } from "../../shared/sessions.ts";
import { GitError, git, gitRemote, remote } from "../worktree/index.ts";

const FETCH_TIMEOUT_MS = 60_000;
const isSha = (s: string) => /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
const short = (s: string) => s.slice(0, 8);

const DIFF = [
  "-c", "core.quotePath=true", "-c", "diff.suppressBlankEmpty=false",
  "diff-tree", "-r", "-p", "--full-index", "--find-renames", "-l1000", "--unified=3", "--inter-hunk-context=0", "--diff-algorithm=myers",
  "--no-indent-heuristic", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--ignore-submodules=none", "-O/dev/null",
];

const has = (root: string, sha: string) => git(root, ["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);
const missing = async (root: string, shas: string[]) => {
  const out: string[] = [];
  for (const sha of shas) if (!(await has(root, sha))) out.push(sha);
  return out;
};

/** Fetches what the checkout lacks of `shas`: by name where the remote allows that, else every branch. */
async function ensure(root: string, shas: string[], token?: string): Promise<void> {
  let lacks = await missing(root, shas);
  if (lacks.length === 0) return;
  const from = await remote(root);
  if (!from) throw new GitError(`${root} has no remote to fetch ${short(lacks[0]!)} from`);
  const fetch = (what: string[]) => gitRemote(root, ["fetch", "--no-tags", "--no-write-fetch-head", from, ...what], FETCH_TIMEOUT_MS, token);
  await fetch(lacks).catch(() => {});
  if ((lacks = await missing(root, shas)).length === 0) return;
  await fetch([`+refs/heads/*:refs/remotes/${from}/*`]);
  if ((lacks = await missing(root, shas)).length > 0) throw new GitError(`commit ${short(lacks[0]!)} is not on ${from}`);
}

/** The whole diff of `sha`: against its merge base with `from`, or its first parent without one. `token`: as `gitRemote`'s. */
export async function commitDiff(root: string, sha: string, from?: string, token?: string): Promise<string> {
  const shas = from === undefined ? [sha] : [from, sha];
  if (!shas.every(isSha)) throw new GitError("commit_diff takes full commit ids");
  await ensure(root, shas, token);
  const against = (await git(root, from === undefined ? ["rev-parse", "--verify", "-q", `${sha}^1`] : ["merge-base", from, sha]).catch(() => {
    throw new GitError(from === undefined ? `${short(sha)} has no parent here` : `${short(from)} and ${short(sha)} have no merge base here`);
  })).trim();
  const diff = await git(root, [...DIFF, against, sha, "--"]);
  if (Buffer.byteLength(diff) > COMMIT_DIFF_MAX_BYTES) throw new GitError(`the diff of ${short(sha)} is over ${COMMIT_DIFF_MAX_BYTES / 1024 / 1024} MB`);
  return diff;
}
