// How close a replay came to what merged, by the merged change's own tests: the tests in its test files that fail at
// the starting commit (with those files as they merged) and pass at the merged commit are the change's behavior. A
// replay's head, with the same files laid over it, passes some of them. The plan (which tests those are) is worked out
// once per case and kept in the bench home; files no runner here takes (Swift, Rust, the lab) are left to the judge.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BENCH_HOME, type Case } from "./cases.ts";
import { sh } from "./procs.ts";
import { git, mirrorDir } from "./repos.ts";

export interface TestOutcome {
  readonly total: number;
  readonly passed: number;
}

interface Group {
  /** Where the runner runs, from the repo root. */
  readonly cwd: string;
  readonly runner: "bun" | "vitest";
  /** Test files, from `cwd`. */
  readonly files: ReadonlyArray<string>;
}

interface Plan {
  readonly groups: ReadonlyArray<Group>;
  /** `<file>::<test>` of each test that fails before the change and passes with it. */
  readonly failToPass: ReadonlyArray<string>;
}

/** The runner for a test file of `repo`, or undefined when the bench has none for it. */
export const groupOf = (repo: Case["repo"], file: string): Omit<Group, "files"> & { readonly file: string } | undefined => {
  if (!/\.test\.[cm]?tsx?$/u.test(file)) return undefined;
  if (repo === "fleetd-cloud") return file.startsWith("test/") ? { cwd: ".", runner: "bun", file } : undefined;
  if (file.startsWith("fleetd/")) return { cwd: "fleetd", runner: "bun", file: file.slice("fleetd/".length) };
  if (file.startsWith("app/desktop/")) return { cwd: "app/desktop", runner: "vitest", file: file.slice("app/desktop/".length) };
  return undefined;
};

const groupsOf = (c: Case, files: ReadonlyArray<string>): Array<Group> => {
  const by = new Map<string, { cwd: string; runner: Group["runner"]; files: Array<string> }>();
  for (const f of files) {
    const g = groupOf(c.repo, f);
    if (g === undefined) continue;
    const key = `${g.cwd} ${g.runner}`;
    if (!by.has(key)) by.set(key, { cwd: g.cwd, runner: g.runner, files: [] });
    by.get(key)!.files.push(g.file);
  }
  return [...by.values()];
};

/** Test ids that passed, from a JUnit report (bun's and vitest's). */
export const passedIn = (xml: string, file: string): Set<string> => {
  const out = new Set<string>();
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/gu)) {
    const attrs = m[1]!;
    const body = m[3] ?? "";
    if (/<(?:failure|error|skipped)\b/u.test(body)) continue;
    const name = /\bname="([^"]*)"/u.exec(attrs)?.[1] ?? "";
    const cls = /\bclassname="([^"]*)"/u.exec(attrs)?.[1] ?? "";
    out.add(`${file}::${cls}::${name}`);
  }
  return out;
};

/** Installs the group's dependencies and runs its files under `root`; the tests that passed. */
const runGroup = async (root: string, g: Group, env: Record<string, string>, log: string): Promise<Set<string>> => {
  const cwd = path.join(root, g.cwd);
  const install = g.runner === "bun" ? "bun install --frozen-lockfile" : "pnpm install --frozen-lockfile --prefer-offline";
  if ((await sh(install, { cwd, env, log, timeoutMs: 15 * 60_000 })) !== 0) throw new Error(`${install} failed in ${g.cwd}: see ${log}`);
  const passed = new Set<string>();
  for (const file of g.files) {
    if (!fs.existsSync(path.join(cwd, file))) continue;
    const xml = path.join(path.dirname(log), `junit-${Math.random().toString(36).slice(2)}.xml`);
    const run =
      g.runner === "bun"
        ? `bun test '${file}' --reporter=junit --reporter-outfile='${xml}'`
        : `pnpm exec vitest run '${file}' --reporter=junit --outputFile='${xml}'`;
    await sh(run, { cwd, env, log, timeoutMs: 15 * 60_000 });
    if (fs.existsSync(xml)) for (const id of passedIn(fs.readFileSync(xml, "utf8"), `${g.cwd}/${file}`)) passed.add(id);
  }
  return passed;
};

/** A detached worktree of `gitDir` at `sha` under `dir`, with `overlay`'s files as they are at `from`. */
const checkout = (gitDir: string, sha: string, dir: string, overlay?: { from: string; files: ReadonlyArray<string> }) => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(path.dirname(dir), `--git-dir=${gitDir}`, "worktree", "add", "-q", "--detach", dir, sha);
  if (overlay !== undefined && overlay.files.length > 0) git(dir, "checkout", overlay.from, "--", ...overlay.files);
};

const drop = (gitDir: string, dir: string) => {
  spawnSync("git", [`--git-dir=${gitDir}`, "worktree", "remove", "--force", dir]);
  fs.rmSync(dir, { recursive: true, force: true });
};

/** The case's plan, worked out once (at the merged commit, then at the start with the merged test files over it). */
const planOf = async (c: Case, dir: string, env: Record<string, string>): Promise<Plan> => {
  const file = path.join(BENCH_HOME, "plans", `${c.id.replace(/[^\w.-]+/gu, "_")}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8")) as Plan;
  const mirror = mirrorDir(c.repo);
  const present = c.history.diff.tests.filter((f) => {
    try {
      git(mirror, "cat-file", "-e", `${c.history.merged}:${f}`);
      return true;
    } catch {
      return false;
    }
  });
  const groups = groupsOf(c, present);
  let failToPass: Array<string> = [];
  if (groups.length > 0) {
    fs.mkdirSync(dir, { recursive: true });
    const log = path.join(dir, "plan.log");
    const at = path.join(dir, "merged");
    checkout(mirror, c.history.merged, at);
    const merged = new Set<string>();
    try {
      for (const g of groups) for (const id of await runGroup(at, g, env, log)) merged.add(id);
    } finally {
      drop(mirror, at);
    }
    const before = path.join(dir, "before");
    checkout(mirror, c.base, before, { from: c.history.merged, files: present });
    const base = new Set<string>();
    try {
      for (const g of groups) for (const id of await runGroup(before, g, env, log)) base.add(id);
    } catch {
      // The start can't even install or load them: every test that passed after the change is the change's.
    } finally {
      drop(mirror, before);
    }
    failToPass = [...merged].filter((id) => !base.has(id)).toSorted();
  }
  const plan: Plan = { groups, failToPass };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(plan, null, 1));
  return plan;
};

/**
 * The merged change's fail-to-pass tests run on `head` (a commit of the replay's origin `origin`, whose objects
 * include the mirror's), its test files laid over as they merged: how many pass. Undefined total 0: none to run.
 */
export async function failToPass(c: Case, head: string, origin: string, dir: string, env: Record<string, string>): Promise<TestOutcome> {
  const plan = await planOf(c, path.join(dir, "plan"), env);
  if (plan.failToPass.length === 0) return { total: 0, passed: 0 };
  const at = path.join(dir, "head");
  const files = plan.groups.flatMap((g) => g.files.map((f) => path.join(g.cwd, f)));
  checkout(origin, head, at, { from: c.history.merged, files });
  try {
    const passed = new Set<string>();
    for (const g of plan.groups) {
      try {
        for (const id of await runGroup(at, g, env, path.join(dir, "head.log"))) passed.add(id);
      } catch {
        // It doesn't install: none of its tests pass.
      }
    }
    return { total: plan.failToPass.length, passed: plan.failToPass.filter((id) => passed.has(id)).length };
  } finally {
    drop(origin, at);
  }
}
