// Agents' `bun` (node/bun_copies.ts): an install copies packages out of bun's install cache, so an agent editing a file
// under its worktree's node_modules in place changes neither the cache's copy nor another worktree's. Each case installs
// a local tarball against a cache of its own, offline.
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addToPath, binDir } from "../../src/node/bun_copies.ts";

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

test("other commands run as they are, and two fleets' wrappers on one PATH don't run each other", () => {
  const { root, cache } = machine();
  const env: Record<string, string> = { PATH: BASE };
  addToPath(join(root, "fleet-1"), env);
  addToPath(join(root, "fleet-2"), env);
  const r = bun(root, env.PATH!, cache, ["--version"]);
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe(Bun.version);
});
