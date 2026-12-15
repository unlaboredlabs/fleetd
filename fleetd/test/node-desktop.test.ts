// node/desktop: Linux desktop sessions, against stand-ins only. The X server is test/fake_x.ts (in this process, or
// as the fake Xvfb a display starts), the container runtime a shell script; no real X server, window manager, xdotool
// or docker ever runs, and every socket and lock file is under $TMPDIR.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Runtime } from "../src/node/desktop/container.ts";
import { worktreeMount } from "../src/node/desktop/index.ts";
import { noSharedPlaywright, tempHome } from "./helpers.ts";

noSharedPlaywright();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const scratch = () => {
  const home = tempHome();
  cleanups.push(home.done);
  return home.dir;
};

test("a container sees only the session's own worktree, read-only", () => {
  const home = scratch();
  const runtime = Runtime.find("/usr/bin/podman", home)!;
  expect(runtime.podman).toBe(true);
  const args = runtime.runArgs("fleetd-desktop-x", "img", "/d/x11", "/d/xauth", "/w/repo");
  expect(args.slice(0, 6)).toEqual(["run", "-d", "--rm", "--init", "--name", "fleetd-desktop-x"]);
  expect(args).toContain("/w/repo:/w/repo:ro");
  expect(args).toContain("/d/xauth:/fleetd/xauth:ro");
  expect(args).toContain("--userns=keep-id");
  expect(args.at(-1)).toBe("img");
  expect(args).toContain(`fleetd.desktop=${runtime.label}`);
  const worktree = join(home, "repo");
  mkdirSync(worktree);
  expect(worktreeMount("container", false, worktree)).toBe(worktree);
  expect(worktreeMount("xvfb", false, worktree)).toBeUndefined();
  expect(worktreeMount("container", true, worktree)).toBeUndefined();
  expect(worktreeMount("container", false, "/")).toBeUndefined();
  expect(worktreeMount("container", false, join(home, "gone"))).toBeUndefined();
});
