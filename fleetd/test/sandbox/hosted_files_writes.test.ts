import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshotTree } from "../../src/node/worktree/snapshot.ts";
import { named, readChatFile, syncIn, syncOut } from "../../src/node/sandbox/remote/files.ts";
import { local, workspace } from "./hosted_files_kit.ts";

const { tmp, ENV, sh } = workspace();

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
