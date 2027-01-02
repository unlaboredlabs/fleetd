// The whole jobs CI doesn't start again (scripts/reuse/jobs.ts): one that passed on the same files, at the first try, in a run
// of this repository's own branches.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adopt, type Api } from "../scripts/reuse/adopt.ts";
import { outside } from "../scripts/reuse/closure.ts";
import { JOBS, SCREENS } from "../scripts/reuse/jobs.ts";
import { keep } from "../scripts/reuse/keep.ts";
import { leave } from "../scripts/reuse/only.ts";
import { toStart } from "../scripts/reuse/plan.ts";
import { Tree } from "../scripts/reuse/record.ts";
import { Store } from "../scripts/reuse/store.ts";

const FILES = { ".github/workflows/ci.yml": "1", "app/desktop/src/a.ts": "1", "app/desktop/package.json": "1", "fleetd/src/shared/text.ts": "1", "docs/a.md": "1" };
const tree = (changed: Record<string, string> = {}) =>
  new Tree(JSON.stringify(changed), Object.entries({ ...FILES, ...changed }).map(([path, sha]) => `100644 blob ${sha}\t${path}\0`).join(""));
/** What app/desktop's sources name outside it. */
const named = () => ["fleetd/src/shared/text.ts"];
const start = (store: Store, at: Tree, setting = "s", main = true) => Object.keys(toStart(["site", "desktop"], store, setting, at, main, named));

/** What GitHub says of a run of ours. */
const CI = { path: ".github/workflows/ci.yml", conclusion: "success" };

/** GitHub with pull request 7's one run, in which the jobs ended so. */
function run(asked: Record<string, string>, jobs: { name: string; conclusion: string | null }[], fork = false, more: string[] = []): Api {
  const left = Store.empty();
  left.ask(asked);
  return async (path) => {
    if (path === "/actions/runs/70/attempts/1") return Response.json(CI);
    if (path.endsWith("/zip")) return new Response(left.bytes() as Uint8Array<ArrayBuffer>);
    if (path === "/actions/runs/70/attempts/1/jobs?per_page=100") return Response.json({ total_count: jobs.length, jobs: jobs.map((job) => ({ status: "completed", ...job })) });
    const names = path.includes("name=") ? ["passes-7-0"] : ["passes-7-0", ...more];
    return Response.json({ artifacts: names.map((name, i) => ({ id: i + 1, name, expired: false, workflow_run: { id: 70, repository_id: 1, head_repository_id: fork ? 2 : 1 } })) });
  };
}
const asked = toStart(["site", "desktop"], Store.empty(), "s", tree(), false, named);
const after = async (jobs: { name: string; conclusion: string | null }[], fork = false, more: string[] = []) => (await adopt(run(asked, jobs, fork, more), 7))?.store ?? Store.empty();
const GREEN = [
  { name: "site", conclusion: "success" },
  { name: "desktop-parts (lint)", conclusion: "success" },
  { name: "desktop-parts (tests)", conclusion: "success" },
  { name: "desktop", conclusion: "success" },
];

test("main starts no job its pull request passed on the same tree, and none whose files are the same", async () => {
  const store = await after(GREEN);
  expect(start(store, tree())).toEqual([]);
  // `site` reads every file, `desktop` its own.
  expect(start(store, tree({ "docs/a.md": "2" }))).toEqual(["site"]);
});

test("a changed file of a job's, a workflow, Bun or the runner's image starts it again", async () => {
  const store = await after(GREEN);
  for (const path of ["fleetd/scripts/reuse/only.ts", "app/desktop/src/a.ts", "app/desktop/package.json", "app/desktop/src/new.ts", "fleetd/src/shared/text.ts", ".github/workflows/ci.yml", ".github/actions/new.yml"]) {
    expect(start(store, tree({ [path]: "2" }))).toEqual(["site", "desktop"]);
  }
  expect(start(store, tree(), "another image")).toEqual(["site", "desktop"]);
});

test("a job that failed, was cancelled, skipped or still runs is started", async () => {
  for (const conclusion of ["failure", "timed_out", "cancelled", "skipped", null]) {
    expect(start(await after([...GREEN.slice(0, 2), { name: "desktop-parts (tests)", conclusion }]), tree())).toEqual(["desktop"]);
  }
  expect(start(await after(GREEN.slice(0, 1)), tree())).toEqual(["desktop"]);
  // A newer push cut its parts off: `desktop` itself, which reports them, is red then, and that says nothing of the files.
  const cut = await after([{ name: "desktop-parts (tests)", conclusion: "cancelled" }, { name: "desktop", conclusion: "failure" }]);
  expect(start(cut.merge(await after(GREEN)), tree())).toEqual([]);
});

test("a job GitHub ran on another computer than it was planned for says nothing about that one", async () => {
  expect(start(await after(GREEN, false, ["passes-7-elsewhere-desktop-1"]), tree())).toEqual(["desktop"]);
  expect(start(await after(GREEN, false, ["passes-7-elsewhere-desktop-packaged-0", "passes-8-elsewhere-desktop-1"]), tree())).toEqual([]);
});

test("a job that fails on main, or in the nightly run that starts ci.yml's jobs as its own, is started again", async () => {
  for (const prefix of ["", "fresh / "]) {
    const store = Store.empty();
    store.ended("K", true, Date.now() - 1000);
    const plan = Store.empty();
    plan.ask({ "desktop-packaged": "K" });
    const api: Api = async (path) => {
      if (path.endsWith("/zip")) return new Response(plan.bytes() as Uint8Array<ArrayBuffer>);
      if (path.includes("/jobs?")) return Response.json({ total_count: 1, jobs: [{ name: `${prefix}desktop-packaged`, status: "completed", conclusion: "failure" }] });
      return Response.json({ artifacts: [{ id: 1, name: "passes-main-0", expired: false, workflow_run: { id: 9, repository_id: 1, head_repository_id: 1 } }] });
    };
    expect((await keep(store, api, 9)).passed("K")).toBe(false);
  }
});

test("each part of the screens keeps its own pass: one that failed, was cut off or ran on another image runs again alone, and all do after a change", async () => {
  const ids = SCREENS.map((part) => `screens-${part}`);
  const again = (store: Store, at = tree(), setting = "s") => Object.keys(toStart(ids, store, setting, at, true, named));
  const given = toStart(ids, Store.empty(), "s", tree(), false, named);
  const ended = async (of: number, other: Record<number, string> = {}, more: string[] = []) => {
    const jobs = Array.from({ length: of }, (_, i) => ({ name: `screens / qa (ubuntu-latest, ${i + 1}/${of})`, conclusion: other[i + 1] ?? "success" }));
    return (await adopt(run(given, jobs, false, more), 7))!.store;
  };
  for (const of of [4, 8]) {
    const all = await ended(of);
    expect(again(all)).toEqual([]);
    // Any part may read any file of theirs.
    for (const path of ["app/desktop/src/a.ts", "app/desktop/qa/new.spec.ts", "fleetd/src/shared/text.ts", ".github/desktop-screen-times.json"]) expect(again(all, tree({ [path]: "2" })), path).toEqual(ids);
    expect(again(all, tree(), "another image")).toEqual(ids);
    for (const end of ["failure", "cancelled", "skipped"]) expect(again(await ended(of, { [of - 1]: end })), end).toEqual(["screens-3"]);
  }
  expect(again(await ended(4, {}, ["passes-7-elsewhere-screens-3-2"]))).toEqual(["screens-3"]);
  // Either half of a part's.
  for (const shard of [2, 6]) expect(again(await ended(8, { [shard]: "failure" }))).toEqual(["screens-2"]);
  expect(again(await ended(8, {}, ["passes-7-elsewhere-screens-2-5"]))).toEqual(["screens-2"]);
});

test("a job that fails is started again though another part of it ran on another computer", async () => {
  const plan = Store.empty();
  plan.ask({ "desktop-budgets": "K" });
  const names = ["passes-main-90", "passes-main-elsewhere-desktop-budgets-1"];
  const passes = async (first: string) => {
    const store = Store.empty();
    store.ended("K", true, Date.now() - 1000);
    const jobs = ["keys", "start,open"].map((part, i) => ({ name: `fresh / desktop-budgets (${part})`, status: "completed", conclusion: i === 0 ? first : "success" }));
    const api: Api = async (path) => {
      if (path.endsWith("/zip")) return new Response(plan.bytes() as Uint8Array<ArrayBuffer>);
      if (path.includes("/jobs?")) return Response.json({ total_count: 2, jobs });
      return Response.json({ artifacts: names.map((name, i) => ({ id: i + 1, name, expired: false, workflow_run: { id: 9, repository_id: 1, head_repository_id: 1 } })) });
    };
    return (await keep(store, api, 9)).passed("K");
  };
  expect(await passes("failure")).toBe(false);
  expect(await passes("success")).toBe(true);
});

test("no kept result says whether a pull request builds the Android app, only whether it changes a file of it; main goes by its own passes alone", () => {
  const android = (main: boolean, store: Store, base = tree()) => "android" in toStart(["android"], store, "s", tree(), main, named, { tree: base, outside: named });
  const other = tree({ "fleetd/src/shared/text.ts": "2" });
  const keys = [true, false].map((main) => toStart(["android"], Store.empty(), "s", tree(), main, named).android!);
  const ends = [undefined, true, false];
  for (const mains of ends) {
    for (const pulls of ends) {
      const store = Store.empty();
      for (const [i, passed] of [mains, pulls].entries()) if (passed !== undefined) store.ended(keys[i]!, passed, Date.now());
      expect([android(false, store), android(false, store, other), android(true, store)], `main's ${mains}, the pull request's ${pulls}`).toEqual([false, true, mains !== true]);
    }
  }
});

/** What ci.yml's step gives keep.ts, for a run of main whose plan was `tests`. */
function callers(workflow: string, tests: string): Record<string, string>[] {
  const { jobs } = Bun.YAML.parse(workflow) as { jobs: Record<string, { needs?: string | string[]; steps?: { run?: string; env?: Record<string, string> }[] }> };
  return Object.values(jobs).flatMap(({ needs = [], steps = [] }) =>
    steps.filter((step) => step.run?.includes("reuse/keep.ts")).map(({ env = {} }) => {
      const known: Record<string, string> = { "steps.plan.outputs.tests": tests, "github.token": "t", ...([needs].flat().includes("scope") && { "needs.scope.outputs.tests": tests }) };
      return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value.replace(/\$\{\{ (.*?) \}\}/g, (_, what: string) => known[what] ?? "")]));
    }),
  );
}

test("main keeps its results from each place ci.yml starts it, with just the environment that step gives", async () => {
  const repo = join(import.meta.dir, "../..");
  const workflow = await Bun.file(join(repo, ".github/workflows/ci.yml")).text();
  const box = mkdtempSync(join(tmpdir(), "keep-"));
  const left = Store.empty();
  left.ended("K", true, Date.now());
  const github = Bun.serve({
    port: 0,
    fetch: ({ url }) =>
      url.endsWith("/zip")
        ? new Response(left.bytes() as Uint8Array<ArrayBuffer>)
        : Response.json({ total_count: 0, jobs: [], artifacts: [0, 1].map((part) => ({ id: part + 1, name: `passes-main-${part}`, expired: false, workflow_run: { id: 9, repository_id: 1, head_repository_id: 1 } })) }),
  });
  try {
    for (const tests of ["[]", `[{"part":1,"engine":false,"names":"a.test.ts"}]`]) {
      const environments = callers(workflow, tests);
      expect(environments).toHaveLength(2);
      for (const [i, given] of environments.entries()) {
        const file = join(box, `${i}.gz`);
        const run = Bun.spawn([process.execPath, "fleetd/scripts/reuse/keep.ts", file], {
          cwd: repo,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_API_URL: github.url.origin, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "9", ...given },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect([await run.exited, await run.stderr.text()]).toEqual([0, ""]);
        expect(await run.stdout.text()).not.toContain("::warning::");
        expect(Store.from(await Bun.file(file).bytes()).passed("K")).toBe(true);
      }
    }
  } finally {
    github.stop(true);
    rmSync(box, { recursive: true });
  }
});

test("a store from before whole jobs were kept has nothing of theirs, and stops no plan", () => {
  const old = Bun.gzipSync(JSON.stringify({ version: 1, names: [], at: {}, times: {}, results: {} }));
  expect(start(Store.from(old), tree())).toEqual(["site", "desktop"]);
});

test("nothing a fork's run says counts", async () => {
  expect(start(await after(GREEN, true), tree())).toEqual(["site", "desktop"]);
});

test("a failure on the same files outlives any pass", async () => {
  const store = await after([{ name: "desktop-parts (tests)", conclusion: "failure" }]);
  store.merge(await after(GREEN));
  expect(start(Store.from(store.bytes()), tree())).toEqual(["desktop"]);
  expect(start(store.tidy(Date.now(), () => true), tree())).toEqual(["desktop"]);
});

test("a job depends on every file its own sources name outside its folders, on what those name, and on their settings", async () => {
  const repo = mkdtempSync(join(tmpdir(), "closure-"));
  try {
    const files: Record<string, string> = {
      "app/a.ts": `import { b } from "../lib/b.ts"; import "./own.ts"; import x from "../lib/dir"; import { gone } from "../lib/gone.ts";`,
      "app/own.ts": `readFileSync(\`\${import.meta.dir}/../data/words.md\`)`,
      "app/tsconfig.json": `{ "include": ["../typed/c.ts"] }`,
      "lib/b.ts": `import "./deep"; export * from "../app/own.ts";`,
      "lib/deep.tsx": "",
      "lib/dir/index.ts": "",
      "lib/unread.ts": "",
      "lib/package.json": "{}",
      "data/words.md": "../lib/unread.ts",
      "typed/c.ts": "",
      "tsconfig.json": "{}",
    };
    for (const [path, text] of Object.entries(files)) await Bun.write(join(repo, path), text);
    const tree = new Tree("t", Object.keys(files).map((path) => `100644 blob 1\t${path}\0`).join(""));
    expect(outside(repo, tree, ["app"])).toEqual(["data/words.md", "lib/b.ts", "lib/deep.tsx", "lib/dir/index.ts", "lib/package.json", "tsconfig.json", "typed/c.ts"]);
  } finally {
    rmSync(repo, { recursive: true });
  }
});

test("a job depends on every file a pattern of its TypeScript project may take in, one nobody imports yet too, and on what those import", async () => {
  const repo = mkdtempSync(join(tmpdir(), "closure-"));
  try {
    const files: Record<string, string> = {
      "app/tsconfig.json": `{ "include": ["../lib/sub/**/*", "../lib/one/a*.ts", "../whole", "src/**/*"] }`,
      "lib/sub/deep/new.ts": `import "../../../far.ts";`,
      "lib/one/a1.ts": "",
      "lib/other.ts": "",
      "whole/b.ts": `import "../near.ts";`,
      "far.ts": "",
      "near.ts": "",
    };
    for (const [path, text] of Object.entries(files)) await Bun.write(join(repo, path), text);
    const tree = new Tree("t", Object.keys(files).map((path) => `100644 blob 1\t${path}\0`).join(""));
    expect(outside(repo, tree, ["app"])).toEqual(["far.ts", "lib/one", "lib/sub", "near.ts", "whole"]);
    await Bun.write(join(repo, "app/tsconfig.json"), `{ "include": ["../**/*.d.ts"] }`);
    expect(outside(repo, tree, ["app"])).toContain("*");
  } finally {
    rmSync(repo, { recursive: true });
  }
});

/** A checkout of `files`, and a tree of `others`, or of the same. */
async function box<T>(files: Record<string, string>, of: (repo: string, tree: (others?: Record<string, string>) => Tree) => Promise<T> | T): Promise<T> {
  const repo = mkdtempSync(join(tmpdir(), "closure-"));
  try {
    for (const [path, text] of Object.entries(files)) await Bun.write(join(repo, path), text);
    return await of(repo, (others = files) => new Tree("t", Object.entries(others).map(([path, text]) => `100644 blob ${Bun.hash(text)}\t${path}\0`).join("")));
  } finally {
    rmSync(repo, { recursive: true });
  }
}
/** `files` without `gone`, and with `more`. */
const but = (files: Record<string, string>, gone: string[], more: Record<string, string> = {}) => ({ ...Object.fromEntries(Object.entries(files).filter(([path]) => !gone.some((each) => path === each || path.startsWith(`${each}/`)))), ...more });

test("any change under what a TypeScript project's pattern or path names starts its job again, whatever else has that name", async () => {
  const desktop = async (files: Record<string, string>) => box(files, (repo, tree) => toStart(["desktop"], Store.empty(), "s", tree(), true, (folders) => outside(repo, tree(), folders)).desktop!);
  const files: Record<string, string> = {
    // Another source names the folder first or last: what the project takes in from it counts all the same.
    "app/desktop/a.ts": `const where = "../../lib/sub"; import "../../lib/sub/one";`,
    "app/desktop/z.ts": `const where = "../../lib/sub";`,
    "app/desktop/tsconfig.json": `{ "include": ["../../lib/sub/**/*", "../../whole", "../../named/c.ts", "../../later/**/*", "../../later/d.ts"] }`,
    "lib/sub/one.ts": "",
    "lib/sub/two.ts": `import "../../far";`,
    "lib/sub.ts": "",
    "whole/e.ts": "",
    "whole.ts": "",
    "named/c.ts": "",
    "far.ts": "",
  };
  const indexes: Record<string, string>[] = [{}, { "lib/sub/index.ts": "", "whole/index.ts": "" }];
  for (const index of indexes) {
    const all = { ...files, ...index };
    const before = await desktop(all);
    for (const [what, changed] of Object.entries({
      "a new file": but(all, [], { "lib/sub/new.ts": "" }),
      "a new file in a folder named without a pattern": but(all, [], { "whole/new.ts": "" }),
      "a renamed file": but(all, ["lib/sub/two.ts"], { "lib/sub/three.ts": files["lib/sub/two.ts"]! }),
      "a deleted file": but(all, ["lib/sub/two.ts"]),
      "a deleted folder": but(all, ["lib/sub"]),
      "what a file nobody names imports": but(all, [], { "far.ts": "changed" }),
      "a folder that wasn't there": but(all, [], { "later/x.ts": "" }),
      "a file named alone": but(all, [], { "named/c.ts": "changed" }),
      "a file named alone that is gone": but(all, ["named/c.ts"]),
      "a file named alone that wasn't there": but(all, [], { "later/d.ts": "" }),
    })) expect(await desktop(changed), what).not.toBe(before);
    expect(await desktop(but(all, [], { "named/other.ts": "" }))).toBe(before);
  }
});

test("a pull request builds the Android app when any input of it differs from its base's, one that only the base has too", async () => {
  const head = {
    "app/mobile/a.ts": `import "../../lib/b"; import "../../lib/gone"; import "../../lib/dir"; import "../desktop/shared";`,
    "app/desktop/shared.ts": "",
    "app/mobile/tsconfig.json": `{ "include": ["../../typed/**/*"] }`,
    "lib/b.ts": "",
    "lib/dir.ts": "",
    "typed/c.ts": "",
    "docs/a.md": "",
  };
  await box(head, (repo, tree) => {
    const named = (at: Tree) => ({ tree: at, outside: (folders: string[]) => outside(repo, at, folders) });
    const now = named(tree());
    const starts = (base?: Record<string, string>) => "android" in toStart(["android"], Store.empty(), "s", now.tree, false, now.outside, base && named(tree(base)));
    expect(starts(head)).toBe(false);
    expect(starts(but(head, [], { "docs/a.md": "other", "docs/b.md": "" }))).toBe(false);
    expect(starts()).toBe(true);
    for (const [what, base] of Object.entries({
      "a changed input": but(head, [], { "lib/b.ts": "other" }),
      "a new input": but(head, ["lib/b.ts"]),
      "a deleted input": but(head, [], { "lib/gone.ts": "" }),
      "a deleted setting of a folder above": but(head, [], { "app/package.json": "{}" }),
      "a deleted project of a folder above": but(head, [], { "app/tsconfig.json": "{}" }),
      "a deleted file of its own": but(head, [], { "app/mobile/b.ts": "" }),
      "a renamed input": but(head, ["lib/b.ts"], { "lib/b.tsx": "" }),
      "an import that went to another file": but(head, ["lib/dir.ts"], { "lib/dir/index.ts": "" }),
      "a deleted file under a pattern": but(head, [], { "typed/d.ts": "" }),
      "a pattern whose folder wasn't there": but(head, ["typed"]),
    })) expect(starts(base), what).toBe(true);
  });
});

/** This checkout, and a tree of its files in which one may have changed. */
async function ours(): Promise<{ repo: string; at: (changed?: string) => Tree }> {
  const repo = join(import.meta.dir, "../..");
  const paths = (await Array.fromAsync(new Bun.Glob("{.github,app,fleetd,site}/**/*").scan({ cwd: repo, dot: true }))).filter((path) => !/(?:^|\/)(?:node_modules|dist|out)\//.test(path));
  const at = (changed = "") => new Tree(changed, [...new Set([...paths, changed])].filter(Boolean).map((path) => `100644 blob ${path === changed ? 2 : 1}\t${path}\0`).join(""));
  return { repo, at };
}

test("the files a list in ci.yml once left out start the jobs that read them", async () => {
  const { repo, at } = await ours();
  const keys = (changed?: string) => {
    const tree = at(changed);
    return toStart(["desktop", "mobile"], Store.empty(), "s", tree, true, (folders) => outside(repo, tree, folders));
  };
  const before = keys();
  for (const [path, id] of [
    ["fleetd/src/hub/chat/find_rules.ts", "desktop"],
    ["app/desktop/src/renderer/screens/settings/whoMergesModel.ts", "mobile"],
    [".github/workflows/mobile-release.yml", "mobile"],
  ] as const) expect(keys(path)[id], path).not.toBe(before[id]!);
  // A pattern in the desktop app's own project: a new file there is one of the job's.
  expect(outside(repo, at(), ["app/desktop"])).toContain("fleetd/src/personal_computer");
  // The probe itself: a file neither uses.
  expect(keys("site/home.html")).toEqual(before);
});

test("the desktop screens start for a file their specs use, not for one that only the specs they leave out could reach", async () => {
  const { repo, at } = await ours();
  const key = (changed?: string) => toStart(["screens-1"], Store.empty(), "s", at(changed), false, (...of) => outside(repo, at(changed), ...of))["screens-1"]!;
  const before = key();
  for (const [path, starts] of [
    ["app/mobile/src/chatView.ts", false],
    ["app/mobile/package.json", false],
    ["app/desktop/qa/platform.spec.ts", true],
    ["app/desktop/package.json", true],
    ["fleetd/src/shared/model_prices.ts", true],
    [".github/workflows/desktop-qa.yml", true],
  ] as const) {
    expect(at().has(path), path).toBe(true);
    expect(key(path) !== before, path).toBe(starts);
  }
  // Only specs that `pnpm qa` leaves out are left out here.
  const config = await Bun.file(join(repo, "app/desktop/qa/playwright.config.ts")).text();
  const run = JSON.parse(/\{ name: "screens", testMatch: (\[[^\]]*\]) \}/.exec(config)![1]!) as string[];
  const specs = [...at().paths()].filter((path) => /^app\/desktop\/qa\/.*\.spec\.ts$/.test(path)).sort();
  expect(specs.filter((path) => !run.includes(path.slice("app/desktop/qa/".length)))).toEqual(JOBS["screens-1"]!.idle!);
});

test("a job finds in its checkout only what its result is kept under", async () => {
  const repo = mkdtempSync(join(tmpdir(), "only-"));
  try {
    const files = ["app/a.ts", "app/sub/b.ts", "lib/deep/c.ts", "lib/d.ts", "names/one.ts", "names/in/two.ts", "root.json"];
    for (const path of files) await Bun.write(join(repo, path), "text");
    const tree = new Tree("t", files.map((path) => `100644 blob 1\t${path}\0`).join(""));
    expect(leave(repo, tree, ["*"])).toBe(0);
    expect(leave(repo, tree, ["app/**", "lib/d.ts/**", "names/"])).toBe(4);
    const left = [...new Bun.Glob("**/*").scanSync({ cwd: repo, onlyFiles: false })].sort();
    expect(left).toEqual(["app", "app/a.ts", "app/sub", "app/sub/b.ts", "lib", "lib/d.ts", "names", "names/in", "names/one.ts"]);
    expect(await Bun.file(join(repo, "names/one.ts")).text()).toBe("");
    expect(await Bun.file(join(repo, "app/a.ts")).text()).toBe("text");
  } finally {
    rmSync(repo, { recursive: true });
  }
});

test("each job's checks are ci.yml's, and every folder it starts from is there", async () => {
  const repo = join(import.meta.dir, "../..");
  const { jobs } = Bun.YAML.parse(await Bun.file(join(repo, ".github/workflows/ci.yml")).text()) as { jobs: Record<string, { name?: string; strategy?: unknown; uses?: string }> };
  const names = Object.entries(jobs).flatMap(([id, job]) => (job.uses ? SCREENS.map((part) => `${id} / qa (ubuntu-latest, ${part}/4)`) : [job.name ?? (job.strategy ? `${id} (a)` : id)]));
  for (const [id, job] of Object.entries(JOBS)) {
    expect(names.filter((name) => job.names.test(name)), id).not.toEqual([]);
    for (const path of job.paths) if (path !== "*" && path !== "/") expect(await Bun.file(join(repo, path)).stat().then(() => path, () => `${path} is gone`)).toBe(path);
  }
});

test("the budgets' plan reads what plans left alone, no test's results", async () => {
  const read: string[] = [];
  const left = Store.empty();
  left.ask(toStart(["desktop"], Store.empty(), "s", tree(), false, named));
  const of = { id: 70, repository_id: 1, head_repository_id: 1 };
  const api: Api = async (path) => {
    if (path.endsWith("/zip")) read.push(path.split("/").at(-2)!);
    if (path.endsWith("/zip")) return new Response(left.bytes() as Uint8Array<ArrayBuffer>);
    if (path === "/actions/runs/70/attempts/1") return Response.json(CI);
    if (path.includes("/jobs?")) return Response.json({ total_count: 1, jobs: [{ name: "desktop-parts (all)", status: "completed", conclusion: "success" }] });
    return Response.json({ artifacts: ["0", "1", "9", "90"].map((part, id) => ({ id, name: `passes-7-${part}`, expired: false, workflow_run: of })).filter((each) => !path.includes("name=") || each.id === 0) });
  };
  expect(start((await adopt(api, 7, true))!.store, tree())).toEqual(["site"]);
  expect(read.sort()).toEqual(["0", "3"]);
});
