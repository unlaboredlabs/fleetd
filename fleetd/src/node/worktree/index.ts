// Worktrees and checkouts: a writer's worktree on a new branch, a reader's
// detached one, the base it starts from, what a session changed, and their removal. Git runs with no prompt for
// credentials or an editor; git that talks to a remote never waits on ssh and is killed at its timeout. Every git runs
// off the event loop: a worktree add that takes a minute under load never stalls the node's link or its sessions.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { storageAt } from "../storage.ts";
import { inTurn } from "../util.ts";
import { changeLabel, hostOf, isOwn, parsePrUrl, parseRepo, repoKeyOf } from "../../shared/git_host.ts";
import { withGithubTokens } from "../repos/github.ts";
import { shareCheckout } from "./clone.ts";
import { checkOutputs } from "./outputs.ts";

export class GitError extends Error {}

const LS_REMOTE_TIMEOUT_MS = 10_000;
const FETCH_TIMEOUT_MS = 20_000;
const HEAD_FRESH_MS = 3600_000;

export const gitEnv = (extra: Record<string, string> = {}) => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_EDITOR: "true",
  ...extra,
});

const failed = (args: string[], stderr: string) => new GitError(`git ${args.join(" ")} failed: ${stderr.trim()}`);

/** `git -C dir args…`, its stdout; throws GitError with git's stderr. */
export async function git(dir: string, args: string[]): Promise<string> {
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn(["git", "-C", dir, ...args], { env: gitEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    throw new GitError(`cannot run git: ${(error as Error).message}`);
  }
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw failed(args, stderr);
  return stdout;
}

const tryGit = (dir: string, args: string[]) => git(dir, args).catch(() => undefined);

/** Each checkout's worktree changes, one after another: `git worktree add` and `remove` in one repo take turns, as
 * they did when git ran on the event loop, so a check of a path and its add never interleave with another's. */
const turns = new Map<string, Promise<unknown>>();
const serial = <T>(root: string, fn: () => Promise<T>) => inTurn(turns, root, fn);

/** git that talks to a remote, in a process group of its own killed at `timeoutMs`. `token`: the workspace's GitHub
 * token for it (the session's order's), which GitHub is answered with in place of the machine's own login. */
export async function gitRemote(dir: string, args: string[], timeoutMs: number, token?: string): Promise<string> {
  const sshSet = process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || (await tryGit(dir, ["config", "--get", "core.sshCommand"]))?.trim();
  const env = withGithubTokens(gitEnv(sshSet ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=10" }), token);
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", dir, ...args], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b));
    child.stderr.on("data", (b: Buffer) => (stderr += b));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    }, timeoutMs);
    child.on("error", (e) => (clearTimeout(timer), reject(new GitError(`cannot run git: ${e.message}`))));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new GitError(`git ${args.join(" ")} failed: timed out after ${Math.round(timeoutMs / 1000)} s`));
      else if (code === 0) resolve(stdout);
      else reject(failed(args, stderr));
    });
  });
}

export const refSha = async (root: string, name: string) => (await tryGit(root, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]))?.trim() || undefined;

/** The remote worktrees are based on: `origin`, else the only remote. */
export async function remote(root: string): Promise<string | undefined> {
  const remotes = ((await tryGit(root, ["remote"])) ?? "").split("\n").filter(Boolean);
  if (remotes.length === 1) return remotes[0];
  return remotes.includes("origin") ? "origin" : undefined;
}

const currentBranch = async (root: string) => (await tryGit(root, ["symbolic-ref", "--short", "HEAD"]))?.trim() || undefined;

async function cachedHead(root: string, remoteName: string): Promise<string | undefined> {
  const head = (await tryGit(root, ["symbolic-ref", "--short", `refs/remotes/${remoteName}/HEAD`]))?.trim();
  return head?.startsWith(`${remoteName}/`) ? head.slice(remoteName.length + 1) || undefined : undefined;
}

/** What each repo's remote last said its default branch is: `null` when it answered but named none. */
const heads = new Map<string, { at: number; name: string | null }>();

/** What the remote says its default branch is, asked at most hourly; undefined when it couldn't be asked. */
async function askedHead(root: string, remoteName: string): Promise<string | null | undefined> {
  const key = `${root}\0${remoteName}`;
  const said = heads.get(key);
  if (said && Date.now() - said.at < HEAD_FRESH_MS) return said.name;
  let out: string;
  try {
    out = await gitRemote(root, ["ls-remote", "--symref", remoteName, "HEAD"], LS_REMOTE_TIMEOUT_MS);
  } catch {
    return undefined;
  }
  let name: string | null = null;
  for (const line of out.split("\n")) {
    const m = /^ref: refs\/heads\/(.+)\tHEAD$/.exec(line);
    if (m) name = m[1]!;
  }
  if (name !== null && (await cachedHead(root, remoteName)) !== name) await tryGit(root, ["remote", "set-head", remoteName, name]);
  heads.set(key, { at: Date.now(), name });
  return name;
}

/**
 * `git init` at `dir` with an empty first commit, so an agent that writes has a branch to start from. Commits carry the
 * node's identity (its GIT_AUTHOR_* or git's config); a machine with neither signs this one as fleetd.
 */
export async function initWithCommit(dir: string): Promise<void> {
  await git(dir, ["init"]);
  if (await hasCommit(dir)) return;
  const named = !!(process.env.GIT_AUTHOR_EMAIL ?? process.env.GIT_COMMITTER_EMAIL) || !!(await tryGit(dir, ["config", "user.email"]))?.trim();
  const who = named ? [] : ["-c", "user.name=fleetd", "-c", "user.email=fleetd@localhost"];
  await git(dir, [...who, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-q", "-m", "Start"]);
}

/** Whether the repo has any commit, on any branch or remote-tracking ref. */
export const hasCommit = async (root: string) => ((await tryGit(root, ["rev-list", "-n", "1", "--all"])) ?? "").trim() !== "";

/** Whether `root` has a commit checked out: a clone has none while its remote's default branch was never pushed. */
export const hasHead = async (root: string) => ((await tryGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])) ?? "").trim() !== "";

/** The repo's default branch: the remote's, else the branch checked out at `root`. */
export async function defaultBranch(root: string): Promise<string | undefined> {
  const r = await remote(root);
  if (r) {
    const asked = await askedHead(root, r);
    const name = asked ?? (await cachedHead(root, r));
    if (name) return name;
  }
  return currentBranch(root);
}

/**
 * The repo's default branch as this machine knows it now, never waiting on the remote: what git recorded of the
 * remote's HEAD, else the branch checked out at `root`. A stale answer is asked of the remote in the background, for
 * the next read. For what a page shows (project_worktrees, Settings › Bots): the ls-remote took 0.5-3.6 s on the first
 * open after a node start.
 */
export async function knownDefaultBranch(root: string): Promise<string | undefined> {
  const r = await remote(root);
  if (r) {
    void askedHead(root, r);
    const name = await cachedHead(root, r);
    if (name) return name;
  }
  return currentBranch(root);
}

/** The branch checked out at `path` when it is a worktree of `root` (`null`: detached); undefined when it isn't one.
 * A repo has hundreds of worktrees, and each start and removal looks at them all: off the event loop. */
async function worktreeBranch(root: string, path: string): Promise<string | null | undefined> {
  const list = await git(root, ["worktree", "list", "--porcelain"]);
  const real = (p: string) => realpath(p).catch(() => p);
  const lines = [...list.split("\n"), ""];
  const [want, ...paths] = await Promise.all([path, ...lines.filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9))].map(real));
  let current: string | undefined;
  let found: string | null = null;
  for (const line of lines) {
    if (line.startsWith("worktree ")) {
      current = paths.shift();
      found = null;
    } else if (line.startsWith("branch refs/heads/")) found = line.slice(18);
    else if (line === "" && current === want) return found;
  }
  return undefined;
}

/** Why a session's worktree is locked, as `git worktree list` shows it. */
export const LOCK_REASON = "fleetd: a session's worktree; fleetd removes it when the session ends";

/** Removes a worktree of fleetd's, locked or not, with whatever it holds. */
const REMOVE = ["worktree", "remove", "--force", "--force"];

/**
 * Locks the worktree at `path` for as long as its session lives, so no `git worktree prune` drops its record in the
 * repo's git dir. One run where the worktree's folder isn't seen (an agent's box sees the shared git dir and its own
 * worktree only) takes every other worktree for deleted and prunes it, and an agent whose record is gone can't use git
 * at all. A worktree already locked, or none (the repo's own checkout), is left as it is.
 */
export async function lock(root: string, path: string): Promise<void> {
  let admin: string;
  try {
    const m = /^gitdir: (.+)$/m.exec(await readFile(join(path, ".git"), "utf8"));
    if (!m) return;
    admin = resolve(path, m[1]!.trim());
  } catch {
    return;
  }
  if (!(await access(join(admin, "locked")).then(() => true, () => false))) await tryGit(root, ["worktree", "lock", "--reason", LOCK_REASON, path]);
}

const branchExists = async (root: string, branch: string) => (await tryGit(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) !== undefined;

/** Makes `path` a worktree of `root` on `branch`: reuses one, checks out an existing branch, else makes it at `start`. */
export const ensure = (root: string, path: string, branch: string, start: string): Promise<void> =>
  serial(root, async () => {
    const on = await worktreeBranch(root, path);
    if (on === branch) return lock(root, path);
    if (on !== undefined) throw new GitError(`${path} is already a worktree on ${on ?? "a detached HEAD"}, not ${branch}`);
    if (existsSync(path)) throw new GitError(`${path} exists and is not a worktree of ${root}`);
    await mkdir(dirname(path), { recursive: true });
    if (await branchExists(root, branch)) await git(root, ["worktree", "add", path, branch]);
    else await git(root, ["worktree", "add", "--no-track", "-b", branch, path, start]);
    await lock(root, path);
    await shareCheckout(path, join(dirname(path), ".template"), git);
  });

const addDetached = (root: string, path: string, start: string): Promise<void> =>
  serial(root, async () => {
    const on = await worktreeBranch(root, path);
    if (on === null && existsSync(path)) return lock(root, path);
    if (on === null) await git(root, [...REMOVE, path]);
    else if (on !== undefined) throw new GitError(`${path} is already a worktree on ${on}, not detached`);
    if (existsSync(path)) throw new GitError(`${path} exists and is not a worktree of ${root}`);
    await mkdir(dirname(path), { recursive: true });
    await git(root, ["worktree", "add", "--detach", path, start]);
    await lock(root, path);
    await shareCheckout(path, join(dirname(path), ".template"), git);
  });

/** A small fetch can unpack the commit before its trees and blobs. Git rolls back a failed checkout,
 * so fetch just that commit outside the worktree queue, then try the same add once more. */
export async function ensureDetached(root: string, path: string, start: string, token?: string, pr?: string): Promise<void> {
  try {
    await addDetached(root, path, start);
  } catch (error) {
    if (!(error instanceof GitError) || !/^(fatal: unable to read tree|error: unable to read sha1 file of) /m.test(error.message)) throw error;
    if (!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(start)) throw error;
    // A known commit skipped prHead, but its objects still come from the PR's remote, which may be upstream.
    const hosted = pr && parsePrUrl(pr);
    const repo = hosted && hostOf(hosted.repo).id !== "github" ? hosted.repo : pr && prRepo(pr);
    const r = repo ? await prRemote(root, repo) : await remote(root);
    if (!r) throw error;
    try {
      await gitRemote(root, ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", r, start], FETCH_TIMEOUT_MS, token);
    } catch {
      throw error;
    }
    await addDetached(root, path, start);
  }
}

function entry(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new GitError(`cannot check ${path}: ${(error as Error).message}`);
  }
}

async function removable(root: string, path: string, branch: string | null): Promise<boolean> {
  const folder = entry(path);
  if (!folder) return false;
  if (!folder.isDirectory() || !entry(join(path, ".git"))?.isFile() || (await worktreeBranch(root, path)) !== branch)
    throw new GitError(`${path} not removed: not the expected worktree of ${root} on ${branch ?? "a detached HEAD"}`);
  const common = async (dir: string) => realpathSync(resolve(dir, (await git(dir, ["rev-parse", "--git-common-dir"])).trim()));
  if ((await common(root)) !== (await common(path))) throw new GitError(`${path} not removed: not a worktree of ${root}`);
  return true;
}

export function requireAbsent(path: string): void {
  if (entry(path)) throw new GitError(`${path} still exists after git worktree remove`);
}

type Cleanup = { owner: string; nested: string[]; invalidate: () => void; woken?: AbortSignal };

async function removeVerified(root: string, path: string, paths: string[], cleanup?: Cleanup): Promise<void> {
  cleanup?.woken?.throwIfAborted();
  await git(root, [...REMOVE, path]);
  requireAbsent(path);
  const storage = storageAt(path);
  const owned = storage?.entry(path);
  if (storage && owned) storage.freed(owned, [path, ...paths, ...(cleanup?.nested ?? [])]);
}

export const removeDetached = (root: string, path: string, head?: string, beforeRemove?: () => Promise<void>, cleanup?: Cleanup): Promise<void> =>
  serial(root, async () => {
    if (!(await removable(root, path, null))) return;
    const changed = head && await refSha(path, "HEAD") !== head ? "the detached checkout changed" : undefined;
    const outputs = await checkDisposable(path, changed, cleanup);
    if (outputs.warm && beforeRemove) {
      await beforeRemove();
      const target = join(path, "target");
      if (!entry(target)) outputs.paths = outputs.paths.filter((file) => !file.startsWith(`${target}/`));
    }
    await removeVerified(root, path, outputs.paths, cleanup);
  });

/** Frees the output proven to be a build's or an install's in a worktree whose agent may still come back; the rest stays. */
export const freeOutputs = (root: string, path: string, invalidate: () => void, woken: AbortSignal): Promise<unknown> =>
  serial(root, () => checkOutputs(path, path, true, invalidate, woken, false));

export const uncommitted = async (path: string) => (await git(path, ["status", "--porcelain", "--untracked-files=normal"])).trim() !== "";

/** Worktrees `uncommittedAll` asks git about at once. */
const STATUS_AT_ONCE = 8;

/**
 * Whether each worktree holds uncommitted changes, `git status` on up to STATUS_AT_ONCE of them at a time: one after
 * another, a project's 120 worktrees took 1.2 s (project_settings_get, Settings › Project). A worktree git can't read
 * counts as holding work.
 */
export async function uncommittedAll(paths: string[]): Promise<boolean[]> {
  const out = paths.map(() => true);
  let next = 0;
  const lane = async () => {
    for (let i = next++; i < paths.length; i = next++) out[i] = await uncommitted(paths[i] as string).catch(() => true);
  };
  await Promise.all(Array.from({ length: Math.min(STATUS_AT_ONCE, paths.length) }, lane));
  return out;
}

export const KEPT = "kept ";
export const UNCOMMITTED = "it has uncommitted changes";
export const UNPUSHED = "not pushed";
export class KeptWork extends GitError {}

async function clean(path: string): Promise<boolean> {
  return !(await git(path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])) && await safeIndex(path);
}

async function archiveTip(home: string, path: string, owner: string): Promise<void> {
  const head = await refSha(path, "HEAD");
  if (!head || await git(path, ["for-each-ref", "--count=1", "refs/worktree", "refs/rewritten", "refs/bisect"]))
    throw new KeptWork(`${KEPT}${path}: cannot verify its local refs`);
  const branch = await currentBranch(path);
  if (await git(path, ["--no-replace-objects", "rev-list", "-1", head, "--not", "--remotes"]))
    await bundleTip(home, path, owner, head, branch);
  await git(path, ["update-ref", "--no-deref", `refs/fleetd/archive/${head}`, head]);
  if (!(await clean(path)) || await refSha(path, "HEAD") !== head || await currentBranch(path) !== branch || !storageAt(path)?.canArchive(path, owner))
    throw new KeptWork(`${KEPT}${path}: checkout changed while archiving`);
}

async function bundleTip(home: string, path: string, owner: string, head: string, branch: string | undefined): Promise<void> {
  const root = join(dirname(home), "archive");
  const leaf = join(root, basename(path));
  for (const dir of [root, leaf]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!entry(dir)?.isDirectory()) throw new GitError(`Not an archive directory: ${dir}`);
  }
  const saved = await mkdtemp(join(leaf, "tip-"));
  const bundle = join(saved, "local.bundle");
  try {
    await git(path, ["--no-replace-objects", "-c", "pack.threads=1", "bundle", "create", bundle, "HEAD", "--not", "--remotes"]);
    await git(path, ["bundle", "verify", bundle]);
    if ((await git(path, ["bundle", "list-heads", bundle, "HEAD"])).trim() !== `${head} HEAD`)
      throw new GitError(`${path}: archive does not contain its HEAD`);
    await writeFile(join(saved, "manifest.json"), JSON.stringify({ owner, path, head, branch: branch ?? null, bytes: (await stat(bundle)).size }));
  } catch (error) {
    await rm(saved, { recursive: true, force: true });
    throw error;
  }
}

async function checkDisposable(path: string, reason?: string, cleanup?: Cleanup) {
  const storage = storageAt(path);
  const archive = reason && cleanup && storage?.canArchive(path, cleanup.owner) ? { home: storage.home, owner: cleanup.owner } : undefined;
  const dirty = (!reason || archive) && !(await clean(path));
  const outputs = await checkOutputs(path, path, !!reason || !!dirty, cleanup?.invalidate, cleanup?.woken);
  if (dirty || (reason && !archive)) throw new KeptWork(`${KEPT}${path}: ${dirty ? UNCOMMITTED : reason}`);
  if (outputs.held) throw new KeptWork(`${KEPT}${path}: it has unverified ignored files`);
  if (archive) await archiveTip(archive.home, path, archive.owner);
  return outputs;
}

async function safeIndex(path: string): Promise<boolean> {
  const entries = await git(path, ["ls-files", "-vz", "--stage"]);
  if (entries.split("\0").some((line) => line && !/^H (100644|100755|120000) /.test(line))) return false;
  const admin = (await git(path, ["rev-parse", "--absolute-git-dir"])).trim();
  return !["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "BISECT_LOG", "index.lock"].some((file) => entry(join(admin, file)));
}

const onTaskBranch = async (path: string, branch: string) => {
  const actual = await currentBranch(path);
  return actual?.startsWith(`${branch}-`) && /^[1-9][0-9]*$/.test(actual.slice(branch.length + 1)) ? actual : branch;
};

export const pushedHead = (root: string, path: string, expected: string): Promise<{ branch: string; head: string } | undefined> =>
  serial(root, async () => {
    const branch = await onTaskBranch(path, expected);
    if (!(await removable(root, path, branch))) return;
    const name = await remote(path);
    const head = await refSha(path, "HEAD");
    if (!name || !head || head !== await refSha(path, `refs/remotes/${name}/${branch}`)) return;
    return { branch, head };
  });

/** Removes the worktree, and its branch only when `baseRef` contains it; refuses while it holds work found nowhere
 * else. Whether the branch was deleted. */
export const remove = (root: string, path: string, branch: string, baseRef: string, pushedHead?: string, pushedBranch = branch, remember?: (actual: string) => void, cleanup?: Cleanup): Promise<boolean> =>
  serial(root, async () => {
    const actual = await onTaskBranch(path, branch);
    if (!(await removable(root, path, actual))) return false;
    const unpushed = (await git(path, ["rev-list", "--count", "HEAD", "--not", "--remotes", baseRef])).trim();
    if (!/^\d+$/.test(unpushed)) throw new GitError(`${path} not removed: cannot verify its commits`);
    const reason = unpushed !== "0" && (actual !== pushedBranch || !pushedHead || pushedHead !== await refSha(path, "HEAD"))
      ? `${unpushed} commit(s) ${UNPUSHED}` : undefined;
    const outputs = await checkDisposable(path, reason, cleanup);
    remember?.(actual);
    await removeVerified(root, path, outputs.paths, cleanup);
    if (actual !== branch) return false;
    const merged = (await branchExists(root, branch)) && (await tryGit(root, ["merge-base", "--is-ancestor", branch, baseRef])) !== undefined;
    if (merged) await git(root, ["branch", "-D", branch]);
    return merged;
  });

/** Removes every worktree of `root` that git records under `dir`, then `dir`. How many it removed. */
export const removeAll = (root: string, dir: string): Promise<number> =>
  serial(root, async () => {
    let removed = 0;
    if (existsSync(root) && statSync(root).isDirectory() && (await tryGit(root, ["rev-parse", "--git-dir"])) !== undefined && existsSync(dir)) {
      const real = realpathSync(dir);
      const list = await git(root, ["worktree", "list", "--porcelain"]);
      for (const line of list.split("\n")) {
        if (!line.startsWith("worktree ")) continue;
        const p = line.slice(9);
        if (p.startsWith(`${real}/`) || p.startsWith(`${dir}/`)) {
          await tryGit(root, [...REMOVE, p]);
          removed++;
        }
      }
    }
    return removed;
  });

export async function committedChanges(cwd: string, baseRef: string, head: string): Promise<string[]> {
  const base = (await git(cwd, ["merge-base", baseRef, head])).trim();
  return (await git(cwd, ["diff", "--name-only", base, head])).split("\n").filter(Boolean).sort();
}

/** Repo-relative paths the work at `cwd` touched: committed since its merge base with `baseRef`, plus `git status`. */
export async function changes(cwd: string, baseRef?: string): Promise<string[]> {
  const paths = new Set<string>(baseRef ? await committedChanges(cwd, baseRef, "HEAD") : []);
  const status = await git(cwd, ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all"]);
  const entries = status.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    paths.add(entry.slice(3));
    if ((entry.startsWith("R") || entry.startsWith("C")) && i + 1 < entries.length) paths.add(entries[++i]!);
  }
  return [...paths].sort();
}

/** What a worktree's changes are measured from: the remote's copy of the branch its PRs target, as last fetched. */
export async function changesBase(root: string, recorded: string): Promise<string> {
  const r = await remote(root);
  if (!r) return recorded;
  const name = recorded.startsWith(`${r}/`) ? recorded.slice(r.length + 1) : recorded;
  const tracking = `${r}/${name}`;
  return (await refSha(root, `refs/remotes/${tracking}`)) ? tracking : recorded;
}

export type BaseErrorKind = "offline" | "auth" | "no_access" | "no_ssh" | "no_default_branch" | "no_remote" | "failed";
export type Base = {
  baseRef: string;
  sha: string;
  fetchedAt?: string;
  error?: { kind: BaseErrorKind; message: string };
  note?: string;
};

/** Git's words when another git in the checkout holds a lock the fetch needs (a fetch beside it): a race, not access. */
const LOCK_RACE = /incorrect old value provided|reference already exists|cannot lock ref|could not lock|unable to update local ref|some local refs could not be updated|\.lock': file exists|another git process seems to be running/;
/** The waits before a fetch that lost a lock race runs again: only a lock that outlasts them all fails it. */
export const LOCK_RETRY_MS = [1_000, 4_000];

/** Why a fetch failed, from git's stderr (worktree.rs `FetchError::of`). The network is blamed only for its own words, and
 * a lock race is `failed`, with git's line: never access or the network. */
export function fetchError(message: string): { kind: BaseErrorKind; message: string } {
  const m = message.toLowerCase();
  const first = message.split("\n").find((l) => l.trim()) ?? message;
  if (/could not resolve host|connection refused|connection reset|timed out|network is unreachable|no route to host|connection timed out/.test(m) && !/permission denied|authentication/.test(m))
    return { kind: "offline", message: "offline" };
  if (/authentication failed|permission denied|could not read username|terminal prompts disabled/.test(m)) return { kind: "auth", message: first };
  if (/repository not found|does not appear to be a git repository/.test(m)) return { kind: "no_access", message: first };
  if (/ssh: not found|cannot run ssh/.test(m)) return { kind: "no_ssh", message: first };
  if (LOCK_RACE.test(m)) return { kind: "failed", message: message.split("\n").find((l) => LOCK_RACE.test(l.toLowerCase()))?.trim() ?? first };
  // ssh's own "Could not read from remote repository", with nothing above it saying why: the connection dropped.
  if (m.includes("could not read from remote")) return { kind: "offline", message: "offline" };
  return { kind: "failed", message: first };
}

const rfc3339 = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

/** Fetches `<remote>/<branch>`, again when it lost a lock race to another git in the checkout. */
async function fetchBranch(root: string, r: string, branch: string, token?: string, sleep = (ms: number): Promise<unknown> => new Promise((done) => setTimeout(done, ms))): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await gitRemote(root, ["fetch", "--no-tags", r, `+refs/heads/${branch}:refs/remotes/${r}/${branch}`], FETCH_TIMEOUT_MS, token);
      return;
    } catch (error) {
      const wait = LOCK_RETRY_MS[attempt];
      if (wait === undefined || !LOCK_RACE.test((error as Error).message.toLowerCase())) throw error;
      await sleep(wait);
    }
  }
}

/** Where a new writer's branch starts: the remote's `name`, freshly fetched; offline or refused, the last fetched
 * copy, else the local branch, each with an error saying so. With no remote, the local `name` or the current branch. */
export async function freshBase(root: string, name: string, sleep?: (ms: number) => Promise<unknown>, token?: string): Promise<Base> {
  const r = await remote(root);
  if (!r) {
    const local = (await refSha(root, `refs/heads/${name}`)) ? name : await currentBranch(root);
    if (!local) throw new GitError(`${root} has no branch to start from`);
    const sha = await refSha(root, `refs/heads/${local}`);
    if (!sha) throw new GitError(`${root} has no commit on ${local}`);
    return { baseRef: local, sha, note: `no remote: from local ${local}`, error: { kind: "no_remote", message: "no remote" } };
  }
  const tracking = `${r}/${name}`;
  let why: { kind: BaseErrorKind; message: string } | undefined;
  try {
    await fetchBranch(root, r, name, token, sleep);
  } catch (error) {
    why = fetchError((error as Error).message);
  }
  const sha = await refSha(root, `refs/remotes/${tracking}`);
  if (!why && sha) {
    if (!(await cachedHead(root, r))) await tryGit(root, ["remote", "set-head", r, name]);
    return { baseRef: tracking, sha, fetchedAt: rfc3339(Date.now()) };
  }
  const error = why ?? { kind: "failed" as const, message: `${tracking} is missing after the fetch` };
  const said = error.kind === "offline" ? "offline" : error.message;
  if (sha) return { baseRef: tracking, sha, error, note: `based on ${tracking} (fetch failed: ${said})` };
  const local = await refSha(root, `refs/heads/${name}`);
  if (local) return { baseRef: name, sha: local, error, note: `based on local ${name} (fetch failed: ${said})` };
  throw new GitError(`can't reach ${r} and have no copy of ${tracking} (fetch failed: ${said})`);
}

/** `sha` as a full commit id when this repo has that commit; undefined for anything but a hex commit id, or one it
 * lacks. */
export const knownCommit = async (root: string, sha: string) => (/^[0-9a-fA-F]{7,64}$/.test(sha) ? refSha(root, sha) : undefined);

/** The URL path segments a PR's number follows: GitHub's, Gitea's, GitLab's and Bitbucket's. */
const PR_SEGMENTS = ["pull", "pulls", "merge_requests", "pull-requests"];

/** A PR's number from its URL on any host: `…/pull/7`, `…/-/merge_requests/7`, `…/pull-requests/7`. */
export function prNumber(url: string): number | undefined {
  const segments = (url.split(/[?#]/)[0] ?? "").split("/");
  for (let i = 0; i + 1 < segments.length; i++)
    if (PR_SEGMENTS.includes(segments[i]!) && /^\d+$/.test(segments[i + 1]!)) return Number(segments[i + 1]);
  return undefined;
}

/** `[user@]host[:port]/path[.git][/]` as `host/path`, lowercased; undefined without both. */
function repoKey(rest: string): string | undefined {
  const slash = rest.indexOf("/");
  if (slash < 0) return undefined;
  const host = (rest.slice(0, slash).split("@").pop() ?? "").split(":")[0] ?? "";
  let path = rest.slice(slash + 1).replace(/^\/+|\/+$/g, "");
  if (path.endsWith(".git")) path = path.slice(0, -4);
  return host && path ? `${host}/${path}`.toLowerCase() : undefined;
}

/** The repo a PR belongs to, as `host/owner/name` in lowercase. */
export function prRepo(url: string): string | undefined {
  const at = url.indexOf("://");
  if (at < 0) return undefined;
  const segments = (url.slice(at + 3).split(/[?#]/)[0] ?? "").split("/");
  const pr = segments.findIndex((s) => PR_SEGMENTS.includes(s));
  if (pr < 0) return undefined;
  const repo = segments.slice(0, pr);
  if (repo[repo.length - 1] === "-") repo.pop();
  return repoKey(repo.join("/"));
}

/** A remote's repo as `host/owner/name` in lowercase, from any of git's URL forms; undefined for a local path. */
export function remoteRepo(url: string): string | undefined {
  const at = url.indexOf("://");
  if (at >= 0) return repoKey(url.slice(at + 3));
  // scp-like `[user@]host:path`, which has a colon before any slash.
  const colon = url.indexOf(":");
  if (colon < 0 || url.slice(0, colon).includes("/")) return undefined;
  return repoKey(`${url.slice(0, colon)}/${url.slice(colon + 1)}`);
}

/** The remote whose URL is `repo`'s, `origin` first, then `upstream`. */
async function prRemote(root: string, repo: string): Promise<string | undefined> {
  const parse = hostOf(repo).id === "github" ? remoteRepo : parseRepo;
  const rank = (r: string) => (r === "origin" ? 0 : r === "upstream" ? 1 : 2);
  const remotes = ((await tryGit(root, ["remote"])) ?? "").split("\n").filter(Boolean).sort((a, b) => rank(a) - rank(b));
  // As configured: `url.<base>.insteadOf` rewrites only where git connects.
  for (const r of remotes) if (parse((await tryGit(root, ["config", "--get", `remote.${r}.url`]))?.trim() ?? "")?.toLowerCase() === repo.toLowerCase()) return r;
  return undefined;
}

/**
 * The head of a PR on GitCafe or Origin, which publish no ref for a PR, or of a change with no PR: the branch of the PR's repo whose tip is
 * `head`, the commit the workspace has as the PR's head, fetched as `prHead` fetches. A head that is no branch's tip
 * (it moved on, or sits in another repo) is not guessed at.
 */
async function prHeadBranch(root: string, pr: { repo: string; number: number }, head: string | undefined, token?: string): Promise<string> {
  const name = hostOf(pr.repo).name;
  const label = isOwn(pr.number) ? changeLabel(pr.number) : `PR ${pr.number}`;
  if (head === undefined || !/^[0-9a-f]{40,64}$/.test(head)) throw new GitError(`${name} publishes no ref for ${label}, and the workspace named no head commit for it`);
  const r = await prRemote(root, hostOf(pr.repo).id === "github" ? repoKeyOf(pr.repo) : pr.repo);
  if (!r) throw new GitError(`no remote is ${pr.repo}`);
  const listed = await gitRemote(root, ["ls-remote", "--heads", r], LS_REMOTE_TIMEOUT_MS, token);
  const branch = listed.split("\n").map((l) => l.split("\t").map((x) => x.trim())).find(([sha, ref]) => sha === head && ref?.startsWith("refs/heads/"))?.[1];
  if (!branch) throw new GitError(`no branch of ${r} is at ${label}'s head ${head.slice(0, 12)}`);
  if (!(await refSha(root, head))) await gitRemote(root, ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", r, branch], FETCH_TIMEOUT_MS, token);
  const sha = await refSha(root, head);
  if (!sha) throw new GitError(`${branch} fetched without its commit ${head}`);
  return sha;
}

/** The head commit of the PR at `url`, fetched from the remote the PR belongs to, from whichever of GitHub's, GitLab's
 * or Bitbucket's PR refs it publishes, into the object store alone: no ref, no FETCH_HEAD, nothing of the human's
 * moves. Throws GitError when no remote is the PR's repo. Where there is none (GitCafe, Origin, a change with no PR), the branch at
 * `named`, the head the workspace has for the PR (`prHeadBranch`). */
export async function prHead(root: string, url: string, token?: string, named?: string): Promise<string> {
  const hosted = parsePrUrl(url);
  if (hosted && (isOwn(hosted.number) || hostOf(hosted.repo).id !== "github")) return prHeadBranch(root, hosted, named, token);
  const n = prNumber(url);
  if (n === undefined) throw new GitError(`no PR number in ${url}`);
  const repo = prRepo(url);
  if (!repo) throw new GitError(`no repo in ${url}`);
  const r = await prRemote(root, repo);
  if (!r) throw new GitError(`no remote is ${repo}`);
  const listed = await gitRemote(root, ["ls-remote", r, `refs/pull/${n}/head`, `refs/merge-requests/${n}/head`, `refs/pull-requests/${n}/from`], LS_REMOTE_TIMEOUT_MS, token);
  const line = listed.split("\n").find((l) => l.includes("\t"));
  if (!line) throw new GitError(`${r} publishes no ref for PR ${n}`);
  const [sha, name] = line.split("\t").map((x) => x.trim()) as [string, string];
  if (!(await refSha(root, sha))) await gitRemote(root, ["fetch", "--no-tags", "--no-write-fetch-head", r, name], FETCH_TIMEOUT_MS, token);
  const head = await refSha(root, sha);
  if (!head) throw new GitError(`${name} fetched without its commit ${sha}`);
  return head;
}

/** What is left of a lost worktree's branch, best first (worktree.rs `Source`). */
export type Source =
  /** The local branch. */
  | { kind: "local" }
  /** The local branch is gone; `<remote>/<branch>`, freshly fetched, holds what was pushed. */
  | { kind: "remote"; remote: string }
  /** Nothing of the branch is left, here or on a remote: a new branch at `sha`, as for a new task. */
  | { kind: "base"; baseRef: string; sha: string };

/** What the session's agent is told, ahead of its next message, once its worktree came back from `from`. */
export function sourceNote(from: Source, branch: string): string {
  switch (from.kind) {
    case "local":
      return `fleetd: your worktree was gone, so it was recreated at the same path from your local branch ${branch}. Your commits are there; uncommitted changes from before are gone.`;
    case "remote":
      return `fleetd: your worktree and its local branch were gone, so the worktree was recreated at the same path from ${from.remote}/${branch}, freshly fetched. What you pushed is there; unpushed commits and uncommitted changes from before are gone.`;
    case "base":
      return `fleetd: your worktree was gone and ${branch} was neither here nor pushed, so the worktree was recreated at the same path on a new ${branch} from ${from.baseRef}. Work that is not in ${from.baseRef} is gone.`;
  }
}

/** The remote that holds `branch` as pushed, `origin` first, after fetching it from each with `token` (the order's).
 * A remote that can't be reached keeps its last fetched copy, which still holds what was pushed by then. */
async function pushed(root: string, branch: string, token?: string): Promise<string | undefined> {
  const remotes = ((await tryGit(root, ["remote"])) ?? "").split("\n").filter(Boolean);
  remotes.sort((a, b) => Number(a !== "origin") - Number(b !== "origin"));
  for (const r of remotes) {
    try {
      await fetchBranch(root, r, branch, token);
    } catch {}
    if (await refSha(root, `refs/remotes/${r}/${branch}`)) return r;
  }
  return undefined;
}

/** Where a lost worktree of `branch` comes back from: the local branch, else the branch as pushed, else a fresh fetch
 * of the default branch `baseRef` names, as a new task starts. Fetched with `token`, the order's. */
export async function source(root: string, branch: string, baseRef: string, token?: string): Promise<Source> {
  if (await branchExists(root, branch)) return { kind: "local" };
  const r = await pushed(root, branch, token);
  if (r) return { kind: "remote", remote: r };
  const rem = await remote(root);
  const name = rem && baseRef.startsWith(`${rem}/`) ? baseRef.slice(rem.length + 1) : baseRef;
  const base = await freshBase(root, name, undefined, token);
  return { kind: "base", baseRef: base.baseRef, sha: base.sha };
}

/** Brings back a session's worktree that is gone, at the same path so `claude --resume` still finds its session. */
export async function restore(root: string, path: string, branch: string, from: Source): Promise<void> {
  // A worktree whose directory was deleted stays registered, holding its path and branch: only this one record goes.
  if (!existsSync(path)) await serial(root, () => tryGit(root, [...REMOVE, path]));
  const start = from.kind === "local" ? branch : from.kind === "remote" ? `refs/remotes/${from.remote}/${branch}` : from.sha;
  await ensure(root, path, branch, start);
}

/** The remote that holds a writer's `branch` as pushed, when this repo has no such branch itself; `pushed`'s fetches. */
export const pushedElsewhere = async (root: string, branch: string, token?: string): Promise<string | undefined> =>
  (await branchExists(root, branch)) ? undefined : pushed(root, branch, token);

/**
 * Creates a writer's worktree on `branch`, starting from `<remote>/<branch>` if that branch was already pushed
 * (e.g. when a task moved from another machine after auto-push), else from `baseSha`. Fetched with `token`, the order's.
 * `asked`: the remotes' answer where it was asked for beside the base's fetch: for a new branch, all of them are asked
 * for nothing, and that took as long again as the fetch.
 */
export async function ensureFromRemoteOrBase(root: string, path: string, branch: string, baseSha: string, token?: string, asked = pushedElsewhere(root, branch, token)): Promise<void> {
  const r = await asked;
  await ensure(root, path, branch, r ? `refs/remotes/${r}/${branch}` : baseSha);
}
