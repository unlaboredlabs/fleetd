import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { read as readLoad } from "../../src/node/load/index.ts";
import { Storage } from "../../src/node/storage.ts";
import { addToPath } from "../../src/node/bun_copies.ts";
import { mountedUnder, protectStorage } from "../../src/node/storage_guard.ts";
import { beforeSetup, checkOutputs, recordSetup } from "../../src/node/worktree/outputs.ts";
import { upload, waitingIn, writeMeta } from "../../src/node/browser/record.ts";
import type { NodeDisk } from "../../src/shared/node_link.ts";
import { tempHome } from "../helpers.ts";
import { ledgerOn } from "./ledger.ts";

test("the shared Bun cache is bounded only when the project's last worker is idle", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const project = join(home.dir, "worktrees", ".cow", "project");
  const cache = join(project, ".bun-cache");
  try {
    for (const id of ["writer", "reader"]) {
      const cwd = join(project, id);
      mkdirSync(cwd, { recursive: true });
      storage.claim(cwd, "worktree", `session:${id}`);
      const env: Record<string, string> = {};
      addToPath(home.dir, env, cwd);
      expect(env.BUN_INSTALL_CACHE_DIR).toBe(cache);
    }
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "package"), Buffer.alloc(8192));
    await storage.pruneBunCaches(async () => false);
    await storage.pruneBunCaches(async (ids) => ids.includes("reader"), 1);
    storage.lease("session:writer", "build");
    await storage.pruneBunCaches(async () => false, 1);
    storage.release("build");
    expect(existsSync(join(cache, "package"))).toBe(true);
    await storage.pruneBunCaches(async () => false, 1);
    expect(existsSync(cache)).toBe(false);
    expect(existsSync(join(project, "reader"))).toBe(true);
    expect(storage.entry(cache)).toBeNull();
    const cwd = join(project, "writer");
    const custom = join(project, "custom");
    mkdirSync(custom);
    addToPath(home.dir, { BUN_INSTALL_CACHE_DIR: custom }, cwd);
    expect(storage.entry(custom)).toBeNull();
    expect(storage.entry(cache)).toBeNull();
    addToPath(home.dir, {}, cwd);
    renameSync(cache, join(project, "old"));
    symlinkSync(custom, cache);
    writeFileSync(join(custom, "keep"), Buffer.alloc(8192));
    await storage.pruneBunCaches(async () => false, 1);
    expect(existsSync(join(custom, "keep"))).toBe(true);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("an interrupted Bun cache rename must pass the project guards again", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const project = join(home.dir, "worktrees", ".cow", "project");
  const cache = join(project, ".bun-cache");
  const trash = join(project, ".fleetd-trash-old");
  const cwd = join(project, "worker");
  try {
    mkdirSync(cwd, { recursive: true });
    storage.claim(cwd, "worktree", "session:worker");
    addToPath(home.dir, {}, cwd);
    db.run("UPDATE storage_paths SET trash = ? WHERE path = ?", [trash, cache]);
    db.run("INSERT INTO storage_pending VALUES (?, ?)", [trash, JSON.stringify([cache])]);
    storage.lease("session:worker", "build");
    writeFileSync(join(cache, "installing"), Buffer.alloc(8192));
    await storage.reconcile();
    await storage.pruneBunCaches(async () => false, 1);
    expect(existsSync(join(cache, "installing"))).toBe(true);
    storage.release("build");
    await storage.pruneBunCaches(async () => false, 1);
    expect(existsSync(cache)).toBe(false);
    expect(db.query("SELECT * FROM storage_pending").all()).toEqual([]);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("cleanup samples large removals and bounds the receipt log without losing pending work", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  try {
    db.run("INSERT INTO storage_pending VALUES ('still-deleting', '[]')");
    const entry = { owner: "session:ended", kind: "worktree" } as const;
    storage.freed(entry, Array.from({ length: 20_000 }, (_, index) => `/build/${index}`));
    expect(db.query("SELECT count(*) FROM storage_freed").values()).toEqual([[8]]);
    db.run(`WITH RECURSIVE seq(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM seq WHERE id < 15000)
      INSERT INTO storage_freed SELECT 'session:old', 'scratch', 'old', 0 FROM seq`);
    storage.freed(entry, ["/newest"]);
    await storage.reconcile();
    expect(db.query("SELECT count(*) FROM storage_freed").values()).toEqual([[10_000]]);
    expect(db.query("SELECT path FROM storage_freed ORDER BY rowid DESC LIMIT 1").values()).toEqual([["/newest"]]);
    expect(db.query("SELECT trash FROM storage_pending").values()).toEqual([["still-deleting"]]);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test.each(["worktree", "scratch"] as const)("only retained worktrees prune setup outputs and sample across batches (%s)", async (kind) => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const path = join(home.dir, "tree");
  try {
    expect(Bun.spawnSync(["git", "init", "-q", path]).exitCode).toBe(0);
    storage.claim(path, kind, "session:ended");
    writeFileSync(join(path, ".gitignore"), "out-*\n");
    for (let index = 0; index < 130; index++) writeFileSync(join(path, `out-${index}`), "generated");
    await recordSetup(path, new Set());
    writeFileSync(join(path, "out-draft"), "unknown");
    expect((await checkOutputs(path)).held).toBe(true);
    expect(existsSync(join(path, "out-129"))).toBe(kind === "scratch");
    expect(db.query("SELECT count(*) FROM storage_freed").values()).toEqual([[kind === "scratch" ? 0 : 8]]);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("a worktree put off before the update is due once after it, and one put off since waits its time", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const path = join(home.dir, "tree");
  mkdirSync(path);
  db.run("CREATE TABLE storage_retry (owner TEXT PRIMARY KEY, retry_at INTEGER NOT NULL)");
  db.run("INSERT INTO storage_retry VALUES ('session:old', ?)", [Date.now() + 60 * 60_000]);
  try {
    let storage = new Storage(home.dir, ledgerOn(db));
    storage.db.run("INSERT INTO storage_paths(path, owner, kind, identity) VALUES (?, 'session:old', 'worktree', 'x')", [path]);
    expect(storage.sessions()).toEqual(["old"]);
    storage.deferScan("session:old", Date.now());
    await storage.close();
    storage = new Storage(home.dir, ledgerOn(db));
    expect(storage.sessions()).toEqual([]);
    await storage.close();
  } finally {
    db.close();
    home.done();
  }
});

/** What an agent's own installs, builds and tools leave in a worktree, all ignored by git. */
const REMADE = [
  "node_modules/left/index.js", "node_modules/left/package.json", "node_modules/left/dist/main.js", "node_modules/@scope/pkg/lib/a.js", "node_modules/left/node_modules/deep/index.js", "node_modules/.bin/left",
  "node_modules/.bun/left@1.0.0/node_modules/left/index.js", "node_modules/.cache/x.bin", "app/node_modules/left/index.js",
  "target/debug/tool", "venv/lib/mod.py", "lib/__pycache__/mod.cpython-313.pyc", "dist/index.js", "dist/assets/app-B21XIYbs.css", "dist/logo.png",
  "dist/Demo.app/Contents/Info.plist", "dist/index.html", "dist/tool", "app/.next/cache.bin", "test-results/.last-run.json", "generated/data.json",
];
/** What nothing makes again, as far as anyone can tell, in the same places. */
const WORK = [
  ".env", "app/.env.local", "data.sqlite", "target/debug/state.db", "dist/run.sqlite-wal", "venv/.env", "generated/seed.sql", "generated/take.webm",
  "recording.mp4", "test-results/flow.webm", "notes.txt", "dist/screenshot.png", "dist/report.json", "lib/dist/index.js",
  "target/report.md", "target/shots/shot.png", "dist/report.html", "dist/analyze.mjs", "dist/draft.ts", "dist/analyze", "venv/notes.md",
  "node_modules/left/dist/patched.js", "node_modules/unlocked/dist/index.js", "node_modules/loose.js", "node_modules/unlocked/index.js", "node_modules/left/patched.js", "node_modules/.cache/dev.sqlite",
];

const CONTENT: Record<string, string> = {
  "dist/logo.png": "the logo", "dist/tool": "\x7fELF", "node_modules/left/package.json": '{ "scripts": { "build": "tool" } }',
};

function leftovers(path: string, files: string[]) {
  for (const file of files) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), CONTENT[file] ?? `made: ${file}`, { mode: 0o755 });
    // Work comes long after the install and the build.
    if (WORK.includes(file)) utimesSync(join(path, file), new Date(), new Date(Date.now() + 600_000));
  }
}

async function finished(run: (path: string) => Promise<void>) {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const path = join(home.dir, "tree");
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-C", path, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).exitCode).toBe(0);
  try {
    mkdirSync(join(path, "app"), { recursive: true });
    git("init", "-q");
    writeFileSync(join(path, ".gitignore"), [...REMADE, ...WORK, "target", "venv"].map((file) => `/${file}`).join("\n"));
    writeFileSync(join(path, ".gitattributes"), "/generated/** linguist-generated\n");
    writeFileSync(join(path, "logo.png"), "the logo");
    writeFileSync(join(path, "bun.lock"), '{ "packages": { "left": ["left@1.0.0"], "@scope/pkg": ["@scope/pkg@1.0.0"], "left/deep": ["deep@2.0.0"] } }');
    for (const dir of [".", "app"]) writeFileSync(join(path, dir, "package.json"), '{ "scripts": { "build": "tool" } }');
    git("add", ".");
    git("commit", "-qm", "init");
    storage.claim(path, "worktree", "session:ended");
    leftovers(path, REMADE);
    writeFileSync(join(path, "target/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n# cargo's");
    mkdirSync(join(path, "target/debug/.fingerprint"));
    writeFileSync(join(path, "venv/pyvenv.cfg"), "home = /usr/bin");
    await run(path);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
}

test("packages, build output and caches a finished agent made don't hold its worktree", () => finished(async (path) => {
  const outputs = await checkOutputs(path);
  expect(outputs.held).toBe(false);
  // Only a target exactly as fleetd left it goes on to the next reader.
  expect(outputs.warm).toBe(false);
}));

test("a kept worktree gives those back and keeps every file nothing makes again", () => finished(async (path) => {
  leftovers(path, WORK);
  expect((await checkOutputs(path)).held).toBe(true);
  for (const file of WORK) expect([file, readFileSync(join(path, file), "utf8")]).toEqual([file, `made: ${file}`]);
  expect(REMADE.filter((file) => existsSync(join(path, file)))).toEqual([]);
}));

test.each(WORK)("%s alone holds a finished worktree", (file) => finished(async (path) => {
  leftovers(path, [file]);
  expect((await checkOutputs(path)).held).toBe(true);
  expect(existsSync(join(path, file))).toBe(true);
}));

test("a clean-up cut short leaves nothing its next try can't recognise", () => finished(async (path) => {
  leftovers(path, Array.from({ length: 200 }, (_, index) => `target/debug/${index}`));
  const woken = new AbortController();
  await expect(checkOutputs(path, path, true, () => woken.abort(), woken.signal)).rejects.toThrow();
  expect(existsSync(join(path, "target/CACHEDIR.TAG"))).toBe(true);
  expect((await checkOutputs(path)).held).toBe(false);
}));

test.each(["untouched", "edited", "added", "committed"])("a repository the repo's own script fetched into a finished worktree: %s", (kind) => finished(async (path) => {
  const from = join(dirname(path), "from");
  const clone = join(path, "target/debug/fetched");
  const git = (dir: string, ...args: string[]) => {
    const done = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    expect(done.exitCode).toBe(0);
    return done.stdout.toString();
  };
  mkdirSync(from);
  git(from, "init", "-q");
  writeFileSync(join(from, "lib.rs"), "theirs");
  git(from, "add", ".");
  git(from, "commit", "-qm", "theirs");
  git(from, "clone", "-q", "--depth", "1", `file://${from}`, clone);
  // The script puts its patches on the commit, then notes the tree.
  writeFileSync(join(clone, "lib.rs"), "patched");
  git(clone, "add", ".");
  writeFileSync(join(clone, ".git/fleetd-tree"), git(clone, "write-tree"));
  if (kind === "edited") writeFileSync(join(clone, "lib.rs"), "the agent");
  if (kind === "added") writeFileSync(join(clone, "new.rs"), "the agent");
  if (kind === "committed") git(clone, "commit", "-qm", "the agent");
  expect((await checkOutputs(path)).held).toBe(kind !== "untouched");
  expect((await checkOutputs(path, path, true)).held).toBe(kind !== "untouched");
  expect(existsSync(join(clone, "lib.rs"))).toBe(true);
}));

test("a repository in an ignored folder holds a finished worktree, which still gives its packages back", () => finished(async (path) => {
  expect(Bun.spawnSync(["git", "init", "-q", join(path, "target/clone")]).exitCode).toBe(0);
  writeFileSync(join(path, "target/clone/draft"), "only copy");
  expect((await checkOutputs(path)).held).toBe(true);
  expect(readFileSync(join(path, "target/clone/draft"), "utf8")).toBe("only copy");
  expect(REMADE.filter((file) => existsSync(join(path, file)))).toEqual([]);
}));

test("a worktree whose agent may come back keeps the packages it installed itself", () => finished(async (path) => {
  await checkOutputs(path, path, true, undefined, undefined, false);
  expect(REMADE.filter((file) => !existsSync(join(path, file)))).toEqual([]);
}));

test("setup's files are fingerprinted behind the agent's start, and one the agent changed meanwhile is never setup's", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const path = join(home.dir, "tree");
  const store = join(home.dir, "store");
  const recorded = () => db.query("SELECT count(*) FROM storage_outputs").values()[0]![0];
  try {
    expect(Bun.spawnSync(["git", "init", "-q", path]).exitCode).toBe(0);
    storage.claim(path, "worktree", "session:s");
    writeFileSync(join(path, ".gitignore"), "out-*\n");
    const before = (await beforeSetup(path))!;
    for (let index = 0; index < 1000; index++) writeFileSync(join(path, `out-${index}`), "generated");
    // As a package store's file, linked into the worktree.
    writeFileSync(store, "package");
    linkSync(store, join(path, "out-linked"));
    // A time that can be put back to the nanosecond.
    for (const file of [store, join(path, "out-998")]) utimesSync(file, 1_700_000_000, 1_700_000_000);
    await Bun.sleep(20);
    await recordSetup(path, before);
    expect(recorded()).toBe(0);
    // Until setup's files are being read, where that can be seen: the last of them are changed under the reader.
    const reading = () => process.platform === "linux" && readdirSync("/proc/self/fd").some((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`).startsWith(`${path}/out-`);
      } catch {
        return false;
      }
    });
    while (!reading() && !recorded()) await Bun.sleep(1);
    // The agent is at work: files edited with their old time put back, one of them a package's that another worktree links
    // just then, one replaced, one new.
    for (const [name, text] of [["out-998", "the agent"], ["out-linked", "patched"]] as const) {
      const { atime, mtime } = statSync(join(path, name));
      writeFileSync(join(path, name), text);
      utimesSync(join(path, name), atime, mtime);
    }
    writeFileSync(join(home.dir, "moved"), "the agent");
    renameSync(join(home.dir, "moved"), join(path, "out-999"));
    writeFileSync(join(path, "out-new"), "the agent");
    linkSync(store, join(home.dir, "other"));
    // A check of the files waits for the fingerprints.
    expect((await checkOutputs(path, path, true)).held).toBe(true);
    expect(recorded()).toBe(1);
    expect(readdirSync(path).filter((name) => name.startsWith("out-")).sort()).toEqual(["out-998", "out-999", "out-linked", "out-new"]);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("a bind mount holds the whole checkout but not a similarly named one", () => {
  expect(mountedUnder("/work/devbox", ["/work/devbox/data"])).toBe(true);
  expect(mountedUnder("/work/devbox", ["/work/devbox-2/data"])).toBe(false);
});

test.if(process.platform === "linux" || process.platform === "darwin")("a detached build holds its parent scratch but not a sibling with a common prefix", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const scratch = join(home.dir, "tmp-build");
  const sibling = join(home.dir, "tmp");
  const nested = join(scratch, "private");
  mkdirSync(nested, { recursive: true });
  mkdirSync(sibling);
  storage.claim(scratch, "scratch", "session:build");
  storage.claim(sibling, "scratch", "session:other");
  const job = Bun.spawn([process.execPath, "-e", 'console.log("ready"); await Bun.stdin.text()'], {
    cwd: home.dir, env: { HOME: nested, TMPDIR: nested }, stdin: "pipe", stdout: "pipe", detached: true,
  });
  try {
    expect((await job.stdout.getReader().read()).done).toBe(false);
    expect(await storage.dropScratch("session:other")).toBe(true);
    expect(await storage.dropScratch("session:build")).toBe(false);
    expect(existsSync(nested)).toBe(true);
  } finally {
    job.stdin.end();
    await job.exited;
    await storage.close();
    db.close();
    home.done();
  }
});

test("a container gone between Docker's listing and its inspect holds nothing; any other failed inspect keeps the directory", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const saved = process.env.PATH;
  const dir = join(home.dir, "worker");
  try {
    mkdirSync(join(dir, "data"), { recursive: true });
    storage.claim(dir, "scratch", "session:ended");
    process.env.PATH = `${home.dir}:${saved}`;
    writeFileSync(join(home.dir, "ps"), `#!/bin/sh\necho '1 0 init'\necho '${process.pid} 1 bun'\necho '41 1 containerd'\necho '42 41 containerd-shim'\n`, { mode: 0o755 });
    const inspect = (script: string) =>
      writeFileSync(join(home.dir, "docker"), `#!/bin/sh\nif [ "$1" = ps ]; then echo aaa; echo bbb; exit 0; fi\n${script}\n`, { mode: 0o755 });
    const held = `echo '${JSON.stringify([{ Type: "bind", Source: join(dir, "data") }])}'`;
    const lost = (id: string) => `echo 'error: no such object: ${id}' >&2`;
    for (const [script, why] of [
      // The one still there is looked at.
      [`${held}; ${lost("bbb")}; exit 1`, "mounted"],
      // Docker failed on the other one.
      [`echo '[]'; echo 'permission denied' >&2; exit 1`, "verify storage with docker"],
      [`${lost("aaa")}; echo 'Error response from daemon: context deadline exceeded' >&2; exit 1`, "verify storage with docker"],
      [`echo '[]'; ${lost("ccc")}; exit 1`, "verify storage with docker"],
      ["exit 1", "verify storage with docker"],
      // One of the two is neither shown nor gone.
      [`${lost("aaa")}; exit 1`, "Incomplete Docker mount inventory"],
      ["echo '[]'", "Incomplete Docker mount inventory"],
    ] as const) {
      inspect(script);
      await expect(storage.dropScratch("session:ended")).rejects.toThrow(why);
      expect(existsSync(dir)).toBe(true);
    }
    inspect(`${lost("aaa")}; echo 'Error response from daemon: No such container: bbb' >&2; exit 1`);
    await protectStorage(dir);
    inspect(`echo '[]'; echo; ${lost("bbb")}; exit 1`);
    await storage.dropScratch("session:ended");
    expect(existsSync(dir)).toBe(false);
  } finally {
    process.env.PATH = saved;
    await storage.close();
    db.close();
    home.done();
  }
});

test("an unavailable Docker API keeps possible bind holders but an unrelated QEMU guest permits cleanup", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const saved = process.env.PATH;
  const dir = join(home.dir, "worker");
  try {
    mkdirSync(dir);
    storage.claim(dir, "scratch", "session:ended");
    process.env.PATH = `${home.dir}:${saved}`;
    const docker = join(home.dir, "docker");
    const ps = join(home.dir, "ps");
    const idle = `#!/bin/sh\necho '1 0 init'\necho '${process.pid} 1 bun'\n`;
    writeFileSync(docker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await protectStorage(dir);
    writeFileSync(docker, "#!/bin/sh\necho 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' >&2\nexit 1\n");
    writeFileSync(ps, `${idle}echo '42 1 qemu-system-x86'\n`, { mode: 0o755 });
    await protectStorage(dir);
    for (const snapshot of [
      ...(process.platform === "darwin" ? [
        `${idle}echo '42 1 /Applications/Docker.app/Contents/MacOS/com.docker.backend'`,
        `${idle}echo '42 1 com.docker.virtualization'`,
      ] : [
        `${idle}echo '42 41 containerd-shim'\necho '41 1 containerd'`,
        `${idle}echo '42 1 containerd-shim'`,
        `${idle}echo '42 41 containerd-shim'`,
        `${idle}echo '41 1 dockerd'\necho '42 41 runc'`,
      ]),
      "#!/bin/sh\necho '42 1 bun'",
      "#!/bin/sh\nexit 1",
    ]) {
      writeFileSync(ps, snapshot, { mode: 0o755 });
      await expect(storage.dropScratch("session:ended")).rejects.toThrow("verify storage with docker");
      expect(existsSync(dir)).toBe(true);
    }
    writeFileSync(ps, `${idle}echo '41 1 emulator'\necho '42 41 runc'\necho '43 1 hyperkit'\necho '44 1 com.apple.Virtualization.VirtualMachine'\n`);
    await protectStorage(dir);
    mkdirSync(join(dir, "data"));
    writeFileSync(docker, `#!/bin/sh\nif [ "$1" = ps ]; then echo running; else echo '${JSON.stringify([{ Type: "bind", Source: join(dir, "data") }])}'; fi\n`);
    await expect(storage.dropScratch("session:ended")).rejects.toThrow("mounted");
    writeFileSync(docker, "#!/bin/sh\necho 'permission denied' >&2\nexit 1\n");
    if (process.platform === "linux") {
      for (const backend of ["com.docker.back", "com.docker.backend"]) {
        writeFileSync(ps, `${idle}echo '41 1 ${backend}'\necho '42 41 qemu-system-x86'\n`);
        await expect(storage.dropScratch("session:ended")).rejects.toThrow("verify storage with docker");
        expect(existsSync(join(dir, "data"))).toBe(true);
      }
    }
    writeFileSync(ps, `${idle}echo '42 1 qemu-system-x86'\n`);
    await storage.dropScratch("session:ended");
    expect(existsSync(dir)).toBe(false);
  } finally {
    process.env.PATH = saved;
    await storage.close();
    db.close();
    home.done();
  }
});

test("ignored holds expire in seven days, never while leased", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  try {
    const week = 7 * 24 * 60 * 60_000;
    expect(storage.releaseIgnored("session:older", 0)).toBe(false);
    expect(storage.releaseIgnored("session:older", week - 1)).toBe(false);
    storage.lease("session:older", "mac:live");
    expect(storage.releaseIgnored("session:older", week)).toBe(false);
    storage.release("mac:live");
    expect(storage.releaseIgnored("session:older", week)).toBe(true);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("a local repository holds both scratch and home until its work is backed up", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  try {
    const path = join(home.dir, "scratch");
    const folder = join(home.dir, "home");
    const nested = join(path, "repo");
    const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@devbox.test", ...args]).exitCode).toBe(0);
    git("init", "-qb", "main", nested);
    git("-C", nested, "commit", "-qm", "local", "--allow-empty");
    mkdirSync(folder);
    storage.claim(path, "scratch", "session:ended");
    storage.claim(folder, "home", "session:ended");
    await expect(storage.dropScratch("session:ended")).rejects.toThrow("verified backup");
    expect(existsSync(folder)).toBe(true);
    expect(existsSync(nested)).toBe(true);
    git("init", "--bare", join(home.dir, "remote.git"));
    git("-C", nested, "remote", "add", "origin", join(home.dir, "remote.git"));
    git("-C", nested, "push", "origin", "main");
    writeFileSync(join(nested, ".git/info/exclude"), "draft\n");
    const draft = join(nested, "draft");
    writeFileSync(draft, "unknown");
    await expect(storage.dropScratch("session:ended")).rejects.toThrow("verified backup");
    db.run("UPDATE storage_ignored SET ended = 0");
    await storage.dropScratch("session:ended");
    expect(existsSync(nested)).toBe(false);
    expect(db.query("SELECT path FROM storage_freed WHERE owner = 'session:ended' ORDER BY path").values()).toEqual([[folder], [path], [draft]]);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("dirty and unpushed repositories keep the entire scratch, including backed-up clones", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const scratch = join(home.dir, "scratch");
  const owner = "session:done";
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@devbox.test", ...args]).exitCode).toBe(0);
  try {
    const remote = join(home.dir, "remote.git");
    const clean = join(scratch, "clean");
    const dirty = join(scratch, "group", "dirty");
    const unpushed = join(scratch, "unpushed");
    git("init", "--bare", "-b", "main", remote);
    git("clone", remote, clean);
    git("-C", clean, "commit", "-qm", "published", "--allow-empty");
    git("-C", clean, "push", "origin", "main");
    git("clone", remote, dirty);
    writeFileSync(join(dirty, "draft"), "only copy");
    git("clone", remote, unpushed);
    git("-C", unpushed, "checkout", "-qb", "local");
    git("-C", unpushed, "commit", "-qm", "local", "--allow-empty");
    git("-C", unpushed, "checkout", "-q", "main");
    writeFileSync(join(scratch, "build.log"), "old");
    storage.claim(scratch, "scratch", owner);
    storage.lease(owner, "live");
    await expect(storage.dropScratch(owner)).rejects.toThrow();
    expect(existsSync(clean)).toBe(true);
    storage.release("live");
    await expect(storage.dropScratch(owner)).rejects.toThrow("verified backup");
    expect(existsSync(clean)).toBe(true);
    expect(existsSync(join(scratch, "build.log"))).toBe(true);
    expect(readFileSync(join(dirty, "draft"), "utf8")).toBe("only copy");
    git("-C", unpushed, "rev-parse", "--verify", "refs/heads/local");
    expect(storage.entry(scratch)?.owner).toBe(owner);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test.each(["local commit", "dirty sibling", "clean"])("a shared clone keeps its sibling object store and unpublished parent (%s)", async (layout) => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const scratch = join(home.dir, "scratch");
  const remote = join(home.dir, "remote.git");
  const source = join(scratch, "source");
  const saved = join(scratch, "saved");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@devbox.test", ...args]);
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    git("init", "--bare", "-b", "main", remote);
    git("clone", remote, source);
    git("-C", source, "commit", "--allow-empty", "-qm", "upstream");
    git("-C", source, "push", "origin", "main");
    git("-C", source, "commit", "--allow-empty", "-qm", "local");
    git("clone", "--shared", source, saved);
    git("-C", source, "reset", "--hard", "origin/main");
    if (layout === "local commit") git("-C", saved, "commit", "--allow-empty", "-qm", "wip");
    if (layout === "dirty sibling") {
      const dirty = join(scratch, "dirty");
      git("clone", remote, dirty);
      writeFileSync(join(dirty, "draft"), "only copy");
    }
    storage.claim(scratch, "scratch", "session:ended");
    await expect(storage.dropScratch("session:ended")).rejects.toThrow("verified backup");
    expect(git("-C", saved, "log", "--format=%s")).toBe(layout === "local commit" ? "wip\nlocal\nupstream" : "local\nupstream");
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("a repository keeps drafts in a sibling selected by core.worktree", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const scratch = join(home.dir, "scratch");
  const repo = join(scratch, "checkout");
  const work = join(scratch, "work");
  try {
    mkdirSync(work, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", repo, "config", "core.worktree", work]).exitCode).toBe(0);
    writeFileSync(join(work, "draft"), "only copy");
    expect(Bun.spawnSync(["git", "-C", repo, "status", "--porcelain"]).stdout.toString().trim()).toBe("?? draft");
    storage.claim(scratch, "scratch", "session:ended");
    await expect(storage.dropScratch("session:ended")).rejects.toThrow("verified backup");
    expect(readFileSync(join(work, "draft"), "utf8")).toBe("only copy");
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test.each(["git-new-workdir", "home first", "scratch first"])("a retained checkout keeps symlinked Git data (%s)", async (layout) => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const scratch = join(home.dir, "scratch");
  const repo = join(scratch, "checkout");
  const shared = layout === "git-new-workdir" ? join(scratch, "shared") : join(home.dir, "agent-home");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=test", "-c", "user.email=test@devbox.test", ...args]);
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    mkdirSync(repo, { recursive: true });
    mkdirSync(shared);
    git("init", "-qb", "main");
    git("commit", "--allow-empty", "-qm", "unpublished");
    const entries = layout === "git-new-workdir" ? ["objects", "refs", "config"] : ["objects"];
    for (const name of entries) {
      const source = join(repo, ".git", name);
      renameSync(source, join(shared, name));
      symlinkSync(join(shared, name), source);
    }
    writeFileSync(join(scratch, "build.log"), "old");
    writeFileSync(join(repo, "draft"), "only copy");
    git("add", "draft");
    expect(git("log", "-1", "--format=%s")).toBe("unpublished");
    if (layout === "home first") storage.claim(shared, "home", "session:ended");
    storage.claim(scratch, "scratch", "session:ended");
    if (layout === "scratch first") storage.claim(shared, "home", "session:ended");
    await expect(storage.dropScratch("session:ended")).rejects.toThrow("verified backup");
    expect(git("log", "-1", "--format=%s")).toBe("unpublished");
    expect(git("show", ":draft")).toBe("only copy");
    expect(existsSync(join(scratch, "build.log"))).toBe(true);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("a retained repository keeps read-only siblings and links untouched", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  const scratch = join(home.dir, "scratch");
  const cache = join(scratch, "cache");
  const external = join(home.dir, "external");
  try {
    const repo = join(scratch, "keep");
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    writeFileSync(join(repo, "draft"), "only copy");
    mkdirSync(cache);
    writeFileSync(external, "keep", { mode: 0o444 });
    linkSync(external, join(cache, "module"));
    symlinkSync(home.dir, join(cache, "outside"));
    symlinkSync(home.dir, join(scratch, "outside"));
    chmodSync(cache, 0o555);
    storage.claim(scratch, "scratch", "session:ended");
    await expect(storage.dropScratch("session:ended")).rejects.toThrow("verified backup");
    expect(statSync(cache).mode & 0o777).toBe(0o555);
    expect(existsSync(join(scratch, "outside"))).toBe(true);
    expect(statSync(external).mode & 0o777).toBe(0o444);
    expect(readFileSync(join(repo, "draft"), "utf8")).toBe("only copy");
  } finally {
    if (existsSync(cache)) chmodSync(cache, 0o755);
    await storage.close();
    db.close();
    home.done();
  }
});

test("scratch with a Git file keeps siblings that may hold its repository", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  try {
    const scratch = join(home.dir, "scratch");
    const checkout = join(scratch, "checkout");
    const admin = join(scratch, "admin");
    mkdirSync(checkout, { recursive: true });
    mkdirSync(admin);
    writeFileSync(join(checkout, ".git"), "gitdir: ../admin\n");
    writeFileSync(join(admin, "index"), "only copy");
    storage.claim(scratch, "scratch", "session:ended");
    await expect(storage.dropScratch("session:ended")).rejects.toThrow("verified backup");
    expect(readFileSync(join(admin, "index"), "utf8")).toBe("only copy");
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("read-only scratch goes without changing an external hard link or following a directory link", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  try {
    const dir = join(home.dir, "scratch");
    const nested = join(dir, "extension");
    const other = join(home.dir, "tool");
    mkdirSync(nested, { recursive: true });
    writeFileSync(other, "keep", { mode: 0o444 });
    linkSync(other, join(nested, "tool"));
    symlinkSync(home.dir, join(nested, "outside"));
    chmodSync(nested, 0o555);
    storage.claim(dir, "scratch", "session:ended");
    await storage.erase(dir);
    expect(existsSync(dir)).toBe(false);
    expect(statSync(other).mode & 0o777).toBe(0o444);
    expect(storage.entries()).toHaveLength(0);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("the cleanup scan yields for disk reads and does not forget a replacement claimed meanwhile", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  try {
    const dir = join(home.dir, "scratch");
    mkdirSync(dir);
    storage.claim(dir, "scratch", "session:ended");
    renameSync(dir, join(home.dir, "old"));
    const scan = storage.reconcile();
    expect(storage.entry(dir)?.owner).toBe("session:ended");
    storage.forget(dir);
    mkdirSync(dir);
    storage.claim(dir, "scratch", "session:live");
    await scan;
    expect(storage.entry(dir)?.owner).toBe("session:live");
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("the node retries an interrupted removal, not a new occupant or an unregistered sibling", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  try {
    const dir = join(home.dir, "scratch");
    const trash = join(home.dir, ".fleetd-trash-old");
    const other = join(home.dir, "0123456789abcdef");
    mkdirSync(dir);
    mkdirSync(other);
    storage.claim(dir, "scratch", "session:ended");
    db.run("UPDATE storage_paths SET trash = ?", [trash]);
    db.run("INSERT INTO storage_pending VALUES (?, ?)", [trash, JSON.stringify([dir])]);
    renameSync(dir, trash);
    mkdirSync(dir);
    await storage.reconcile();
    expect(existsSync(trash)).toBe(false);
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(storage.entries()).toHaveLength(0);
    expect(db.query("SELECT path FROM storage_freed").values()).toEqual([[dir]]);
    storage.claim(dir, "home", "session:live");
    renameSync(dir, trash);
    symlinkSync(other, dir);
    await expect(storage.erase(dir)).rejects.toThrow("owned directory");
    expect(existsSync(other)).toBe(true);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("a folder of another user's files is tried once, named for a person, and forgotten once they deleted it", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  let tries = 0;
  const storage = new Storage(home.dir, ledgerOn(db), async (path) => {
    tries++;
    throw Object.assign(new Error(`EACCES: permission denied, rmdir '${path}'`), { code: "EACCES" });
  });
  const told = () => (readLoad([], home.dir)?.disk as NodeDisk).undeletable;
  try {
    const dir = join(home.dir, "scratch");
    mkdirSync(dir);
    storage.claim(dir, "scratch", "session:ended");
    await storage.erase(dir);
    const [trash] = storage.undeletable();
    expect([existsSync(dir), existsSync(trash!)]).toEqual([false, true]);
    expect(told()).toEqual([trash!]);
    await storage.reconcile();
    await storage.reconcile();
    expect(tries).toBe(1);
    rmdirSync(trash!);
    await storage.reconcile();
    expect(storage.undeletable()).toEqual([]);
    expect(storage.entries()).toEqual([]);
    expect(told()).toBeUndefined();
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("a folder moved out of the way before a crash is found again, and its receipt goes with its rows or not at all", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, ledgerOn(db));
  try {
    const dir = join(home.dir, "scratch");
    const trash = join(home.dir, ".fleetd-trash-moved");
    const other = join(home.dir, ".fleetd-trash-other");
    mkdirSync(dir);
    mkdirSync(other);
    storage.claim(dir, "scratch", "session:ended");
    // The move is on the disk; what the node wrote down of it isn't.
    renameSync(dir, trash);
    db.run("CREATE TRIGGER refuse BEFORE DELETE ON storage_paths BEGIN SELECT RAISE(ABORT, 'refused'); END");
    await storage.reconcile();
    expect([existsSync(trash), existsSync(other)]).toEqual([false, true]);
    expect(storage.entries().map((entry) => entry.trash)).toEqual([trash]);
    expect(db.query("SELECT path FROM storage_freed").values()).toEqual([]);
    db.run("DROP TRIGGER refuse");
    await storage.reconcile();
    expect(storage.entries()).toEqual([]);
    expect(db.query("SELECT count(*) FROM storage_freed").values()).toEqual([[1]]);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("restart releases the previous node's disposable storage, never a leased folder or a checkout", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const first = new Storage(home.dir, ledgerOn(db));
  for (const kind of ["worktree", "scratch", "profile", "transfer", "held-profile"] as const) {
    const path = join(home.dir, kind);
    mkdirSync(path);
    first.claim(path, kind, `session:${kind}`);
  }
  first.lease("session:scratch", "job:1");
  await first.close();
  const next = new Storage(home.dir, ledgerOn(db));
  try {
    await next.setAside();
    await next.reconcile();
    expect(next.sessions().sort()).toEqual(["held-profile", "worktree"]);
    await expect(next.erase(join(home.dir, "scratch"))).rejects.toThrow("held");
    await expect(next.erase(join(home.dir, "worktree"))).rejects.toThrow("held");
    next.retire("session:scratch", ["first", "successor"]);
    await next.releaseRetired(() => false);
    expect(existsSync(join(home.dir, "scratch"))).toBe(true);
    next.release("job:1");
    await next.releaseRetired((id) => id === "successor");
    expect(existsSync(join(home.dir, "scratch"))).toBe(true);
    await next.releaseRetired(() => false);
    expect(next.sessions().sort()).toEqual(["held-profile", "worktree"]);
  } finally {
    await next.close();
    db.close();
    home.done();
  }
});

test("a recording stays through a failed upload; restart finds it without a time threshold", async () => {
  const home = tempHome();
  const root = join(home.dir, "browser", "recordings");
  const dir = join(root, "recording");
  const db = new Database(":memory:");
  const first = new Storage(home.dir, ledgerOn(db));
  await writeMeta(dir, { sessionId: "recording", kind: "browser", threadId: "agent", cwd: root, purpose: "test", startedAt: new Date(0).toISOString(), credentialsFilled: 0 });
  writeFileSync(join(dir, "actions.jsonl"), "{}");
  expect(await waitingIn(root, [], 1)).toEqual([]);
  await first.close();
  const next = new Storage(home.dir, ledgerOn(db));
  try {
    expect(await waitingIn(root, ["recording"], 2)).toEqual([]);
    expect(await waitingIn(root, [], 3)).toEqual([dir]);
    await expect(upload(async () => { throw new Error("offline"); }, dir)).rejects.toThrow("offline");
    expect(next.entry(dir)?.kind).toBe("recording");
    await upload(async (_thread, _cwd, _op, args) => ({ bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length }), dir);
    expect(existsSync(dir)).toBe(false);
  } finally {
    await next.close();
    db.close();
    home.done();
  }
});
