import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Storage } from "../../src/node/storage.ts";
import { dockerBinds, mountedUnder, runningContainers } from "../../src/node/storage_guard.ts";
import { upload, waitingIn, writeMeta } from "../../src/node/browser/record.ts";
import { tempHome } from "../helpers.ts";

test("an unavailable Docker socket does not block unrelated cleanup; failed inspections still do", () => {
  for (const error of ["permission denied while trying to connect to the Docker daemon socket", "Cannot connect to the Docker daemon", "connect: connection refused"]) {
    expect(runningContainers({ error, stdout: "" })).toBeUndefined();
  }
  expect(runningContainers({ stdout: "first\nsecond\n" })).toEqual(["first", "second"]);
  expect(() => runningContainers({ error: "server error", stdout: "" })).toThrow("verify storage");
});

test("a bind mount holds the whole checkout but not a similarly named one", () => {
  expect(mountedUnder("/work/devbox", ["/work/devbox/data"])).toBe(true);
  expect(mountedUnder("/work/devbox", ["/work/devbox-2/data"])).toBe(false);
});

test("the last successful Docker inventory protects only known mounts across an outage and restart", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const first = new Storage(home.dir, db);
  const saved = process.env.PATH;
  const bind = join(home.dir, "worker", "data");
  try {
    process.env.PATH = `${home.dir}:${saved}`;
    const docker = join(home.dir, "docker");
    writeFileSync(docker, `#!/bin/sh\nif [ "$1" = ps ]; then echo running; else echo '${JSON.stringify([{ Type: "bind", Source: bind }])}'; fi\n`, { mode: 0o755 });
    expect(await dockerBinds(db, true)).toEqual([bind]);
    await first.close();
    const next = new Storage(home.dir, db);
    writeFileSync(docker, "#!/bin/sh\necho 'connect: connection refused' >&2\nexit 1\n");
    const held = await dockerBinds(db, true);
    expect(mountedUnder(join(home.dir, "worker"), held)).toBe(true);
    expect(mountedUnder(join(home.dir, "other"), held)).toBe(false);
    expect(await dockerBinds(db, false)).toEqual([bind]);
    writeFileSync(docker, "#!/bin/sh\nexit 0\n");
    expect(await dockerBinds(db, true)).toEqual([]);
    expect(await dockerBinds(db, false)).toEqual([]);
    await next.close();
  } finally {
    process.env.PATH = saved;
    await first.close();
    db.close();
    home.done();
  }
});

test("ignored holds expire in seven days or oldest first under pressure, skipping leased owners", async () => {
  const home = tempHome();
  const db = new Database(":memory:");
  const storage = new Storage(home.dir, db);
  try {
    for (const id of ["older", "newer"]) {
      const path = join(home.dir, id);
      mkdirSync(path);
      storage.claim(path, "worktree", `session:${id}`);
      expect(storage.releaseIgnored(`session:${id}`, id === "older" ? 0 : 1)).toBe(false);
    }
    expect(storage.sessions(1, 2, true)).toEqual(["older"]);
    storage.lease("session:older", "mac:live");
    expect(storage.sessions(1, 2, true)).toEqual(["newer"]);
    expect(storage.releaseIgnored("session:older", 2)).toBe(false);
    expect(storage.releaseIgnored("session:newer", 2)).toBe(true);
    storage.sessions(1, 3);
    storage.release("mac:live");
    const week = 7 * 24 * 60 * 60_000;
    expect(storage.releaseIgnored("session:older", week - 1)).toBe(false);
    expect(storage.releaseIgnored("session:older", week)).toBe(true);
  } finally {
    await storage.close();
    db.close();
    home.done();
  }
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
