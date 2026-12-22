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

/** What a node fetches as it starts, with every download refused: a process of its own, as a node is, with nothing on
 * its PATH and its home and the user's in a scratch folder. */
async function fetchedAtStart(privateBench: boolean): Promise<string[]> {
  const home = scratch();
  const empty = join(home, "bin");
  mkdirSync(empty);
  const src = join(import.meta.dir, "../src/node");
  const child = Bun.spawn([process.execPath, "-e", `
    import { mock } from "bun:test";
    const bench = await import(${JSON.stringify(join(src, "sessions/bench.ts"))});
    mock.module(${JSON.stringify(join(src, "sessions/bench.ts"))}, () => ({ ...bench, benchConfig: () => (${privateBench}
      ? { profile: bench.PRIVATE_GIT, offlineSocket: "/nonexistent/gate.sock", projects: new Map(), exchange: async () => ({ ok: true }) } : undefined) }));
    const fetched = [];
    globalThis.fetch = async (url) => { fetched.push(String(url)); throw new Error("no downloads in tests"); };
    const { startNode } = await import(${JSON.stringify(join(src, "index.ts"))});
    await startNode(${JSON.stringify(join(home, "node"))}, { hub: "ws://127.0.0.1:1", machineId: "devbox", name: "devbox", enrolled: true });
    await Bun.sleep(200);
    await Bun.write(${JSON.stringify(join(home, "fetched"))}, JSON.stringify(fetched));
    process.exit(0);
  `], { env: { HOME: home, TMPDIR: home, PATH: empty }, stdout: "ignore", stderr: "pipe" });
  const said = await new Response(child.stderr).text();
  expect({ code: await child.exited, said }).toMatchObject({ code: 0 });
  return await Bun.file(join(home, "fetched")).json();
}

test.skipIf(process.platform !== "linux" || process.arch !== "x64")("a private benchmark's node fetches nothing as it starts; another prepares the desktops' ffmpeg", async () => {
  const [bench, ordinary] = await Promise.all([fetchedAtStart(true), fetchedAtStart(false)]);
  expect(bench).toEqual([]);
  expect(ordinary).toContainEqual(expect.stringContaining("ffmpeg"));
});
