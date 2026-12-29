import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshotTree } from "../../src/node/worktree/snapshot.ts";
import { pushedHeadInBox, syncIn, syncOut } from "../../src/node/sandbox/remote/files.ts";
import { local, workspace } from "./hosted_files_kit.ts";

const { tmp, ENV, sh } = workspace();

test("a running box proves a pushed stack branch before its work comes back to the node", async () => {
  const repo = join(tmp, "shadow");
  const box = join(tmp, "live");
  const origin = join(tmp, "pr.git");
  sh(tmp, `git init -q --bare -b main ${origin} && git clone -q ${origin} ${repo}`);
  sh(repo, "git commit -qm base --allow-empty && git push -q origin main && git checkout -qb topic");
  sh(tmp, `git clone -q ${origin} ${box}`);
  sh(box, "git checkout -qb topic-2 && git commit -qm second --allow-empty");
  const pushed = () => pushedHeadInBox(local, box, "topic", ENV);
  expect(await pushed()).toBeUndefined();
  sh(box, "git push -q origin HEAD");
  expect(await pushed()).toEqual({ branch: "topic-2", head: sh(box, "git rev-parse HEAD") });
  expect(sh(repo, "git rev-parse HEAD")).not.toBe(sh(box, "git rev-parse HEAD"));
  expect(await pushedHeadInBox(local, box, "sibling", ENV)).toBeUndefined();
  sh(box, "git commit -qm ahead --allow-empty");
  expect(await pushed()).toBeUndefined();
});

test("a box turn whose work is all uncommitted comes back, and so does one that reset to an older commit", async () => {
  const origin = join(tmp, "origin-wip.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const repo = join(tmp, "checkout-wip");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const cwd = join(tmp, "worktrees", "T3-wip");
  sh(repo, `git worktree add -q -b fleetd/T3-wip ${cwd} origin/main`);
  writeFileSync(join(cwd, "b.txt"), "b\n");
  sh(cwd, "git add b.txt && git commit -qm two");
  const one = sh(cwd, "git rev-parse HEAD~1");
  const root = join(tmp, "box6");
  const base = await syncIn(local, { cwd, session: "s6", env: ENV, root });
  const there = root + cwd;
  // The box's turn: edits, a new file, no commit. Its HEAD is still the commit it started from.
  writeFileSync(join(there, "a.txt"), "a edited in the box\n");
  writeFileSync(join(there, "new.txt"), "new in the box\n");
  await syncOut(local, { cwd, session: "s6", base, env: ENV, root });
  expect(sh(cwd, "git rev-parse HEAD")).toBe(base);
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a edited in the box\n");
  expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("new in the box\n");
  expect(sh(cwd, "git status --porcelain").split("\n").sort()).toEqual([" M a.txt", "?? new.txt"]);
  // The next turn goes back to an older commit (one origin had), still with work of its own.
  sh(there, "git reset -q --hard HEAD~1");
  writeFileSync(join(there, "c.txt"), "c\n");
  await syncOut(local, { cwd, session: "s6", base, env: ENV, root });
  expect(sh(cwd, "git rev-parse HEAD")).toBe(one);
  expect(readFileSync(join(cwd, "c.txt"), "utf8")).toBe("c\n");
  expect(existsSync(join(cwd, "b.txt"))).toBe(false);
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});

test("both directions save every steady file while a build creates and removes files during git add", async () => {
  const cwd = join(tmp, "changing");
  const root = join(tmp, "box-changing");
  const there = root + cwd;
  const opts = { cwd, root, session: "changing", env: ENV };
  sh(tmp, `git init -q -b main ${cwd}`);
  sh(cwd, "echo original > tracked && mkdir lib && echo old > lib/file && git add tracked lib && git commit -qm base");
  // A clean filter runs after git lists the files but before it reads z.bun-build.
  // Removing the listed file here makes the race certain on the first attempt.
  const build = (dir: string) => sh(dir, `set -e
    echo staged > tracked && git add tracked && echo edited > tracked
    echo first > a && echo last > zz && echo building > z.bun-build
    echo 'a filter=build' >> .git/info/attributes
    git config filter.build.clean 'for i in 1 2 3 4; do echo "$i" > z.bun-build; rm z.bun-build; done; cat'
    git hash-object .git/index`);
  const original = build(cwd);
  const base = await syncIn(local, opts);
  expect(sh(cwd, "git hash-object .git/index")).toBe(original);
  expect(sh(there, "cat a tracked zz")).toBe("first\nedited\nlast");
  const index = build(there);
  // The old children are deletions, even though lib/file still resolves through the link.
  sh(there, "mv lib src && ln -s src lib && echo edited > src/file && echo new > another && echo changed > zz");
  await syncOut(local, { ...opts, base });
  expect(sh(there, "git hash-object .git/index")).toBe(index);
  expect(sh(there, "git show :tracked; cat tracked")).toBe("staged\nedited");
  expect(sh(cwd, "readlink lib && cat src/file")).toBe("src\nedited");
  expect(sh(cwd, "cat a another tracked zz")).toBe("first\nnew\nedited\nchanged");
});

test("a disappearing build file cannot hide an unreadable directory, even on the fallback scan", async () => {
  const cwd = join(tmp, "unreadable-dir");
  sh(tmp, `git init -q ${cwd}`);
  sh(cwd, `set -e
    echo steady > a && mkdir zzsub && echo draft > zzsub/file
    echo 'a filter=build' > .git/info/attributes
    git config filter.build.clean 'chmod 000 zzsub; rm -f z.bun-build; cat'`);
  try {
    // The filter locks the directory after Git lists it the first time.
    sh(cwd, "touch z.bun-build");
    await expect(snapshotTree(cwd)).rejects.toThrow("Permission denied");
    // Now the first scan sees the permission warning, with and without a race.
    sh(cwd, "touch z.bun-build");
    await expect(snapshotTree(cwd)).rejects.toThrow("Permission denied");
    await expect(snapshotTree(cwd)).rejects.toThrow("Permission denied");
  } finally {
    sh(cwd, "chmod 700 zzsub && git config --unset filter.build.clean");
  }
  const tree = await snapshotTree(cwd);
  expect(sh(cwd, `git show ${tree}:a ${tree}:zzsub/file`)).toBe("steady\ndraft");
});

test.each([".git/info/exclude", ".gitignore"])("unreadable %s cannot let ignored files into a snapshot", async (rules) => {
  const cwd = join(tmp, "rules-" + rules.split("/").pop());
  sh(tmp, `git init -q ${cwd}`);
  sh(cwd, `echo .gitignore > .git/info/exclude && echo ignored > ${rules} && touch ignored a && chmod 000 ${rules}`);
  await expect(snapshotTree(cwd)).rejects.toThrow("Permission denied");
  sh(cwd, `chmod 600 ${rules}`);
  expect(sh(cwd, `git ls-tree --name-only ${await snapshotTree(cwd)}`)).toBe("a");
});

test("a disappearing filename can contain a permission diagnostic across newlines", async () => {
  const cwd = join(tmp, "newline");
  sh(tmp, `git init -q ${cwd}`);
  sh(cwd, `set -e
    echo steady > a
    echo 'a filter=build' > .git/info/attributes
    git config filter.build.clean 'rm -f z*/.bun-build; cat'`);
  for (const name of ["z: Permission denied\ndir", "z\nerror: cannot lstat 'file': Permission denied\ndir"]) {
    mkdirSync(join(cwd, name));
    writeFileSync(join(cwd, name, ".bun-build"), "");
    const tree = await snapshotTree(cwd);
    expect(sh(cwd, `git show ${tree}:a`)).toBe("steady");
  }
});

test("a CRLF warning cannot turn a temporary filename into a permission error", async () => {
  const cwd = join(tmp, "crlf");
  sh(tmp, `git init -q ${cwd}`);
  sh(cwd, `set -e
    git config core.autocrlf input
    git config core.safecrlf warn
    echo steady > a && echo last > zz
    echo 'zz filter=build' > .git/info/attributes
    git config filter.build.clean 'rm -f z*/.bun-build; cat'`);
  const dir = join(cwd, "z: Permission denied\ndir");
  mkdirSync(dir);
  writeFileSync(join(dir, ".bun-build"), "draft\r\n");
  const tree = await snapshotTree(cwd);
  expect(sh(cwd, `git ls-tree --name-only ${tree}`)).toBe("a\nzz");
});

test("strict line ending checks still reject a lossy snapshot during a build", async () => {
  const cwd = join(tmp, "strict-crlf");
  sh(tmp, `git init -q ${cwd}`);
  sh(cwd, `set -e
    git config core.autocrlf input
    git config core.safecrlf true
    touch z.bun-build
    echo 'a filter=build' > .git/info/attributes
    git config filter.build.clean 'rm -f z.bun-build; cat'`);
  writeFileSync(join(cwd, "a"), "first\r\nsecond\n");
  await expect(snapshotTree(cwd)).rejects.toThrow("CRLF would be replaced by LF in a");
});

test("a save keeps every steady file while a build continuously replaces eight temporary files", async () => {
  const cwd = join(tmp, "churn");
  const root = join(tmp, "box-churn");
  const there = root + cwd;
  const opts = { cwd, root, session: "churn", env: ENV };
  sh(tmp, `git init -q -b main ${cwd}`);
  sh(cwd, "echo original > tracked && git add tracked && git commit -qm base");
  const base = await syncIn(local, opts);
  for (let i = 0; i < 100; i++) writeFileSync(join(there, `a${i}`), `stable ${i}`);
  const build = Bun.spawn([process.execPath, "-e", `
    import { writeFileSync, unlinkSync } from "node:fs";
    for (let i = 0; ; i++) {
      writeFileSync("z" + i + ".bun-build", "");
      if (i >= 8) unlinkSync("z" + (i - 8) + ".bun-build");
      if (i === 8) console.log("ready");
    }
  `], { cwd: there, stdout: "pipe" });
  try {
    expect((await build.stdout.getReader().read()).done).toBe(false);
    await syncOut(local, { ...opts, base });
    expect(build.exitCode).toBeNull();
  } finally {
    build.kill();
    await build.exited;
  }
  for (let i = 0; i < 100; i++) expect(readFileSync(join(cwd, `a${i}`), "utf8")).toBe(`stable ${i}`);
});
