// Where a writer's branch starts when its fetch fails: a lock race with another git in the same checkout (a fetch beside
// the node's) is run again and never blamed on access or the network; only git's own words name the network or a login.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshBase, LOCK_RETRY_MS } from "../../src/node/worktree/index.ts";
import { tempHome } from "../helpers.ts";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });

/** An origin, a checkout of it, and a commit on origin the checkout hasn't fetched yet. The checkout is a repository
 * with origin as its remote, not a clone: a clone's own fetch is the slowest step and nothing here reads what it
 * brings. */
function rig(dir: string) {
  const origin = join(dir, "origin");
  const root = join(dir, "root");
  mkdirSync(origin);
  mkdirSync(root);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "commit", "-q", "--allow-empty", "-m", "one");
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", origin);
  const head = git(origin, "rev-parse", "HEAD").stdout.trim();
  // What git leaves while another fetch in the checkout updates origin/main.
  const lock = join(root, ".git", "refs", "remotes", "origin", "main.lock");
  mkdirSync(join(lock, ".."), { recursive: true });
  writeFileSync(lock, "");
  return { root, head, lock };
}

test("a fetch that loses a lock race runs again and starts from the fresh base", async () => {
  const home = tempHome();
  try {
    const { root, head, lock } = rig(home.dir);
    const slept: number[] = [];
    const base = await freshBase(root, "main", async (ms) => {
      slept.push(ms);
      // The other git finishes during the wait.
      if (slept.length === 2) rmSync(lock);
    });
    expect(slept).toEqual(LOCK_RETRY_MS);
    expect(base).toMatchObject({ baseRef: "origin/main", sha: head });
    expect(base.error).toBeUndefined();
  } finally {
    home.done();
  }
});
