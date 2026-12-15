import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const script = join(import.meta.dir, "../../scripts/worktree-volume.sh");
const run = (commands: string) => spawnSync("bash", ["-c", `source "$1"
  fallocate() { echo fallocate "$@"; }
  losetup() { echo losetup "$@"; }
  btrfs() { echo btrfs "$@"; }
  df() { :; }
  ${commands}`, "bash", script], { encoding: "utf8" });

test("an interrupted growth only finishes the missing steps; failed preallocation cannot expose sparse capacity", () => {
  const planned = run(`
    grow /dev/loop7 64 64 64 128
    grow /dev/loop7 192 64 64 128
    grow /dev/loop7 192 192 64 128
    grow /dev/loop7 192 192 192 0
  `);
  expect(planned.status).toBe(0);
  const loop = "losetup -c /dev/loop7";
  const resize = "btrfs filesystem resize max .";
  expect(planned.stdout.trim().split("\n")).toEqual([
    "fallocate -o 64 -l 128 /var/lib/fleetd/worktrees.btrfs", loop, resize, loop, resize, resize,
  ]);
  const failed = run(`fallocate() { return 1; }; grow /dev/loop7 64 64 64 128`);
  expect(failed.status).toBe(1);
  expect(failed.stdout).toBe("");
});
