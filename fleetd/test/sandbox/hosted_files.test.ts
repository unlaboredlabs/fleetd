// A hosted box's files (src/node/sandbox/remote/files.ts) with a stand-in box on this machine whose paths sit under a
// dir of its own: the worktree goes in as it is here (commits not on origin, uncommitted and untracked work, not
// what's ignored), at the same path and git dir, with fleetd's own files of its git dir; the box's work comes back
// as commits and uncommitted changes; a bot's plain folder (no repo) goes in and comes back whole; a launch's named
// files are mirrored; a chat file is read under the machine's rules.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunOutcome } from "../../src/node/cmd/index.ts";
import { named, readChatFile, syncIn, syncOut, type BoxFs } from "../../src/node/sandbox/remote/files.ts";

const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hosted-files-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const HOME = join(tmp, "box-home");
mkdirSync(HOME, { recursive: true });
const ENV = { HOME, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };

function sh(cwd: string, cmd: string): string {
  const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { ...process.env, HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
  return r.stdout.toString().replace(/\n+$/, "");
}

/** A box on this machine: its commands run here, its files are this machine's (paths already under its root). */
const local: BoxFs = {
  async run(r): Promise<RunOutcome> {
    const p = Bun.spawnSync(r.argv, { cwd: r.cwd, env: { ...(r.env as Record<string, string>), GIT_AUTHOR_NAME: "box", GIT_AUTHOR_EMAIL: "box@x", GIT_COMMITTER_NAME: "box", GIT_COMMITTER_EMAIL: "box@x" } });
    return { exitCode: p.exitCode, outputTail: p.stdout.toString() + p.stderr.toString(), timedOut: false };
  },
  async write(path, bytes) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  },
  async read(path, max) {
    const b = readFileSync(path);
    if (b.length > max) throw new Error(`${path} in the box is larger than ${max} bytes`);
    return new Uint8Array(b);
  },
};

test("the worktree goes into the box as it is here, and the box's work comes back", async () => {
  const origin = join(tmp, "origin.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const seed = join(tmp, "seed");
  sh(tmp, `git clone -q ${origin} ${seed}`);
  writeFileSync(join(seed, "a.txt"), "a\n");
  writeFileSync(join(seed, "gone.txt"), "x\n");
  writeFileSync(join(seed, ".gitignore"), "node_modules/\n");
  sh(seed, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const repo = join(tmp, "checkout");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  sh(repo, "git config extensions.worktreeConfig true");
  const cwd = join(tmp, "worktrees", "T1-thing");
  sh(repo, `git worktree add -q -b fleetd/T1-thing ${cwd} origin/main`);
  // Work here: a commit origin hasn't, a staged change, an untracked file, a deleted one, an ignored dir.
  writeFileSync(join(cwd, "b.txt"), "b\n");
  sh(cwd, "git add b.txt && git commit -qm two");
  writeFileSync(join(cwd, "a.txt"), "a changed\n");
  sh(cwd, "git add a.txt");
  writeFileSync(join(cwd, "new.txt"), "untracked\n");
  rmSync(join(cwd, "gone.txt"));
  mkdirSync(join(cwd, "node_modules"));
  writeFileSync(join(cwd, "node_modules", "big.js"), "ignored\n");
  const gitDir = sh(cwd, "git rev-parse --absolute-git-dir");
  mkdirSync(join(gitDir, "fleetd-hooks"));
  writeFileSync(join(gitDir, "fleetd-hooks", "prepare-commit-msg"), "#!/bin/sh\n");
  const head = sh(cwd, "git rev-parse HEAD");

  const root = join(tmp, "box");
  const base = await syncIn(local, { cwd, session: "s1", env: ENV, root });
  expect(base).toBe(head);
  const there = root + cwd;
  expect(sh(there, "git rev-parse HEAD")).toBe(head);
  expect(sh(there, "git symbolic-ref --short HEAD")).toBe("fleetd/T1-thing");
  expect(readFileSync(join(there, "a.txt"), "utf8")).toBe("a changed\n");
  expect(readFileSync(join(there, "new.txt"), "utf8")).toBe("untracked\n");
  expect(existsSync(join(there, "gone.txt"))).toBe(false);
  expect(existsSync(join(there, "node_modules"))).toBe(false);
  expect(sh(there, "git status --porcelain").split("\n").sort()).toEqual([" D gone.txt", " M a.txt", "?? new.txt"]);
  // The same git dir as here, with fleetd's own files in it; its origin is the checkout's.
  expect(sh(there, "git rev-parse --absolute-git-dir")).toBe(root + gitDir);
  expect(existsSync(join(root + gitDir, "fleetd-hooks", "prepare-commit-msg"))).toBe(true);
  expect(sh(there, "git remote get-url origin")).toBe(origin);
  // No sync ref is left behind here.
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");

  // The agent works in the box.
  writeFileSync(join(there, "c.txt"), "c\n");
  sh(there, "git add -A && git commit -qm three");
  writeFileSync(join(there, "b.txt"), "b changed in the box\n");
  writeFileSync(join(there, "loose.txt"), "loose\n");
  const boxHead = sh(there, "git rev-parse HEAD");

  await syncOut(local, { cwd, session: "s1", base, env: ENV, root });
  expect(sh(cwd, "git rev-parse HEAD")).toBe(boxHead);
  expect(sh(cwd, "git log --format=%s -3").split("\n")).toEqual(["three", "two", "one"]);
  expect(sh(cwd, "git status --porcelain").split("\n").sort()).toEqual([" M b.txt", "?? loose.txt"]);
  expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("b changed in the box\n");
  // What the box committed (its `git add -A` took the untracked file and the deletion) is committed here.
  expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("untracked\n");
  expect(existsSync(join(cwd, "gone.txt"))).toBe(false);
  // What's ignored stays as it was here.
  expect(existsSync(join(cwd, "node_modules", "big.js"))).toBe(true);
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});

test("a box turn whose work is all uncommitted comes back, and so does one that reset to an older commit", async () => {
  const origin = join(tmp, "origin-wip.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const repo = join(tmp, "checkout-wip");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const cwd = join(tmp, "worktrees", "T3-wip");
  sh(repo, `git worktree add -q -b fleetd/T3-wip ${cwd} origin/main`);
  writeFileSync(join(cwd, "b.txt"), "b\n");
  sh(cwd, "git add b.txt && git commit -qm two");
  const one = sh(cwd, "git rev-parse HEAD~1");
  const root = join(tmp, "box6");
  const base = await syncIn(local, { cwd, session: "s6", env: ENV, root });
  const there = root + cwd;
  // The box's turn: edits, a new file, no commit. Its HEAD is still the commit it started from.
  writeFileSync(join(there, "a.txt"), "a edited in the box\n");
  writeFileSync(join(there, "new.txt"), "new in the box\n");
  await syncOut(local, { cwd, session: "s6", base, env: ENV, root });
  expect(sh(cwd, "git rev-parse HEAD")).toBe(base);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a edited in the box\n");
  expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("new in the box\n");
  expect(sh(cwd, "git status --porcelain").split("\n").sort()).toEqual([" M a.txt", "?? new.txt"]);
  // The next turn goes back to an older commit (one origin had), still with work of its own.
  sh(there, "git reset -q --hard HEAD~1");
  writeFileSync(join(there, "c.txt"), "c\n");
  await syncOut(local, { cwd, session: "s6", base, env: ENV, root });
  expect(sh(cwd, "git rev-parse HEAD")).toBe(one);
  expect(readFileSync(join(cwd, "c.txt"), "utf8")).toBe("c\n");
  expect(existsSync(join(cwd, "b.txt"))).toBe(false);
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});

test("a bring-back that can't set the machine's worktree keeps the box's work here and says where", async () => {
  const origin = join(tmp, "origin-kept.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const repo = join(tmp, "checkout-kept");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const cwd = join(tmp, "worktrees", "T4-kept");
  sh(repo, `git worktree add -q -b fleetd/T4-kept ${cwd} origin/main`);
  const root = join(tmp, "box7");
  const base = await syncIn(local, { cwd, session: "s7", env: ENV, root });
  writeFileSync(join(root + cwd, "a.txt"), "a from the box\n");
  // Something else holds the machine's index: git can't change the worktree.
  const lock = join(sh(cwd, "git rev-parse --absolute-git-dir"), "index.lock");
  writeFileSync(lock, "");
  const error = await syncOut(local, { cwd, session: "s7", base, env: ENV, root }).then(() => undefined, (e: Error) => e.message);
  expect(error).toContain("it is kept as refs/fleetd/sync/s7/out-wip");
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a\n");
  expect(sh(repo, "git show refs/fleetd/sync/s7/out-wip:a.txt")).toBe("a from the box");
  // Once git can, the next bring-back sets it and leaves nothing behind.
  rmSync(lock);
  await syncOut(local, { cwd, session: "s7", base, env: ENV, root });
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a from the box\n");
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});

test("a chat file comes from the box under the machine's rules: inside the working directory, a plain file", async () => {
  const wd = join(tmp, "wd");
  mkdirSync(join(wd, "out"), { recursive: true });
  writeFileSync(join(wd, "out", "shot.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  writeFileSync(join(tmp, "secret.png"), "x");
  const img = await readChatFile(local, wd, "out/shot.png", 0, false);
  expect(img).toMatchObject({ name: "shot.png", mime: "image/png" });
  await expect(readChatFile(local, wd, "../secret.png", 0, false)).rejects.toThrow("outside your working directory");
  await expect(readChatFile(local, wd, "nope.png", 0, false)).rejects.toThrow("not readable here");
  // The session's scratch dir is the agent's too, by its absolute path; another place still isn't.
  const scratch = join(tmp, "box-scratch");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, "proof.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  expect(await readChatFile(local, wd, join(scratch, "proof.png"), 0, false, scratch)).toMatchObject({ name: "proof.png", mime: "image/png" });
  await expect(readChatFile(local, wd, join(scratch, "proof.png"), 0, false)).rejects.toThrow("outside your working directory");
  await expect(readChatFile(local, wd, join(tmp, "secret.png"), 0, false, scratch)).rejects.toThrow("outside your working directory");
  // A scratch dir the agent swapped for a link to elsewhere in the box is no root.
  const swapped = join(tmp, "box-scratch-link");
  symlinkSync(tmp, swapped);
  await expect(readChatFile(local, wd, join(swapped, "secret.png"), 0, false, swapped)).rejects.toThrow("outside your working directory");
  expect(await readChatFile(local, wd, join(swapped, "box-scratch", "proof.png"), 0, false, scratch)).toMatchObject({ name: "proof.png" });
});

test("named mirrors wrapped stdio MCP launchers alongside --mcp-config only within allowed roots", () => {
  const nodeHome = join(tmp, "node-home");
  const sessionDir = join(nodeHome, "sessions", "s1");
  const mcpRun = join(sessionDir, "mcp-run");
  mkdirSync(mcpRun, { recursive: true });
  const mcpConfig = join(sessionDir, "mcp.json");
  writeFileSync(mcpConfig, "{}\n");
  writeFileSync(join(mcpRun, "0.sh"), "exec /bin/true\n");

  expect(named(["--mcp-config", mcpConfig], {}, [nodeHome], []).sort()).toEqual([mcpConfig, mcpRun].sort());
  expect(named([`--mcp-config=${mcpConfig}`], {}, [nodeHome], []).sort()).toEqual([mcpConfig, mcpRun].sort());
  // Skipped roots and paths outside `under` are never mirrored.
  expect(named(["--mcp-config", mcpConfig], {}, [nodeHome], [sessionDir])).toEqual([]);
  const outside = join(tmp, "outside");
  mkdirSync(join(outside, "mcp-run"), { recursive: true });
  writeFileSync(join(outside, "mcp.json"), "{}\n");
  expect(named(["--mcp-config", join(outside, "mcp.json")], {}, [nodeHome], [])).toEqual([]);
});
