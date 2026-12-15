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

test("the timer sizes a small volume from host space, grows ahead of the pause, and leaves 128 GiB on the host", () => {
  const plan = run(`
    plan() { echo $(( $(growth $(($1*gib)) $(($2*gib)) $(($3*gib))) / gib )); }
    plan 64 58 440
    plan 64 1 440
    plan 192 130 315
    plan 192 39 315
    plan 384 60 140
    plan 512 80 128
    plan 512 1 23
    plan 1024 160 5000
  `);
  expect(plan.status).toBe(0);
  expect(plan.stdout.trim().split("\n").map(Number)).toEqual([124, 128, 0, 94, 6, 0, 0, 0]);
});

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
