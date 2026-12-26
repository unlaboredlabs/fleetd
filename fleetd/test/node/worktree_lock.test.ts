// A session's worktree is locked for its life, so a `git worktree prune` run where its folder isn't seen leaves its
// record in the repo's git dir. An agent's VM sees only the shared git dir and its own worktree: on 2026-11-18 one
// agent's `git worktree prune` in its VM dropped every other running agent's record, and their git stopped working.
// Here the folder is moved aside while the prune runs, which is what git sees from such a VM.
import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { ensure, ensureDetached, LOCK_REASON, remove, removeDetached } from "../../src/node/worktree/index.ts";
import { tempHome } from "../helpers.ts";

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const repo = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
};
/** `git worktree prune` from a view where `path` isn't there. */
const pruneUnseen = (root: string, path: string) => {
  renameSync(path, `${path}.away`);
  git(root, "worktree", "prune");
  renameSync(`${path}.away`, path);
};
const works = (path: string) => git(path, "status", "--porcelain").status === 0;

test("a writer's and a reader's worktrees keep their records through a prune that can't see them", async () => {
  const home = tempHome();
  try {
    const root = repo(join(home.dir, "repo"));
    const writer = join(home.dir, "worktrees", "w");
    const reader = join(home.dir, "worktrees", "r");
    await ensure(root, writer, "fleetd/T1-x", "main");
    await ensureDetached(root, reader, "main");
    expect(git(root, "worktree", "list", "--porcelain").stdout.split(`locked ${LOCK_REASON}`).length - 1).toBe(2);
    pruneUnseen(root, writer);
    pruneUnseen(root, reader);
    expect(works(writer)).toBe(true);
    expect(works(reader)).toBe(true);
    // The node still removes them at their session's end.
    expect(await remove(root, writer, "fleetd/T1-x", "main")).toBe(true);
    await removeDetached(root, reader);
    expect(existsSync(writer) || existsSync(reader)).toBe(false);
    expect(git(root, "worktree", "list", "--porcelain").stdout).not.toContain("worktrees/");
  } finally {
    home.done();
  }
});

test("a start looks at the repo's other worktrees off the node's one thread", async () => {
  const home = tempHome();
  const onThread: string[] = [];
  const spies = (["realpathSync", "readFileSync"] as const).map((name) => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    return spyOn(fs as unknown as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation((...args) => {
      if (String(args[0]).includes("/worktrees/")) onThread.push(`${name} ${args[0]}`);
      return real(...args);
    });
  });
  try {
    const root = repo(join(home.dir, "repo"));
    // A folder is known by where it really is.
    fs.symlinkSync(home.dir, join(home.dir, "link"));
    const at = (name: string) => join(home.dir, "link", "worktrees", name);
    for (const name of ["a", "b", "c"]) await ensure(root, at(name), `fleetd/T1-${name}`, "main");
    // Its worktree is there from its last start.
    await ensure(root, at("b"), "fleetd/T1-b", "main");
    await expect(ensure(root, at("b"), "fleetd/T1-a", "main")).rejects.toThrow("is already a worktree on fleetd/T1-b");
    await ensureDetached(root, at("d"), "main");
    await ensureDetached(root, at("d"), "main");
    expect(onThread).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    home.done();
  }
});
