// What scripts/check.sh runs for a change, and what an earlier pass still covers. CI runs every job in full on its own
// runners and is the gate; this is the pre-push check's pick of what a change most likely broke, in the few minutes a
// push waits for.
//
//   bun scripts/check_scope.ts plan <tree> <base> <passes file>   the plan, as bash assignments (check.sh evals it)
//   bun scripts/check_scope.ts tests <path>...                    the fleetd tests the paths (repo-relative) reach
//
// The parts, from the changed files (as CI's jobs scope themselves):
// - fleetd: a change under .github/fleetd-scope.sh's paths. Its generated files, migrations and type check run whole;
//   its tests are the changed ones and, of those that reach a changed file (testsFor), the nearest (nearest).
// - site: the docs build and every site check for a change to the site's own files; for a change to fleetd's paths
//   (`fleetd help`, the generated docs pages) all but the landing page's layout, which reads only site/'s pages.
// - desktop: app/desktop, ci.yml, and the hub files the app's tests read (ci.yml's desktop scope). ESLint and the unit
//   tests read the changed files alone, unless a file outside the app changed: then every unit test runs.
// - mobile: app/mobile, every file outside it that app/mobile imports (transitively: app/desktop/src/shared, fleetd,
//   site/cloudflare), and the repo files its config and tests read (.github/workflows/mobile-release.yml,
//   .github/release/minor).
// - engine: a change under engine/. Its two type checks alone; CI runs its tests.
// - qa: app/desktop's renderer, fixtures and QA screens; app/desktop/qa/touched.ts picks the few nearest screens.
//
// A pass is "<tree> <base> <check>": the check passed on the tree, whose change is what it holds against the base (the
// merge base with origin/main then). It still covers a later tree when that tree is the pass's merged cleanly onto a
// newer main whose new commits touch none of the files the change held; then the check doesn't run. Otherwise only
// what the files it hasn't seen reach runs: the change's own new edits since the pass, and its files that main's new
// commits touched too (since).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const FLEETD = resolve(import.meta.dir, "..");
const REPO = resolve(FLEETD, "..");
export const CHECKS = ["fleetd", "engine", "site", "desktop", "mobile", "qa"] as const;
export type Check = (typeof CHECKS)[number];

/** The site's own files: a change to one builds the docs and runs every site check. */
const SITE = ["docs/site", "site", ".github/site-check.mjs", ".github/site-layout-check.mjs", ".github/docs-links.mjs", ".github/docs-serve.mjs"];
/** ci.yml's desktop scope: the app, the workflow, and the hub's feature list and default prompts the app's tests read. */
const DESKTOP = ["app/desktop", ".github/workflows/ci.yml", "fleetd/src/hub/app_ws/server.ts", "fleetd/src/hub/prompts/defaults"];
/** Files outside app/mobile that mobile's config or unit tests read without a JS/TS import. */
const MOBILE_EXTRA = [".github/workflows/mobile-release.yml", ".github/release/minor"];
/** Folders never walked inside app/mobile when discovering its imports. */
const MOBILE_SKIP = new Set(["node_modules", ".git", "dist", "ios", "android", "build", ".expo"]);
/** Relative JS/TS import, export-from, dynamic import, or require specifier. */
const REL_IMPORT = /(?:from\s+|(?:^|[;\n])\s*import\s+|(?:import|require)\s*\(\s*)["'](\.[^"']+)["']/gm;
/** What the QA screens show. */
const QA = ["app/desktop/src/renderer", "app/desktop/fixtures", "app/desktop/qa"];
/** What every fleetd test reads (the dependencies, Bun's and TypeScript's settings, the preload): a change runs all. */
const EVERY = ["fleetd/package.json", "fleetd/bun.lock", "fleetd/bunfig.toml", "fleetd/tsconfig.json", "fleetd/test/preload.ts"];
const CODE = /\.(?:ts|tsx|js|mjs|cjs)$/;
/** The files that wire a whole part of fleetd together, by that part: the CLI's entry, the node's, the hub's tools. */
const WIRING: Record<string, string> = {
  "fleetd/src/main.ts": "fleetd/src/cli",
  "fleetd/src/cli/index.ts": "fleetd/src/cli",
  "fleetd/src/node/index.ts": "fleetd/src/node",
  "fleetd/src/hub/api/registry.ts": "fleetd/src/hub",
  "fleetd/src/hub/api/hub.ts": "fleetd/src/hub",
};
const PARTS = [...new Set(Object.values(WIRING))];

const under = (paths: readonly string[]) => (p: string) => paths.some((s) => p === s || p.startsWith(`${s}/`));

/** .github/fleetd-scope.sh's `paths=( … )`, comments left out: what CI's fleetd job reads. */
export function scopePaths(repo = REPO): string[] {
  const text = readFileSync(join(repo, ".github/fleetd-scope.sh"), "utf8");
  const body = /\npaths=\(\n([\s\S]*?)\n\)\n/.exec(text)?.[1] ?? "";
  return body
    .split("\n")
    .flatMap((line) => line.replace(/#.*/, "").trim().split(/\s+/))
    .filter(Boolean);
}

/** Folders never walked when indexing a repo's files. */
const SKIP_DIRS = new Set(["node_modules", ".git", "dist"]);

type RepoIndex = { files: Set<string>; dirs: Map<string, string[]> };

/** Every file and folder under `repo` that reaches `scopes`, walked once with readdirSync so path probes are in-memory
 * lookups instead of hundreds of thousands of statSync syscalls. */
function indexRepo(repo: string, scopes: readonly string[]): RepoIndex {
  const files = new Set<string>();
  const dirs = new Map<string, string[]>();
  const prefix = `${repo}/`;
  const relevant = (rel: string) => scopes.some((s) => rel === s || rel.startsWith(`${s}/`) || s.startsWith(`${rel}/`));
  const walk = (dir: string): string[] => {
    const underDir: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, e.name);
      const rel = at.slice(prefix.length);
      if (e.isFile()) {
        files.add(at);
        underDir.push(at);
      } else if (e.isDirectory() && !SKIP_DIRS.has(e.name) && (dir === repo || !e.name.startsWith(".")) && relevant(rel)) {
        underDir.push(...walk(at));
      }
    }
    dirs.set(dir, underDir);
    return underDir;
  };
  walk(repo);
  return { files, dirs };
}

/** The files a source names within `inScope`: its imports, and its strings that are a file's or a folder's path
 * (a folder: its files), from its own folder, fleetd/ or the repo's root. */
function named(file: string, repo: string, index: RepoIndex, inScope: (rel: string) => boolean): string[] {
  const fleetd = join(repo, "fleetd");
  // Comments left out: a doc comment's `.github/workflows` is prose. Only a block comment that starts its line: a
  // "src/**/*.ts" in a string isn't one.
  const text = readFileSync(file, "utf8")
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
  const out = new Set<string>();
  const prefix = `${repo}/`;
  for (const [, spec] of text.matchAll(/["'`]([\w@+./-]*[./][\w@+./-]*)["'`]/g)) {
    if (!spec || /^[./]+$/.test(spec)) continue;
    for (const from of [dirname(file), fleetd, repo]) {
      const at = resolve(from, spec);
      if (!at.startsWith(prefix)) continue;
      const hit = index.files.has(at)
        ? at
        : index.files.has(`${at}.ts`)
          ? `${at}.ts`
          : index.files.has(`${at}.tsx`)
            ? `${at}.tsx`
            : index.files.has(join(at, "index.ts"))
              ? join(at, "index.ts")
              : undefined;
      if (hit) {
        if (inScope(hit.slice(prefix.length))) out.add(hit);
      } else {
        // A folder that holds the source itself isn't one it reads by name: "B1/.." in a test under fleetd/test would
        // otherwise name every fixture there, and a fixture read by a name built at run time must run every test.
        const sub = index.dirs.get(at);
        if (sub && at !== fleetd && !file.startsWith(`${at}/`)) {
          for (const f of sub) if (inScope(f.slice(prefix.length))) out.add(f);
        }
      }
    }
  }
  out.delete(file);
  return [...out];
}

/** The fleetd tests, and each file they reach by the files that name it: walked from the tests down, each file read
 * once, and once a run. Only files inside `.github/fleetd-scope.sh` are walked, so a script that names `app/desktop`
 * doesn't pull in out-of-scope app trees. */
const graphs = new Map<string, { tests: string[]; namedBy: Map<string, Set<string>>; seen: Set<string> }>();
function graph(repo: string) {
  const known = graphs.get(repo);
  if (known) return known;
  const fleetd = join(repo, "fleetd");
  const scopes = scopePaths(repo);
  const index = indexRepo(repo, scopes);
  const inScope = under(scopes);
  const testPrefix = `${fleetd}/test/`;
  const tests = [...index.files].filter((f) => f.startsWith(testPrefix) && f.endsWith(".test.ts"));
  const namedBy = new Map<string, Set<string>>();
  const seen = new Set<string>();
  for (const queue = [...tests]; queue.length > 0; ) {
    const at = queue.pop()!;
    if (seen.has(at)) continue;
    seen.add(at);
    if (!CODE.test(at)) continue;
    for (const to of named(at, repo, index, inScope)) {
      if (!namedBy.has(to)) namedBy.set(to, new Set());
      namedBy.get(to)!.add(at);
      if (!seen.has(to)) queue.push(to);
    }
  }
  const out = { tests, namedBy, seen };
  graphs.set(repo, out);
  return out;
}

/**
 * Each fleetd test the changed paths (repo-relative) reach, with how many files lie between them (0: a changed test).
 * `all`: every test may read the change; one it can't be followed to has no entry.
 *
 * A test reaches a changed file through what it names (its imports, a "../src/x.ts" or join(ROOT, ".github/workflows"))
 * and on through what those name in turn, but not through the wiring of another part (WIRING): a node change reaches the
 * node's tests, not the CLI's golden outputs, which reach every module through main.ts. Code outside those parts
 * (src/shared, the contracts, the migrations, the tests' kits) is shared: the walk goes through all wiring, so it
 * reaches everything that reads it. Every test may read what all of them do (EVERY), and a file no test reaches that way
 * (a deleted one, or one read by a name built at run time: a fixture, a glob), as which tests read it can't be told. A
 * path outside fleetd's scope reaches none, as in CI.
 */
function reached(changed: readonly string[], repo: string): { all: boolean; hops: Map<string, number> } {
  const fleetd = join(repo, "fleetd");
  const { tests, namedBy, seen } = graph(repo);
  const isTest = new Set(tests);
  const hops = new Map<string, number>();
  let all = false;
  for (const path of changed.filter(under(scopePaths(repo)))) {
    const file = join(repo, path);
    if (EVERY.includes(path) || !seen.has(file)) {
      all = true;
      continue;
    }
    const part = PARTS.find((p) => path.startsWith(`${p}/`));
    const far = new Map([[file, 0]]);
    // A Map's keys are walked in the order they were added, those added on the way too: the nearest first.
    for (const at of far.keys()) {
      if (isTest.has(at)) {
        const test = relative(fleetd, at);
        hops.set(test, Math.min(far.get(at)!, hops.get(test) ?? Infinity));
      }
      const wires = WIRING[relative(repo, at)];
      if (at !== file && part !== undefined && wires !== undefined && wires !== part) continue;
      for (const by of namedBy.get(at) ?? []) if (!far.has(by)) far.set(by, far.get(at)! + 1);
    }
  }
  return { all, hops };
}

/** The fleetd tests the changed paths reach: "all", or test files relative to fleetd/ (maybe none). */
export function testsFor(changed: readonly string[], repo = REPO): "all" | string[] {
  const { all, hops } = reached(changed, repo);
  return all ? "all" : [...hops.keys()].sort();
}

/** How much of the tests' own time (fleetd/test/timings.json, from a 4 CPU, 8 GB fleetd computer) a push waits for: a
 * minute with four files at once. Of the 478 tests that the last 250 changes to fleetd/src edited, it picks 90%. */
const TESTS_MS = 240_000;

/** The words of a path that say what it is about: "src/hub/skills/index.ts" is about "skill". */
const COMMON = new Set(["fleetd", "src", "test", "hub", "node", "cli", "shared", "index"]);
const about = (path: string) =>
  path
    .replace(/(?:\.test)?\.\w+$/, "")
    .split(/[^a-zA-Z0-9]+/)
    .map((w) => w.toLowerCase().replace(/s$/, ""))
    .filter((w) => w.length > 2 && !COMMON.has(w));

/**
 * The tests a push waits for, relative to fleetd/, and how many more the change reaches, which CI runs: nearly every hub
 * file reaches nearly every test through a few files in between. Every changed test runs, then the nearest ones to the
 * change, those named like it first, while they fit in <ms> of the tests' own time.
 */
export function nearest(changed: readonly string[], repo = REPO, ms = TESTS_MS): { run: string[]; left: number } {
  const { all, hops } = reached(changed, repo);
  const reach = all ? graph(repo).tests.map((t) => relative(join(repo, "fleetd"), t)) : [...hops.keys()];
  const timings = join(repo, "fleetd/test/timings.json");
  const known: Record<string, number> = existsSync(timings) ? JSON.parse(readFileSync(timings, "utf8")).files : {};
  const sorted = Object.values(known).sort((a, b) => a - b);
  const usual = sorted[sorted.length >> 1] ?? 0;
  const words = new Set(changed.flatMap(about));
  const order = reach
    .map((test) => ({ test, hops: hops.get(test) ?? Infinity, alike: about(test).filter((w) => words.has(w)).length, ms: known[test] ?? usual }))
    .sort((a, b) => (a.hops === b.hops ? b.alike - a.alike || a.ms - b.ms || (a.test < b.test ? -1 : 1) : a.hops - b.hops));
  const run: string[] = [];
  let left = ms;
  for (const t of order) {
    if (t.hops > 0 && t.ms > left) continue;
    run.push(t.test);
    left -= t.ms;
  }
  return { run: run.sort(), left: reach.length - run.length };
}

/** Every repo-relative file outside app/mobile that app/mobile's type check or unit tests read (walked transitively
 * from app/mobile's JS/TS sources, including unresolved relative targets so deleting a shared file still triggers the
 * check). */
export function mobileReads(repo = REPO): Set<string> {
  const mobileDir = join(repo, "app/mobile");
  if (!existsSync(mobileDir)) return new Set();
  const prefix = `${repo}/`;
  const mobilePrefix = `${mobileDir}/`;
  const queue: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, e.name);
      if (e.isDirectory()) {
        if (!MOBILE_SKIP.has(e.name) && !e.name.startsWith(".")) walk(at);
      } else if (e.isFile() && CODE.test(e.name)) {
        queue.push(at);
      }
    }
  };
  walk(mobileDir);

  const statCache = new Map<string, boolean>();
  const isFile = (p: string): boolean => {
    let v = statCache.get(p);
    if (v === undefined) {
      try {
        v = statSync(p).isFile();
      } catch {
        v = false;
      }
      statCache.set(p, v);
    }
    return v;
  };
  const candidatesFor = (at: string): string[] => {
    const list = [at];
    // ESM TypeScript sources may write "./foo.js" for "./foo.ts".
    const jsExt = /\.(?:[cm]?js)$/.exec(at);
    if (jsExt) {
      const stem = at.slice(0, -jsExt[0].length);
      list.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`);
    }
    list.push(
      `${at}.ts`,
      `${at}.tsx`,
      `${at}.d.ts`,
      `${at}.js`,
      `${at}.mjs`,
      `${at}.cjs`,
      join(at, "index.ts"),
      join(at, "index.tsx"),
      join(at, "index.js"),
    );
    return list;
  };

  const reads = new Set<string>(MOBILE_EXTRA);
  const seen = new Set<string>();
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/(^|\s)\/\/.*$/gm, "$1");
    const dir = dirname(file);
    for (const [, spec] of text.matchAll(REL_IMPORT)) {
      if (!spec) continue;
      const at = resolve(dir, spec);
      if (!at.startsWith(prefix)) continue;
      const candidates = candidatesFor(at);
      const hit = candidates.find(isFile);
      if (hit) {
        if (!hit.startsWith(mobilePrefix)) reads.add(hit.slice(prefix.length));
        if (CODE.test(hit) && !seen.has(hit)) queue.push(hit);
      } else {
        // Keep unresolved targets outside app/mobile so deleting or renaming a shared file still runs mobile.
        for (const c of candidates) {
          if (c.startsWith(prefix) && !c.startsWith(mobilePrefix)) reads.add(c.slice(prefix.length));
        }
      }
    }
  }
  return reads;
}

/** What each part runs for these changed files; a part they don't reach is left out. */
export type Parts = {
  /** Generated files, migrations, the type check, and these tests; `left`, how many more the change reaches. */
  fleetd?: { run: string[]; left: number };
  /** The engine's type checks. */
  engine?: true;
  /** "full": the docs build and every site check; "help": all but the layout check, for `fleetd help`'s commands. */
  site?: "full" | "help";
  /** The changed files under app/desktop, relative to it: its lint reads them, and its unit tests are those they reach,
   * or every one (`all`) for a file outside it, as which tests read that can't be told by imports. */
  desktop?: { files: string[]; all: boolean };
  /** Phone app type check and unit tests. */
  mobile?: true;
  /** The changed files under app/desktop, relative to it, for qa/touched.ts. */
  qa?: string[];
};
export function partsFor(changed: readonly string[], repo = REPO, getMobile?: () => Set<string>): Parts {
  const parts: Parts = {};
  if (changed.length === 0) return parts;
  const fleetd = changed.filter(under(scopePaths(repo)));
  if (fleetd.length > 0) parts.fleetd = nearest(fleetd, repo);
  if (changed.some(under(["engine"]))) parts.engine = true;
  if (changed.some(under(SITE))) parts.site = "full";
  else if (fleetd.length > 0) parts.site = "help";
  const app = changed.filter(under(["app/desktop"])).map((p) => p.slice("app/desktop/".length));
  if (changed.some(under(DESKTOP))) parts.desktop = { files: app, all: changed.some(under(DESKTOP.slice(1))) };
  if (changed.some(under(["app/mobile"]))) {
    parts.mobile = true;
  } else {
    const reads = getMobile ? getMobile() : mobileReads(repo);
    if (changed.some((p) => reads.has(p))) parts.mobile = true;
  }
  if (changed.some(under(QA))) parts.qa = app;
  return parts;
}

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}
function tried(repo: string, ...args: string[]): string | undefined {
  try {
    return git(repo, ...args);
  } catch {
    return undefined;
  }
}
const files = (out: string | undefined) => (out ? out.split("\n").filter(Boolean) : []);

/** The files <tree> changes against <base> (a commit). */
export function changedFiles(repo: string, base: string, tree: string): string[] {
  return files(git(repo, "diff", "--name-only", "--no-renames", base, tree));
}

export type Pass = { tree: string; base: string; check: string };

/** The passes in check.sh's record (fleetd-checked), newest first: its "<tree> <base> <check>" lines. */
export function readPasses(file: string): Pass[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length === 3)
    .map(([tree, base, check]) => ({ tree: tree!, base: base!, check: check! }))
    .reverse();
}

/**
 * What <tree> (on <base>) holds that a pass on pass.tree (on pass.base) hasn't seen, or undefined when the pass can't
 * count for it at all: pass.base isn't <base> or an ancestor of it, or the pass's tree doesn't merge cleanly onto
 * <base>. The files: those where <tree> differs from that clean merge (the change's own edits since), and the change's
 * files that main's commits since pass.base touched too. None: <tree> is the pass's, merged cleanly onto a newer main
 * that touched none of its files, and every check that passed on it still counts.
 */
export function since(repo: string, pass: Pass, tree: string, base: string): string[] | undefined {
  if (pass.base !== base && tried(repo, "merge-base", "--is-ancestor", pass.base, base) === undefined) return undefined;
  // A throwaway commit for merge-tree, so a name of its own: a machine with no git identity (CI's runners) has none.
  const commit = tried(repo, "-c", "user.name=check.sh", "-c", "user.email=check.sh@localhost", "commit-tree", pass.tree, "-p", pass.base, "-m", "check.sh pass");
  if (commit === undefined) return undefined;
  // Exits 1 on a conflict, so `tried` gives undefined.
  const merged = tried(repo, "merge-tree", "--write-tree", `--merge-base=${pass.base}`, base, commit)?.split("\n")[0];
  if (!merged) return undefined;
  const main = new Set(changedFiles(repo, pass.base, base));
  const touched = changedFiles(repo, pass.base, pass.tree).filter((f) => main.has(f));
  return [...new Set([...changedFiles(repo, merged, tree), ...touched])].sort();
}

export type Plan = {
  /** The parts the whole change reaches: what the tree must have passed to be pushed. */
  needed: Check[];
  /** What to run now, for the parts no pass covers. */
  run: Parts;
  /** Each needed part an earlier pass covers whole, with that pass. */
  covered: Partial<Record<Check, Pass>>;
  /** Each part that runs only for what a pass hasn't seen: the pass, and those files. */
  narrowed: Partial<Record<Check, { pass: Pass; files: string[] }>>;
};

/** How many of a check's newest passes are tried. */
const TRIED = 5;

export function plan(repo: string, tree: string, base: string, passes: readonly Pass[]): Plan {
  let mobileCache: Set<string> | undefined;
  const getMobile = () => (mobileCache ??= mobileReads(repo));
  const all = partsFor(changedFiles(repo, base, tree), repo, getMobile);
  const needed = CHECKS.filter((c) => all[c] !== undefined);
  const out: Plan = { needed, run: {}, covered: {}, narrowed: {} };
  const unseen = new Map<string, string[] | undefined>();
  for (const check of needed) {
    let parts = all;
    for (const pass of passes.filter((p) => p.check === check).slice(0, TRIED)) {
      const at = `${pass.tree} ${pass.base}`;
      if (!unseen.has(at)) unseen.set(at, since(repo, pass, tree, base));
      const files = unseen.get(at);
      if (files === undefined) continue;
      parts = partsFor(files, repo, getMobile);
      if (parts[check] === undefined) out.covered[check] = pass;
      else out.narrowed[check] = { pass, files };
      break;
    }
    if (parts[check] !== undefined) (out.run as Record<Check, unknown>)[check] = parts[check];
  }
  return out;
}

/** The plan as bash assignments for check.sh: needed=(…), covered=(…), run_<check>=…, fleetd_tests=(…), qa_files=(…), notes=(…). */
export function shell(p: Plan): string {
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const list = (xs: readonly string[]) => `(${xs.map(q).join(" ")})`;
  const short = (pass: Pass) => pass.tree.slice(0, 12);
  const notes: string[] = [];
  for (const [check, pass] of Object.entries(p.covered)) {
    notes.push(`${check}: passed on ${short(pass!)}, which this tree is merged onto a newer main that touched none of the change's files, so it doesn't run again (scripts/check.sh ${check} runs it)`);
  }
  for (const [check, n] of Object.entries(p.narrowed)) {
    const some = n!.files.slice(0, 5).join(", ") + (n!.files.length > 5 ? `, and ${n!.files.length - 5} more` : "");
    notes.push(`${check}: passed on ${short(n!.pass)}; runs only for what it hasn't seen: ${some}`);
  }
  const lines = [`needed=${list(p.needed)}`, `covered=${list(Object.keys(p.covered))}`, `notes=${list(notes)}`];
  const { fleetd, engine, site, desktop, mobile, qa } = p.run;
  if (fleetd !== undefined) lines.push("run_fleetd=1", `fleetd_tests=${list(fleetd.run.map((t) => `./${t}`))}`, `fleetd_left=${fleetd.left}`);
  if (engine) lines.push("run_engine=1");
  if (site !== undefined) lines.push(`run_site=${site}`);
  if (desktop) lines.push("run_desktop=1", `desktop_files=${list(desktop.files)}`, `desktop_tests=${desktop.all ? "all" : ""}`);
  if (mobile) lines.push("run_mobile=1");
  if (qa !== undefined) lines.push("run_qa=1", `qa_files=${list(qa)}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "plan" && args.length === 3) {
    const [tree, base, record] = args as [string, string, string];
    const repo = git(process.cwd(), "rev-parse", "--show-toplevel");
    console.log(shell(plan(repo, tree, base, readPasses(record))));
  } else if (command === "tests") {
    const picked = testsFor(args);
    console.log(picked === "all" ? "all" : picked.join("\n"));
  } else {
    console.error("usage: bun scripts/check_scope.ts plan <tree> <base> <passes file> | tests <path>...");
    process.exit(2);
  }
}
