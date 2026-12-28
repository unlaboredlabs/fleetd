// A bot's repo with no remote, copied off its computer and put back on another with its whole Git history
// (`history_copy`, `history_restore`): every branch, tag, stash and worktree's commit, whatever the folder's own copy
// leaves out; what can't be copied is said, never skipped.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { HISTORY_MAX_BYTES, HISTORY_PIECE } from "../../src/shared/history_copy.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig } from "./session-kit.ts";

setDefaultTimeout(60_000);
const home = tempHome();
let service: SessionService;
const { ok } = hubCalls(() => service);

beforeAll(async () => {
  service = await SessionService.start({ ...sessionConfig(home.dir), boxKey: loadOrCreateBoxKey(join(home.dir, "node")) });
  service.attach(() => {});
});
afterAll(async () => {
  await service.stopAll();
  home.done();
});

const git = (dir: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const commit = (dir: string, path: string, text: string) => {
  put(dir, path, text);
  git(dir, "add", "-f", path);
  git(dir, "commit", "-q", "-m", `add ${path}`);
  return git(dir, "rev-parse", "HEAD");
};
/** What is packed of the bot's history under the node's home. */
const packed = (projectId: string) => readdirSync(join(home.dir, "node/history-copy")).filter((name) => name.startsWith(`${projectId}.`));
let bots = 0;
/** A bot on a new repo of its own. */
const bot = async (make: (root: string) => void = gitRepo) => {
  const projectId = `p${++bots}`;
  const root = join(home.dir, `repo-${bots}`);
  make(root);
  await ok("project_upsert", { projectId, title: projectId, workspaceRoot: root });
  return { projectId, root };
};

/** The bot's history, a piece after another. */
const copied = async (projectId: string, more: Record<string, unknown> = {}) => {
  const first = await ok("history_copy", { projectId, maxBytes: HISTORY_MAX_BYTES, ...more });
  const parts = [Buffer.from(first.dataB64, "base64")];
  for (let last = first; last.more; ) {
    last = await ok("history_copy", { projectId, maxBytes: HISTORY_MAX_BYTES, offset: last.offset + parts.at(-1)!.length, sha256: first.sha256 });
    parts.push(Buffer.from(last.dataB64, "base64"));
  }
  const bytes = Buffer.concat(parts);
  expect(bytes.length).toBe(first.size);
  return { first, bytes };
};
/** Puts the bot's folder and history back in a new folder, as its next computer does. */
const restored = async (projectId: string, { first, bytes }: Awaited<ReturnType<typeof copied>>) => {
  const path = join(home.dir, `back-${projectId}`);
  const folder = await ok("folder_copy", { projectId });
  await ok("folder_restore", { projectId, path, offset: 0, sha256: folder.sha256, dataB64: folder.dataB64, more: false });
  const send = (offset: number, data: Buffer, more: boolean) =>
    ok("history_restore", { projectId, path, offset, sha256: first.sha256, dataB64: data.toString("base64"), more });
  expect((await send(0, Buffer.alloc(0), true)).hasGit).toBe(false);
  const half = Math.ceil(bytes.length / 2);
  await send(0, bytes.subarray(0, half), true);
  // Its answer lost, a piece comes again.
  await send(0, bytes.subarray(0, half), true);
  expect((await send(half, bytes.subarray(half), false)).hasGit).toBe(true);
  return path;
};
const refsOf = (dir: string) => git(dir, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags");

test("a repo comes back with its branches, tags, stashes and worktrees' commits, and the files the folder's copy leaves out", async () => {
  const { projectId, root } = await bot();
  commit(root, "a.txt", "one\n");
  commit(root, "dist/app.js", "built\n");
  git(root, "tag", "-a", "v1", "-m", "first");
  git(root, "branch", "feature/x");
  for (const text of ["older", "newer"]) {
    put(root, "a.txt", `${text}\n`);
    git(root, "stash", "push", "-q", "-m", text);
  }
  const tree = join(home.dir, "worktree");
  git(root, "worktree", "add", "-q", "-b", "fleetd/task", tree);
  const onBranch = commit(tree, "task.txt", "task\n");
  const loose = join(home.dir, "loose");
  git(root, "worktree", "add", "-q", "--detach", loose);
  const detached = commit(loose, "loose.txt", "loose\n");
  // Not committed: the folder's own copy brings it.
  put(root, "a.txt", "changed\n");

  const back = await restored(projectId, await copied(projectId));

  expect(refsOf(back)).toBe(refsOf(root));
  expect(git(back, "rev-parse", "fleetd/task")).toBe(onBranch);
  expect(git(back, "cat-file", "-t", detached)).toBe("commit");
  expect(git(back, "for-each-ref", "--contains", detached)).not.toBe("");
  expect(git(back, "stash", "list")).toBe(git(root, "stash", "list"));
  expect(git(back, "show", "stash@{1}:a.txt")).toBe("older");
  expect(git(back, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(git(back, "status", "--porcelain")).toBe("M a.txt");
  expect(readFileSync(join(back, "dist/app.js"), "utf8")).toBe("built\n");
  expect(git(back, "for-each-ref", "refs/fleetd/stash", "refs/fleetd/head")).toBe("");
  expect(readdirSync(back).sort()).toEqual([".git", "a.txt", "dist"]);
  git(back, "fsck", "--strict");
});

test("a folder on no branch, a repo with its Git directory elsewhere and one in SHA-256 come back too", async () => {
  const apart = await bot((root) => {
    mkdirSync(root, { recursive: true });
    git(root, "init", "-q", "-b", "main", "--object-format=sha256", `--separate-git-dir=${join(home.dir, "apart.git")}`);
  });
  commit(apart.root, "a.txt", "one\n");
  git(apart.root, "checkout", "-q", "--detach");
  const head = commit(apart.root, "b.txt", "two\n");
  const back = await restored(apart.projectId, await copied(apart.projectId));
  expect(git(back, "rev-parse", "HEAD")).toBe(head);
  expect(spawnSync("git", ["-C", back, "symbolic-ref", "-q", "HEAD"]).status).toBe(1);
  expect(refsOf(back)).toBe(refsOf(apart.root));
  expect(git(back, "status", "--porcelain")).toBe("");
});

test("a history the caller has isn't sent again, and one put off goes on without packing it anew", async () => {
  const { projectId, root } = await bot();
  // Too big for one piece, and nothing to compress.
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules/blob"), Buffer.concat(Array.from({ length: 70 }, () => crypto.getRandomValues(Buffer.alloc(65_536)))));
  git(root, "add", "-f", "node_modules/blob");
  git(root, "commit", "-q", "-m", "blob");
  const gone = await ok("history_copy", { projectId, maxBytes: HISTORY_MAX_BYTES });
  expect(gone.more).toBe(true);
  const { first, bytes } = await copied(projectId);
  expect(first.sha256).toBe(gone.sha256);
  expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(first.sha256);
  // Read whole, it is off the computer's disk.
  expect(packed(projectId)).toEqual([]);
  expect(await ok("history_copy", { projectId, maxBytes: HISTORY_MAX_BYTES, tips: first.tips })).toMatchObject({ size: 0, tips: first.tips, more: false });
  git(root, "tag", "later");
  expect((await ok("history_copy", { projectId, maxBytes: HISTORY_MAX_BYTES, tips: first.tips })).size).toBeGreaterThan(0);
  const back = await restored(projectId, { first, bytes });
  expect(readFileSync(join(back, "node_modules/blob")).equals(readFileSync(join(root, "node_modules/blob")))).toBe(true);
});

test("a history over the limit, a missing object, an unreadable one and a shallow clone say so, and leave nothing behind", async () => {
  const { projectId, root } = await bot();
  const sha = commit(root, "a.txt", "one\n");
  await expect(ok("history_copy", { projectId, maxBytes: 100 })).rejects.toThrow(/its Git history is bigger than/);
  expect(packed(projectId)).toEqual([]);
  const blob = git(root, "rev-parse", `${sha}:a.txt`);
  const object = join(root, ".git/objects", blob.slice(0, 2), blob.slice(2));
  if (process.getuid?.() !== 0) {
    spawnSync("chmod", ["000", object]);
    await expect(ok("history_copy", { projectId, maxBytes: HISTORY_MAX_BYTES })).rejects.toThrow(/Permission denied|unable to|not |bad/);
  }
  rmSync(object, { force: true });
  await expect(ok("history_copy", { projectId, maxBytes: HISTORY_MAX_BYTES })).rejects.toThrow(new RegExp(blob));
  expect(packed(projectId)).toEqual([]);

  const whole = await bot();
  commit(whole.root, "a.txt", "one\n");
  const shallow = await bot((dir) => void git(home.dir, "clone", "-q", "--depth", "1", `file://${whole.root}`, dir));
  await expect(ok("history_copy", { projectId: shallow.projectId, maxBytes: HISTORY_MAX_BYTES })).rejects.toThrow(/shallow clone/);
});

// Root reads everything.
test.skipIf(process.getuid?.() === 0)("a part of the repo that can't be read is said, where git says nothing", async () => {
  const cut = async (path: string, make: (root: string) => void, says: RegExp) => {
    const { projectId, root } = await bot();
    make(root);
    const mode = path.endsWith("/") || path === ".git" ? 0o700 : 0o600;
    chmodSync(join(root, path), 0);
    try {
      await expect(ok("history_copy", { projectId, maxBytes: HISTORY_MAX_BYTES })).rejects.toThrow(says);
    } finally {
      chmodSync(join(root, path), mode);
    }
    expect((await copied(projectId)).first.size).toBeGreaterThan(0);
  };
  await cut(".git/HEAD", () => {}, /git can't open its repo/);
  await cut(".git", () => {}, /git can't open its repo/);
  await cut(".git/refs/heads/feature/", (root) => void git(root, "branch", "feature/local"), /can't be read: .*refs\/heads\/feature/);
  await cut(".git/logs/refs/stash", (root) => {
    commit(root, "a.txt", "one\n");
    for (const text of ["older", "newer"]) {
      put(root, "a.txt", `${text}\n`);
      git(root, "stash", "push", "-q", "-m", text);
    }
  }, /can't be read: .*logs\/refs\/stash/);
  await cut(".git/worktrees/loose/HEAD", (root) => void git(root, "worktree", "add", "-q", "--detach", `${root}-loose/loose`), /can't be read: .*worktrees\/loose\/HEAD/);
  // One inside another's repo is no plain folder of that one.
  const outer = await bot();
  const inner = { projectId: `${outer.projectId}-inner`, root: join(outer.root, "inner") };
  gitRepo(inner.root);
  await ok("project_upsert", { projectId: inner.projectId, title: "Inner", workspaceRoot: inner.root });
  rmSync(join(inner.root, ".git/HEAD"));
  await expect(ok("history_copy", { projectId: inner.projectId, maxBytes: HISTORY_MAX_BYTES })).rejects.toThrow(/git can't open its repo/);
});

test("a repo's own refs under the names the bundle uses are named", async () => {
  const { projectId, root } = await bot();
  const sha = commit(root, "a.txt", "one\n");
  git(root, "update-ref", "refs/fleetd/detached", sha);
  git(root, "update-ref", "refs/fleetd/stash/0", sha);
  git(root, "reset", "-q", "--hard", "HEAD~1");
  expect((await copied(projectId)).first.left).toBe("its refs refs/fleetd/detached, refs/fleetd/stash/0");
  // Also with nothing else to pack.
  git(root, "checkout", "-q", "--orphan", "wip");
  git(root, "branch", "-q", "-D", "main");
  expect((await copied(projectId)).first).toMatchObject({ size: 0, left: "its refs refs/fleetd/detached, refs/fleetd/stash/0" });
});

test("a repo's own ref named as a worktree's commit would be stays, beside that commit", async () => {
  const { projectId, root } = await bot();
  const loose = join(home.dir, "loose-named");
  git(root, "worktree", "add", "-q", "--detach", loose);
  const detached = commit(loose, "loose.txt", "loose\n");
  const mine = commit(root, "a.txt", "one\n");
  git(root, "update-ref", `refs/fleetd/archive/${detached}`, mine);
  git(root, "reset", "-q", "--hard", "HEAD~1");
  const back = await restored(projectId, await copied(projectId));
  expect(git(back, "rev-parse", `refs/fleetd/archive/${detached}`)).toBe(mine);
  expect(git(back, "for-each-ref", "--contains", detached)).not.toBe("");
});

test("a repo on a branch with no commit yet comes back on it, and a file named like fleetd's own stays", async () => {
  const { projectId, root } = await bot();
  commit(root, "a.txt", "one\n");
  git(root, "checkout", "-q", "--orphan", "wip");
  git(root, "rm", "-rq", "--cached", ".");
  // Files of the folder's own don't change the bundle, whose checksum they may be named after.
  const names = [".fleetd-history", `.fleetd-history-${(await copied(projectId)).first.sha256}`];
  for (const name of names) put(root, `${name}/notes`, "mine\n");
  const back = await restored(projectId, await copied(projectId));
  expect(git(back, "symbolic-ref", "HEAD")).toBe("refs/heads/wip");
  expect(git(back, "status", "--porcelain")).toBe(git(root, "status", "--porcelain"));
  expect(refsOf(back)).toBe(refsOf(root));
  expect(git(back, "for-each-ref", "refs/fleetd")).toBe("");
  for (const name of names) expect(readFileSync(join(back, name, "notes"), "utf8")).toBe("mine\n");
  expect(readdirSync(back).sort()).toEqual([...names, ".git", "a.txt"].sort());
});

test("older versions of Git LFS files are named from a worktree and from a store elsewhere too", async () => {
  const { projectId, root } = await bot();
  const tree = await bot((dir) => void git(root, "worktree", "add", "-q", "--detach", dir));
  expect((await copied(tree.projectId)).first.left).toBeUndefined();
  put(root, ".git/lfs/objects/ab/cd/abcd", "big\n");
  for (const id of [projectId, tree.projectId]) expect((await copied(id)).first.left).toBe("the older versions of its Git LFS files");
  // Told to keep them elsewhere, Git LFS moves none.
  git(root, "config", "lfs.storage", "store");
  expect((await copied(projectId)).first.left).toBe("the older versions of its Git LFS files");
  rmSync(join(root, ".git/lfs"), { recursive: true });
  expect((await copied(projectId)).first.left).toBeUndefined();
  put(root, ".git/store/objects/ab/cd/abcd", "big\n");
  expect((await copied(projectId)).first.left).toBe("the older versions of its Git LFS files");
});

test("commits only a submodule here has are named, and those its remote has aren't", async () => {
  const lib = join(home.dir, "lib");
  gitRepo(lib);
  const { projectId, root } = await bot();
  git(root, "submodule", "add", "-q", lib, "libs/lib");
  git(root, "commit", "-q", "-m", "lib");
  // Its remote is on this computer too, and goes with it.
  expect((await copied(projectId)).first.left).toBe("1 commit of the repo inside it at libs/lib");
  git(join(root, "libs/lib"), "remote", "set-url", "origin", "https://git.example.com/lib.git");
  expect((await copied(projectId)).first.left).toBeUndefined();
  commit(join(root, "libs/lib"), "b.txt", "two\n");
  expect((await copied(projectId)).first.left).toBe("1 commit of the repo inside it at libs/lib");
  // A remote elsewhere says nothing of what came from one here, whatever that one's path looks like.
  const sub = join(root, "libs/lib");
  git(sub, "remote", "add", "upstream", "https://git.example.com/up.git");
  for (const here of [lib, "/srv/dir a:b", `file://${lib}`]) {
    git(sub, "remote", "set-url", "origin", here);
    expect((await copied(projectId)).first.left).toBe("2 commits of the repo inside it at libs/lib");
  }
  // Nor does an address git turns into one here, to fetch from or to push to.
  git(sub, "remote", "set-url", "origin", "https://git.example.com/lib.git");
  expect((await copied(projectId)).first.left).toBe("1 commit of the repo inside it at libs/lib");
  for (const rule of ["insteadOf", "pushInsteadOf"]) {
    git(sub, "config", `url.${lib}.${rule}`, "https://git.example.com/lib.git");
    expect((await copied(projectId)).first.left).toBe("2 commits of the repo inside it at libs/lib");
    git(sub, "config", "--unset", `url.${lib}.${rule}`);
  }
  git(sub, "remote", "set-url", "origin", lib);
  // On a branch with no commit yet, and no longer checked out: its commits are still here.
  git(sub, "checkout", "-q", "--orphan", "wip");
  git(sub, "rm", "-rqf", ".");
  expect((await copied(projectId)).first.left).toBe("2 commits of the repo inside it at libs/lib");
  git(root, "submodule", "deinit", "-q", "-f", "libs/lib");
  expect(existsSync(join(sub, ".git"))).toBe(false);
  expect((await copied(projectId)).first.left).toBe("2 commits of the repo inside it at libs/lib");
});

test("a submodule's commits are named while the repo around it has no commit yet", async () => {
  const lib = join(home.dir, "lib-early");
  gitRepo(lib);
  const { projectId, root } = await bot((dir) => {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
  });
  git(root, "submodule", "add", "-q", lib, "sub");
  commit(join(root, "sub"), "b.txt", "two\n");
  const said = { size: 0, left: "2 commits of the repo inside it at sub" };
  expect((await copied(projectId)).first).toMatchObject(said);
  git(root, "submodule", "deinit", "-q", "-f", "sub");
  expect((await copied(projectId)).first).toMatchObject(said);
});

test("a folder that is no repo, or one with no commit, has nothing to bring; a repo that is there is never replaced", async () => {
  const plain = await bot((root) => void mkdirSync(root, { recursive: true }));
  expect(await ok("history_copy", { projectId: plain.projectId, maxBytes: HISTORY_MAX_BYTES })).toMatchObject({ size: 0, more: false });
  // Nor has a plain folder inside another's repo; one that repo tracks is a part of it.
  const inside = await bot((root) => (gitRepo(root), void mkdirSync(join(root, "notes"))));
  const notes = { projectId: `${inside.projectId}-notes`, root: join(inside.root, "notes") };
  await ok("project_upsert", { projectId: notes.projectId, title: "Notes", workspaceRoot: notes.root });
  expect(await ok("history_copy", { projectId: notes.projectId, maxBytes: HISTORY_MAX_BYTES })).toMatchObject({ size: 0, more: false });
  commit(inside.root, "notes/a.md", "a\n");
  await expect(ok("history_copy", { projectId: notes.projectId, maxBytes: HISTORY_MAX_BYTES })).rejects.toThrow(/part of a larger Git repo/);
  const { projectId, root } = await bot();
  const { first, bytes } = await copied(projectId);
  const mine = commit(root, "mine.txt", "mine\n");
  expect((await ok("history_restore", { projectId, path: root, offset: 0, sha256: first.sha256, dataB64: bytes.toString("base64"), more: false })).hasGit).toBe(true);
  expect(git(root, "rev-parse", "HEAD")).toBe(mine);
  // Bytes that aren't the kept ones put nothing back.
  const path = join(home.dir, "bad");
  mkdirSync(path);
  await expect(ok("history_restore", { projectId, path, offset: 0, sha256: "0".repeat(64), dataB64: bytes.toString("base64"), more: false })).rejects.toThrow(/checksum/);
  expect(existsSync(join(path, ".git"))).toBe(false);
});

test("a history comes into an older checkout of the same repo: nothing that is there is lost, and it is sent once", async () => {
  const { projectId, root } = await bot();
  commit(root, "a.txt", "one\n");
  git(root, "branch", "ahead");
  git(root, "branch", "apart");
  const old = join(home.dir, "older");
  git(home.dir, "clone", "-q", root, old);
  git(old, "remote", "remove", "origin");
  // The older checkout went its own way since, on a branch, in a stash and in a worktree of its own.
  git(old, "checkout", "-q", "-b", "ahead");
  const ahead = commit(old, "ahead.txt", "ahead\n");
  git(old, "checkout", "-q", "-b", "apart", "main");
  const apart = commit(old, "apart.txt", "apart\n");
  git(old, "checkout", "-q", "main");
  git(old, "worktree", "add", "-q", "-b", "held", join(home.dir, "held"));
  put(old, "a.txt", "here\n");
  git(old, "stash", "push", "-q", "-m", "here");

  put(root, "a.txt", "there\n");
  git(root, "stash", "push", "-q", "-m", "there");
  git(root, "branch", "held");
  git(root, "checkout", "-q", "held");
  const held = commit(root, "held.txt", "held\n");
  git(root, "checkout", "-q", "apart");
  const kept = commit(root, "kept.txt", "kept\n");
  git(root, "checkout", "-q", "main");
  const last = commit(root, "b.txt", "two\n");
  const { first, bytes } = await copied(projectId);
  put(old, "b.txt", "two\n");
  const send = (data: Buffer, more: boolean) => ok("history_restore", { projectId, path: old, offset: 0, sha256: first.sha256, dataB64: data.toString("base64"), more });
  expect((await send(Buffer.alloc(0), true)).hasGit).toBe(false);
  expect((await send(bytes, false)).hasGit).toBe(true);
  expect((await send(Buffer.alloc(0), true)).hasGit).toBe(true);

  expect(git(old, "rev-parse", "main", "ahead", "apart", `before-${apart.slice(0, 7)}/apart`)).toBe([last, ahead, kept, apart].join("\n"));
  expect(git(old, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(git(old, "status", "--porcelain")).toBe("");
  expect(git(join(home.dir, "held"), "status", "--porcelain")).toBe("");
  expect(git(old, "for-each-ref", "--contains", held)).not.toBe("");
  expect(git(old, "stash", "list")).toBe("stash@{0}: On main: there\nstash@{1}: On main: here");
  expect(git(old, "for-each-ref", "refs/fleetd/kept")).toBe("");
});
