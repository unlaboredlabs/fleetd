// A hosted box's files (src/node/sandbox/remote/files.ts) with a stand-in box on this machine whose paths sit under a
// dir of its own: the worktree goes in as it is here (commits not on origin, uncommitted and untracked work, not
// what's ignored), at the same path and git dir, with fleetd's own files of its git dir; the box's work comes back
// as commits and uncommitted changes; a bot's plain folder (no repo) goes in and comes back whole; a launch's named
// files are mirrored; a chat file is read under the machine's rules.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { snapshotTree } from "../../src/node/worktree/snapshot.ts";
import type { RunOutcome } from "../../src/node/cmd/index.ts";
import { named, pushedHeadInBox, readChatFile, syncIn, syncOut, type BoxFs } from "../../src/node/sandbox/remote/files.ts";

const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-hosted-files-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const HOME = join(tmp, "box-home");
mkdirSync(HOME, { recursive: true });
const ENV = { HOME, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };

function sh(cwd: string, cmd: string): string {
  const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { ...process.env, HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
  return r.stdout.toString().replace(/\n+$/, "");
}

/** A box on this machine: its commands run here, its files are this machine's (paths already under its root). */
const local: BoxFs = {
  async run(r): Promise<RunOutcome> {
    const p = Bun.spawnSync(r.argv, { cwd: r.cwd, env: { ...(r.env as Record<string, string>), GIT_AUTHOR_NAME: "box", GIT_AUTHOR_EMAIL: "box@x", GIT_COMMITTER_NAME: "box", GIT_COMMITTER_EMAIL: "box@x" } });
    return { exitCode: p.exitCode, outputTail: p.stdout.toString() + p.stderr.toString(), timedOut: false };
  },
  async write(path, bytes) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  },
  async read(path, max) {
    const b = readFileSync(path);
    if (b.length > max) throw new Error(`${path} in the box is larger than ${max} bytes`);
    return new Uint8Array(b);
  },
};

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

test.each(["unlink", "replace", "dangling"])("a build changing symlinks leaves steady edits in the snapshot (%s)", async (change) => {
  const cwd = join(tmp, `links-${change}`);
  sh(tmp, `git init -q ${cwd}`);
  sh(cwd, "echo original > tracked && git add tracked && echo edited > tracked");
  const writer = Bun.spawn([process.execPath, "-e", `
    import { symlinkSync, unlinkSync, renameSync, writeFileSync } from "node:fs";
    for (let i = 0; ; i++) {
      if ("${change}" === "dangling") {
        if (i % 4 < 2) writeFileSync(".git/tmp", "");
        else symlinkSync("missing", ".git/tmp");
        renameSync(".git/tmp", "l" + i % 2);
      } else if ("${change}" === "replace") {
        if (i % 128 < 64) writeFileSync(".git/tmp", "");
        else symlinkSync("tracked", ".git/tmp");
        renameSync(".git/tmp", "l" + i % 64);
      } else {
        symlinkSync("tracked", "l" + i % 8);
        if (i >= 4) unlinkSync("l" + (i - 4) % 8);
      }
      if (i === 128) console.log("ready");
    }
  `], { cwd, stdout: "pipe" });
  try {
    expect((await writer.stdout.getReader().read()).done).toBe(false);
    for (let i = 0; i < (change === "replace" ? 10 : 30); i++) {
      const tree = await snapshotTree(cwd);
      expect(sh(cwd, `git show ${tree}:tracked`)).toBe("edited");
      if (change === "dangling") expect(sh(cwd, `git ls-tree --name-only ${tree}`)).toBe("l0\nl1\ntracked");
    }
    expect(writer.exitCode).toBeNull();
  } finally {
    writer.kill();
    await writer.exited;
  }
}, 30_000);

test("verification drops a vanished regular file and saves its replacement link", async () => {
  const cwd = join(tmp, "verify");
  sh(tmp, `git init -q ${cwd}`);
  sh(cwd, `set -e
    echo first > active && echo second > replaced && echo steady > zz
    echo original > a && echo original > b
    echo 'a filter=later' > .git/info/attributes
    echo 'zz filter=build' >> .git/info/attributes
    git config filter.build.clean 'if test -f active; then rm -f active replaced; ln -s zz replaced; echo new > a; echo new > b; fi; cat'
    git config filter.later.clean 'if grep -q new a; then rm -f b; fi; cat'`);
  const tree = await snapshotTree(cwd);
  expect(sh(cwd, `git ls-tree --name-only ${tree}`)).toBe("a\nreplaced\nzz");
  expect(sh(cwd, `git ls-tree ${tree} replaced`)).toStartWith("120000 ");
  expect(sh(cwd, `git show ${tree}:replaced`)).toBe("zz");
});

test("a snapshot keeps a consistent prefix of a log that is still growing", async () => {
  const cwd = join(tmp, "appending");
  sh(tmp, `git init -q ${cwd}`);
  const writer = Bun.spawn([process.execPath, "-e", `
    import { openSync, writeSync } from "node:fs";
    const fd = openSync("log", "a");
    const line = Buffer.alloc(4096, 65);
    for (let i = 0; ; i++) {
      writeSync(fd, line);
      if (i === 255) console.log("ready");
      if (i >= 255) Bun.sleepSync(1);
    }
  `], { cwd, stdout: "pipe" });
  try {
    expect((await writer.stdout.getReader().read()).done).toBe(false);
    const tree = await snapshotTree(cwd);
    expect(Number(sh(cwd, `git cat-file -s ${tree}:log`))).toBeGreaterThanOrEqual(1024 * 1024);
    sh(cwd, `git show ${tree}:log > saved && head -c "$(wc -c < saved)" log | cmp saved -`);
    expect(writer.exitCode).toBeNull();
  } finally {
    writer.kill();
    await writer.exited;
  }
});

test("two identical mixed reads are retried when the live file changed between them", async () => {
  const cwd = join(tmp, "matched");
  const root = join(tmp, "box-matched");
  const bin = join(tmp, "matched-bin");
  const opts = { cwd, root, session: "matched", env: ENV };
  sh(tmp, `git init -q -b main ${cwd}`);
  sh(cwd, "git commit -qm base --allow-empty");
  const base = await syncIn(local, opts);
  const there = root + cwd;
  sh(there, `set -e
    echo first > active && echo steady > zz
    echo 'zz filter=build' > .git/info/attributes
    git config filter.build.clean 'echo BBBB > active; touch -t 202612010000 active; cat'`);
  mkdirSync(bin);
  // Both reads crossed the same boundary between writes. Only the live
  // file's timestamp shows that the second copy also raced a write.
  writeFileSync(join(bin, "cp"), `#!/bin/sh
if [ "$2" = ./active ] && [ ! -e .git/changed ]; then
  echo ABBA > "$3"
  if [ "$(basename "$3")" = check ]; then
    echo AAAA > active && touch .git/changed
  fi
  exit 0
fi
exec "${Bun.which("cp")}" "$@"`, { mode: 0o755 });
  await syncOut(local, { ...opts, base, env: { ...ENV, PATH: `${bin}:${ENV.PATH}` } });
  expect(sh(cwd, "cat active zz")).toBe("AAAA\nsteady");
});

test.each(["replacement", "deletion", "recreation"])("the last copy handles a build's final %s", async (change) => {
  const cwd = join(tmp, change);
  const root = join(tmp, `box-${change}`);
  const bin = join(tmp, `${change}-bin`);
  const opts = { cwd, root, session: change, env: ENV };
  sh(tmp, `git init -q -b main ${cwd}`);
  sh(cwd, "git commit -qm base --allow-empty");
  const base = await syncIn(local, opts);
  const there = root + cwd;
  sh(there, `set -e
    echo initial > active && echo steady > zz
    echo 'zz filter=build' > .git/info/attributes
    git config filter.build.clean 'if mkdir .git/once 2>/dev/null; then echo first > active; fi; cat'`);
  const replacement = Buffer.alloc(3 * 1024 * 1024, 65);
  writeFileSync(join(there, ".git/ready"), replacement, { mode: 0o755 });
  mkdirSync(bin);
  // Replace the file between the two real copies on every try. The build
  // can put the file back after the last cp has already missed it.
  writeFileSync(join(bin, "cp"), `#!/bin/sh
set -e
"${Bun.which("cp")}" "$@" || {
  status=$?
  if [ "${change}" = recreation ]; then mv .git/ready active; fi
  exit "$status"
}
case "$2:$3" in
  ./active:*/file)
    i=0
    if [ -f .git/i ]; then i=$(cat .git/i); fi
    echo $((i+1)) > .git/i
    if [ "$i" = 19 ]; then ${change === "replacement" ? "mv .git/ready active" : "rm active"}
    else echo "rewrite $i" > .git/next && mv .git/next active; fi;;
esac`, { mode: 0o755 });
  await syncOut(local, { ...opts, base, env: { ...ENV, PATH: `${bin}:${ENV.PATH}` } });
  expect(sh(cwd, "cat zz")).toBe("steady");
  if (change === "deletion") expect(existsSync(join(cwd, "active"))).toBe(false);
  else {
    if (change === "recreation") {
      expect(sh(cwd, "test ! -x active && cat active")).toBe("rewrite 18");
      await syncOut(local, { ...opts, base });
    }
    expect(readFileSync(join(cwd, "active")).equals(replacement)).toBe(true);
    sh(cwd, "test -x active");
  }
});

test.each(["small", "filtered", "large", "paused"])("a file rewritten in place never holds back steady edits (%s)", async (kind) => {
  const size = kind === "small" ? 32 * 1024 : 1024 * 1024;
  const cwd = join(tmp, `rewriting-${kind}`);
  const root = join(tmp, `box-rewriting-${kind}`);
  const there = root + cwd;
  const opts = { cwd, root, session: "rewriting", env: ENV };
  sh(tmp, `git init -q -b main ${cwd}`);
  sh(cwd, `mkdir tools && echo 'tr a-z A-Z' > tools/normalize.sh &&
    echo original > tracked && git add tracked tools && git commit -qm base`);
  const base = await syncIn(local, opts);
  sh(there, `set -e
    echo 'active ${kind === "filtered" ? "filter=copy" : "text=auto"}' > .gitattributes
    git config filter.copy.clean cat
    echo 'zz filter=normalize' >> .git/info/attributes
    git config filter.normalize.clean 'sh tools/normalize.sh'
    git config filter.normalize.required true
    echo edited > tracked && echo new > zz`);
  const writer = Bun.spawn([process.execPath, "-e", `
    import { openSync, writeSync } from "node:fs";
    const fd = openSync("active", "w");
    const bytes = Buffer.alloc(${size});
    for (let i = 0; ; i++) {
      bytes.fill(65 + i % 26);
      writeSync(fd, bytes, 0, bytes.length, 0);
      if (i === 4) console.log("ready");
      if (${kind === "paused"} && i >= 4) Bun.sleepSync(150);
    }
  `], { cwd: there, stdout: "pipe" });
  try {
    expect((await writer.stdout.getReader().read()).done).toBe(false);
    await syncOut(local, { ...opts, base });
    const bytes = readFileSync(join(cwd, "active"));
    expect(bytes).toHaveLength(size);
    if (kind === "paused") expect(bytes.every((b) => b === bytes[0])).toBe(true);
    expect(writer.exitCode).toBeNull();
  } finally {
    writer.kill();
    await writer.exited;
  }
  expect(sh(cwd, "cat tracked zz")).toBe("edited\nNEW");
  writeFileSync(join(there, "active"), "settled");
  await syncOut(local, { ...opts, base });
  expect(readFileSync(join(cwd, "active"), "utf8")).toBe("settled");
  sh(there, "git config filter.normalize.clean 'exit 1'");
  await expect(syncOut(local, { ...opts, base })).rejects.toThrow("clean filter 'normalize' failed");
}, 30_000);

test("a SIGBUS leaves only a private lock and a disappearing file can return before the copy retries", async () => {
  const cwd = join(tmp, "truncated");
  const root = join(tmp, "box-truncated");
  const there = root + cwd;
  const opts = { cwd, root, session: "truncated", env: ENV };
  sh(tmp, `git init -q -b main ${cwd}`);
  sh(cwd, "git commit -qm base --allow-empty");
  const base = await syncIn(local, opts);
  sh(there, "echo steady > tracked && git add tracked && echo draft > active && chmod +x active && touch swapped settled vanished .git/index.lock");
  const bin = join(tmp, "race-bin");
  mkdirSync(bin);
  // Every index write can die while Git rechecks a previously staged entry
  // until the private index drops its cached worktree timestamps.
  writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$1" = -c ]; then shift 2; fi
# Two copies and a Git read race, then the path is a link, a file or gone.
case "$1:$6" in
  update-index:swapped|update-index:settled|update-index:vanished)
    rmdir "$6"
    case "$6" in
      swapped) ln -s missing swapped;;
      settled) echo stable > settled;;
    esac
    touch ".git/$6-done"
    echo 'error: open("'"$6"'"): No such file or directory' >&2
    exit 128;;
esac
if [ "$1" = add ] || { [ "$1" = update-index ] && [ "$2" = --add ] && [ "$4" != --cacheinfo ]; } ||
   { [ "$4" = --cacheinfo ] && "${Bun.which("git")}" ls-files --debug tracked | grep -q 'mtime: [1-9]' && touch .git/rechecked; } ||
   { [ "$1" = write-tree ] && mkdir .git/tree-once 2>/dev/null; }; then
  ulimit -c 0
  [ ! -e "$GIT_INDEX_FILE.lock" ] || exit 2
  touch "$GIT_INDEX_FILE.lock"
  kill -BUS $$
fi
exec "${Bun.which("git")}" "$@"`, { mode: 0o755 });
  writeFileSync(join(bin, "cp"), `#!/bin/sh
case " $* " in
  *./swapped*|*./settled*|*./vanished*)
    if [ -e ".git/$2-done" ]; then exec "${Bun.which("cp")}" "$@"; fi
    mkdir ".git/$2-once" 2>/dev/null || { rm "$2" && mkdir "$2"; }
    echo "cp: cannot stat '$2': No such file or directory" >&2
    exit 1;;
  *active*)
    if [ -e .git/rechecked ] && mkdir .git/copied 2>/dev/null; then
      echo "cp: cannot stat 'active': No such file or directory" >&2
      exit 1
    elif mkdir .git/copy1 2>/dev/null; then
      echo "cp: cannot read symbolic link './active': Invalid argument" >&2
      exit 1
    elif mkdir .git/copy2 2>/dev/null; then
      echo "cp: cannot open './active' for reading: Too many levels of symbolic links" >&2
      exit 1
    elif mkdir .git/copy3 2>/dev/null; then
      echo "cp: readlink: ./active: Invalid argument" >&2
      exit 1
    elif mkdir .git/copy4 2>/dev/null; then
      echo "cp: skipping file './active', as it was replaced while being copied" >&2
      exit 1
    fi;;
esac
exec "${Bun.which("cp")}" "$@"`, { mode: 0o755 });
  await syncOut(local, { ...opts, base, env: { ...ENV, PATH: `${bin}:${ENV.PATH}` } });
  expect(sh(cwd, "readlink swapped && cat settled")).toBe("missing\nstable");
  expect(existsSync(join(cwd, "vanished"))).toBe(false);
  expect(sh(cwd, "test -x active && cat active")).toBe("draft");
  expect(sh(cwd, "cat tracked")).toBe("steady");
  expect(sh(there, "test -f .git/rechecked && test -d .git/copied && test -d .git/tree-once && echo ok")).toBe("ok");
  expect(existsSync(join(there, ".git/index.lock"))).toBe(true);
});

test("an unreadable file fails the save and comes back on the next try", async () => {
  const cwd = join(tmp, "unreadable");
  const root = join(tmp, "box-unreadable");
  const there = root + cwd;
  const opts = { cwd, root, session: "unreadable", env: ENV };
  sh(tmp, `git init -q -b main ${cwd}`);
  sh(cwd, "echo original > tracked && git add tracked && git commit -qm base");
  const base = await syncIn(local, opts);
  sh(there, "echo changed > tracked && echo draft > new && chmod 000 new");
  const save = () => syncOut(local, { ...opts, base });
  await expect(save()).rejects.toThrow("Permission denied");
  expect(sh(cwd, "cat tracked")).toBe("original");
  sh(there, "chmod 600 new");
  await save();
  expect(sh(cwd, "cat tracked new")).toBe("changed\ndraft");
});

test("a bring-back that can't set the machine's worktree keeps the box's work here and says where", async () => {
  const origin = join(tmp, "origin-kept.git");
  sh(tmp, `git init -q --bare -b main ${origin}`);
  const repo = join(tmp, "checkout-kept");
  sh(tmp, `git clone -q ${origin} ${repo}`);
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "git add -A && git commit -qm one && git push -q origin HEAD:main");
  const cwd = join(tmp, "worktrees", "T4-kept");
  sh(repo, `git worktree add -q -b fleetd/T4-kept ${cwd} origin/main`);
  const root = join(tmp, "box7");
  const base = await syncIn(local, { cwd, session: "s7", env: ENV, root });
  writeFileSync(join(root + cwd, "a.txt"), "a from the box\n");
  // Something else holds the machine's index: git can't change the worktree.
  const lock = join(sh(cwd, "git rev-parse --absolute-git-dir"), "index.lock");
  writeFileSync(lock, "");
  const error = await syncOut(local, { cwd, session: "s7", base, env: ENV, root }).then(() => undefined, (e: Error) => e.message);
  expect(error).toContain("it is kept as refs/fleetd/sync/s7/out-wip");
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a\n");
  expect(sh(repo, "git show refs/fleetd/sync/s7/out-wip:a.txt")).toBe("a from the box");
  // Once git can, the next bring-back sets it and leaves nothing behind.
  rmSync(lock);
  await syncOut(local, { cwd, session: "s7", base, env: ENV, root });
  expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a from the box\n");
  expect(sh(repo, "git for-each-ref refs/fleetd")).toBe("");
});

test("a chat file comes from the box under the machine's rules: inside the working directory, a plain file", async () => {
  const wd = join(tmp, "wd");
  mkdirSync(join(wd, "out"), { recursive: true });
  writeFileSync(join(wd, "out", "shot.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  writeFileSync(join(tmp, "secret.png"), "x");
  const img = await readChatFile(local, wd, "out/shot.png", 0, false);
  expect(img).toMatchObject({ name: "shot.png", mime: "image/png" });
  await expect(readChatFile(local, wd, "../secret.png", 0, false)).rejects.toThrow("outside your working directory");
  await expect(readChatFile(local, wd, "nope.png", 0, false)).rejects.toThrow("not readable here");
  // The session's scratch dir is the agent's too, by its absolute path; another place still isn't.
  const scratch = join(tmp, "box-scratch");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, "proof.png"), Buffer.from("89504e470d0a1a0a0000", "hex"));
  expect(await readChatFile(local, wd, join(scratch, "proof.png"), 0, false, scratch)).toMatchObject({ name: "proof.png", mime: "image/png" });
  await expect(readChatFile(local, wd, join(scratch, "proof.png"), 0, false)).rejects.toThrow("outside your working directory");
  await expect(readChatFile(local, wd, join(tmp, "secret.png"), 0, false, scratch)).rejects.toThrow("outside your working directory");
  // A scratch dir the agent swapped for a link to elsewhere in the box is no root.
  const swapped = join(tmp, "box-scratch-link");
  symlinkSync(tmp, swapped);
  await expect(readChatFile(local, wd, join(swapped, "secret.png"), 0, false, swapped)).rejects.toThrow("outside your working directory");
  expect(await readChatFile(local, wd, join(swapped, "box-scratch", "proof.png"), 0, false, scratch)).toMatchObject({ name: "proof.png" });
});

test("named mirrors wrapped stdio MCP launchers alongside --mcp-config only within allowed roots", () => {
  const nodeHome = join(tmp, "node-home");
  const sessionDir = join(nodeHome, "sessions", "s1");
  const mcpRun = join(sessionDir, "mcp-run");
  mkdirSync(mcpRun, { recursive: true });
  const mcpConfig = join(sessionDir, "mcp.json");
  writeFileSync(mcpConfig, "{}\n");
  writeFileSync(join(mcpRun, "0.sh"), "exec /bin/true\n");

  expect(named(["--mcp-config", mcpConfig], {}, [nodeHome], []).sort()).toEqual([mcpConfig, mcpRun].sort());
  expect(named([`--mcp-config=${mcpConfig}`], {}, [nodeHome], []).sort()).toEqual([mcpConfig, mcpRun].sort());
  // Skipped roots and paths outside `under` are never mirrored.
  expect(named(["--mcp-config", mcpConfig], {}, [nodeHome], [sessionDir])).toEqual([]);
  const outside = join(tmp, "outside");
  mkdirSync(join(outside, "mcp-run"), { recursive: true });
  writeFileSync(join(outside, "mcp.json"), "{}\n");
  expect(named(["--mcp-config", join(outside, "mcp.json")], {}, [nodeHome], [])).toEqual([]);
});
