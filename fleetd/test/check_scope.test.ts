// scripts/check.sh's pick (fleetd/scripts/check_scope.ts): the parts and the fleetd tests a change reaches, run more
// when it can't tell, and an earlier pass that still counts after a clean merge of a newer main that touched none of
// the change's files, and only then.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mobileReads, nearest, partsFor, plan, shell, since, testsFor, type Pass } from "../scripts/check_scope.ts";
import { tempHome } from "./helpers.ts";

describe("an earlier pass, after main moved", () => {
  const home = tempHome();
  afterAll(() => home.done());
  const repo = join(home.dir, "repo");
  const git = (...args: string[]) => {
    const out = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
    return out.stdout.trim();
  };
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  };
  const commit = (files: Record<string, string>, message = "change") => {
    write(files);
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const treeOf = (rev: string) => git("rev-parse", `${rev}^{tree}`);
  const lines = (n: number, edit?: [number, string]) =>
    Array.from({ length: n }, (_, i) => (edit?.[0] === i ? edit[1] : `line ${i}`)).join("\n") + "\n";

  // A tiny repo: fleetd's scope is fleetd/, two tests each reaching one source, and a desktop file.
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  const main0 = commit({
    ".github/fleetd-scope.sh": "#!/usr/bin/env bash\npaths=(\n  fleetd\n)\n",
    "fleetd/src/a.ts": lines(20),
    "fleetd/src/b.ts": lines(20),
    "fleetd/test/a.test.ts": 'import "../src/a.ts";\n',
    "fleetd/test/b.test.ts": 'import "../src/b.ts";\n',
    "app/desktop/x.ts": lines(5),
    "README.md": "fleetd\n",
  });
  // The PR: an edit to a.ts, passed on its tree.
  git("checkout", "-q", "-b", "pr");
  const pr = commit({ "fleetd/src/a.ts": lines(20, [2, "the PR's line"]) });
  const passed: Pass = { tree: treeOf(pr), base: main0, check: "fleetd" };
  // A fleetd change runs the site's check against `fleetd help` too: it passed beside it.
  const passes: Pass[] = [passed, { ...passed, check: "site" }];

  /** Main from main0 with these files, and the PR rebased onto it (or the conflict). */
  const moved = (files: Record<string, string>) => {
    git("checkout", "-q", "-B", "next", main0);
    const base = commit(files, "main moves");
    git("checkout", "-q", "-B", "rebased", pr);
    const ok = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "rebase", "-q", base], { encoding: "utf8" }).status === 0;
    if (!ok) git("rebase", "--abort");
    return { base, tree: ok ? treeOf("HEAD") : undefined };
  };

  test("main's commits touched a file of the change: that file's tests run again, even though the merge is clean", () => {
    const { base, tree } = moved({ "fleetd/src/a.ts": lines(20, [15, "main's line"]) });
    expect(tree).toBeDefined();
    expect(since(repo, passed, tree!, base)).toEqual(["fleetd/src/a.ts"]);
    const p = plan(repo, tree!, base, passes);
    expect(p.covered.fleetd).toBeUndefined();
    expect(p.run.fleetd).toEqual({ run: ["test/a.test.ts"], left: 0 });
  });

  test("a tree that isn't the pass's merged cleanly onto main: the pass doesn't count, and the whole change runs", () => {
    // Main rewrote the PR's own line: the rebase conflicts, and a resolution is a tree the pass never saw merged.
    const { base, tree } = moved({ "fleetd/src/a.ts": lines(20, [2, "main's own line"]) });
    expect(tree).toBeUndefined();
    git("checkout", "-q", "-B", "resolved", base);
    const resolved = commit({ "fleetd/src/a.ts": lines(20, [2, "the PR's line, on main's"]) });
    expect(since(repo, passed, treeOf(resolved), base)).toBeUndefined();
    const p = plan(repo, treeOf(resolved), base, passes);
    expect(p.covered.fleetd).toBeUndefined();
    expect(p.narrowed.fleetd).toBeUndefined();
    expect(p.run.fleetd).toEqual({ run: ["test/a.test.ts"], left: 0 });
  });

});

describe("mobile scope", () => {
  const home = tempHome();
  afterAll(() => home.done());
  const repo = join(home.dir, "repo");
  const git = (...args: string[]) => {
    const out = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
    return out.stdout.trim();
  };
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  };
  const commit = (files: Record<string, string>, message = "change") => {
    write(files);
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const treeOf = (rev: string) => git("rev-parse", `${rev}^{tree}`);

  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  const main0 = commit({
    ".github/fleetd-scope.sh": "#!/usr/bin/env bash\npaths=(\n  fleetd\n)\n",
    ".github/workflows/mobile-release.yml": "name: mobile\n",
    ".github/release/minor": "0.1\n",
    "fleetd/src/shared/helper.ts": "export const n = 1;\n",
    "fleetd/src/only_hub.ts": "export const hub = 1;\n",
    "app/desktop/src/shared/used.ts": 'export { n } from "../../../../fleetd/src/shared/helper.js";\n',
    "app/desktop/src/shared/unused.ts": "export const u = 1;\n",
    "app/mobile/src/desktop.ts": 'export { n } from "../../desktop/src/shared/used";\n',
    "README.md": "fleetd\n",
  });

  test("picks mobile for app/mobile, direct and transitive shared imports, and config files, and skips unrelated files", () => {
    expect(partsFor(["app/mobile/src/desktop.ts"], repo).mobile).toBe(true);
    expect(partsFor(["app/desktop/src/shared/used.ts"], repo).mobile).toBe(true);
    expect(partsFor(["fleetd/src/shared/helper.ts"], repo).mobile).toBe(true);
    expect(partsFor([".github/workflows/mobile-release.yml"], repo).mobile).toBe(true);
    expect(partsFor([".github/release/minor"], repo).mobile).toBe(true);

    expect(partsFor(["app/desktop/src/shared/unused.ts"], repo).mobile).toBeUndefined();
    expect(partsFor(["fleetd/src/only_hub.ts"], repo).mobile).toBeUndefined();
    expect(partsFor(["README.md"], repo).mobile).toBeUndefined();
  });

  test("still picks mobile when a shared file it imports is deleted", () => {
    const target = join(repo, "app/desktop/src/shared/used.ts");
    rmSync(target);
    try {
      expect(partsFor(["app/desktop/src/shared/used.ts"], repo).mobile).toBe(true);
    } finally {
      git("checkout", "--", "app/desktop/src/shared/used.ts");
    }
  });

  test("shell emits run_mobile=1 and an earlier pass covers clean unrelated merges", () => {
    git("checkout", "-q", "-B", "pr", main0);
    const pr = commit({ "app/desktop/src/shared/used.ts": 'export { n } from "../../../../fleetd/src/shared/helper.js";\nexport const extra = 2;\n' });
    const initial = plan(repo, treeOf(pr), main0, []);
    expect(initial.needed).toContain("mobile");
    expect(initial.run.mobile).toBe(true);
    expect(shell(initial)).toContain("run_mobile=1");

    // Main moves on an unrelated file and PR rebases cleanly: earlier mobile pass still covers it.
    git("checkout", "-q", "-B", "next", main0);
    const base = commit({ "README.md": "fleetd updated\n" });
    git("checkout", "-q", "-B", "rebased", pr);
    git("rebase", "-q", base);
    const covered = plan(repo, treeOf("HEAD"), base, [{ tree: treeOf(pr), base: main0, check: "mobile" }]);
    expect(covered.covered.mobile).toBeDefined();
    expect(covered.run.mobile).toBeUndefined();
    expect(shell(covered)).not.toContain("run_mobile=1");
  });

  test("real repo's mobileReads covers shared desktop, fleetd and site/cloudflare files and skips unrelated ones", () => {
    const reads = mobileReads();
    expect(reads.has("app/desktop/src/shared/usage.ts")).toBe(true);
    expect(reads.has("fleetd/src/shared/git_host.ts")).toBe(true);
    expect(reads.has("fleetd/test/fake-accounts.ts")).toBe(true);
    expect(reads.has("site/cloudflare/worker.mjs")).toBe(true);
    expect(reads.has(".github/workflows/mobile-release.yml")).toBe(true);
    expect(reads.has(".github/release/minor")).toBe(true);
    expect(reads.has("fleetd/src/main.ts")).toBe(false);
    expect(reads.has("app/desktop/src/main/index.ts")).toBe(false);
    expect(reads.has("scripts/check.sh")).toBe(false);
  });
});

describe("the fleetd tests a push waits for", () => {
  const home = tempHome();
  afterAll(() => home.done());
  const repo = join(home.dir, "repo");
  const files: Record<string, string> = {
    ".github/fleetd-scope.sh": "#!/usr/bin/env bash\npaths=(\n  fleetd\n)\n",
    "fleetd/bun.lock": "{}\n",
    "fleetd/src/hub/skills/index.ts": "export const skills = 1;\n",
    "fleetd/src/hub/hub.ts": 'import "./skills/index.ts";\n',
    // One step away, named like the change or not; two steps away, through hub.ts.
    "fleetd/test/skills.test.ts": 'import "../src/hub/skills/index.ts";\n',
    "fleetd/test/orders.test.ts": 'import "../src/hub/skills/index.ts";\n',
    "fleetd/test/far.test.ts": 'import "../src/hub/hub.ts";\n',
    "fleetd/test/long.test.ts": 'import "../src/hub/hub.ts";\n',
    "fleetd/test/new.test.ts": 'import "../src/hub/hub.ts";\n',
    "fleetd/test/other.test.ts": 'import "bun:test";\n',
    "fleetd/test/timings.json": JSON.stringify({ files: { "test/skills.test.ts": 40, "test/orders.test.ts": 10, "test/far.test.ts": 30, "test/long.test.ts": 900, "test/other.test.ts": 5 } }),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  const skills = "fleetd/src/hub/skills/index.ts";

  test("every one the change reaches when they fit, and what is left to CI is counted when they don't", () => {
    expect(nearest([skills], repo, 10_000)).toEqual({ run: testsFor([skills], repo) as string[], left: 0 });
    // The nearest first, the one named like the change before the cheaper one, then what still fits; new.test.ts has no
    // time yet and counts as a usual one.
    expect(nearest([skills], repo, 40)).toEqual({ run: ["test/skills.test.ts"], left: 4 });
    expect(nearest([skills], repo, 85)).toEqual({ run: ["test/far.test.ts", "test/orders.test.ts", "test/skills.test.ts"], left: 2 });
  });

  test("a changed test runs whatever it takes", () => {
    expect(nearest([skills, "fleetd/test/long.test.ts"], repo, 40)).toEqual({ run: ["test/long.test.ts"], left: 4 });
  });

  test("a change every test may read runs the quickest, and says the rest is CI's", () => {
    for (const path of ["fleetd/bun.lock", "fleetd/src/hub/gone.ts"]) {
      expect(testsFor([path], repo)).toBe("all");
      expect(nearest([path], repo, 20)).toEqual({ run: ["test/orders.test.ts", "test/other.test.ts"], left: 4 });
    }
    expect(shell({ needed: ["fleetd"], run: { fleetd: { run: ["test/other.test.ts"], left: 5 } }, covered: {}, narrowed: {} })).toContain("fleetd_tests=('./test/other.test.ts')\nfleetd_left=5");
  });
});

describe("engine scope", () => {
  test("a change under engine/ runs its type checks and nothing else; any other change runs none of them", () => {
    expect(partsFor(["engine/src/hidden.ts"])).toEqual({ engine: true });
    expect(shell({ needed: ["engine"], run: { engine: true }, covered: {}, narrowed: {} })).toContain("run_engine=1");
    expect(partsFor(["fleetd/src/hub/skills/index.ts", "docs/CONTRIBUTING.md"]).engine).toBeUndefined();
  });
});

describe("desktop scope", () => {
  test("the lint reads the app's changed files; a hub file its tests read runs every unit test", () => {
    const app = "app/desktop/src/renderer/x.ts";
    expect(partsFor([app]).desktop).toEqual({ files: ["src/renderer/x.ts"], all: false });
    expect(partsFor([app, "fleetd/src/hub/app_ws/server.ts"]).desktop).toEqual({ files: ["src/renderer/x.ts"], all: true });
    expect(partsFor(["fleetd/src/hub/skills/index.ts"]).desktop).toBeUndefined();
  });
});

describe("the check's temp folder in memory", () => {
  const home = tempHome();
  afterAll(() => home.done());

  test.skipIf(process.platform !== "linux")("a new run drops an ended run's folder, and keeps a live one's that it may not signal", () => {
    const script = readFileSync(join(import.meta.dir, "../../scripts/check.sh"), "utf8");
    const memoryTmp = /^memory_tmp\(\) \{\n[\s\S]*?^\}\n/m.exec(script)?.[0] ?? "";
    expect(memoryTmp).toContain("/dev/shm/fleetd-check.");
    const ended = spawnSync("true").pid;
    // Process 1 is root's: like another agent's run, it lives and refuses a signal from here.
    for (const pid of [1, ended]) mkdirSync(join(home.dir, `fleetd-check.${pid}`));
    spawnSync("bash", ["-c", `${memoryTmp.replaceAll("/dev/shm", home.dir)}\nmemory_tmp; [ -z "\${tmp:-}" ] || rm -rf "$tmp"`]);
    expect(readdirSync(home.dir).filter((name) => name.startsWith("fleetd-check."))).toEqual(["fleetd-check.1"]);
  });
});
