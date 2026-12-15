import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Storage } from "../../src/node/storage.ts";
import { mountedUnder, runningContainers } from "../../src/node/storage_guard.ts";
import { upload, waitingIn, writeMeta } from "../../src/node/browser/record.ts";
import { tempHome } from "../helpers.ts";

test("an unavailable Docker socket does not block unrelated cleanup; failed inspections still do", () => {
  for (const error of ["permission denied while trying to connect to the Docker daemon socket", "Cannot connect to the Docker daemon", "connect: connection refused"]) {
    expect(runningContainers({ error, stdout: "" })).toEqual([]);
  }
  expect(runningContainers({ stdout: "first\nsecond\n" })).toEqual(["first", "second"]);
  expect(() => runningContainers({ error: "server error", stdout: "" })).toThrow("verify storage");
});

test("a bind mount holds the whole checkout but not a similarly named one", () => {
  expect(mountedUnder("/work/devbox", ["/work/devbox/data"])).toBe(true);
  expect(mountedUnder("/work/devbox", ["/work/devbox-2/data"])).toBe(false);
});

test("an ended task's nested local repository survives independently of its other disposable files", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, db);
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
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(nested)).toBe(true);
    git("init", "--bare", join(home.dir, "remote.git"));
    git("-C", nested, "remote", "add", "origin", join(home.dir, "remote.git"));
    git("-C", nested, "push", "origin", "main");
    await storage.dropScratch("session:ended");
    expect(existsSync(nested)).toBe(false);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
});

test("read-only scratch goes without changing an external hard link or following a directory link", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, db);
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

test("the node retries an interrupted removal, not a new occupant or an unregistered sibling", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, db);
  try {
    const dir = join(home.dir, "scratch");
    const trash = join(home.dir, ".fleetd-trash-old");
    const other = join(home.dir, "0123456789abcdef");
    mkdirSync(dir);
    mkdirSync(other);
    storage.claim(dir, "scratch", "session:ended");
    db.run("UPDATE storage_paths SET trash = ?", [trash]);
    renameSync(dir, trash);
    mkdirSync(dir);
    await storage.reconcile(true);
    expect(existsSync(trash)).toBe(false);
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(storage.entries()).toHaveLength(0);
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

test("restart releases the previous node's disposable storage, never a leased folder or a checkout", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const first = new Storage(home.dir, db);
  for (const kind of ["worktree", "scratch", "profile", "transfer", "held-profile"] as const) {
    const path = join(home.dir, kind);
    mkdirSync(path);
    first.claim(path, kind, `session:${kind}`);
  }
  first.lease("session:scratch", "job:1");
  await first.close();
  const next = new Storage(home.dir, db);
  try {
    await next.reconcile(true);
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
  const first = new Storage(home.dir, db);
  writeMeta(dir, { sessionId: "recording", kind: "browser", threadId: "agent", cwd: root, purpose: "test", startedAt: new Date(0).toISOString(), credentialsFilled: 0 });
  writeFileSync(join(dir, "actions.jsonl"), "{}");
  expect(waitingIn(root, [], 1)).toEqual([]);
  await first.close();
  const next = new Storage(home.dir, db);
  try {
    expect(waitingIn(root, ["recording"], 2)).toEqual([]);
    expect(waitingIn(root, [], 3)).toEqual([dir]);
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
