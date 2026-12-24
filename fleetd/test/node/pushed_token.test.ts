// A writer's branch as pushed, read on a machine with no GitHub login of its own (a task moved there, or its worktree
// lost): the fetch goes with the order's token, as the task's other fetches do; a placeholder goes as none, leaving
// the machine's own login. A stand-in git on PATH notes the token each fetch ran with, then runs the real git.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureFromRemoteOrBase, freshBase, pushedElsewhere, source } from "../../src/node/worktree/index.ts";
import { UNRENEWED_TOKEN } from "../../src/shared/github_placeholders.ts";
import { tempHome } from "../helpers.ts";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });

const TOKEN = "ghs_order0123456789";
let home: ReturnType<typeof tempHome>;
let path: string | undefined;
beforeEach(() => {
  home = tempHome();
  path = process.env.PATH;
});
afterEach(() => {
  process.env.PATH = path;
  home.done();
});

/** An origin holding `fleetd/T1-x` as pushed, a checkout without it, and the stand-in git's notes: one line per fetch,
 * the token it had or `-`. */
function rig() {
  const dir = home.dir;
  const origin = join(dir, "origin");
  const root = join(dir, "root");
  const bin = join(dir, "bin");
  for (const d of [origin, root, bin]) mkdirSync(d);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "commit", "-q", "--allow-empty", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD").stdout.trim();
  git(origin, "checkout", "-q", "-b", "fleetd/T1-x");
  git(origin, "commit", "-q", "--allow-empty", "-m", "pushed work");
  const pushedSha = git(origin, "rev-parse", "HEAD").stdout.trim();
  git(origin, "checkout", "-q", "main");
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", origin);
  git(root, "fetch", "-q", "origin", "main");
  // The real git: past any stand-in of fleetd's own on this PATH (an agent's order-token wrapper).
  const real = spawnSync("sh", ["-c", "which -a git"], { encoding: "utf8" }).stdout.split("\n").find((p) => p && !p.includes("order-token"))!;
  const log = join(dir, "fetches");
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" fetch "*) echo "\${FLEETD_GIT_TOKEN:--}" >> ${log};; esac\nexec ${real} "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  const fetches = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { root, base, pushedSha, fetches, dir };
}

test("a task moved to this machine starts from its pushed branch, fetched with the order's token", async () => {
  const { root, base, pushedSha, fetches, dir } = rig();
  const wt = join(dir, "wt");
  await ensureFromRemoteOrBase(root, wt, "fleetd/T1-x", base, TOKEN);
  expect(git(wt, "rev-parse", "HEAD").stdout.trim()).toBe(pushedSha);
  expect(fetches()).toEqual([TOKEN]);
});

test("a new task's branch is asked for beside its base's fetch, not after it", async () => {
  const { root, dir } = rig();
  // Each fetch waits for the other to have begun, and fails without it.
  const bin = join(dir, "bin", "git");
  const both = `touch ${dir}/began-$$; for i in $(seq 100); do [ $(ls ${dir} | grep -c began-) -ge 2 ] && break; sleep 0.05; done; [ $(ls ${dir} | grep -c began-) -ge 2 ] || exit 1`;
  writeFileSync(bin, readFileSync(bin, "utf8").replace("esac\n", () => `esac\ncase " $* " in *" fetch "*) ${both};; esac\n`));
  const pushed = pushedElsewhere(root, "fleetd/T2-new", TOKEN);
  const base = await freshBase(root, "main", undefined, TOKEN);
  expect(base.error).toBeUndefined();
  const wt = join(dir, "new");
  await ensureFromRemoteOrBase(root, wt, "fleetd/T2-new", base.sha, TOKEN, pushed);
  expect(git(wt, "rev-parse", "HEAD").stdout.trim()).toBe(base.sha);
});

test("a placeholder for want of a token goes as none: the machine's own login answers", async () => {
  const { root, fetches } = rig();
  expect(await source(root, "fleetd/T1-x", "origin/main", UNRENEWED_TOKEN)).toEqual({ kind: "remote", remote: "origin" });
  expect(await source(root, "fleetd/T1-x", "origin/main")).toEqual({ kind: "remote", remote: "origin" });
  expect(fetches()).toEqual(["-", "-"]);
});
