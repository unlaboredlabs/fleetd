// A cgroup for a test's own commands, as a machine of ours has one: beside the test's own where the system lets us make
// one, and with sudo on CI, whose machines have no part of the tree for a user.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const TREE = "/sys/fs/cgroup";

/** Undefined where there is none to be had, which CI's Linux isn't. `done` removes it, once nothing runs in it. */
export function testCgroup(): { dir: string; done: () => void } | undefined {
  if (process.platform !== "linux") return undefined;
  const name = `fleetd-test-${process.pid}`;
  const own = readFileSync("/proc/self/cgroup", "utf8").trim().split("::")[1];
  const done = (dir: string) => () => {
    try {
      for (const leaf of readdirSync(dir, { withFileTypes: true })) if (leaf.isDirectory() && leaf.name !== "tests") rmdirSync(join(dir, leaf.name));
      rmdirSync(dir);
    } catch {}
  };
  const beside = join(dirname(join(TREE, own ?? "")), name);
  try {
    mkdirSync(beside);
    writeFileSync(join(beside, "cgroup.subtree_control"), "+memory");
    return { dir: beside, done: done(beside) };
  } catch {
    try {
      rmdirSync(beside);
    } catch {}
  }
  if (!process.env.GITHUB_ACTIONS) return undefined;
  // This process goes along: only between two that are ours may we move one.
  const dir = join(TREE, name);
  const script = 'mkdir -p "$1/tests" && echo +memory > "$1/cgroup.subtree_control" && chown -R "$2" "$1" && echo "$3" > "$1/tests/cgroup.procs"';
  const { status } = spawnSync("sudo", ["-n", "sh", "-c", script, "sh", dir, String(process.getuid!()), String(process.pid)], { stdio: "ignore" });
  // There, tests that quietly don't run would say nothing of a change.
  if (status !== 0) throw new Error("no cgroup to be had for this test");
  return { dir, done: done(dir) };
}
