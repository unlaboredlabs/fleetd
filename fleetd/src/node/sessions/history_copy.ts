// `history_copy` and `history_restore`: a bot's repo with its whole Git history as one Git bundle, so a repo with no
// remote outlives its computer (shared/history_copy.ts). Git streams it to and from a file under the node's home: a repo
// of several GB is never in memory.
import { accessSync, appendFileSync, closeSync, constants, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { shouldExcludePath } from "../../shared/folder_copy.ts";
import {
  awayRemotes,
  HISTORY_DETACHED,
  HISTORY_HEAD,
  HISTORY_PIECE,
  historySize,
  HISTORY_STASH,
  HISTORY_WORKTREE,
} from "../../shared/history_copy.ts";
import type { HistoryCopy } from "../../shared/sessions.ts";
import { mkdirPrivate } from "../config.ts";
import { inTurn } from "../util.ts";
import { gitEnv, GitError } from "../worktree/index.ts";
import { stagedAt } from "./copy.ts";

/** How long a bundle nobody came back for stays under the node's home. */
export const HISTORY_STAGED_KEPT_MS = 24 * 3_600_000;

const NO_SHA = /^0+$/;
const copies = (home: string) => join(home, "history-copy");
const restores = (home: string) => join(home, "history-restore");

type Staged = { tips: string; size: number; sha256: string };

/** `git args…` with `stdin`, its stdout read by `take` as it comes, or whole. In English, off the network, and past no
 * object that isn't there: what is missing is an error. */
async function run(args: string[], opts: { stdin?: string; take?: (chunk: Uint8Array) => void } = {}): Promise<{ out: string; err: string }> {
  const child = Bun.spawn(["git", "--no-replace-objects", ...args], {
    env: gitEnv({ LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }),
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const err = new Response(child.stderr).text();
  let out = "";
  try {
    if (opts.take) for await (const chunk of child.stdout) opts.take(chunk);
    else out = await new Response(child.stdout).text();
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  }
  if ((await child.exited) !== 0) throw new GitError(firstError(await err) || `git ${args.find((a) => !a.startsWith("-"))} failed`);
  return { out, err: await err };
}

/** The line of git's stderr that says what went wrong. */
const firstError = (err: string): string => {
  const lines = err.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /^(error|fatal): /.test(l)) ?? lines[0] ?? "").replace(/^(error|fatal): /, "");
};

const lines = (text: string) => text.split("\n").filter(Boolean);

/** What `look` reads, or undefined when it isn't there. Throws when it is, but can't be read. */
const there = <T>(look: () => T): T | undefined => {
  try {
    return look();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw new GitError(`a part of its repo can't be read: ${(error as Error).message}`);
  }
};
const listed = (dir: string) => there(() => readdirSync(dir, { withFileTypes: true })) ?? [];
const readable = (path: string) => there(() => accessSync(path, constants.R_OK));

/** Throws when a branch, a stash or a worktree in the Git directory `common` can't be read: git leaves it out of its
 * lists and says nothing. */
function allReadable(common: string): void {
  const under = (dir: string): void => {
    for (const x of listed(dir)) {
      if (x.isDirectory()) under(join(dir, x.name));
      else readable(join(dir, x.name));
    }
  };
  under(join(common, "refs"));
  readable(join(common, "logs/refs/stash"));
  for (const x of listed(join(common, "worktrees"))) readable(join(common, "worktrees", x.name, "HEAD"));
}

const commonDir = async (root: string) => (await run(["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"])).out.trimEnd();

/** The top of the repo `dir` is in, undefined when it is in none. Throws when `dir` has a repo of its own that git can't
 * open: git takes that for none, or for a part of the repo around it. */
async function topOf(dir: string): Promise<string | undefined> {
  const own = there(() => lstatSync(join(dir, ".git"))) !== undefined;
  let top: string | undefined;
  try {
    top = await realpath((await run(["-C", dir, "rev-parse", "--show-toplevel"])).out.trimEnd());
  } catch (error) {
    if (!/not a git repository \(or any/.test((error as Error).message)) throw error;
  }
  if (own && top !== (await realpath(dir))) throw new GitError(`git can't open its repo: ${join(dir, ".git")} is unreadable or damaged`);
  return top;
}

/** Every ref the bundle of the repo at `root` holds, as "sha ref", or undefined when there is no repo. Throws why it
 * can't be copied whole. */
async function refsOf(root: string): Promise<string[] | undefined> {
  const top = await topOf(root);
  if (top === undefined) return undefined;
  if (top !== (await realpath(root))) {
    // A plain folder that happens to be inside a repo, as under a home directory kept in Git, has no history there.
    if ((await run(["-C", root, "ls-files", "."])).out === "") return undefined;
    throw new GitError(`its folder is a part of a larger Git repo, ${top}`);
  }
  if ((await run(["-C", root, "rev-parse", "--is-shallow-repository"])).out.trim() === "true") {
    throw new GitError("its repo is a shallow clone, so its older commits aren't on this computer");
  }
  allReadable(await commonDir(root));
  const refs = new Map<string, string>();
  const known = await run(["-C", root, "for-each-ref", "--format=%(objectname) %(refname) %(symref)"]);
  const broken = /ignoring (?:broken|dangling|ref with broken name)[^\n]*/.exec(known.err);
  if (broken) throw new GitError(`its repo is damaged: ${broken[0]}`);
  for (const line of lines(known.out)) {
    const [sha, ref, symref] = line.split(" ") as [string, string, string | undefined];
    if (symref || ref === "refs/stash" || ref === HISTORY_DETACHED) continue;
    if ([HISTORY_HEAD, HISTORY_STASH, "refs/worktree/", "refs/bisect/", "refs/rewritten/"].some((p) => ref.startsWith(p))) continue;
    refs.set(ref, sha);
  }
  const quiet = (args: string[]) => run(["-C", root, ...args]).then((r) => r.out, () => "");
  const stash = (await quiet(["rev-parse", "-q", "--verify", "refs/stash"])).trim();
  if (stash) {
    const entries = lines((await run(["-C", root, "reflog", "show", "--format=%H", "refs/stash"])).out);
    (entries.length > 0 ? entries : [stash]).forEach((sha, i) => refs.set(`${HISTORY_STASH}${i}`, sha));
  }
  const head = (await quiet(["rev-parse", "-q", "--verify", "HEAD"])).trim();
  const branch = (await quiet(["symbolic-ref", "-q", "HEAD"])).trim();
  // A branch with no commit yet is told by any commit, as the bundle holds no name without one.
  const at = head || [...refs.values()].sort()[0];
  if (at && branch.startsWith("refs/heads/")) refs.set(`${HISTORY_HEAD}${branch.slice("refs/heads/".length)}`, at);
  else if (head) refs.set(HISTORY_DETACHED, head);
  for (const tree of (await run(["-C", root, "worktree", "list", "--porcelain"])).out.split("\n\n")) {
    const sha = /^HEAD (\w+)$/m.exec(tree)?.[1];
    if (!sha || NO_SHA.test(sha) || !/^detached$/m.test(tree) || sha === refs.get(HISTORY_DETACHED)) continue;
    let ref = `${HISTORY_WORKTREE}${sha}`;
    // A ref of the repo's own may have that name for another commit.
    while ((refs.get(ref) ?? sha) !== sha) ref += "-";
    refs.set(ref, sha);
  }
  return [...refs].map(([ref, sha]) => `${sha} ${ref}`).sort();
}

/** What of the repo at `root` its bundle doesn't hold, in words: refs under the names it uses itself, large files kept
 * beside Git, and the repos inside it (submodules, also one no longer checked out) with commits only this computer has. */
async function leftOf(root: string): Promise<string | undefined> {
  const left: string[] = [];
  const taken = lines((await run(["-C", root, "for-each-ref", "--format=%(refname)", HISTORY_HEAD, HISTORY_DETACHED, HISTORY_STASH, "refs/worktree/"])).out);
  if (taken.length > 0) left.push(`its refs ${taken.join(", ")}`);
  const common = await commonDir(root);
  const lfs = (await run(["-C", root, "config", "--type=path", "--get", "lfs.storage"]).catch(() => ({ out: "" }))).out.trimEnd();
  // Git LFS leaves what it had where it was when it is told to keep its files elsewhere.
  if (["lfs", lfs || "lfs"].some((dir) => listed(join(resolve(common, dir), "objects")).length > 0)) left.push("the older versions of its Git LFS files");

  const seen = new Set<string>();
  /** Counts what only the repo git finds with `at` has; `common` is its Git directory. */
  const count = async (at: string[], common: string, name: string): Promise<void> => {
    seen.add(await realpath(common));
    allReadable(common);
    const remotes = (await run([...at, "remote", "-v"])).out;
    const head = await run([...at, "rev-parse", "-q", "--verify", "HEAD"]).then(() => ["HEAD"], () => []);
    const only = Number((await run([...at, "rev-list", "--count", ...head, "--all", "--not", ...awayRemotes(remotes).map((r) => `--remotes=${r}`)])).out.trim());
    if (only > 0) left.push(`${only} ${only === 1 ? "commit" : "commits"} of the repo inside it at ${name}`);
  };
  const inner = async (repo: string, at: string): Promise<void> => {
    const links = (await run(["-C", repo, "ls-files", "-s", "-z"])).out.split("\0").filter((l) => l.startsWith("160000 "));
    for (const path of links.map((l) => l.slice(l.indexOf("\t") + 1))) {
      const dir = join(repo, path);
      if (there(() => lstatSync(join(dir, ".git"))) === undefined) continue;
      await topOf(dir);
      await count(["-C", dir], await commonDir(dir), `${at}${path}`);
      await inner(dir, `${at}${path}/`);
    }
  };
  await inner(root, "");
  // Git keeps the repo of a submodule that isn't checked out any more, under its name, which may hold a "/".
  const kept = async (modules: string, at: string): Promise<void> => {
    for (const x of listed(modules)) {
      const dir = join(modules, x.name);
      if (!x.isDirectory()) continue;
      if (there(() => lstatSync(join(dir, "HEAD"))) === undefined) {
        await kept(dir, `${at}${x.name}/`);
        continue;
      }
      if (!seen.has(await realpath(dir))) await count([`--git-dir=${dir}`, `--work-tree=${dir}`], dir, `${at}${x.name}`);
      await kept(join(dir, "modules"), `${at}${x.name}/`);
    }
  };
  for (const dir of [common, ...listed(join(common, "worktrees")).map((x) => join(common, "worktrees", x.name))]) await kept(join(dir, "modules"), "");
  return left.length > 0 ? left.join(", and ") : undefined;
}

/** Bundles `refs` of the repo at `root` into `path`, at most `maxBytes`: through an empty repo that borrows its objects,
 * as a bundle holds a ref only under the name it has in the repo it is made from. */
async function bundle(root: string, refs: string[], path: string, maxBytes: number): Promise<{ size: number; sha256: string }> {
  const repo = `${path}.git`;
  const part = `${path}.part`;
  rmSync(repo, { recursive: true, force: true });
  const format = (await run(["-C", root, "rev-parse", "--show-object-format"])).out.trim();
  const objects = (await run(["-C", root, "rev-parse", "--path-format=absolute", "--git-path", "objects"])).out.trimEnd();
  const fd = openSync(part, "w", 0o600);
  try {
    await run(["init", "-q", "--bare", "--template=", ...(format === "sha1" ? [] : [`--object-format=${format}`]), repo]);
    // Quoted as git reads it: a path may hold any character.
    writeFileSync(join(repo, "objects/info/alternates"), `${JSON.stringify(objects)}\n`);
    await run(["-C", repo, "update-ref", "--stdin"], { stdin: refs.map((r) => `create ${r.slice(r.indexOf(" ") + 1)} ${r.slice(0, r.indexOf(" "))}\n`).join("") });
    const hash = new Bun.CryptoHasher("sha256");
    let size = 0;
    await run(["-C", repo, "bundle", "create", "-q", "-", "--all"], {
      take: (chunk) => {
        size += chunk.length;
        if (size > maxBytes) throw new GitError(`its Git history is bigger than ${historySize(maxBytes)}`);
        hash.update(chunk);
        for (let at = 0; at < chunk.length; ) at += writeSync(fd, chunk, at);
      },
    });
    renameSync(part, path);
    return { size, sha256: hash.digest("hex") };
  } finally {
    closeSync(fd);
    rmSync(part, { force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}

const sweep = (dir: string, now: number) => {
  mkdirPrivate(dir);
  for (const name of readdirSync(dir)) {
    try {
      if (now - statSync(join(dir, name)).mtimeMs > HISTORY_STAGED_KEPT_MS) rmSync(join(dir, name), { recursive: true, force: true });
    } catch {}
  }
};

/** Each bot's copies and restores, one after another. */
const turns = new Map<string, Promise<unknown>>();

/** `history_copy`'s answer for the repo at `root`. The bundle stays under `home` until its last piece is read, so a copy
 * whose caller went away goes on without packing it again. */
export function historyCopyOf(
  home: string,
  projectId: string,
  root: string,
  opts: { maxBytes: number; tips?: string; offset?: number; sha256?: string },
  now = Date.now(),
): Promise<HistoryCopy> {
  return inTurn(turns, `${home}\0${projectId}`, async () => {
    sweep(copies(home), now);
    const path = join(copies(home), `${projectId}.bundle`);
    const notes = `${path}.json`;
    const held = (): Staged | undefined => {
      try {
        const s = JSON.parse(readFileSync(notes, "utf8")) as Staged;
        return statSync(path).size === s.size ? s : undefined;
      } catch {
        return undefined;
      }
    };
    const answer = (staged: Staged, offset: number, left?: string): HistoryCopy => {
      const length = Math.min(HISTORY_PIECE, staged.size - offset);
      const data = stagedAt(path, offset, length);
      if (!data) throw new GitError(`the history packed for ${projectId} is cut short: start it over`);
      const more = offset + length < staged.size;
      if (!more) for (const file of [path, notes]) rmSync(file, { force: true });
      return { projectId, ...staged, offset, dataB64: data.toString("base64"), more, ...(left ? { left } : {}) };
    };

    if (opts.offset !== undefined && opts.offset > 0) {
      const staged = held();
      if (!staged || staged.sha256 !== opts.sha256 || !Number.isSafeInteger(opts.offset) || opts.offset >= staged.size) {
        throw new GitError(`no history of ${projectId} is packed here from byte ${opts.offset}: start it over`);
      }
      return answer(staged, opts.offset);
    }

    const own = await refsOf(root);
    const refs = own ?? [];
    const tips = new Bun.CryptoHasher("sha256").update(refs.join("\n")).digest("hex");
    const nothing = { projectId, tips, offset: 0, size: 0, sha256: "", dataB64: "", more: false };
    if (!own) return nothing;
    const left = await leftOf(root);
    if (refs.length === 0 || tips === opts.tips) return { ...nothing, ...(left ? { left } : {}) };
    let staged = held();
    if (staged?.tips !== tips) {
      for (const file of [notes, path]) rmSync(file, { force: true });
      staged = { tips, ...(await bundle(root, refs, path, opts.maxBytes)) };
      writeFileSync(notes, JSON.stringify(staged), { mode: 0o600 });
    }
    if (staged.size > opts.maxBytes) throw new GitError(`its Git history is bigger than ${historySize(opts.maxBytes)}`);
    return answer(staged, 0, left);
  });
}

/** Named in a repo's Git directory once a kept history is in it: the bundle's checksum. */
const PUT_BACK = "fleetd-history";

/** Takes one piece of `history_restore`, and with the last one puts the repo back at `path`, or the history into the repo
 * that is there. Answers whether the folder's repo has this history. */
export function restoreHistoryPiece(
  home: string,
  opts: { projectId: string; path: string; offset: number; sha256: string; data: Uint8Array; more: boolean },
  now = Date.now(),
): Promise<boolean> {
  return inTurn(turns, `${home}\0${opts.projectId}`, async () => {
    sweep(restores(home), now);
    const staged = join(restores(home), `${opts.projectId}.bundle`);
    const own = existsSync(join(opts.path, ".git")) ? await commonDir(opts.path) : undefined;
    if (own !== undefined && there(() => readFileSync(join(own, PUT_BACK), "utf8")) === opts.sha256) {
      rmSync(staged, { force: true });
      return true;
    }
    if (opts.data.length === 0) return false;
    const size = existsSync(staged) ? statSync(staged).size : 0;
    if (opts.offset === 0) writeFileSync(staged, opts.data, { mode: 0o600 });
    else if (opts.offset === size) appendFileSync(staged, opts.data);
    // A piece sent again, its answer lost: it is here already.
    else if (!stagedAt(staged, opts.offset, opts.data.length)?.equals(opts.data)) {
      throw new GitError(`the history staged for ${opts.projectId} holds ${size} bytes: send its next piece from ${size}, or start it over from 0`);
    }
    if (opts.more) return false;
    try {
      const hash = new Bun.CryptoHasher("sha256");
      for await (const chunk of Bun.file(staged).stream()) hash.update(chunk);
      if (hash.digest("hex") !== opts.sha256) throw new GitError(`the Git history sent for ${opts.projectId} isn't the one that was kept: its checksum differs`);
      if (own === undefined) await unbundle(staged, opts.path, opts.sha256);
      else {
        await merge(staged, opts.path);
        writeFileSync(join(own, PUT_BACK), opts.sha256);
      }
    } finally {
      rmSync(staged, { force: true });
    }
    return true;
  });
}

/** The repo in the bundle at `file` as `path`'s `.git`, renamed into place whole; the folder's files stay as they are. */
async function unbundle(file: string, path: string, checksum: string): Promise<void> {
  const made = mkdtempSync(join(path, ".fleetd-history-"));
  try {
    const sha256 = /^@object-format=sha256$/m.test(stagedAt(file, 0, Math.min(statSync(file).size, 256))!.toString("latin1"));
    await run(["init", "-q", ...(sha256 ? ["--object-format=sha256"] : []), made]);
    const git = (args: string[], stdin?: string) =>
      run(["-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null", `--git-dir=${join(made, ".git")}`, `--work-tree=${path}`, ...args], { stdin });
    await git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--update-head-ok", file, "refs/*:refs/*"]);
    const own = lines((await git(["for-each-ref", "--format=%(objectname) %(refname)", HISTORY_HEAD, HISTORY_DETACHED, HISTORY_STASH])).out)
      .map((l) => ({ sha: l.slice(0, l.indexOf(" ")), ref: l.slice(l.indexOf(" ") + 1) }));
    const branch = own.find((r) => r.ref.startsWith(HISTORY_HEAD));
    const detached = own.find((r) => r.ref === HISTORY_DETACHED);
    if (branch) await git(["symbolic-ref", "HEAD", `refs/heads/${branch.ref.slice(HISTORY_HEAD.length)}`]);
    else if (detached) await git(["update-ref", "--no-deref", "HEAD", detached.sha]);
    const stashes = own.filter((r) => r.ref.startsWith(HISTORY_STASH));
    stashes.sort((a, b) => Number(b.ref.slice(HISTORY_STASH.length)) - Number(a.ref.slice(HISTORY_STASH.length)));
    for (const { sha } of stashes) await git(["stash", "store", "-m", (await git(["log", "-1", "--format=%s", sha])).out.trim() || "stash", sha]);
    if (branch || detached) {
      await git(["reset", "-q"]).catch(() => {});
      // The folder's copy leaves out build output and the like (shouldExcludePath), which this repo may track.
      const tracked = (await git(["ls-files", "-z"])).out.split("\0").filter(Boolean);
      const gone = (await git(["ls-files", "--deleted", "-z"])).out.split("\0").filter(Boolean);
      const back = gone.length === tracked.length ? gone : gone.filter(shouldExcludePath);
      if (back.length > 0) await git(["checkout-index", "-q", "-f", "-z", "--stdin"], `${back.join("\0")}\0`);
    }
    if (own.length > 0) await git(["update-ref", "--stdin"], own.map((r) => `delete ${r.ref}\n`).join(""));
    writeFileSync(join(made, ".git", PUT_BACK), checksum);
    renameSync(join(made, ".git"), join(path, ".git"));
  } finally {
    rmSync(made, { recursive: true, force: true });
  }
}

/** Puts the history in the bundle at `file` into the repo already at `path`, whose files are as new as it. A branch with
 * all its commits stays; any other becomes as it was kept, and what it had alone stays on a branch `before-<commit>/…`. */
async function merge(file: string, path: string): Promise<void> {
  const KEPT = "refs/fleetd/kept/";
  const git = (args: string[]) => run(["-C", path, "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null", ...args]);
  const has = (sha: string, older: string) => git(["merge-base", "--is-ancestor", older, sha]).then(() => true, () => false);
  await git(["fetch", "-q", "--prune", "--no-tags", "--no-write-fetch-head", file, `+refs/*:${KEPT}*`]);
  const top = await realpath(path);
  const refs = lines((await git(["for-each-ref", "--format=%(objectname) %(refname) %(worktreepath)"])).out).map((l) => {
    const [sha, ref, ...at] = l.split(" ") as [string, string, ...string[]];
    return { sha, ref, at: at.join(" ") };
  });
  const own = new Map(refs.map((r) => [r.ref, r]));
  /** `ref` at `sha`, or, where it can't be (a worktree is on it, a name in its way), the commit alone. */
  const put = async (ref: string, sha: string) => {
    if (own.get(ref)?.at && own.get(ref)!.at !== top) await git(["update-ref", `${HISTORY_WORKTREE}${sha}`, sha]);
    else await git(["update-ref", ref, sha]).catch(() => git(["update-ref", `${HISTORY_WORKTREE}${sha}`, sha]));
  };
  const before = (ref: string, sha: string) =>
    git(["update-ref", ref.startsWith("refs/heads/") ? `refs/heads/before-${sha.slice(0, 7)}/${ref.slice("refs/heads/".length)}` : `${HISTORY_WORKTREE}${sha}`, sha]);
  const kept = refs.filter((r) => r.ref.startsWith(KEPT)).map(({ sha, ref }) => ({ sha, ref: `refs/${ref.slice(KEPT.length)}` }));
  const special = [HISTORY_HEAD, HISTORY_DETACHED, HISTORY_STASH];
  for (const { sha, ref } of kept.filter((r) => !special.some((p) => r.ref.startsWith(p)))) {
    const now = own.get(ref)?.sha;
    if (now === sha || (now && (await has(now, sha)))) continue;
    if (now && !(await has(sha, now))) await before(ref, now);
    await put(ref, sha);
  }
  const stashed = lines((await git(["reflog", "show", "--format=%H", "refs/stash"]).catch(() => ({ out: "" }))).out);
  const stashes = kept.filter((r) => r.ref.startsWith(HISTORY_STASH) && !stashed.includes(r.sha));
  stashes.sort((a, b) => Number(b.ref.slice(HISTORY_STASH.length)) - Number(a.ref.slice(HISTORY_STASH.length)));
  for (const { sha } of stashes) await git(["stash", "store", "-m", (await git(["log", "-1", "--format=%s", sha])).out.trim() || "stash", sha]);
  // What was checked out: a commit on no branch stays reachable.
  const branch = kept.find((r) => r.ref.startsWith(HISTORY_HEAD));
  const detached = kept.find((r) => r.ref === HISTORY_DETACHED);
  const loose = await git(["symbolic-ref", "-q", "HEAD"]).then(() => "", () => git(["rev-parse", "HEAD"]).then((r) => r.out.trim()));
  if (loose) await before("HEAD", loose);
  const to = branch && `refs/heads/${branch.ref.slice(HISTORY_HEAD.length)}`;
  if (to && (!own.get(to)?.at || own.get(to)!.at === top)) await git(["symbolic-ref", "HEAD", to]);
  else if (detached) await git(["update-ref", "--no-deref", "HEAD", detached.sha]);
  await git(["reset", "-q"]).catch(() => {});
  for (const { ref } of refs.filter((r) => r.ref.startsWith(KEPT))) await git(["update-ref", "-d", ref]);
}
