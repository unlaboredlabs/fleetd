// scripts/check.sh's pick (fleetd/scripts/check_scope.ts): the parts and the fleetd tests a change reaches, run more
// when it can't tell, and an earlier pass that still counts after a clean merge of a newer main that touched none of
// the change's files, and only then.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { partsFor, plan, since, testsFor, type Pass } from "../scripts/check_scope.ts";
import { tempHome } from "./helpers.ts";

describe("the parts a change reaches, in this repo", () => {

  test("shared code runs everything that reads it: the wire contract reaches fleetd's tests, desktop and the site", () => {
    const parts = partsFor(["app/desktop/src/shared/contracts/contracts.ts"]);
    expect(parts.desktop).toBe(true);
    expect(parts.site).toBe("help");
    const tests = parts.fleetd as string[];
    expect(tests).toContain("test/contracts.test.ts");
    expect(tests).toContain("test/app-ws.test.ts");
  });

  test("what every test reads, and what no test names, run every test", () => {
    for (const path of ["fleetd/bun.lock", "fleetd/package.json", "fleetd/test/preload.ts"]) expect(testsFor([path])).toBe("all");
    // A deleted file: who read it can't be told.
    expect(testsFor(["fleetd/src/hub/gone_since.ts"])).toBe("all");
    // Fixtures read by a name built at run time (golden.ts's join(FIXTURES, `${name}.json`)), not named by any test,
    // even though a test elsewhere holds a string ("B1/..") that resolves to fleetd/test, the folder they're in.
    // Built here too: a string holding their path would name them, and pick this test.
    for (const name of ["fleetd/test/cli/fixtures/hub-time-order", "fleetd/test/cli/fixtures/chat-empty"]) {
      expect(testsFor([`${name}.json`])).toBe("all");
    }
    // One a test names whole (join(import.meta.dir, "sealed_box_libsodium.json")) runs that test.
    expect(testsFor(["fleetd/test/sealed_box_libsodium.json"])).toContain("test/sealed_box.test.ts");
  });

});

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
    expect(p.run.fleetd).toEqual(["test/a.test.ts"]);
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
    expect(p.run.fleetd).toEqual(["test/a.test.ts"]);
  });

});
