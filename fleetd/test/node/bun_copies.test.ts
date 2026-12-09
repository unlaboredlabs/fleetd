// Agents' `bun` (node/bun_copies.ts): an install copies packages out of bun's install cache, so an agent editing a file
// under its worktree's node_modules in place changes neither the cache's copy nor another worktree's. Each case installs
// a local tarball against a cache of its own, offline.
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addToPath, binDir } from "../../src/node/bun_copies.ts";
import { boxPath } from "../../src/node/place/hosted.ts";

const ORIGINAL = "module.exports = 1;\n";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A scratch machine: a node home, bun's cache, a package's tarball, and two worktrees depending on it. */
function machine() {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-bun-copies-"));
  dirs.push(root);
  const pkg = join(root, "pkg", "package");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0", main: "index.js" }));
  writeFileSync(join(pkg, "index.js"), ORIGINAL);
  expect(Bun.spawnSync(["tar", "-czf", join(root, "tiny-1.0.0.tgz"), "-C", join(root, "pkg"), "package"]).exitCode).toBe(0);
  for (const w of ["a", "b"]) {
    mkdirSync(join(root, w));
    writeFileSync(join(root, w, "package.json"), JSON.stringify({ name: w, dependencies: { tiny: `file:${join(root, "tiny-1.0.0.tgz")}` } }));
  }
  return { root, home: join(root, "home"), cache: join(root, "cache") };
}

/** `bun <args>` in `cwd` as a shell on `path` runs it. */
function bun(cwd: string, path: string, cache: string, args: string[]) {
  const r = Bun.spawnSync(["sh", "-c", 'exec bun "$@"', "sh", ...args], {
    cwd,
    env: { PATH: path, HOME: dirname(cache), BUN_INSTALL_CACHE_DIR: cache, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

/** The package's index.js in bun's cache. */
function cached(cache: string): string {
  const entry = readdirSync(cache).find((n) => statSync(join(cache, n, "index.js"), { throwIfNoEntry: false }));
  expect(entry).toBeDefined();
  return join(cache, entry!, "index.js");
}

// Where the tests' own bun is, and what a shell needs besides (head, sed).
const BASE = `${dirname(process.execPath)}:/usr/bin:/bin`;

test("bun alone hard-links node_modules to its cache: an edit in one worktree changes the cache's copy", () => {
  const { root, cache } = machine();
  expect(bun(join(root, "a"), BASE, cache, ["install"]).code).toBe(0);
  const installed = join(root, "a", "node_modules", "tiny", "index.js");
  expect(statSync(installed).ino).toBe(statSync(cached(cache)).ino);
  appendFileSync(installed, "// edited\n");
  expect(readFileSync(cached(cache), "utf8")).not.toBe(ORIGINAL);
});

test("through an agent's PATH, an edit under node_modules leaves the cache and other worktrees as they were", () => {
  const { root, home, cache } = machine();
  const env: Record<string, string> = { PATH: BASE };
  addToPath(home, env);
  expect(env.PATH).toBe(`${binDir(home)}:${BASE}`);
  for (const [w, args] of [["a", ["install"]], ["b", ["i"]]] as const) {
    const r = bun(join(root, w), env.PATH!, cache, [...args]);
    expect(r.out).toContain("installed");
    expect(r.code).toBe(0);
  }
  const a = join(root, "a", "node_modules", "tiny", "index.js");
  const b = join(root, "b", "node_modules", "tiny", "index.js");
  expect(statSync(a).nlink).toBe(1);
  appendFileSync(a, "// edited\n");
  expect(readFileSync(cached(cache), "utf8")).toBe(ORIGINAL);
  expect(readFileSync(b, "utf8")).toBe(ORIGINAL);
});

test("bun add copies too", () => {
  const { root, home, cache } = machine();
  const env: Record<string, string> = { PATH: BASE };
  addToPath(home, env);
  writeFileSync(join(root, "a", "package.json"), JSON.stringify({ name: "a" }));
  expect(bun(join(root, "a"), env.PATH!, cache, ["add", join(root, "tiny-1.0.0.tgz")]).code).toBe(0);
  expect(statSync(join(root, "a", "node_modules", "tiny", "index.js")).nlink).toBe(1);
});

test("bun ci (install from the lockfile) copies too", () => {
  const { root, home, cache } = machine();
  const env: Record<string, string> = { PATH: BASE };
  addToPath(home, env);
  const a = join(root, "a");
  expect(bun(a, env.PATH!, cache, ["install"]).code).toBe(0);
  rmSync(join(a, "node_modules"), { recursive: true });
  expect(bun(a, env.PATH!, cache, ["ci"]).code).toBe(0);
  expect(statSync(join(a, "node_modules", "tiny", "index.js")).nlink).toBe(1);
});

test("other commands run as they are, and two fleets' wrappers on one PATH don't run each other", () => {
  const { root, cache } = machine();
  const env: Record<string, string> = { PATH: BASE };
  addToPath(join(root, "fleet-1"), env);
  addToPath(join(root, "fleet-2"), env);
  const r = bun(root, env.PATH!, cache, ["--version"]);
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe(Bun.version);
});

// A machine with a bun of its own in /usr/bin finds that one, as it should.
test.skipIf(!!Bun.which("bun", { PATH: "/usr/bin:/bin" }))("with no bun beside it, the wrapper says so", () => {
  const { root, home, cache } = machine();
  const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
  addToPath(home, env);
  const r = bun(root, env.PATH!, cache, ["install"]);
  expect(r.code).toBe(127);
  expect(r.out).toContain("no bun on PATH");
});

test("a box's PATH leaves the wrapper out", () => {
  const home = "/home/u/.fleetd/node";
  expect(boxPath(`${binDir(home)}:${home}/build-slots/bin:/usr/bin`, home).split(":")).not.toContain(binDir(home));
});
