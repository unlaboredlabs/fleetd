import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, closeSync, constants, copyFileSync, Dirent, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Incoming } from "../src/managed/hands/in.ts";
import * as libc from "../src/managed/hands/libc.ts";
import { FOLDER_LIMIT_MS, NAMED, Notices, WRITTEN } from "../src/managed/hands/notices.ts";
import { hashBytes, hashOf, outgoing } from "../src/managed/hands/out.ts";
import { launchHere, type Launch } from "../src/managed/hands/run.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import type { Entry, Lot } from "../src/shared/managed/files.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { FakeKeeper, link } from "./fake-managed.ts";
import { tempHome, waitFor } from "./helpers.ts";
import { done, OK, setup, useCgroup } from "./managed_hands_kit.ts";

const errno = (code: string, msg = code) => Object.assign(new Error(msg), { code });

/** Injects a failure on RENAME_EXCHANGE while forwarding NOREPLACE and other calls to the real syscall. */
function failExchange(code: string) {
  const real = libc.rename;
  let exchangeCalls = 0;
  let active = true;
  const spy = spyOn(libc, "rename").mockImplementation((from, to, flags) => {
    if (flags === libc.EXCHANGE) {
      exchangeCalls++;
      if (active) throw errno(code, `rename ${from} -> ${to}: ${code}`);
    }
    return real(from, to, flags);
  });
  return {
    spy,
    calls: () => exchangeCalls,
    setActive: (v: boolean) => {
      active = v;
    },
  };
}

/** Lightweight standalone hands harness (State + Tree + Notices + Files + Incoming) without cgroup overhead. */
async function standalone(opts: { mapped?: () => number[]; room?: (essential: boolean, extraBytes?: number) => boolean; hashOf?: (tree: Tree, path: string) => Generator<void, string | undefined> } = {}) {
  const home = tempHome();
  const dir = home.dir;
  const work = join(dir, "work");
  const stateDir = join(dir, "state");
  const bin = join(stateDir, "bin");
  const aside = join(stateDir, "in");
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const rootStat = statSync(work);
  const state = new State(join(stateDir, "state.sqlite"), "d1", 0, `${rootStat.dev}:${rootStat.ino}`);
  const tree = new Tree([{ path: work, dir: work }], bin);
  const notices = new Notices();
  const files = new Files(state, tree, notices, (p) => (opts.hashOf ?? hashOf)(tree, p), opts.mapped ?? (() => []), opts.room);
  const incoming = new Incoming(files, tree, aside, undefined);
  await files.first();
  let nextNo = 0;

  const entry = (rel: string, data: string | Uint8Array | null, extra: Partial<Entry> = {}): { entry: Entry; bytes: Uint8Array } => {
    const path = join(work, rel);
    if (data === null) return { entry: { path, kind: "gone", size: 0, ...extra }, bytes: new Uint8Array(0) };
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    const kind = extra.kind ?? "file";
    return {
      entry: { path, kind, size: bytes.length, ...(kind === "file" ? { mode: 0o644, mtime: 1_700_000_000_000 } : {}), ...extra },
      bytes,
    };
  };

  const applyLot = async (
    items: { entry: Entry; bytes: Uint8Array }[],
    opts: { no?: number; after?: number; seen?: number } = {},
  ) => {
    const no = opts.no ?? ++nextNo;
    const after = opts.after ?? state.meta.us;
    const seen = opts.seen ?? state.meta.own;
    const lot: Lot = { t: "lot", no, after, seen, piece: 0, last: true, entries: items.map((i) => i.entry) };
    const data = Buffer.concat(items.map((i) => i.bytes));
    expect(await incoming.add(lot, data)).toBe(true);
    return await incoming.apply(lot, (refused) => state.took(no, refused));
  };

  const collectOutgoing = () => {
    const after = state.meta.got;
    const no = files.seal();
    if (no <= after) return [];
    const out: { path: string; kind: Entry["kind"]; text?: string }[] = [];
    for (const piece of outgoing(files, tree, { no, after, seen: state.meta.us })) {
      let at = 0;
      for (const e of piece.message.entries) {
        const slice = piece.data.subarray(at, (at += e.size));
        out.push({ path: e.path, kind: e.kind, ...(e.kind === "file" || e.kind === "link" ? { text: Buffer.from(slice).toString("utf8") } : {}) });
      }
    }
    return out;
  };

  const close = async () => {
    incoming.close();
    notices.close();
    await tree.close();
    state.close();
    home.done();
  };

  return { dir, work, stateDir, bin, aside, state, tree, notices, files, incoming, entry, applyLot, collectOutgoing, close, file: (rel: string) => join(work, rel) };
}

/** Snapshots regular files and symlinks in a local git checkout for sending real commit diffs.
 * Commits disable automatic maintenance so .git/objects/maintenance.lock can't disappear mid-walk. */
function snapCheckout(root: string): Map<string, { kind: "file" | "link"; data: Uint8Array; mode: number }> {
  const out = new Map<string, { kind: "file" | "link"; data: Uint8Array; mode: number }>();
  const walk = (rel: string) => {
    const full = rel ? join(root, rel) : root;
    for (const name of readdirSync(full)) {
      const r = rel ? `${rel}/${name}` : name;
      const f = join(root, r);
      const st = lstatSync(f);
      if (st.isDirectory()) walk(r);
      else if (st.isSymbolicLink()) out.set(r, { kind: "link", data: Buffer.from(readlinkSync(f)), mode: 0 });
      else if (st.isFile()) out.set(r, { kind: "file", data: new Uint8Array(readFileSync(f)), mode: st.mode & 0o777 });
    }
  };
  walk("");
  return out;
}

function diffEntries(work: string, before: ReturnType<typeof snapCheckout>, after: ReturnType<typeof snapCheckout>) {
  const items: { entry: Entry; bytes: Uint8Array }[] = [];
  for (const [rel, cur] of after) {
    const prev = before.get(rel);
    if (!prev || prev.kind !== cur.kind || prev.mode !== cur.mode || Buffer.compare(prev.data, cur.data) !== 0) {
      items.push({
        entry: {
          path: join(work, rel),
          kind: cur.kind,
          size: cur.data.length,
          ...(cur.kind === "file" ? { mode: cur.mode, mtime: 1_700_000_000_000 } : {}),
        },
        bytes: cur.data,
      });
    }
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) items.push({ entry: { path: join(work, rel), kind: "gone", size: 0 }, bytes: new Uint8Array(0) });
  }
  return items;
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test.each(["HEAD", "index", "refs/heads/writer"])("a checkout accepts an incoming .git/%s over a rewrite of the same bytes, but keeps a real edit", async (name) => {
  const h = await standalone();
  cleanups.push(h.close);
  const rel = `.git/${name}`;
  const path = h.file(rel);
  mkdirSync(h.file(".git/refs/heads"), { recursive: true });
  const original = "ref: refs/heads/writer\n";
  const detached = "a".repeat(40) + "\n";
  writeFileSync(path, original);
  utimesSync(path, 1, 1);
  // Start with the writer's checkout already on disk. The computer detaches while the box
  // replaces its copy with identical bytes, after the last scan but before the new files arrive.
  h.state.set({ indexed: 0 });
  await h.files.first();
  h.state.took(1, []);
  const replace = (text: string) => {
    writeFileSync(h.file("lock"), text);
    renameSync(h.file("lock"), path);
  };
  replace(original);
  expect(await h.applyLot([h.entry(rel, detached)], { no: 2, seen: 0 })).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(detached);

  // A later timestamp change alone must not block switching back either.
  utimesSync(path, 2, 2);
  expect(await h.applyLot([h.entry(rel, original)], { no: 3, seen: 0 })).toEqual([]);
  const local = "ref: refs/heads/edited\n";
  replace(local);
  expect(await h.applyLot([h.entry(rel, detached)], { no: 4, seen: 0 })).toEqual([path]);
  expect(readFileSync(path, "utf8")).toBe(local);
});

const mount = process.platform === "linux" && existsSync("/dev/fuse") && Bun.spawnSync(["unshare", "-Urm", "true"]).exitCode === 0;
test.skipIf(!mount)("a watched directory can be remade when FUSE reuses its node ID and generation", () => {
  const home = tempHome();
  cleanups.push(home.done);
  const disk = join(home.dir, "disk");
  const mnt = join(home.dir, "mnt");
  mkdirSync(mnt);
  const build = Bun.spawnSync(["cc", join(import.meta.dir, "fixtures/reused-dir.c"), "-o", disk]);
  expect(build.exitCode, build.stderr.toString()).toBe(0);
  const run = Bun.spawnSync(["unshare", "-Urm", disk, mnt, process.execPath, join(import.meta.dir, "hands-reused-dir.ts"), mnt]);
  expect(run.exitCode, run.stderr.toString()).toBe(0);
});

test.each(["missing", "file"])("a watch on a folder now %s leaves other watches working", async (kind) => {
  const h = await standalone();
  cleanups.push(h.close);
  const path = h.file("d");
  if (kind === "file") writeFileSync(path, "replacement");
  h.notices.watch(path, path);
  writeFileSync(h.file("source"), "changed");
  h.notices.read();
  expect(h.notices.lost).toBe(false);
  expect(h.notices.paths.has(h.file("source"))).toBe(true);
});

async function deferredPackages(opts: { fuse?: boolean; room?: (essential: boolean, extraBytes?: number) => boolean } = {}) {
  const h = await standalone(opts);
  cleanups.push(h.close);
  if (opts.fuse) h.notices.fuse.add(h.work);
  expect(Bun.spawnSync(["git", "init", "-q", h.work]).exitCode).toBe(0);
  writeFileSync(h.file(".gitignore"), "node_modules/\n");
  mkdirSync(h.file("node_modules"));
  for (let i = 0; i < 2049; i++) writeFileSync(h.file(`node_modules/f${i}`), "package");
  await h.files.look(true);
  h.state.set({ closed: 1, got: h.files.seal(), roots: "moving" });
  h.notices.lost = true;
  expect(await h.files.look(true, { work: { path: h.work, dir: h.work } })).toBe(true);
  expect(h.files.pending).toBe(true);
  return h;
}

test("a folder replaced while the scan runs is scanned again and its live children are never marked gone", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  const d = h.file("d");
  mkdirSync(d);
  writeFileSync(join(d, "base"), "v1");
  await h.files.look(true);
  h.state.set({ got: h.files.seal() });

  const origWatch = h.notices.watch.bind(h.notices);
  let replaced = false;
  h.notices.watch = (path, folder) => {
    if (!replaced && path === d) {
      replaced = true;
      rmSync(d, { recursive: true, force: true });
      mkdirSync(d);
      writeFileSync(join(d, "base"), "v3");
      writeFileSync(join(d, "fresh"), "new");
      return origWatch(path, h.file("missing"));
    }
    return origWatch(path, folder);
  };

  h.notices.add(d, NAMED);
  expect(await h.files.look(true)).toBe(true);
  expect(replaced).toBe(true);
  expect(h.notices.lost).toBe(false);
  expect(h.notices.paths.has(d)).toBe(false);
  expect(h.files.get(join(d, "base"))?.kind).toBe("file");
  expect(h.files.get(join(d, "fresh"))?.kind).toBe("file");
  const out = h.collectOutgoing();
  expect(out).toContainEqual({ path: join(d, "base"), kind: "file", text: "v3" });
  expect(out).toContainEqual({ path: join(d, "fresh"), kind: "file", text: "new" });
  expect(out.filter((e) => e.kind === "gone")).toEqual([]);
});

test("after lost notices, a package batch runs the full walk before clearing moved state", async () => {
  let room = true;
  const h = await deferredPackages({ room: () => room });
  const oldHash = hashBytes(Buffer.from("package"));
  h.state.db.query("UPDATE file SET hash = ?, lot = 0, bytes = 0, young = 0 WHERE dir = ?").run(oldHash, h.file("node_modules"));
  const tgt = h.file("node_modules/f2048");
  writeFileSync(tgt, "edited!");
  const st = lstatSync(tgt);
  h.state.db
    .query("UPDATE file SET ino = ?, size = ?, mode = ?, mtime = ?, ctime = ? WHERE dir = ? AND name = ?")
    .run(st.ino, st.size, st.mode & 0o777, st.mtimeMs, st.ctimeMs, h.file("node_modules"), "f2048");

  room = false;
  expect(await h.files.compare({ next: true })).toBe(false);
  expect(h.notices.lost).toBe(true);
  expect(h.state.moved).toBe(true);

  room = true;
  expect(await h.files.compare({ next: true })).toBe(true);
  expect(h.notices.lost).toBe(false);
  expect(h.state.moved).toBe(false);
  h.files.nextTools();
  expect(h.files.pending).toBe(false);
  expect(h.files.get(tgt)?.lot).toBeGreaterThan(0);
  expect(h.collectOutgoing()).toContainEqual({ path: tgt, kind: "file", text: "edited!" });
});

test("a deferred subfolder whose watch vanishes is retried before dropping waking or clearing moved state", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  expect(Bun.spawnSync(["git", "init", "-q", h.work]).exitCode).toBe(0);
  writeFileSync(h.file(".gitignore"), "node_modules/\n");
  const pkg = h.file("node_modules/pkg");
  const tgt = join(pkg, "data.txt");
  const src = h.file("source");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(src, "v1\n");
  writeFileSync(tgt, "aaaaaaaaaa");
  for (let i = 0; i < 2049; i++) writeFileSync(h.file(`node_modules/f${i}`), "package");
  await h.files.look(true);
  h.state.set({ closed: 1, got: h.files.seal(), roots: "moving" });
  h.state.db.query("UPDATE file SET lot = 0, bytes = 0, young = 0").run();
  h.state.db.query("UPDATE file SET hash = ? WHERE dir = ? AND kind = 'file'").run(hashBytes(Buffer.from("package")), h.file("node_modules"));
  h.state.db.query("UPDATE file SET hash = ? WHERE dir = ? AND name = ?").run(hashBytes(Buffer.from("v1\n")), h.work, "source");

  // Overwrite a file inside the deferred subfolder with matching stat (moved-disk case).
  writeFileSync(tgt, "bbbbbbbbbb");
  const st = lstatSync(tgt);
  h.state.db
    .query("UPDATE file SET ino = ?, size = ?, mode = ?, mtime = ?, ctime = ?, hash = ? WHERE dir = ? AND name = ?")
    .run(st.ino, st.size, st.mode & 0o777, st.mtimeMs, st.ctimeMs, "oldhash", pkg, "data.txt");

  h.notices.lost = true;
  expect(await h.files.look(true, { work: { path: h.work, dir: h.work } })).toBe(true);
  expect(h.files.pending).toBe(true);
  expect(h.state.moved).toBe(true);

  const origWatch = h.notices.watch.bind(h.notices);
  let hit = false;
  h.notices.watch = (path, folder) => {
    if (!hit && path === pkg) {
      hit = true;
      const res = origWatch(path, h.file("missing"));
      // Edit a tracked source file via an ephemeral hard link while pkg is still unwatched.
      const hl = join(pkg, "hl");
      linkSync(src, hl);
      writeFileSync(hl, "v2-edited!\n");
      unlinkSync(hl);
      return res;
    }
    return origWatch(path, folder);
  };

  for (let i = 0; i < 6; i++) expect(await h.files.compare({ next: true })).toBe(true);
  expect(hit).toBe(true);
  expect(h.notices.lost).toBe(false);
  expect(h.notices.paths.has(pkg)).toBe(false);
  expect(h.state.moved).toBe(false);
  expect(h.files.get(tgt)?.lot).toBeGreaterThan(0);
  expect(h.files.get(tgt)?.hash).toBeNull();

  expect(await h.files.look(true)).toBe(true);
  h.files.nextTools();
  const out = h.collectOutgoing();
  expect(out).toContainEqual({ path: src, kind: "file", text: "v2-edited!\n" });
  expect(out).toContainEqual({ path: tgt, kind: "file", text: "bbbbbbbbbb" });
});

test("a deferred subfolder that keeps vanishing falls back to lost notices without dropping waking or moved state", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  expect(Bun.spawnSync(["git", "init", "-q", h.work]).exitCode).toBe(0);
  writeFileSync(h.file(".gitignore"), "node_modules/\n");
  const pkg = h.file("node_modules/pkg");
  const src = h.file("source");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(src, "v1\n");
  for (let i = 0; i < 1000; i++) writeFileSync(h.file(`node_modules/f${i}`), "x".repeat(1200));
  await h.files.look(true);
  h.state.set({ closed: 1, got: h.files.seal(), roots: "moving" });
  h.state.db.query("UPDATE file SET lot = 0, bytes = 0, young = 0").run();

  h.notices.lost = true;
  expect(await h.files.look(true, { work: { path: h.work, dir: h.work } })).toBe(true);
  expect(h.files.pending).toBe(true);

  const origWatch = h.notices.watch.bind(h.notices);
  let hits = 0;
  h.notices.watch = (path, folder) => {
    if (hits < 10 && path === pkg) {
      hits++;
      return origWatch(path, h.file("missing"));
    }
    return origWatch(path, folder);
  };

  expect(await h.files.compare({ next: true })).toBe(true);
  expect(hits).toBe(9);
  expect(h.notices.lost).toBe(true);
  expect(h.files.pending).toBe(true);
  expect(h.state.moved).toBe(true);

  const hl = join(pkg, "hl");
  linkSync(src, hl);
  writeFileSync(hl, "after-fallback!\n");
  unlinkSync(hl);

  expect(await h.files.look(true)).toBe(true);
  expect(h.notices.lost).toBe(false);
  expect(h.state.moved).toBe(false);
  expect(h.collectOutgoing()).toContainEqual({ path: src, kind: "file", text: "after-fallback!\n" });
});

test("a full walk on a moved disk keeps moved state until a vanished folder is retried", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  const sub = h.file("sub");
  const tgt = join(sub, "data.txt");
  mkdirSync(sub, { recursive: true });
  writeFileSync(tgt, "aaaaaaaaaa");
  await h.files.look(true);
  h.state.set({ closed: 1, got: h.files.seal(), roots: "moving" });
  h.state.db.query("UPDATE file SET lot = 0, bytes = 0, young = 0").run();

  writeFileSync(tgt, "bbbbbbbbbb");
  const st = lstatSync(tgt);
  h.state.db
    .query("UPDATE file SET ino = ?, size = ?, mode = ?, mtime = ?, ctime = ?, hash = ? WHERE dir = ? AND name = ?")
    .run(st.ino, st.size, st.mode & 0o777, st.mtimeMs, st.ctimeMs, "oldhash", sub, "data.txt");

  h.notices.lost = true;
  const origWatch = h.notices.watch.bind(h.notices);
  let hit = false;
  h.notices.watch = (path, folder) => {
    if (!hit && path === sub) {
      hit = true;
      return origWatch(path, h.file("missing"));
    }
    return origWatch(path, folder);
  };

  expect(await h.files.look(true)).toBe(true);
  expect(hit).toBe(true);
  expect(h.notices.lost).toBe(false);
  expect(h.state.moved).toBe(false);
  expect(h.files.get(tgt)?.lot).toBeGreaterThan(0);
  expect(h.files.get(tgt)?.hash).toBeNull();
  expect(h.collectOutgoing()).toContainEqual({ path: tgt, kind: "file", text: "bbbbbbbbbb" });
});

test("a retried folder with a new nested .git drops affected deferred folders during wake", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  const sub = h.file("sub");
  const nm = join(sub, "node_modules");
  mkdirSync(nm, { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q", h.work]).exitCode).toBe(0);
  writeFileSync(h.file(".gitignore"), "node_modules/\n");
  for (let i = 0; i < 1000; i++) writeFileSync(join(nm, `f${i}`), "x".repeat(1200));
  await h.files.look(true);
  h.state.set({ closed: 1, got: h.files.seal(), roots: "moving" });
  h.state.db.query("UPDATE file SET lot = 0, bytes = 0, young = 0").run();

  expect(Bun.spawnSync(["git", "init", "-q", sub]).exitCode).toBe(0);
  const changed = join(nm, "f0");
  writeFileSync(changed, "CHANGED".padEnd(1200, "x"));

  h.notices.lost = true;
  const origWatch = h.notices.watch.bind(h.notices);
  let hit = false;
  h.notices.watch = (path, folder) => {
    if (!hit && path === sub) {
      hit = true;
      return origWatch(path, h.file("missing"));
    }
    return origWatch(path, folder);
  };

  expect(await h.files.look(true, { work: { path: h.work, dir: h.work } })).toBe(true);
  expect(hit).toBe(true);
  expect(h.state.moved).toBe(false);
  expect(h.files.get(join(sub, ".git"))?.kind).toBe("dir");
  expect(h.files.get(changed)?.lot).toBeGreaterThan(0);
});

test("a deferred subfolder absent from readdir and back with a vanished watch stays owed during wake scan", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  expect(Bun.spawnSync(["git", "init", "-q", h.work]).exitCode).toBe(0);
  writeFileSync(h.file(".gitignore"), "node_modules/\n");
  const nm = h.file("node_modules");
  const pkg = join(nm, "pkg");
  const tgt = join(pkg, "data.txt");
  const src = h.file("source");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(src, "v1\n");
  writeFileSync(tgt, "aaaaaaaaaa");
  for (let i = 0; i < 2049; i++) writeFileSync(join(nm, `f${i}`), "package");
  await h.files.look(true);
  h.state.set({ closed: 1, got: h.files.seal(), roots: "moving" });
  h.state.db.query("UPDATE file SET lot = 0, bytes = 0, young = 0").run();
  h.state.db.query("UPDATE file SET hash = ? WHERE dir = ? AND kind = 'file'").run(hashBytes(Buffer.from("package")), nm);
  h.state.db.query("UPDATE file SET hash = ? WHERE dir = ? AND name = ?").run(hashBytes(Buffer.from("v1\n")), h.work, "source");

  writeFileSync(tgt, "bbbbbbbbbb");
  const st = lstatSync(tgt);
  h.state.db
    .query("UPDATE file SET ino = ?, size = ?, mode = ?, mtime = ?, ctime = ?, hash = ? WHERE dir = ? AND name = ?")
    .run(st.ino, st.size, st.mode & 0o777, st.mtimeMs, st.ctimeMs, "oldhash", pkg, "data.txt");

  h.notices.lost = true;
  expect(await h.files.look(true, { work: { path: h.work, dir: h.work } })).toBe(true);
  expect(h.files.pending).toBe(true);
  expect(h.state.moved).toBe(true);

  const origNames = h.tree.names.bind(h.tree);
  let hid = false;
  h.tree.names = (path, first) => {
    if (!hid && path === nm) {
      hid = true;
      renameSync(pkg, `${pkg}.tmp`);
      const list = origNames(path, first);
      renameSync(`${pkg}.tmp`, pkg);
      return list;
    }
    return origNames(path, first);
  };

  const origWatch = h.notices.watch.bind(h.notices);
  let hit = false;
  h.notices.watch = (path, folder) => {
    if (!hit && path === pkg) {
      hit = true;
      const res = origWatch(path, h.file("missing"));
      const hl = join(pkg, "hl");
      linkSync(src, hl);
      writeFileSync(hl, "v2-edited!\n");
      unlinkSync(hl);
      return res;
    }
    return origWatch(path, folder);
  };

  for (let i = 0; i < 6; i++) expect(await h.files.compare({ next: true })).toBe(true);
  expect([hid, hit]).toEqual([true, true]);
  expect(h.notices.lost).toBe(false);
  expect(h.notices.paths.has(pkg)).toBe(false);
  expect(h.state.moved).toBe(false);
  expect(h.files.get(tgt)?.lot).toBeGreaterThan(0);
  expect(h.files.get(tgt)?.hash).toBeNull();

  expect(await h.files.look(true)).toBe(true);
  h.files.nextTools();
  const out = h.collectOutgoing();
  expect(out).toContainEqual({ path: src, kind: "file", text: "v2-edited!\n" });
  expect(out).toContainEqual({ path: tgt, kind: "file", text: "bbbbbbbbbb" });
});

test("dressing a read-only folder re-indexes a parent marked gone instead of saving an orphan row", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  await h.files.look(true);
  const e = h.file("e");
  const ro = join(e, "ro");
  const lot: Lot = {
    t: "lot",
    no: 1,
    after: 0,
    seen: 0,
    piece: 0,
    last: true,
    entries: [
      { path: e, kind: "dir", mode: 0o755, size: 0 },
      { path: ro, kind: "dir", mode: 0o555, size: 0 },
    ],
  };
  await h.incoming.add(lot, new Uint8Array());

  const origCaughtUp = h.files.caughtUp.bind(h.files);
  let stage = 0;
  h.files.caughtUp = function* (path?: string) {
    if (path === ro) stage++;
    if (stage === 2) {
      rmSync(e, { recursive: true, force: true });
      yield* origCaughtUp(path);
      mkdirSync(ro, { recursive: true });
      return;
    }
    yield* origCaughtUp(path);
  };

  expect(await h.incoming.apply(lot)).toEqual([]);
  expect(stage).toBeGreaterThanOrEqual(2);
  expect(h.files.get(e)?.kind).toBe("dir");
  expect(h.files.get(ro)?.kind).toBe("dir");

  chmodSync(ro, 0o755);
  rmSync(e, { recursive: true, force: true });
  expect(await h.files.look(true)).toBe(true);
  expect(h.files.get(e)?.kind).toBe("gone");
  expect(h.files.get(ro)?.kind).toBe("gone");
});

test("dressing a read-only folder skips it and still dresses others when its parent is deleted or replaced by a file", async () => {
  for (const kind of ["rm", "file"] as const) {
    const h = await standalone();
    cleanups.push(h.close);
    await h.files.look(true);
    const o = h.file("o");
    const oro = join(o, "ro");
    const e = h.file("e");
    const ro = join(e, "ro");
    cleanups.push(() => {
      try {
        chmodSync(oro, 0o755);
      } catch {}
    });
    const lot: Lot = {
      t: "lot",
      no: 1,
      after: 0,
      seen: 0,
      piece: 0,
      last: true,
      entries: [
        { path: o, kind: "dir", mode: 0o755, size: 0 },
        { path: oro, kind: "dir", mode: 0o555, size: 0 },
        { path: e, kind: "dir", mode: 0o755, size: 0 },
        { path: ro, kind: "dir", mode: 0o555, size: 0 },
      ],
    };
    await h.incoming.add(lot, new Uint8Array());

    const origCaughtUp = h.files.caughtUp.bind(h.files);
    let stage = 0;
    h.files.caughtUp = function* (path?: string) {
      if (path === ro) stage++;
      if (stage === 2) {
        rmSync(e, { recursive: true, force: true });
        if (kind === "file") writeFileSync(e, "x");
      }
      yield* origCaughtUp(path);
    };

    expect(await h.incoming.apply(lot)).toEqual([]);
    expect(stage).toBe(2);
    expect(lstatSync(oro).mode & 0o777).toBe(0o555);
    expect(h.files.get(e)?.kind).toBe(kind === "rm" ? "gone" : "file");
    expect(h.files.get(ro)?.kind).toBe("gone");
  }
});

test("a vanished watch keeps the package comparison deferred at command end", async () => {
  const h = await deferredPackages();
  using names = spyOn(h.tree, "names");
  h.notices.watch(h.file("d"), h.file("d"));
  mkdirSync(h.file("d"));
  writeFileSync(h.file("d/base"), "new");
  await h.files.look(true);
  expect(names.mock.calls.filter(([path]) => path === h.file("node_modules"))).toHaveLength(0);
  expect(h.files.pending).toBe(true);
  expect(h.collectOutgoing()).toContainEqual({ path: h.file("d/base"), kind: "file", text: "new" });
});

test("package batches never list a folder being remade and leave its last contents for command end", async () => {
  const h = await deferredPackages();
  using names = spyOn(h.tree, "names");
  for (let i = 0; i < 3; i++) {
    rmSync(h.file("d"), { recursive: true, force: true });
    mkdirSync(h.file("d"));
    writeFileSync(h.file("d/base"), String(i));
    await h.files.look(false);
    await h.files.compare({ next: true });
  }
  expect(names.mock.calls.filter(([path]) => path === h.file("node_modules"))).toHaveLength(1);
  expect(names.mock.calls.filter(([path]) => path === h.file("d"))).toHaveLength(0);
  await h.files.look(true);
  expect(h.collectOutgoing()).toContainEqual({ path: h.file("d/base"), kind: "file", text: "2" });
});

test("a background look leaves a remade folder and its descendants alone until quiet or command end", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  const rebuild = (data: string) => {
    rmSync(h.file("d"), { recursive: true, force: true });
    mkdirSync(h.file("d/sub"), { recursive: true });
    writeFileSync(h.file("d/sub/base"), data);
  };
  rebuild("old");
  await h.files.look(true);
  rebuild("new");
  const open = spyOn(libc, "folderBeneath");
  cleanups.push(() => open.mockRestore());
  await h.files.look(false);
  expect(open.mock.calls.map(([, path]) => path)).not.toContain("d");
  expect(open.mock.calls.map(([, path]) => path)).not.toContain("d/sub");
  await h.files.look(true);
  expect(h.collectOutgoing()).toContainEqual({ path: h.file("d/sub/base"), kind: "file", text: "new" });

  rebuild("quiet");
  await h.files.look(false);
  await Bun.sleep(250);
  await h.files.look(false);
  expect(h.collectOutgoing()).toContainEqual({ path: h.file("d/sub/base"), kind: "file", text: "quiet" });
});

test("a deferred FUSE package waits across short commands without holding back source edits", async () => {
  const h = await deferredPackages({ fuse: true });
  const dir = h.file("node_modules");
  const source = h.file("source");
  writeFileSync(source, "source");
  await h.files.look(true);
  h.state.set({ got: h.files.seal() });
  let running = true;
  h.files.running = () => running;
  using stat = spyOn(h.tree, "stat");
  using names = spyOn(h.tree, "names");
  using watch = spyOn(h.notices, "watch");
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  const pkg = join(dir, "installed");
  writeFileSync(pkg, "package");
  // A transient hard link from an unwatched package can still change tracked source.
  linkSync(source, join(dir, "alias"));
  writeFileSync(join(dir, "alias"), "edited");
  unlinkSync(join(dir, "alias"));
  await h.files.look(false);
  await h.files.compare({ next: true });
  h.files.nextTools();
  await h.files.compare({});
  await h.files.look(true);
  expect(h.files.pending).toBe(true);
  expect(h.state.moved).toBe(true);
  const out = h.collectOutgoing();
  expect(out).toContainEqual({ path: source, kind: "file", text: "edited" });
  expect(out.some(({ path }) => path.startsWith(dir))).toBe(false);
  for (const calls of [stat.mock.calls, names.mock.calls, watch.mock.calls]) {
    expect(calls.some(([path]) => path === dir || path.startsWith(dir + "/"))).toBe(false);
  }

  running = false;
  await h.files.compare("all");
  await h.files.look(true);
  await h.files.prioritize(undefined, false);
  expect(h.collectOutgoing()).toContainEqual({ path: pkg, kind: "file", text: "package" });
  expect(h.state.moved).toBe(false);
});

test("a replacement after the wake walk stays owed and a write through it still saves source", async () => {
  const h = await deferredPackages({ fuse: true });
  const dir = h.file("node_modules");
  const source = h.file("source");
  writeFileSync(source, "source");
  await h.files.compare("all");
  await h.files.look(true);
  await h.files.prioritize(undefined, false);
  h.state.set({ got: h.files.seal() });
  expect(h.files.pending).toBe(false);
  h.files.running = () => true;
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  linkSync(source, join(dir, "alias"));
  writeFileSync(join(dir, "alias"), "edited");
  unlinkSync(join(dir, "alias"));
  writeFileSync(join(dir, "install"), "installed");
  await h.files.look(true);
  expect(h.files.pending).toBe(true);
  expect(h.files.toolsPaused).toBe(true);
  expect(h.collectOutgoing()).toContainEqual({ path: source, kind: "file", text: "edited" });
  h.files.running = () => false;
  await h.files.look(true);
  await h.files.prioritize(undefined, false);
  expect(h.collectOutgoing()).toContainEqual({ path: join(dir, "install"), kind: "file", text: "installed" });
  expect(h.files.pending).toBe(false);
});

test("an incoming edit cannot overwrite a change in a paused package", async () => {
  const h = await deferredPackages({ fuse: true });
  h.files.running = () => true;
  const path = h.file("node_modules/f1");
  writeFileSync(path, "local edit");
  const refused = await h.applyLot([h.entry("node_modules/f1", "other")], { after: 1, no: 2 });
  expect(refused).toEqual([path]);
  expect(readFileSync(path, "utf8")).toBe("local edit");
  expect(h.collectOutgoing()).toContainEqual({ path, kind: "file", text: "local edit" });
});

test("a detached writer gives a deferred package a turn after a minute and five quiet seconds", async () => {
  const h = await deferredPackages({ fuse: true });
  h.files.detached = () => true;
  let now = Date.now();
  using clock = spyOn(Date, "now").mockImplementation(() => now);
  using names = spyOn(h.tree, "names");
  const dir = h.file("node_modules");
  now += 59_000;
  writeFileSync(join(dir, "fresh"), "fresh");
  await h.files.compare({ next: true });
  now += 4_999;
  await h.files.compare({ next: true });
  expect(names.mock.calls.some(([path]) => path === dir)).toBe(false);
  now++;
  h.files.running = () => true;
  await h.files.compare({ next: true });
  expect(names.mock.calls.some(([path]) => path === dir)).toBe(false);
  h.files.running = () => false;
  await h.files.compare({ next: true });
  expect(names.mock.calls.some(([path]) => path === dir)).toBe(true);
  h.files.detached = () => false;
  await h.files.compare("all");
  await h.files.look(true);
  await h.files.prioritize(undefined, false);
  expect(h.collectOutgoing()).toContainEqual({ path: join(dir, "fresh"), kind: "file", text: "fresh" });
});

test.each(["index", "rule", "file"])("a changed %s cancels protection before the next result", async (why) => {
  const h = await deferredPackages({ fuse: true });
  h.files.running = () => true;
  const dir = h.file("node_modules");
  if (why === "file") rmSync(dir, { recursive: true });
  const path = why === "file" ? dir : join(dir, "now-source");
  writeFileSync(path, "source");
  if (why === "index") expect(Bun.spawnSync(["git", "add", "-f", path], { cwd: h.work }).exitCode).toBe(0);
  if (why === "rule") writeFileSync(h.file(".gitignore"), "");
  await h.files.compare({});
  await h.files.look(true);
  await h.files.prioritize(undefined, true);
  expect(h.collectOutgoing()).toContainEqual({ path, kind: "file", text: "source" });
});

test("a child deletion holds back other lookups in its FUSE parent while rm is descending", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  h.notices.fuse.add(h.work);
  const dir = h.file("output");
  mkdirSync(dir);
  writeFileSync(join(dir, "first"), "remove");
  writeFileSync(join(dir, "last"), "before");
  await h.files.look(true);
  h.state.set({ got: h.files.seal() });
  using stat = spyOn(h.tree, "stat");
  unlinkSync(join(dir, "first"));
  writeFileSync(join(dir, "last"), "after");
  await h.files.look(false);
  expect(stat.mock.calls.some(([path]) => path.startsWith(dir + "/"))).toBe(false);
  await h.files.look(true);
  expect(h.collectOutgoing()).toContainEqual({ path: join(dir, "last"), kind: "file", text: "after" });
});

test("a newly watched FUSE parent collects child names before a background walk looks them up", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  h.notices.fuse.add(h.work);
  let now = Date.now();
  using clock = spyOn(Date, "now").mockImplementation(() => now);
  const child = h.file("parent/d");
  mkdirSync(child, { recursive: true });
  writeFileSync(h.file("other"), "quiet");
  using stat = spyOn(h.tree, "stat");
  using list = spyOn(h.tree, "names");
  await h.files.look(false);
  now += 210;
  await h.files.look(false);
  expect(h.collectOutgoing()).toContainEqual({ path: h.file("other"), kind: "file", text: "quiet" });
  rmSync(child, { recursive: true });
  mkdirSync(child);
  writeFileSync(child + "/base", "last");
  now += 210;
  await h.files.look(false);
  expect(stat.mock.calls.some(([path]) => path === child || path.startsWith(child + "/"))).toBe(false);
  expect(list.mock.calls.some(([path]) => path === child)).toBe(false);

  // The writer is gone. A command end need not wait for another tick.
  await h.files.look(true);
  expect(h.collectOutgoing()).toContainEqual({ path: child + "/base", kind: "file", text: "last" });
});

test("a continuously replaced FUSE folder is checked at the deadline, even without a quiet interval", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  h.notices.fuse.add(h.work);
  let now = Date.now();
  using clock = spyOn(Date, "now").mockImplementation(() => now);
  const remake = async (value: string) => {
    rmSync(h.file("d"), { recursive: true, force: true });
    mkdirSync(h.file("d"));
    writeFileSync(h.file("d/base"), value);
    await h.files.look(false);
  };
  await remake("first");
  now += FOLDER_LIMIT_MS - 1;
  await remake("again");
  expect(h.files.get(h.file("d"))).toBeUndefined();
  now++;
  await remake("last");
  expect(h.collectOutgoing()).toContainEqual({ path: h.file("d/base"), kind: "file", text: "last" });
});

describe.skipIf(!useCgroup())("a Git-ignored install on FUSE", () => {
  async function installSetup(launch?: Launch) {
    let notices: Notices | undefined;
    const watch = Notices.prototype.watch;
    using watches = spyOn(Notices.prototype, "watch").mockImplementation(function (this: Notices, ...args) {
      notices = this;
      return watch.apply(this, args);
    });
    const a = await setup({ launch });
    notices!.fuse.add(a.work);
    a.keeper = new FakeKeeper(a.record, { tools: true });
    a.join();
    return { a, notices: notices! };
  }

  test("the last install returns source before looking through a new or replaced package folder", async () => {
    const { a } = await installSetup();
    const root = a.file("node_modules");
    const install = `set -e
git init -q --template=
printf 'node_modules/\\n.env\\nscratch/\\n' > .gitignore
mkdir -p scratch
echo ignored > scratch/file
echo private > .env
echo lock > bun.lock
echo source > source
git add source
rm -rf node_modules
mkdir -p node_modules/pkg
for i in $(seq 2500); do echo "$i" > node_modules/pkg/f$i; done`;
    for (const op of ["install", "reinstall"]) {
      using stat = spyOn(Tree.prototype, "stat");
      a.begin(op, install);
      expect(await a.end(op)).toEqual({ ...OK, left: "size" });
      expect(stat.mock.calls.map(([path]) => path).filter((path) => path.startsWith(root + "/"))).toEqual([]);
      expect(a.op(op).end?.tools).toBe(true);
      expect(a.record.owner()).toBe("computer");
      expect(a.has("source")).toBe("source\n");
      expect(a.has("bun.lock")).toBe("lock\n");
      expect(a.has(".git/index")).toBeDefined();
      expect(a.has(".env")).toBe("private\n");
      expect(a.has("scratch/file")).toBe("ignored\n");
      await a.gate();
      expect(a.has("node_modules/pkg/f2500")).toBe("2500\n");
      expect(a.record.owner()).toBe("box");
    }
  }, 20_000);

  test("a long-running writer queues the root instead of unbounded directory names", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    for (let i = 0; i < 10_000; i++) notices.packageDir(root + "/f" + i, root);
    expect(notices.packageDirs.has(root)).toBe(true);
    expect(notices.packageDirs.size).toBeLessThanOrEqual(4097);
  });

  test.each(["in place", "replacement", "detached"])("a short command leaves a resting reinstall untouched (%s)", async (kind) => {
    const { a, notices } = await installSetup();
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir -p node_modules/old && echo old > node_modules/old/file");
    expect((await a.end("install")).result).toEqual(OK.result);
    await a.gate();
    const root = a.file("node_modules");
    const writer = `set -e
rm -rf ${kind === "replacement" ? "node_modules" : "node_modules/old"}
mkdir -p node_modules/pkg/lib
echo data > node_modules/pkg/lib/file
touch ../ready
until test -e ../stop; do sleep .03; done`;
    a.begin("reinstall", kind === "detached" ? `(${writer}) </dev/null >/dev/null 2>&1 &` : writer);
    await waitFor(() => existsSync(join(a.dir, "ready")), 5_000, "in-place reinstall");
    if (kind === "detached") await a.end("reinstall");
    expect(notices.resting(root)).toBe(true);
    using list = spyOn(Tree.prototype, "names");
    using has = spyOn(Tree.prototype, "has");
    using stat = spyOn(Tree.prototype, "stat");
    a.begin("short", "true");
    expect((await a.end("short")).result).toEqual(OK.result);
    const gate = a.keeper.gate(false, true, "later");
    await waitFor(() => a.keeper.gated.has(gate), 5_000, "source gate");
    for (const calls of [list.mock.calls, has.mock.calls, stat.mock.calls]) {
      expect(calls.map(([path]) => path).filter((path) => path === root || path.startsWith(root + "/"))).toEqual([]);
    }
    expect(notices.packageDirs.size).toBeGreaterThan(0);
    writeFileSync(join(a.dir, "stop"), "");
    expect((await a.end("reinstall")).result).toEqual(OK.result);
    await waitFor(() => !notices.resting(root), 5_000, "writer done");
    await a.gate();
    expect(a.has("node_modules/pkg/lib/file")).toBe("data\n");
  }, 15_000);

  test.each(["Git directory", "excludes file"])("an external %s keeps the package search queued beside a writer", async (kind) => {
    const { a, notices } = await installSetup();
    a.begin("init", kind === "Git directory"
      ? "git init -q --separate-git-dir=../repo && echo node_modules/ > .gitignore"
      : 'git init -q && git config core.excludesFile "$PWD/../ignore" && echo node_modules/ > ../ignore');
    expect((await a.end("init")).result).toEqual(OK.result);
    await a.gate();
    const root = a.file("node_modules");
    using list = spyOn(Tree.prototype, "names");
    a.begin("install", `set -e
mkdir -p node_modules/pkg/lib
echo data > node_modules/pkg/lib/file
git check-ignore -q node_modules
touch ../ready
until test -e ../go; do sleep .03; done
git init -q node_modules/pkg
echo important > node_modules/pkg/save
git -C node_modules/pkg add save
git -C node_modules/pkg -c user.email=x@example.org -c user.name=x commit -qm saved`);
    await waitFor(() => existsSync(join(a.dir, "ready")), 5_000, "installer ready");
    a.begin("short", "true");
    expect((await a.end("short")).result).toEqual(OK.result);
    expect(notices.ignored.has(root)).toBe(false);
    expect(list.mock.calls.map(([path]) => path).filter((path) => path === root || path.startsWith(root + "/"))).toEqual([]);
    expect(notices.packageDirs.has(root)).toBe(true);
    writeFileSync(join(a.dir, "go"), "");
    expect((await a.end("install")).result).toEqual(OK.result);
    expect(a.has("node_modules/pkg/save")).toBe("important\n");
    expect(a.has("node_modules/pkg/.git/HEAD")).toBeDefined();
  }, 10_000);

  test("a short command between mkdir and git init leaves the checkout queued until both writers stop", async () => {
    const { a, notices } = await installSetup();
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules");
    expect((await a.end("install")).result).toEqual(OK.result);
    await a.gate();
    a.begin("other", "until test -e ../stop; do sleep .03; done");
    a.begin("init", `set -e
mkdir node_modules/lib
until test -e ../go; do sleep .03; done
git init -q node_modules/lib
echo important > node_modules/lib/file
git -C node_modules/lib add file
git -C node_modules/lib -c user.email=x@example.org -c user.name=x commit -qm saved`);
    await waitFor(() => existsSync(a.file("node_modules/lib")) && a.ran().includes("other"), 5_000, "both writers");
    a.begin("short", "true");
    expect((await a.end("short")).result).toEqual(OK.result);
    expect(notices.packageDirs.has(a.file("node_modules/lib"))).toBe(true);
    writeFileSync(join(a.dir, "go"), "");
    expect((await a.end("init")).result).toEqual(OK.result);
    expect(a.op("init").end?.tools).toBe(true);
    expect(notices.packageDirs.has(a.file("node_modules/lib"))).toBe(true);
    writeFileSync(join(a.dir, "stop"), "");
    expect((await a.end("other")).result).toEqual(OK.result);
    expect(a.has("node_modules/lib/file")).toBe("important\n");
    expect(a.has("node_modules/lib/.git/HEAD")).toBeDefined();
  });

  test("a noticed worktree in a saved folder comes before a huge new install", async () => {
    const { a, notices } = await installSetup();
    a.begin("install", "git init -q && printf 'node_modules/\\n.venv/\\n' > .gitignore && mkdir node_modules");
    expect((await a.end("install")).result).toEqual(OK.result);
    await a.gate();
    const now = performance.now.bind(performance);
    let elapsed = 0;
    using clock = spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    const names = Tree.prototype.names;
    using list = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, first, forGit) {
      if (forGit && path.startsWith(a.file(".venv"))) elapsed += 1_100;
      return names.call(this, path, first, forGit);
    });
    a.begin("more", `set -e
mkdir .venv
until test -e ../go; do sleep .03; done
mkdir .venv/huge
git init -q --separate-git-dir=metadata node_modules/lib
echo saved > node_modules/lib/file`);
    await waitFor(() => notices.ignored.has(a.file(".venv")), 5_000, "early watch on the new install");
    writeFileSync(join(a.dir, "go"), "");
    expect((await a.end("more")).result).toEqual(OK.result);
    expect(elapsed).toBe(1_100);
    expect(a.has("node_modules/lib/.git")).toStartWith("gitdir: ");
    expect(a.has("node_modules/lib/file")).toBe("saved\n");
  }, 10_000);

  test.each(["vanished watch", "lost notice"])("a %s while saving a discovered checkout retries before the exit", async (why) => {
    const { a, notices } = await installSetup();
    const watch = notices.watch.bind(notices);
    let attempts = 0;
    using missing = spyOn(notices, "watch").mockImplementation((path, folder, background) => {
      if (path === a.file("node_modules") && ++attempts === 2) {
        if (why === "vanished watch") {
          notices.add(path, NAMED);
          return false;
        }
        a.write("unnoticed", "saved");
        notices.read();
        notices.paths.delete(a.file("unnoticed"));
        notices.lost = true;
      }
      return watch(path, folder, background);
    });
    a.begin("new", "git init -q && echo node_modules/ > .gitignore && git init -q node_modules/lib && echo saved > node_modules/lib/file");
    expect((await a.end("new")).result).toEqual(OK.result);
    if (why === "lost notice") expect(a.has("unnoticed")).toBe("saved");
    else expect(attempts).toBeGreaterThan(2);
    expect(a.has("node_modules/lib/file")).toBe("saved\n");
  });

  test("a checkout is found in a package folder that the disk still lists as the link it replaced", async () => {
    const { a } = await installSetup();
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir -p node_modules/real node_modules/lib && ln -s real node_modules/link");
    expect((await a.end("install")).result).toEqual(OK.result);
    await a.gate();
    const isDirectory = Dirent.prototype.isDirectory;
    const isSymbolicLink = Dirent.prototype.isSymbolicLink;
    using _dir = spyOn(Dirent.prototype, "isDirectory").mockImplementation(function (this: Dirent) {
      return this.name !== "lib" && isDirectory.call(this);
    });
    using _link = spyOn(Dirent.prototype, "isSymbolicLink").mockImplementation(function (this: Dirent) {
      return this.name === "lib" || isSymbolicLink.call(this);
    });
    const names = Tree.prototype.names;
    const searched: string[] = [];
    using _names = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, first, forGit) {
      if (forGit) searched.push(path);
      return names.call(this, path, first, forGit);
    });
    a.begin("new", "rm -rf node_modules && mkdir -p node_modules/real && ln -s real node_modules/link && git init -q node_modules/lib && echo saved > node_modules/lib/file");
    expect((await a.end("new")).result).toEqual(OK.result);
    expect(a.has("node_modules/lib/file")).toBe("saved\n");
    expect(a.has("node_modules/lib/.git/HEAD")).toBeDefined();
    expect(searched).not.toContain(a.file("node_modules/link"));
  });

  test("a delete that fails on a folder still listed as the link it replaced says what works", async () => {
    const { a } = await installSetup();
    const home = tempHome();
    cleanups.push(home.done);
    const so = join(home.dir, "stale-links.so");
    const list = join(home.dir, "stale-links");
    const build = Bun.spawnSync(["cc", "-shared", "-fPIC", join(import.meta.dir, "fixtures/stale-links.c"), "-o", so, "-ldl"]);
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    writeFileSync(list, a.file("node_modules/lib") + "\n");
    const isSymbolicLink = Dirent.prototype.isSymbolicLink;
    using _link = spyOn(Dirent.prototype, "isSymbolicLink").mockImplementation(function (this: Dirent) {
      return (this.name === "lib" && this.parentPath.startsWith("/proc/")) || isSymbolicLink.call(this);
    });
    const run = async (name: string, command: string) => {
      a.begin(name, `export STALE_LINKS='${list}' LD_PRELOAD='${so}'; ${command}`);
      return { result: (await a.end(name)).result, output: a.record.output(name).join("") };
    };
    const ok = { result: OK.result, output: "" };
    expect(await run("pnpm", "git init -q && echo node_modules/ > .gitignore && mkdir -p node_modules/.pnpm/lib && ln -s .pnpm/lib node_modules/lib")).toEqual(ok);
    await a.gate();
    expect(await run("bun", "rm -rf node_modules && mkdir -p node_modules/lib node_modules/other && echo saved > node_modules/lib/file")).toEqual(ok);
    // An ordinary refusal needs no advice.
    expect((await run("plain", "rm node_modules/other")).output).toBe("rm: cannot remove 'node_modules/other': Is a directory\n");
    const failed = await run("rm", "rm -rf node_modules");
    expect(failed.result).toEqual({ how: "exit", code: 1 });
    const advice = "mv -T 'node_modules' 'node_modules.fleetd-old' && rm -rf 'node_modules.fleetd-old'";
    expect(failed.output).toBe(`rm: cannot remove 'node_modules/lib': Is a directory
fleetd: The disk still lists these folders as the links they replaced, so they can't be deleted where they are: node_modules/lib. Rename first, then delete: ${advice}\n`);
    expect(await run("advice", advice)).toEqual(ok);
    expect(readdirSync(a.work).filter((name) => name.startsWith("node_modules"))).toEqual([]);
  });

  test("one budget covers the whole checkout search, then the remaining packages wait", async () => {
    const { a } = await installSetup();
    const root = a.file("node_modules");
    const now = performance.now.bind(performance);
    let elapsed = 0;
    using clock = spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    const names = Tree.prototype.names;
    const visited: string[] = [];
    using list = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path, first, forGit) {
      if (forGit) {
        visited.push(path);
        elapsed += 600;
      }
      return names.call(this, path, first, forGit);
    });
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p node_modules/a/deep node_modules/b/deep
echo installed > node_modules/b/deep/file
echo lock > bun.lock`);
    expect(await a.end("install", 3_000)).toEqual({ ...OK, left: "size" });
    expect(visited).toHaveLength(2);
    expect(visited[0]).toBe(root);
    expect([root + "/a", root + "/b"]).toContain(visited[1]!);
    expect(a.has("bun.lock")).toBe("lock\n");
    expect(a.has("node_modules/b/deep/file")).toBeUndefined();
    expect(a.op("install").end?.tools).toBe(true);
    await a.gate();
    expect(a.has("node_modules/b/deep/file")).toBe("installed\n");
  });

  test("the checkout search visits each new directory once and leaves saved siblings alone", async () => {
    const { a } = await installSetup();
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir -p node_modules/old/nested");
    expect((await a.end("install")).result).toEqual(OK.result);
    await a.gate();
    using list = spyOn(Tree.prototype, "names");
    a.begin("more", "mkdir -p node_modules/a/inner node_modules/b/inner");
    expect((await a.end("more")).result).toEqual(OK.result);
    const visits = list.mock.calls.filter(([, , forGit]) => forGit).map(([path]) => path);
    const roots = ["a", "b"].map((name) => a.file("node_modules/" + name));
    expect(visits.slice(0, 2).sort()).toEqual(roots);
    expect(visits.slice(2).sort()).toEqual(roots.map((root) => root + "/inner"));
  });

  test("the first install can fill a package folder after a tick has already watched it", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir node_modules
until test -e ../go; do sleep .01; done
for i in $(seq 2000); do echo "$i" > node_modules/f$i; done`);
    await waitFor(() => notices.ignored.has(root), 5_000, "early package watch");
    using stat = spyOn(Tree.prototype, "stat");
    writeFileSync(join(a.dir, "go"), "");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    expect(stat.mock.calls.filter(([path]) => path.startsWith(root + "/")).length).toBe(0);
    await a.gate();
    expect(a.has("node_modules/f2000")).toBe("2000\n");
  }, 10_000);

  test("a failed watch cannot restart the same package batch forever", async () => {
    const { a, notices } = await installSetup();
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir node_modules
for i in $(seq 1500); do echo "$i" > node_modules/f$i; done`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    using watch = spyOn(libc, "watch").mockReturnValueOnce(undefined);
    for (let i = 0; i < 5 && !a.op("install").home; i++) {
      const n = a.keeper.gate(false, true, "next");
      await waitFor(() => a.keeper.gated.has(n), 5_000, "a batch after watch loss");
    }
    expect(notices.blind).toBe(true);
    expect(a.op("install").home).toBe(true);
    expect(a.has("node_modules/f1500")).toBe("1500\n");
  }, 15_000);

  test("a clean Bun reinstall can start in each background scan without an open package descriptor", async () => {
    const held: string[] = [];
    const { a, notices } = await installSetup((command, leaf) => {
      const root = join(command.cwd, "node_modules");
      for (const fd of readdirSync("/proc/self/fd")) {
        try {
          const path = readlinkSync("/proc/self/fd/" + fd);
          if (path === root || path.startsWith(root + "/")) held.push(path);
        } catch {}
      }
      return launchHere(command, leaf);
    });
    const install = `set -e
rm -rf node_modules
HOME="$PWD/.." BUN_INSTALL_CACHE_DIR="$PWD/../cache" ${JSON.stringify(process.execPath)} install --ignore-scripts
test -f node_modules/pkg/f2000`;
    a.begin("first", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir ../package
echo '{"name":"pkg","version":"1.0.0"}' > ../package/package.json
for i in $(seq 2000); do echo "$i" > ../package/f$i; done
tar -czf ../pkg.tgz -C .. package
echo '{"dependencies":{"pkg":"file:../pkg.tgz"}}' > package.json
${install}`);
    expect(await a.end("first")).toEqual({ ...OK, left: "size" });
    const stat = Tree.prototype.stat;
    const during: string[] = [];
    let start: string | undefined;
    using scan = spyOn(Tree.prototype, "stat").mockImplementation(function (this: Tree, path) {
      const result = stat.call(this, path);
      if (path.startsWith(a.file("node_modules/pkg/"))) {
        if (notices.running()) during.push(path);
        if (start) {
          a.begin(start, install);
          start = undefined;
        }
      }
      return result;
    });
    for (let i = 0; i < 10; i++) {
      const op = "again" + i;
      start = op;
      a.keeper.gate(false, true, "next");
      await waitFor(() => !start, 5_000, "a package lookup");
      expect(await a.end(op)).toEqual({ ...OK, left: "size" });
      expect(a.op(op).end?.tools).toBe(true);
    }
    expect(held).toEqual([]);
    expect(during).toEqual([]);
    await a.gate();
    expect(a.has("node_modules/pkg/f2000")).toBe("2000\n");
  }, 30_000);

  test("a short command returns without touching a linked pnpm tree being removed", async () => {
    const { a, notices } = await installSetup();
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p node_modules/.pnpm/a node_modules/.pnpm/b
echo data > node_modules/.pnpm/a/file
${JSON.stringify(process.execPath)} -e 'for (let i = 1; i <= 500; i++) require("node:fs").linkSync("node_modules/.pnpm/a/file", "node_modules/.pnpm/b/f" + i)'
ln -s .pnpm/a node_modules/a
ln -s .pnpm/b node_modules/b`);
    expect((await a.end("install")).result).toEqual(OK.result);
    await a.gate();
    expect(a.has("node_modules/.pnpm/b/f500")).toBe("data\n");
    const root = a.file("node_modules");
    expect(notices.ignored.has(root)).toBe(true);
    using list = spyOn(Tree.prototype, "names");
    using stat = spyOn(Tree.prototype, "stat");
    // Stop between two parts of the removal, with live links and deletion notices.
    a.begin("remove", `set -e
rm -rf node_modules/a node_modules/.pnpm/a
touch ../removed
until test -e ../go; do sleep .02; done
rm -rf node_modules`);
    await waitFor(() => existsSync(join(a.dir, "removed")), 5_000, "partial removal");
    a.begin("short", "true");
    expect((await a.end("short", 3_000)).result).toEqual(OK.result);
    expect(a.op("short").end?.tools).toBe(true);
    const inside = (path: string) => path === root || path.startsWith(root + "/");
    expect(list.mock.calls.some(([path]) => inside(path))).toBe(false);
    expect(stat.mock.calls.some(([path]) => inside(path))).toBe(false);
    writeFileSync(join(a.dir, "go"), "");
    expect((await a.end("remove")).result).toEqual(OK.result);
    await a.gate();
    expect(a.has("node_modules/.pnpm/b/f500")).toBeUndefined();
  }, 15_000);

  test.each(["index", "lost notices"])("protects the reinstall across %s and saves the replacement at the end", async (why) => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    if (why === "index") await a.gate();
    const inside = (path: string) => path === root || path.startsWith(root + "/");
    using list = spyOn(Tree.prototype, "names");
    using stat = spyOn(Tree.prototype, "stat");
    if (why === "index") {
      a.begin("stage", "echo old > source && git add source");
      expect(await a.end("stage")).toEqual(OK);
      expect(list.mock.calls.some(([path]) => inside(path))).toBe(false);
    }
    a.begin("reinstall", `set -e
echo changed > source
${why === "index" ? "git add source" : ""}
rm -rf node_modules
mkdir -p node_modules/new
echo final > node_modules/new/file
touch ready
while [ ! -e stop ]; do sleep .03; done`);
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live reinstall");
    // Simulate missed notices independently of the host's queue capacity.
    if (why === "lost notices") {
      notices.read();
      notices.paths.clear();
      notices.lost = true;
    }
    const next = a.keeper.gate(false, true, "next");
    const later = a.keeper.gate(false, true, "later");
    await waitFor(() => a.keeper.gated.has(later), 5_000, "the source gate");
    expect(a.has("source")).toBe("changed\n");
    expect(list.mock.calls.some(([path]) => inside(path))).toBe(false);
    // Only the overflow check may lstat the name itself from the parent.
    expect(stat.mock.calls.map(([path]) => path).filter(inside)).toEqual(why === "index" ? [] : [root]);
    expect(notices.ignored.has(root)).toBe(true);
    expect(a.keeper.gated.has(next)).toBe(false);
    a.write("stop", "");
    expect((await a.end("reinstall")).result).toEqual(OK.result);
    await waitFor(() => a.keeper.gated.has(next), 5_000, "the delayed copy");
    await a.gate();
    expect(a.has("node_modules/new/file")).toBe("final\n");
    expect(a.has("node_modules/big")).toBeUndefined();
  }, 20_000);

  test("a lost rule change still brings source forward beside a running command", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    a.begin("hold", "touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");
    // Drop both events as if the queue had overflowed before the rule changed.
    const cached = notices.ignored.get(root)!;
    a.write(".gitignore", "");
    a.write("node_modules/source", "saved");
    notices.read();
    notices.paths.clear();
    notices.ignored.set(root, cached);
    notices.lost = true;
    a.begin("short", "true");
    expect((await a.end("short")).result).toEqual(OK.result);
    expect(a.has("node_modules/source")).toBe("saved");
    a.write("stop", "");
    await a.end("hold");
  }, 20_000);

  test("a nested checkout inside a cached folder sends its edits beside another command", async () => {
    const { a, notices } = await installSetup();
    a.begin("install", "git init -q && echo vendor/ > .gitignore && mkdir vendor && truncate -s 2M vendor/large");
    expect(await a.end("install")).toMatchObject({ ...OK, left: "size" });
    expect(notices.ignored.has(a.file("vendor"))).toBe(true);
    a.begin("init", "mkdir vendor/sub && git init -q vendor/sub && echo v1 > vendor/sub/file");
    expect((await a.end("init")).result).toEqual(OK.result);
    expect(a.has("vendor/sub/file")).toBe("v1\n");
    a.begin("hold", "touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");
    a.begin("edit", "echo v2 > vendor/sub/file");
    expect((await a.end("edit")).result).toEqual(OK.result);
    expect(a.has("vendor/sub/file")).toBe("v2\n");
    expect(notices.ignored.has(a.file("vendor"))).toBe(false);
    a.write("stop", "");
    await a.end("hold");
  }, 20_000);

  test("a removed cached folder needs no Git lookup during a reinstall", async () => {
    const { a, notices } = await installSetup();
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect((await a.end("install")).result).toEqual(OK.result);
    a.begin("remove", "rm -rf node_modules");
    expect((await a.end("remove")).result).toEqual(OK.result);
    expect(notices.ignored.has(a.file("node_modules"))).toBe(true);
    a.begin("reinstall", "mkdir node_modules && echo replacement > node_modules/file && touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live reinstall");
    using git = spyOn(Bun, "spawn");
    a.begin("short", "echo hi > source");
    expect((await a.end("short")).result).toEqual(OK.result);
    expect(a.has("source")).toBe("hi\n");
    expect(git.mock.calls.some(([cmd]) => Array.isArray(cmd) && cmd.includes("check-ignore"))).toBe(false);
    a.write("stop", "");
    await a.end("reinstall");
    await a.gate();
    expect(a.has("node_modules/file")).toBe("replacement\n");
  }, 20_000);

  test.each([".gitignore", "pkg/.gitignore", ".git/info/exclude", "global excludes", "git add -f", "external index"])("saves the command's file when %s changes", async (why) => {
    const { a, notices } = await installSetup();
    const dir = "pkg/node_modules";
    const path = dir + "/data";
    const track = why === "git add -f" || why === "external index";
    const rule = track ? ".gitignore" : why === "global excludes" ? "../ignore" : why;
    a.begin("install", `set -e
git init -q ${why === "external index" ? "--separate-git-dir=../repo" : ""}
mkdir -p ${dir}
${why === "global excludes" ? 'git config core.excludesFile "$PWD/../ignore"' : ""}
echo node_modules/ > ${rule}
truncate -s 2M ${dir}/large
echo earlier > ${path}
git check-ignore -q ${dir}`);
    expect((await a.end("install")).result).toEqual(OK.result);
    if (why !== "global excludes" && why !== "external index") expect(notices.ignored.has(a.file(dir))).toBe(true);
    a.begin("server", "touch ready; while [ ! -e stop ]; do sleep 0.03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");
    a.begin("change", `set -e
${track ? "git add -f " + path : "> " + rule}
echo source > ${path}`);
    expect((await a.end("change")).result).toEqual(OK.result);
    expect(a.has(path)).toBe("source\n");
    a.write("stop", "");
    expect((await a.end("server")).result).toEqual(OK.result);
  }, 20_000);

  test("a keeper rule edit that leaves the folder ignored never opens it during a reinstall", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    a.begin("reinstall", "rm -rf node_modules; mkdir node_modules; echo final > node_modules/file; touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live reinstall");
    using list = spyOn(Tree.prototype, "names");
    const us = a.record.us;
    a.edit({ [a.file(".gitignore")]: "node_modules/\n# comment\n" });
    await waitFor(() => a.record.us > us, 5_000, "the rule edit");
    a.begin("short", "true");
    expect((await a.end("short")).result).toEqual(OK.result);
    expect(notices.paused).toBe(true);
    expect(list.mock.calls.some(([path]) => path === root || path.startsWith(root + "/"))).toBe(false);
    a.write("stop", "");
    await a.end("reinstall");
    await a.gate();
    expect(a.has("node_modules/file")).toBe("final\n");
  }, 20_000);

  test.each(["file", "symlink"])("a real queue overflow during replacement sends the %s before the other command ends", async (kind) => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir node_modules
truncate -s 3M node_modules/big
for i in $(seq 1 25); do mkdir -p noise/p$i; done`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);
    a.begin("hold", "touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");

    // Delay the reader until the kernel has dropped the replacement event.
    // Creating, writing and unlinking each file queues at least four events.
    const limit = Number(readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8"));
    using paused = spyOn(notices, "read").mockImplementation(() => {});
    a.begin("replace", `set -e
${JSON.stringify(process.execPath)} -e '
  const fs = require("node:fs");
  for (let i = 0; i < ${Math.max(30_000, Math.ceil(limit / 4) + 1)}; ++i) {
    const file = "noise/p" + (1 + i % 25) + "/" + i;
    fs.writeFileSync(file, "x");
    fs.unlinkSync(file);
  }'
rm -rf node_modules
${kind === "file" ? "echo v1 > node_modules" : "ln -s target1 node_modules"}
touch ../replaced
while [ ! -e ../resume ]; do sleep .03; done`);
    await waitFor(() => existsSync(join(a.dir, "replaced")), 15_000, "replacement during overflow");
    paused.mockRestore();
    expect(notices.lost).toBe(false);
    expect(notices.blind).toBe(false);
    notices.read();
    expect(notices.lost).toBe(true);
    expect(notices.ignored.has(root)).toBe(true);
    writeFileSync(join(a.dir, "resume"), "");
    expect((await a.end("replace")).result).toEqual(OK.result);
    expect(a.op("hold").end).toBeUndefined();
    if (kind === "file") expect(a.has("node_modules")).toBe("v1\n");
    else expect(a.copy.tree()).toContainEqual(["node_modules", "link", 0, 0, "target1"]);
    expect(notices.ignored.has(root)).toBe(false);
    a.write("stop", "");
    await a.end("hold");
  }, 30_000);

  function overflowEvents(notices: Notices) {
    let active = false;
    const realRead = Notices.prototype.read;
    const spy = spyOn(Notices.prototype, "read").mockImplementation(function (this: Notices) {
      if (!active || this !== notices) return realRead.call(this);
      const fuse = [...this.fuse];
      const kept = new Map(this.paths);
      this.fuse.clear();
      try {
        realRead.call(this);
      } finally {
        for (const root of fuse) this.fuse.add(root);
      }
      this.paths.clear();
      for (const [path, change] of kept) this.paths.set(path, change);
      this.lost = true;
      const now = Date.now();
      for (const [root, times] of this.ignored) {
        times.last = now;
        this.add(root, NAMED);
      }
    });
    return {
      set: (on: boolean) => {
        if (!on && active) notices.read();
        active = on;
      },
      [Symbol.dispose]: () => spy.mockRestore(),
    };
  }

  test("a keeper rule edit during lost notices clears cached ignored folders", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    a.begin("hold", "touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");

    using overflow = overflowEvents(notices);
    overflow.set(true);
    a.edit({ [a.file(".gitignore")]: "" });
    await waitFor(() => readFileSync(a.file(".gitignore"), "utf8") === "", 5_000, "keeper cleared .gitignore");
    overflow.set(false);

    a.begin("edit1", "echo saved > node_modules/source");
    expect((await a.end("edit1")).result).toEqual(OK.result);
    expect(notices.ignored.has(root)).toBe(false);
    expect(a.has("node_modules/source")).toBe("saved\n");

    a.write("stop", "");
    expect((await a.end("hold")).result).toEqual(OK.result);
    await a.gate();
    expect(notices.ignored.has(root)).toBe(false);

    a.begin("hold2", "touch ready2; while [ ! -e stop2 ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready2")), 5_000, "second live writer");
    a.begin("edit2", "echo saved2 > node_modules/source2");
    expect((await a.end("edit2")).result).toEqual(OK.result);
    expect(a.has("node_modules/source2")).toBe("saved2\n");
    a.write("stop2", "");
    expect((await a.end("hold2")).result).toEqual(OK.result);
  }, 20_000);

  test("lost notices arriving during tracked-path recheck still catch a rule edit", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    a.begin("hold", "touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");

    using overflow = overflowEvents(notices);
    let injected = false;
    const realSpawn = Bun.spawn;
    using spawnSpy = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
      const proc = realSpawn(...args);
      const cmd = args[0];
      if (!injected && Array.isArray(cmd) && cmd.includes("ls-files")) {
        injected = true;
        overflow.set(true);
        a.write(".gitignore", "");
        a.write("node_modules/source", "saved\n");
        overflow.set(false);
      }
      return proc;
    }) as typeof Bun.spawn);

    a.begin("stage", "echo other > other && git add other");
    expect((await a.end("stage")).result).toEqual(OK.result);
    expect(injected).toBe(true);
    expect(notices.ignored.has(root)).toBe(false);
    expect(a.has("node_modules/source")).toBe("saved\n");

    a.begin("edit2", "echo saved2 > node_modules/source2");
    expect((await a.end("edit2")).result).toEqual(OK.result);
    expect(a.has("node_modules/source2")).toBe("saved2\n");
    a.write("stop", "");
    expect((await a.end("hold")).result).toEqual(OK.result);
  }, 20_000);

  test("a rule edit during a full walk with lost notices still clears cached ignored folders", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    a.begin("hold", "touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");

    using overflow = overflowEvents(notices);
    let injected = false;
    const realNames = Tree.prototype.names;
    using namesSpy = spyOn(Tree.prototype, "names").mockImplementation(function (this: Tree, path: string, before?: (folder: string) => void) {
      const list = realNames.call(this, path, before);
      if (!injected && path === a.work) {
        injected = true;
        overflow.set(true);
        a.write(".gitignore", "");
        a.write("node_modules/source", "saved\n");
        overflow.set(false);
      }
      return list;
    });

    notices.lost = true;
    a.begin("short", "true");
    expect((await a.end("short")).result).toEqual(OK.result);
    expect(injected).toBe(true);
    expect(notices.ignored.has(root)).toBe(false);
    expect(a.has("node_modules/source")).toBe("saved\n");

    a.begin("edit2", "echo saved2 > node_modules/source2");
    expect((await a.end("edit2")).result).toEqual(OK.result);
    expect(a.has("node_modules/source2")).toBe("saved2\n");
    a.write("stop", "");
    expect((await a.end("hold")).result).toEqual(OK.result);
  }, 20_000);

  test.each(["file", "symlink"] as const)("replacing a removed cached folder with a %s during lost notices clears the cache", async (kind) => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    a.begin("remove", "rm -rf node_modules");
    expect((await a.end("remove")).result).toEqual(OK.result);
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    using overflow = overflowEvents(notices);
    overflow.set(true);
    a.begin("replace", kind === "file" ? "echo v1 > node_modules" : "ln -s target1 node_modules");
    const replaced = await a.end("replace");
    overflow.set(false);
    expect(replaced.result).toEqual(OK.result);
    expect(notices.ignored.has(root)).toBe(false);
    if (kind === "file") expect(a.has("node_modules")).toBe("v1\n");
    else expect(a.copy.tree()).toContainEqual(["node_modules", "link", 0, 0, "target1"]);

    a.begin("hold", "touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");
    a.begin("edit", kind === "file" ? "echo v2 > node_modules" : "rm node_modules && ln -s target2 node_modules");
    expect((await a.end("edit")).result).toEqual(OK.result);
    if (kind === "file") expect(a.has("node_modules")).toBe("v2\n");
    else expect(a.copy.tree()).toContainEqual(["node_modules", "link", 0, 0, "target2"]);
    a.write("stop", "");
    expect((await a.end("hold")).result).toEqual(OK.result);
  }, 20_000);

  test("a .gitignore inside a cached folder or sibling dir never triggers a recheck or stats it during a reinstall", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p node_modules/pkg other
echo dist/ > node_modules/pkg/.gitignore
truncate -s 2M node_modules/big`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    const inside = (path: string) => path === root || path.startsWith(root + "/");
    using list = spyOn(Tree.prototype, "names");
    using stat = spyOn(Tree.prototype, "stat");
    using spawn = spyOn(Bun, "spawn");

    a.begin("reinstall", `set -e
rm -f node_modules/pkg/.gitignore
rm -rf node_modules
touch ../removed
while [ ! -e ../make ]; do sleep .02; done
mkdir -p node_modules/pkg
echo installed > node_modules/pkg/index.js
touch ../made
while [ ! -e ../finish ]; do sleep .02; done`);
    await waitFor(() => existsSync(join(a.dir, "removed")), 5_000, "removed");

    a.begin("short1", "echo x > other/.gitignore && echo s1 > s1");
    expect((await a.end("short1")).result).toEqual(OK.result);
    expect(notices.recheck).toBeUndefined();
    expect(notices.ignored.has(root)).toBe(true);
    expect(list.mock.calls.some(([path]) => inside(path))).toBe(false);
    expect(stat.mock.calls.some(([path]) => inside(path))).toBe(false);
    expect(spawn.mock.calls.some(([cmd]) => Array.isArray(cmd) && cmd.includes("check-ignore"))).toBe(false);

    writeFileSync(join(a.dir, "make"), "");
    await waitFor(() => existsSync(join(a.dir, "made")), 5_000, "made");
    a.begin("short2", "echo s2 > s2");
    expect((await a.end("short2")).result).toEqual(OK.result);
    expect(list.mock.calls.some(([path]) => inside(path))).toBe(false);
    expect(stat.mock.calls.some(([path]) => inside(path))).toBe(false);
    expect(spawn.mock.calls.some(([cmd]) => Array.isArray(cmd) && cmd.includes("check-ignore"))).toBe(false);

    writeFileSync(join(a.dir, "finish"), "");
    expect((await a.end("reinstall")).result).toEqual(OK.result);
    await a.gate();
    expect(a.has("node_modules/pkg/index.js")).toBe("installed\n");
  }, 20_000);

  test("a removed cached folder stays cached across lost notices and harmless rule edits", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", "git init -q && echo node_modules/ > .gitignore && mkdir node_modules && truncate -s 2M node_modules/big");
    expect((await a.end("install")).result).toEqual(OK.result);
    a.begin("remove", "rm -rf node_modules");
    expect((await a.end("remove")).result).toEqual(OK.result);
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    const us = a.record.us;
    a.edit({ [a.file(".gitignore")]: "node_modules/\n# comment\n" });
    await waitFor(() => a.record.us > us, 5_000, "harmless rule edit");
    notices.lost = true;
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    using list = spyOn(Tree.prototype, "names");
    a.begin("reinstall", "mkdir -p node_modules/pkg && echo replacement > node_modules/pkg/file && touch ready; while [ ! -e stop ]; do sleep .03; done");
    await waitFor(() => existsSync(a.file("ready")), 5_000, "a live reinstall");
    a.begin("short", "echo hi > source");
    expect((await a.end("short")).result).toEqual(OK.result);
    expect(a.has("source")).toBe("hi\n");
    expect(list.mock.calls.some(([path]) => path === root || path.startsWith(root + "/"))).toBe(false);

    a.write("stop", "");
    expect((await a.end("reinstall")).result).toEqual(OK.result);
    await a.gate();
    expect(a.has("node_modules/pkg/file")).toBe("replacement\n");
  }, 20_000);

  test("a detached writer releases an unignored cached folder once its rest cap expires", async () => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir node_modules
truncate -s 2M node_modules/big
echo secret > node_modules/secret`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    expect(notices.ignored.has(root)).toBe(true);

    a.begin("bg", "sh -c 'touch ready; while [ ! -e stop ]; do sleep .05; done' </dev/null >/dev/null 2>&1 &");
    expect((await a.end("bg")).result).toEqual(OK.result);
    await waitFor(() => existsSync(a.file("ready")), 5_000, "detached writer");

    const us = a.record.us;
    a.edit({ [a.file(".gitignore")]: "" });
    await waitFor(() => a.record.us > us, 5_000, "rule clear");
    expect(notices.recheck).toBe("rules");

    let reads = 0;
    const realRead = Notices.prototype.read;
    {
      using count = spyOn(Notices.prototype, "read").mockImplementation(function (this: Notices) {
        if (this === notices) reads++;
        return realRead.call(this);
      });
      await waitFor(() => reads >= 2, 5_000, "a paused tick");
    }

    const entry = notices.ignored.get(root)!;
    entry.first -= 120_000;
    entry.last -= 120_000;
    expect(notices.resting(root)).toBe(false);

    await waitFor(() => a.has("node_modules/secret") === "secret\n", 5_000, "detached release");
    expect(notices.ignored.has(root)).toBe(false);

    a.write("stop", "");
    await a.gate();
  }, 20_000);

  test("rechecking a nested cached folder after a rule edit releases its parent descriptor", async () => {
    const { a, notices } = await installSetup();
    const pkg = a.file("pkg");
    const root = a.file("pkg/node_modules");
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir -p pkg/node_modules
truncate -s 2M pkg/node_modules/big`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    const us = a.record.us;
    a.edit({ [a.file(".gitignore")]: "node_modules/\n# comment\n" });
    await waitFor(() => a.record.us > us, 5_000, "harmless rule edit");
    expect(notices.recheck).toBe("rules");

    const openOnParent = () =>
      readdirSync("/proc/self/fd").flatMap((fd) => {
        try {
          const target = readlinkSync(`/proc/self/fd/${fd}`);
          return target === pkg || target.startsWith(pkg + "/") ? [`${fd}->${target}`] : [];
        } catch {
          return [];
        }
      });
    let checkedDuringIgnore = false;
    let openDuringIgnore: string[] = [];
    const origSpawn = Bun.spawn;
    using _spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: unknown, opts: unknown) => {
      if (Array.isArray(cmd) && cmd.includes("check-ignore")) {
        checkedDuringIgnore = true;
        openDuringIgnore = openOnParent();
      }
      return origSpawn(cmd as Parameters<typeof Bun.spawn>[0], opts as Parameters<typeof Bun.spawn>[1]);
    }) as typeof Bun.spawn);

    await a.gate();
    expect(checkedDuringIgnore).toBe(true);
    expect(openDuringIgnore).toEqual([]);
    expect(notices.ignored.has(root)).toBe(true);
    expect(openOnParent()).toEqual([]);
  }, 20_000);

  test.each(["hard link", "mmap"] as const)("a rule change via %s without an inotify event still rechecks cached ignored folders", async (how) => {
    const { a, notices } = await installSetup();
    const root = a.file("node_modules");
    a.begin("install", `set -e
git init -q
echo node_modules/ > .gitignore
mkdir node_modules
truncate -s 2M node_modules/big`);
    expect(await a.end("install")).toEqual({ ...OK, left: "size" });
    await a.gate();
    expect(notices.ignored.has(root)).toBe(true);

    if (how === "hard link") {
      a.begin("hold", "touch ready; while [ ! -e stop ]; do sleep .03; done");
      await waitFor(() => existsSync(a.file("ready")), 5_000, "hold");

      a.begin("edit1", "set -e\nln .gitignore ../hl\n: > ../hl\nrm ../hl\necho saved > node_modules/source");
      expect((await a.end("edit1")).result).toEqual(OK.result);
      expect(notices.ignored.has(root)).toBe(false);
      expect(a.has(".gitignore")).toBe("");
      expect(a.has("node_modules/source")).toBe("saved\n");

      a.write("stop", "");
      expect((await a.end("hold")).result).toEqual(OK.result);
      await a.gate();

      a.begin("hold2", "touch ready2; while [ ! -e stop2 ]; do sleep .03; done");
      await waitFor(() => existsSync(a.file("ready2")), 5_000, "hold2");
      a.begin("edit2", "echo saved2 > node_modules/source2");
      expect((await a.end("edit2")).result).toEqual(OK.result);
      expect(a.has("node_modules/source2")).toBe("saved2\n");
      a.write("stop2", "");
      expect((await a.end("hold2")).result).toEqual(OK.result);
    } else {
      a.begin(
        "hold",
        `mkfifo ../go; exec '${process.execPath}' -e 'const fs = require("node:fs"); globalThis.m = Bun.mmap(".gitignore", { shared: true }); fs.writeFileSync("../ready", ""); fs.readFileSync("../go"); m[0] = 35; fs.writeFileSync("node_modules/source", "saved\\n"); fs.writeFileSync("../ready2", ""); while (!fs.existsSync("../stop")) Bun.sleepSync(30)'`,
      );
      await waitFor(() => existsSync(a.file("../ready")), 10_000, "mmap ready");
      await a.gate();
      expect(notices.ignored.has(root)).toBe(true);

      writeFileSync(a.file("../go"), "");
      await waitFor(() => existsSync(a.file("../ready2")), 10_000, "mmap write");

      a.begin("short", "true");
      expect((await a.end("short")).result).toEqual(OK.result);
      expect(notices.ignored.has(root)).toBe(false);
      expect(a.has(".gitignore")).toBe("#ode_modules/\n");
      expect(a.has("node_modules/source")).toBe("saved\n");

      writeFileSync(a.file("../stop"), "");
      expect((await a.end("hold")).result).toEqual(OK.result);
    }
  }, 30_000);
});

test.skipIf(!useCgroup())("a short command waits for its new folder beside a writer and saves it before returning", async () => {
  let notices: Notices | undefined;
  const watch = Notices.prototype.watch;
  using watches = spyOn(Notices.prototype, "watch").mockImplementation(function (this: Notices, ...args) {
    notices = this;
    return watch.apply(this, args);
  });
  const a = await setup();
  notices!.fuse.add(a.work);
  a.join();
  a.begin("long", "touch ready; while [ ! -e stop ]; do sleep 0.03; done");
  await waitFor(() => existsSync(a.file("ready")), 5_000, "a live writer");
  const started = Date.now();
  a.begin("short", "mkdir d && echo saved > d/base");
  expect(await a.end("short")).toEqual(OK);
  expect(Date.now() - started).toBeGreaterThanOrEqual(200);
  expect(a.has("d/base")).toBe("saved\n");
  a.write("stop", "");
  expect(await a.end("long")).toEqual(OK);
}, 20_000);

test("Notices defers a continuously remade folder past 3 s up to 30 s, and takes immediately at command end", () => {
  const home = tempHome();
  cleanups.push(home.done);
  const root = join(home.dir, "work");
  mkdirSync(root);
  const notices = new Notices();
  cleanups.push(() => notices.close());
  notices.watch(root, root);

  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  cleanups.push(() => clock.mockRestore());

  const remake = (step: number) => {
    rmSync(join(root, "d"), { recursive: true, force: true });
    mkdirSync(join(root, "d/sub"), { recursive: true });
    writeFileSync(join(root, "d/sub/base"), `v${step}`);
    notices.read();
  };

  remake(1);
  // Still actively changing at 5 s (past old 3 s limit) and 29.9 s: deferred by take(false).
  now += 5_000;
  remake(2);
  expect(notices.take(false)).toEqual([]);
  now += 24_900;
  remake(3);
  expect(notices.take(false)).toEqual([]);

  // At 30 s cap, take(false) releases the deferred paths.
  now += 100;
  remake(4);
  const atCap = notices.take(false).map(([p]) => p);
  expect(atCap).toContain(join(root, "d"));

  // Command end (take(true)) always takes immediately even while active.
  now += 1_000;
  remake(5);
  expect(notices.take(false)).toEqual([]);
  const atEnd = notices.take(true).map(([p]) => p);
  expect(atEnd).toContain(join(root, "d"));
});

test("probeDeadDir and Tree.heal work safely on ext4 without creating entries, following symlinks, or removing replaced dirs", async () => {
  const h = await standalone();
  cleanups.push(h.close);

  // 1. Living empty dir: probeDeadDir returns "alive" and creates nothing visible.
  const living = h.file("living");
  mkdirSync(living);
  const liveFd = openSync(living, libc.O_PATH | constants.O_DIRECTORY | libc.O_CLOEXEC);
  try {
    expect(libc.probeDeadDir(liveFd)).toBe("alive");
  } finally {
    closeSync(liveFd);
  }
  expect(readdirSync(living)).toEqual([]);

  // 2. Living dir with an existing file named `.fleetd-dead-probe`: untouched.
  writeFileSync(join(living, ".fleetd-dead-probe"), "keep");
  const liveFd2 = openSync(living, libc.O_PATH | constants.O_DIRECTORY | libc.O_CLOEXEC);
  try {
    expect(libc.probeDeadDir(liveFd2)).toBe("alive");
  } finally {
    closeSync(liveFd2);
  }
  expect(readFileSync(join(living, ".fleetd-dead-probe"), "utf8")).toBe("keep");
  expect(h.tree.heal(living)).toBe(false);
  expect(readFileSync(join(living, ".fleetd-dead-probe"), "utf8")).toBe("keep");

  // 3. Unlinked (S_DEAD) dir on ext4: probeDeadDir returns "dead".
  const dead = h.file("dead");
  mkdirSync(dead);
  const deadFd = openSync(dead, libc.O_PATH | constants.O_DIRECTORY | libc.O_CLOEXEC);
  try {
    rmSync(dead, { recursive: true });
    expect(libc.probeDeadDir(deadFd)).toBe("dead");
  } finally {
    closeSync(deadFd);
  }

  // 4. Symlink to a directory: Tree.heal never follows it or touches its target.
  const target = h.file("target");
  mkdirSync(target);
  writeFileSync(join(target, "f"), "ok");
  symlinkSync(target, h.file("symdir"));
  expect(h.tree.heal(h.file("symdir"))).toBe(false);
  expect(readlinkSync(h.file("symdir"))).toBe(target);
  expect(readFileSync(join(target, "f"), "utf8")).toBe("ok");

  // 5. Concurrent replace on ext4 (dead fd's inode differs from current lstat inode): never removes replacement.
  const raced = h.file("raced");
  mkdirSync(raced);
  const realProbe = libc.probeDeadDir;
  const probeSpy = spyOn(libc, "probeDeadDir").mockImplementation((fd, check) => {
    rmSync(raced, { recursive: true });
    mkdirSync(raced);
    writeFileSync(join(raced, "fresh"), "new");
    return realProbe(fd, check);
  });
  cleanups.push(() => probeSpy.mockRestore());
  expect(h.tree.heal(raced)).toBe(false);
  expect(readFileSync(join(raced, "fresh"), "utf8")).toBe("new");
});

test("Tree queues dead folders and non-root ancestors on close, drains suspects top-down within cap, and keeps leftovers", async () => {
  const h = await standalone();
  cleanups.push(h.close);

  // 1. Closing a dead leaf `a/b/c` queues `a`, `a/b`, `a/b/c` and heals top-down.
  mkdirSync(h.file("a/b/c"), { recursive: true });
  expect(h.tree.has(h.file("a/b/c"))).toBe(true);
  rmSync(h.file("a"), { recursive: true });
  mkdirSync(h.file("a/b/c"), { recursive: true });
  const checked: string[] = [];
  const realOpen = libc.folderBeneath;
  const openSpy = spyOn(libc, "folderBeneath").mockImplementation((fd, path, kind, check) => {
    const res = realOpen(fd, path, kind, check);
    if (res !== undefined && typeof path === "string" && (path === "a" || path === "b" || path === "c")) checked.push(path);
    return res;
  });
  try {
    h.files.heal();
  } finally {
    openSpy.mockRestore();
  }
  // `a` is inspected before `a/b`, which is inspected before `a/b/c`.
  expect(checked.indexOf("a")).toBeLessThan(checked.indexOf("b"));
  expect(checked.indexOf("b")).toBeLessThan(checked.indexOf("c"));

  // 2. Suspects beyond the per-slice cap (64) stay queued for the next heal() call and are never dropped.
  const dirs: string[] = [];
  for (let i = 0; i < 70; i++) {
    const p = h.file(`cap-${String(i).padStart(2, "0")}`);
    mkdirSync(p);
    dirs.push(p);
    expect(h.tree.has(p)).toBe(true);
    rmSync(p, { recursive: true });
    mkdirSync(p);
    h.tree.forget();
  }
  const seen1 = new Set<string>();
  const spy1 = spyOn(libc, "folderBeneath").mockImplementation((fd, path, kind, check) => {
    if (typeof path === "string" && path.startsWith("cap-")) seen1.add(path);
    return realOpen(fd, path, kind, check);
  });
  try {
    h.tree.healSuspects();
  } finally {
    spy1.mockRestore();
  }
  expect(seen1.size).toBe(64);
  const seen2 = new Set<string>();
  const spy2 = spyOn(libc, "folderBeneath").mockImplementation((fd, path, kind, check) => {
    if (typeof path === "string" && path.startsWith("cap-")) seen2.add(path);
    return realOpen(fd, path, kind, check);
  });
  try {
    h.tree.healSuspects();
  } finally {
    spy2.mockRestore();
  }
  expect(seen2.size).toBe(6);
  expect(new Set([...seen1, ...seen2]).size).toBe(70);

  // 3. A stuck suspect (rmdir EBUSY) is tried once per heal() call instead of spinning, and stays queued for the next call.
  const stuck = h.file("stuck");
  mkdirSync(stuck);
  expect(h.tree.has(stuck)).toBe(true);
  rmSync(stuck, { recursive: true });
  mkdirSync(stuck);
  h.tree.forget();
  let rmdirCalls = 0;
  const realTraced = libc.traced;
  const probeSpy = spyOn(libc, "probeDeadDir").mockReturnValue("dead");
  const tracedSpy = spyOn(libc, "traced").mockImplementation((call, kind, fn, check) => {
    if (call === "rmdir" && kind === "dir") {
      rmdirCalls++;
      throw errno("EBUSY");
    }
    return realTraced(call, kind, fn, check);
  });
  try {
    h.tree.healSuspects();
    expect(rmdirCalls).toBe(1);
    h.tree.healSuspects();
    expect(rmdirCalls).toBe(2);
  } finally {
    tracedSpy.mockRestore();
    probeSpy.mockRestore();
  }
  // Once no longer dead, healSuspects drops it cleanly.
  h.tree.healSuspects();
});

test("files vanishing or replaced during look() or outgoing() never throw and replacements are indexed", async () => {
  // 1. Vanished mid-hash (gone): look(true) records gone without throwing or marking UNREAD.
  {
    const pHolder = { target: "" };
    let unlinked = false;
    const h = await standalone({
      hashOf: function* (tree, path) {
        if (!unlinked && path === pHolder.target) {
          unlinked = true;
          unlinkSync(path);
        }
        return yield* hashOf(tree, path);
      },
    });
    cleanups.push(h.close);
    pHolder.target = h.file("vanish.txt");
    writeFileSync(pHolder.target, "v1");
    await h.files.look(true);
    h.collectOutgoing();

    // Same size so Files.#one hashes content to compare with saved hash.
    writeFileSync(pHolder.target, "v2");
    await h.files.look(true);
    expect(unlinked).toBe(true);
    expect(h.files.isUnreadable(pHolder.target)).toBe(false);
    expect(h.collectOutgoing()).toContainEqual({ path: pHolder.target, kind: "gone" });
  }

  // 2. Vanished and replaced mid-hash: look(true) retries via #retry and indexes the replacement.
  {
    const pHolder = { target: "" };
    let replaced = false;
    const h = await standalone({
      hashOf: function* (tree, path) {
        if (!replaced && path === pHolder.target) {
          replaced = true;
          unlinkSync(path);
          writeFileSync(path, "v3-replacement");
          return undefined;
        }
        return yield* hashOf(tree, path);
      },
    });
    cleanups.push(h.close);
    pHolder.target = h.file("replace.txt");
    writeFileSync(pHolder.target, "v1");
    await h.files.look(true);
    h.collectOutgoing();

    // Same size so Files.#one calls hashOf; replacement happens inside hashOf and #retry picks it up.
    writeFileSync(pHolder.target, "v2");
    await h.files.look(true);
    expect(replaced).toBe(true);
    expect(h.files.isUnreadable(pHolder.target)).toBe(false);
    expect(h.collectOutgoing()).toContainEqual({ path: pHolder.target, kind: "file", text: "v3-replacement" });
  }

  // 3. Genuinely unreadable file (EACCES) is still marked UNREAD, not treated as vanished.
  if (process.getuid?.() !== 0) {
    const h = await standalone();
    cleanups.push(h.close);
    const secret = h.file("secret.txt");
    writeFileSync(secret, "hidden");
    chmodSync(secret, 0o000);
    cleanups.push(() => {
      try {
        chmodSync(secret, 0o600);
      } catch {}
    });
    await h.files.look(true);
    expect(h.files.isUnreadable(secret)).toBe(true);
  }

  // 4. ENOENT from Tree.open (e.g. /proc/self/fd/N race) and outgoing() returns undefined / marks unsure instead of throwing.
  {
    const h = await standalone();
    cleanups.push(h.close);
    const f = h.file("race-out.txt");
    writeFileSync(f, "initial");
    await h.files.look(true);

    // Simulate ENOENT thrown during open of /proc/self/fd/N inside Tree.open -> returns undefined.
    const realTraced = libc.traced;
    const tracedSpy = spyOn(libc, "traced").mockImplementation((call, kind, fn, check) => {
      if (call === "open" && kind === "file") throw errno("ENOENT");
      return realTraced(call, kind, fn, check);
    });
    expect(h.tree.open(f)).toBeUndefined();
    tracedSpy.mockRestore();

    // Simulate ENOENT thrown during fstat inside Tree.#file -> Tree.open returns undefined.
    const fstatSpy = spyOn(libc, "traced").mockImplementation((call, kind, fn, check) => {
      if (call === "fstat" && kind === "file") throw errno("ENOENT");
      return realTraced(call, kind, fn, check);
    });
    expect(h.tree.open(f)).toBeUndefined();
    fstatSpy.mockRestore();

    // Simulate ENOENT thrown during read in outgoing() before any part is sent -> does not throw, retries next look.
    let failedRead = false;
    const readSpy = spyOn(libc, "traced").mockImplementation((call, kind, fn, check) => {
      if (!failedRead && call === "read" && kind === "file") {
        failedRead = true;
        throw errno("ENOENT");
      }
      return realTraced(call, kind, fn, check);
    });
    const after = h.state.meta.got;
    const no = h.files.seal();
    const pieces = [...outgoing(h.files, h.tree, { no, after, seen: h.state.meta.us })];
    readSpy.mockRestore();
    expect(failedRead).toBe(true);
    expect(pieces.length).toBeGreaterThanOrEqual(1);
    expect(h.files.get(f)?.ino).toBe(0);
    await h.files.look(true);
    expect(h.collectOutgoing()).toContainEqual({ path: f, kind: "file", text: "initial" });
  }
});

test("Files.#one never marks a replaced file gone on a background tick or the last round of look(true)", async () => {
  // 1. Background tick (look(false)) mid-hash replace: no `gone` recorded or emitted; queued for retry.
  {
    const target = { path: "" };
    let replaced = false;
    const h = await standalone({
      hashOf: function* (tree, path) {
        if (!replaced && path === target.path) {
          replaced = true;
          unlinkSync(path);
          writeFileSync(path, "v3-live");
          return undefined;
        }
        return yield* hashOf(tree, path);
      },
    });
    cleanups.push(h.close);
    target.path = h.file("tick-hash.txt");
    writeFileSync(target.path, "v1");
    await h.files.look(true);
    h.collectOutgoing();
    h.state.set({ got: h.files.seal() });

    // Same size so #one calls hashOf; backdate clock delta so look(false) inspects immediately.
    writeFileSync(target.path, "v2");
    const future = Date.now() + 10_000;
    const clock = spyOn(Date, "now").mockReturnValue(future);
    try {
      await h.files.look(false);
    } finally {
      clock.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(h.files.get(target.path)?.kind).toBe("file");
    expect(h.notices.paths.has(target.path)).toBe(true);
    expect(h.collectOutgoing()).toEqual([]);

    await h.files.look(true);
    expect(h.collectOutgoing()).toContainEqual({ path: target.path, kind: "file", text: "v3-live" });
  }

  // 2. Background tick (look(false)) mid-readability replace: no `gone` or UNREAD; queued for retry.
  {
    const h = await standalone();
    cleanups.push(h.close);
    const f = h.file("tick-read.txt");
    writeFileSync(f, "r1");
    await h.files.look(true);
    h.collectOutgoing();
    h.state.set({ got: h.files.seal() });

    // Different size so #one skips hashOf and hits tree.readable().
    writeFileSync(f, "r2-longer");
    const realReadable = h.tree.readable.bind(h.tree);
    let replaced = false;
    const readSpy = spyOn(h.tree, "readable").mockImplementation((path, st) => {
      if (!replaced && path === f) {
        replaced = true;
        unlinkSync(f);
        writeFileSync(f, "r3-live");
        return false;
      }
      return realReadable(path, st);
    });
    const future = Date.now() + 10_000;
    const clock = spyOn(Date, "now").mockReturnValue(future);
    try {
      await h.files.look(false);
    } finally {
      clock.mockRestore();
      readSpy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(h.files.get(f)?.kind).toBe("file");
    expect(h.files.isUnreadable(f)).toBe(false);
    expect(h.notices.paths.has(f)).toBe(true);
    expect(h.collectOutgoing()).toEqual([]);

    await h.files.look(true);
    expect(h.collectOutgoing()).toContainEqual({ path: f, kind: "file", text: "r3-live" });
  }

  // 3. look(true) round 1 mid-hash replace: loops to round 2 before returning, delivering both live files with zero `gone`.
  {
    const targets = { first: "", second: "" };
    let r0 = false;
    let r1 = false;
    const h = await standalone({
      hashOf: function* (tree, path) {
        if (!r0 && path === targets.first) {
          r0 = true;
          unlinkSync(targets.first);
          writeFileSync(targets.first, "a3-r0");
          // Modify second.txt with same size so round 1 hashes it and triggers a round-1 retry.
          writeFileSync(targets.second, "b2");
          return undefined;
        }
        if (r0 && !r1 && path === targets.second) {
          r1 = true;
          unlinkSync(targets.second);
          writeFileSync(targets.second, "b3-r1");
          return undefined;
        }
        return yield* hashOf(tree, path);
      },
    });
    cleanups.push(h.close);
    targets.first = h.file("first.txt");
    targets.second = h.file("second.txt");
    writeFileSync(targets.first, "a1");
    writeFileSync(targets.second, "b1");
    await h.files.look(true);
    h.collectOutgoing();
    h.state.set({ got: h.files.seal() });

    writeFileSync(targets.first, "a2");
    await h.files.look(true);
    expect(r0).toBe(true);
    expect(r1).toBe(true);
    expect(h.files.get(targets.first)?.kind).toBe("file");
    expect(h.files.get(targets.second)?.kind).toBe("file");
    const out = h.collectOutgoing();
    expect(out.some((e) => e.kind === "gone")).toBe(false);
    expect(out).toContainEqual({ path: targets.first, kind: "file", text: "a3-r0" });
    expect(out).toContainEqual({ path: targets.second, kind: "file", text: "b3-r1" });
  }

  // 4. look(false) when a previously tracked dir was replaced by a file that changes right before readable(): records nothing (no dir `gone`, no lot).
  {
    const h = await standalone();
    cleanups.push(h.close);
    const d = h.file("was-dir");
    const child = h.file("was-dir/child.txt");
    mkdirSync(d);
    writeFileSync(child, "inside");
    await h.files.look(true);
    h.collectOutgoing();
    const sealed = h.files.seal();
    h.state.set({ got: sealed });

    rmSync(d, { recursive: true });
    writeFileSync(d, "now-file-1");
    h.notices.read();
    h.notices.take(true);
    h.notices.add(d, WRITTEN);

    let replaced = false;
    const origReadable = h.tree.readable.bind(h.tree);
    const readSpy = spyOn(h.tree, "readable").mockImplementation((path, st) => {
      if (!replaced && path === d) {
        replaced = true;
        unlinkSync(d);
        writeFileSync(d, "now-file-2");
        return false;
      }
      return origReadable(path, st);
    });
    const realNow = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(realNow + 60_000);
    try {
      await h.files.look(false);
    } finally {
      clock.mockRestore();
      readSpy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(h.files.get(d)?.kind).toBe("dir");
    expect(h.files.get(child)?.kind).toBe("file");
    expect(h.state.meta.own).toBe(sealed);
    expect(h.collectOutgoing()).toEqual([]);

    await h.files.look(true);
    expect(h.collectOutgoing()).toContainEqual({ path: d, kind: "file", text: "now-file-2" });
  }
});

test("multi-part outgoing() detects mid-transfer replacement, keeps valid part framing for Incoming, and re-sends", async () => {
  const sender = await standalone();
  cleanups.push(sender.close);
  const receiver = await standalone();
  cleanups.push(receiver.close);

  const big = sender.file("big.bin");
  const payload = Buffer.alloc(9 << 20, 0x5a);
  writeFileSync(big, payload);
  await sender.files.look(true);

  const after = sender.state.meta.got;
  const no = sender.files.seal();
  const gen = outgoing(sender.files, sender.tree, { no, after, seen: 0 });

  const p0 = gen.next();
  expect(p0.done).toBe(false);
  const e0 = p0.value!.message.entries.find((e) => e.path === big);
  expect(e0?.part).toEqual([0, 2]);
  expect(e0?.size).toBe(8 << 20);

  // Replace the file between part 0 and part 1 (nothing is open at yield).
  writeFileSync(big, "replaced-small");

  const p1 = gen.next();
  expect(p1.done).toBe(false);
  const e1 = p1.value!.message.entries.find((e) => e.path === big);
  expect(e1?.part).toEqual([1, 2]);
  expect(e1?.size).toBe(0);
  expect(p1.value!.message.last).toBe(true);
  expect(gen.next().done).toBe(true);

  // Receiver Incoming.add() accepts both parts cleanly without framing errors (`false` until `last`, then `true`).
  const remap = (lot: Lot): Lot => ({
    ...lot,
    entries: lot.entries.map((e) => ({ ...e, path: receiver.file(e.path.slice(sender.work.length + 1)) })),
  });
  expect(await receiver.incoming.add(remap(p0.value!.message), p0.value!.data)).toBe(false);
  expect(await receiver.incoming.add(remap(p1.value!.message), p1.value!.data)).toBe(true);

  // Sender marked the file unsure (ino = 0) and did not store a stale hash.
  expect(sender.files.get(big)?.ino).toBe(0);
  expect(sender.files.get(big)?.hash).toBeNull();

  // Follow-up look delivers the replacement.
  await sender.files.look(true);
  expect(sender.collectOutgoing()).toContainEqual({ path: big, kind: "file", text: "replaced-small" });
});

test("multi-part outgoing() and Files.remember() handle FUSE mtime hydration and mid-transfer chmod/touch without truncating", async () => {
  const wholeSec = 1_700_000_000;
  const hydratedSec = wholeSec + 0.25;
  const hydratedMs = 1_700_000_000_250;
  const extract = (pieces: { message: Lot; data: Uint8Array }[], target: string) =>
    Buffer.concat(
      pieces.map((p) => {
        let at = 0;
        for (const e of p.message.entries) {
          const slice = p.data.subarray(at, (at += e.size));
          if (e.path === target) return slice;
        }
        return Buffer.alloc(0);
      }),
    );

  // 1a. > 8 MiB outgoing() on an unhydrated file whose first open hydrates mtime from .000 -> .250 sends all bytes and keeps hash.
  {
    const h = await standalone();
    cleanups.push(h.close);
    const big9 = h.file("big9.bin");
    const payload = Buffer.alloc(9 << 20);
    for (let i = 0; i < payload.length; i += 4096) payload.fill((i >>> 12) & 0xff, i, Math.min(i + 4096, payload.length));
    writeFileSync(big9, payload);
    utimesSync(big9, wholeSec, wholeSec);
    await h.files.look(true);

    const origOpen = h.tree.open.bind(h.tree);
    let hydrated = false;
    const openSpy = spyOn(h.tree, "open").mockImplementation((path) => {
      const res = origOpen(path);
      if (!hydrated && path === big9 && res) {
        hydrated = true;
        // Simulate lazy FUSE hydration during open/read after O_PATH fstat captured the whole-second mtime.
        utimesSync(big9, hydratedSec, hydratedSec);
      }
      return res;
    });
    const after = h.state.meta.got;
    const no = h.files.seal();
    let pieces;
    try {
      pieces = [...outgoing(h.files, h.tree, { no, after, seen: h.state.meta.us })];
    } finally {
      openSpy.mockRestore();
    }
    expect(hydrated).toBe(true);
    const filePieces = pieces.filter((p) => p.message.entries.some((e) => e.path === big9));
    expect(filePieces.length).toBe(2);
    const sent = extract(filePieces, big9);
    expect(sent.length).toBe(payload.length);
    expect(Buffer.compare(sent, payload)).toBe(0);
    expect(h.files.get(big9)?.ino).not.toBe(0);
    expect(h.files.get(big9)?.hash).toBe(hashBytes(payload));
  }

  // 1b. > 8 MiB outgoing() with chmod (or touch) between part 0 and part 1 still arrives whole without storing a stale hash.
  for (const kind of ["chmod", "touch"] as const) {
    const h = await standalone();
    cleanups.push(h.close);
    const big9 = h.file(`big9-${kind}.bin`);
    const payload = Buffer.alloc(9 << 20);
    for (let i = 0; i < payload.length; i += 4096) payload.fill(((i >>> 12) + (kind === "chmod" ? 3 : 5)) & 0xff, i, Math.min(i + 4096, payload.length));
    writeFileSync(big9, payload);
    chmodSync(big9, 0o644);
    await h.files.look(true);

    const after = h.state.meta.got;
    const no = h.files.seal();
    const gen = outgoing(h.files, h.tree, { no, after, seen: h.state.meta.us });
    const p0 = gen.next();
    expect(p0.done).toBe(false);
    expect(p0.value!.message.entries.find((e) => e.path === big9)?.part).toEqual([0, 2]);
    if (kind === "chmod") chmodSync(big9, 0o600);
    else utimesSync(big9, wholeSec + 10, wholeSec + 10);
    const pieces = [p0.value!];
    for (let n = gen.next(); !n.done; n = gen.next()) pieces.push(n.value);
    const filePieces = pieces.filter((p) => p.message.entries.some((e) => e.path === big9));
    expect(filePieces.length).toBe(2);
    const sent = extract(filePieces, big9);
    expect(sent.length).toBe(payload.length);
    expect(Buffer.compare(sent, payload)).toBe(0);
    expect(h.files.get(big9)?.ino).not.toBe(0);
    expect(h.files.get(big9)?.hash).toBeNull();
  }

  // 2. Files.remember() on an unhydrated > 4 MiB file hydrates during chunk 0 and still records hash + hydrated mtime.
  {
    const h = await standalone();
    cleanups.push(h.close);
    const big5 = h.file("big5.bin");
    const payload = Buffer.alloc(5 << 20);
    for (let i = 0; i < payload.length; i += 4096) payload.fill(((i >>> 12) + 7) & 0xff, i, Math.min(i + 4096, payload.length));
    writeFileSync(big5, payload);
    utimesSync(big5, wholeSec, wholeSec);
    await Bun.sleep(25);
    await h.files.look(true);
    expect(h.files.get(big5)?.hash).toBeNull();

    const origOpen = h.tree.open.bind(h.tree);
    let hydrated = false;
    const openSpy = spyOn(h.tree, "open").mockImplementation((path) => {
      const res = origOpen(path);
      if (!hydrated && path === big5 && res) {
        hydrated = true;
        utimesSync(big5, hydratedSec, hydratedSec);
      }
      return res;
    });
    try {
      await h.files.steps(h.files.remember());
    } finally {
      openSpy.mockRestore();
    }
    expect(hydrated).toBe(true);
    expect(h.files.get(big5)?.hash).toBe(hashBytes(payload));
    expect(h.files.get(big5)?.mtime).toBe(hydratedMs);

    // 3. After hydration, a genuine mtime change between chunk 0 and chunk 1 causes hashOf() to return undefined.
    let opens = 0;
    let edited = false;
    const editSpy = spyOn(h.tree, "open").mockImplementation((path) => {
      const res = origOpen(path);
      if (path === big5 && res && ++opens === 2) {
        edited = true;
        utimesSync(big5, wholeSec + 0.5, wholeSec + 0.5);
      }
      return res;
    });
    let got: string | undefined = "sentinel";
    try {
      await h.files.steps(
        (function* () {
          got = yield* hashOf(h.tree, big5);
        })(),
      );
    } finally {
      editSpy.mockRestore();
    }
    expect(edited).toBe(true);
    expect(got).toBeUndefined();
  }
});

test("Tree.heal does not throw when lstatSync fails with EACCES or EPERM", async () => {
  const h = await standalone();
  cleanups.push(h.close);
  const d = h.file("denied-heal");
  mkdirSync(d);

  // 1. EACCES/EPERM during pre-rmdir lstat check -> returns false instead of throwing.
  for (const code of ["EACCES", "EPERM"] as const) {
    const probeSpy = spyOn(libc, "probeDeadDir").mockReturnValueOnce("dead");
    const realTraced = libc.traced;
    const tracedSpy = spyOn(libc, "traced").mockImplementation((call, kind, fn, check) => {
      if (call === "lstat" && kind === "dir") throw errno(code);
      return realTraced(call, kind, fn, check);
    });
    try {
      expect(h.tree.heal(d)).toBe(false);
    } finally {
      tracedSpy.mockRestore();
      probeSpy.mockRestore();
    }
  }

  // 2. EACCES during post-mkdir lstat check -> returns true (rmdir+mkdir already succeeded) instead of throwing.
  {
    const probeSpy = spyOn(libc, "probeDeadDir").mockReturnValueOnce("dead");
    const realTraced = libc.traced;
    let lstats = 0;
    const tracedSpy = spyOn(libc, "traced").mockImplementation((call, kind, fn, check) => {
      if (call === "lstat" && kind === "dir" && ++lstats === 2) throw errno("EACCES");
      return realTraced(call, kind, fn, check);
    });
    try {
      expect(h.tree.heal(d)).toBe(true);
    } finally {
      tracedSpy.mockRestore();
      probeSpy.mockRestore();
    }
    expect(existsSync(d)).toBe(true);
  }
});

describe("hands without RENAME_EXCHANGE (FUSE) and failed-lot isolation", () => {
  for (const code of ["EINVAL", "ENOSYS", "EOPNOTSUPP"] as const) {
    test(`replaces tracked, untracked, symlinks, dirs and deletes when RENAME_EXCHANGE returns ${code}`, async () => {
      const h = await standalone();
      cleanups.push(() => h.close());
      // Seed files before turning off EXCHANGE (mimicking pre-sleep disk).
      await h.applyLot([
        h.entry("tracked.txt", "v1-tracked\n"),
        h.entry("untracked.txt", "v1-untracked\n"),
        h.entry("sym", "target-1", { kind: "link" }),
        h.entry("file-to-link", "was-file"),
        h.entry("link-to-file", "was-link", { kind: "link" }),
        h.entry("dir/inner", "inside"),
        h.entry("to-delete", "bye"),
      ]);
      const ownBefore = h.state.meta.own;

      const fx = failExchange(code);
      cleanups.push(() => fx.spy.mockRestore());

      const refused = await h.applyLot([
        h.entry("tracked.txt", "v2-tracked\n"),
        h.entry("untracked.txt", "v2-untracked\n"),
        h.entry("sym", "target-2", { kind: "link" }),
        h.entry("file-to-link", "now-link", { kind: "link" }),
        h.entry("link-to-file", "now-file"),
        h.entry("dir", "replaced-dir"),
        h.entry("to-delete", null),
      ]);

      expect(fx.calls()).toBeGreaterThanOrEqual(6);
      expect(refused).toEqual([]);
      expect(readFileSync(h.file("tracked.txt"), "utf8")).toBe("v2-tracked\n");
      expect(readFileSync(h.file("untracked.txt"), "utf8")).toBe("v2-untracked\n");
      expect(readlinkSync(h.file("sym"))).toBe("target-2");
      expect(readlinkSync(h.file("file-to-link"))).toBe("now-link");
      expect(readFileSync(h.file("link-to-file"), "utf8")).toBe("now-file");
      expect(readFileSync(h.file("dir"), "utf8")).toBe("replaced-dir");
      expect(existsSync(h.file("to-delete"))).toBe(false);
      await h.files.look(true);
      expect(h.state.meta.own).toBe(ownBefore);
      expect(h.collectOutgoing()).toEqual([]);
      await h.tree.empty();
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
    });
  }

  test("applies a real git commit (tracked file, .git/index, refs, logs, objects) when RENAME_EXCHANGE returns EINVAL", async () => {
    const h = await standalone();
    cleanups.push(() => h.close());
    const mirrorHome = tempHome();
    cleanups.push(() => mirrorHome.done());
    const mirror = join(mirrorHome.dir, "repo");
    const env = { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.org" };
    mkdirSync(mirror, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: mirror, env }).exitCode).toBe(0);
    writeFileSync(join(mirror, "tracked"), "initial\n");
    writeFileSync(join(mirror, "untracked"), "local-1\n");
    expect(Bun.spawnSync(["git", "add", "tracked"], { cwd: mirror, env }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-c", "maintenance.auto=false", "commit", "-qm", "first"], { cwd: mirror, env }).exitCode).toBe(0);
    const snap1 = snapCheckout(mirror);
    expect(await h.applyLot(diffEntries(h.work, new Map(), snap1))).toEqual([]);
    const ownBefore = h.state.meta.own;

    // Second commit on the keeper side, modifying tracked, untracked, .git/index, refs/heads/main, logs.
    writeFileSync(join(mirror, "tracked"), "committed-v2\n");
    writeFileSync(join(mirror, "untracked"), "local-2\n");
    expect(Bun.spawnSync(["git", "-c", "maintenance.auto=false", "commit", "-qam", "second"], { cwd: mirror, env }).exitCode).toBe(0);
    const head2 = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: mirror, env }).stdout.toString().trim();
    const snap2 = snapCheckout(mirror);

    const fx = failExchange("EINVAL");
    cleanups.push(() => fx.spy.mockRestore());

    const refused = await h.applyLot(diffEntries(h.work, snap1, snap2));
    expect(fx.calls()).toBeGreaterThan(0);
    expect(refused).toEqual([]);
    await h.files.look(true);
    expect(h.state.meta.own).toBe(ownBefore);
    expect(readFileSync(h.file("tracked"), "utf8")).toBe("committed-v2\n");
    expect(readFileSync(h.file("untracked"), "utf8")).toBe("local-2\n");
    expect(Bun.spawnSync(["git", "--no-optional-locks", "rev-parse", "HEAD"], { cwd: h.work, env }).stdout.toString().trim()).toBe(head2);
    expect(Bun.spawnSync(["git", "--no-optional-locks", "status", "--porcelain", "--untracked-files=no"], { cwd: h.work, env }).stdout.toString().trim()).toBe("");
    await h.files.look(true);
    expect(h.state.meta.own).toBe(ownBefore);
  });

  test("resumes direct RENAME_EXCHANGE once the mount supports it again", async () => {
    const h = await standalone();
    cleanups.push(() => h.close());
    await h.applyLot([h.entry("a", "v0")]);

    const fx = failExchange("EINVAL");
    cleanups.push(() => fx.spy.mockRestore());
    expect(await h.applyLot([h.entry("a", "v1")])).toEqual([]);
    expect(fx.calls()).toBe(1);
    expect(readFileSync(h.file("a"), "utf8")).toBe("v1");

    // Mount switches back to ext4: EXCHANGE succeeds directly without touching `stage`.
    fx.spy.mockRestore();
    const seenStages: string[] = [];
    const seenExchange: string[] = [];
    const realRename = libc.rename;
    const observe = spyOn(libc, "rename").mockImplementation((from, to, flags) => {
      if (from.endsWith("/stage") || to.endsWith("/stage")) seenStages.push(to);
      if (flags === libc.EXCHANGE) seenExchange.push(to);
      return realRename(from, to, flags);
    });
    cleanups.push(() => observe.mockRestore());

    expect(await h.applyLot([h.entry("a", "v2")])).toEqual([]);
    expect(readFileSync(h.file("a"), "utf8")).toBe("v2");
    expect(seenExchange.length).toBe(1);
    expect(seenStages).toEqual([]);
  });

  test("preserves concurrent command writes in every race window without RENAME_EXCHANGE", async () => {
    // Race 1: command modifies `a` right before `put` swaps it -> `#back` runs without EXCHANGE via `swap`.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "base")]);
      const real = libc.rename;
      let mutated = false;
      const spy = spyOn(libc, "rename").mockImplementation((from, to, flags) => {
        if (flags === libc.EXCHANGE) {
          if (!mutated) {
            mutated = true;
            writeFileSync(h.file("a"), "command-edited");
          }
          throw errno("EINVAL");
        }
        return real(from, to, flags);
      });
      try {
        const refused = await h.applyLot([h.entry("a", "keeper-new")]);
        expect(refused).toEqual([h.file("a")]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("command-edited");
        expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
        expect(h.collectOutgoing().find((e) => e.path === h.file("a"))?.text).toBe("command-edited");
      } finally {
        spy.mockRestore();
      }
    }

    // Race 2: command creates a new file at `a` in the gap between `at -> taken` and `stage -> at` (EEXIST).
    // Also modify old `a` before `at -> taken` so neither the old command write nor the new one is lost.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "base")]);
      const real = libc.rename;
      let raced = false;
      const spy = spyOn(libc, "rename").mockImplementation((from, to, flags) => {
        if (flags === libc.EXCHANGE) throw errno("EINVAL");
        if (!raced && from.endsWith("/stage") && to.endsWith("/a")) {
          raced = true;
          writeFileSync(h.file("a"), "command-in-gap");
        }
        if (!raced && from.endsWith("/a") && to.endsWith("/taken")) {
          writeFileSync(h.file("a"), "command-before-take");
        }
        return real(from, to, flags);
      });
      try {
        const refused = await h.applyLot([h.entry("a", "keeper-new")]);
        expect(refused).toEqual([h.file("a")]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("command-in-gap");
        expect(readFileSync(h.file("a.1"), "utf8")).toBe("command-before-take");
        expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    }

    // Race 3: inside `#back`, command replaces `ours` at `a` right before `at -> swap` (`!isOurs(swap)`).
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "base")]);
      const real = libc.rename;
      let modifiedBefore = false;
      let replacedOurs = false;
      const spy = spyOn(libc, "rename").mockImplementation((from, to, flags) => {
        if (flags === libc.EXCHANGE) throw errno("EINVAL");
        if (!modifiedBefore && from.endsWith("/a") && to.endsWith("/taken")) {
          modifiedBefore = true;
          writeFileSync(h.file("a"), "unknown-old");
        }
        if (!replacedOurs && from.endsWith("/a") && to.endsWith("/swap")) {
          replacedOurs = true;
          writeFileSync(h.file("a"), "command-over-ours");
        }
        return real(from, to, flags);
      });
      try {
        const refused = await h.applyLot([h.entry("a", "keeper-new")]);
        expect(refused).toEqual([h.file("a")]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("command-over-ours");
        expect(readFileSync(h.file("a.1"), "utf8")).toBe("unknown-old");
        expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    }

    // Race 4: inside `#back`, command creates a new file at `a` between `at -> swap` and `taken -> at` (`EEXIST`).
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "base")]);
      const real = libc.rename;
      let modifiedBefore = false;
      let createdInBackGap = false;
      const spy = spyOn(libc, "rename").mockImplementation((from, to, flags) => {
        if (flags === libc.EXCHANGE) throw errno("EINVAL");
        if (!modifiedBefore && from.endsWith("/a") && to.endsWith("/taken")) {
          modifiedBefore = true;
          writeFileSync(h.file("a"), "unknown-old");
        }
        if (!createdInBackGap && from.endsWith("/taken") && to.endsWith("/a") && flags === libc.NOREPLACE) {
          createdInBackGap = true;
          writeFileSync(h.file("a"), "command-in-back-gap");
        }
        return real(from, to, flags);
      });
      try {
        const refused = await h.applyLot([h.entry("a", "keeper-new")]);
        expect(refused).toEqual([h.file("a")]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("command-in-back-gap");
        expect(readFileSync(h.file("a.1"), "utf8")).toBe("unknown-old");
        expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    }
  });

  test("settle recovers a stop/crash between every step of no-EXCHANGE put and #back", async () => {
    const settleKnown = async (h: Awaited<ReturnType<typeof standalone>>) => {
      await h.files.steps([]);
      await h.tree.empty();
    };

    // Crash A: after `from -> taken` (taken holds ours), before EXCHANGE.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      const oursPath = join(h.bin, "taken");
      writeFileSync(oursPath, "ours");
      const { ino, mtimeMs, mode } = lstatSync(oursPath);
      writeFileSync(join(h.bin, "note"), JSON.stringify({ path: h.file("a"), ours: { ino, mtimeMs, mode } }));
      await settleKnown(h);
      expect(readFileSync(h.file("a"), "utf8")).toBe("old");
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
    }

    // Crash B: after `taken -> stage` (before `at -> taken`).
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      const stagePath = join(h.bin, "stage");
      writeFileSync(stagePath, "ours");
      const { ino, mtimeMs, mode } = lstatSync(stagePath);
      writeFileSync(join(h.bin, "note"), JSON.stringify({ path: h.file("a"), ours: { ino, mtimeMs, mode } }));
      await settleKnown(h);
      expect(readFileSync(h.file("a"), "utf8")).toBe("old");
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
    }

    // Crash C: after `at -> taken` (before `stage -> at`), with `at` still empty -> restores old without false delete!
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      const ownBefore = h.state.meta.own;
      const stagePath = join(h.bin, "stage");
      writeFileSync(stagePath, "ours");
      const { ino, mtimeMs, mode } = lstatSync(stagePath);
      writeFileSync(join(h.bin, "note"), JSON.stringify({ path: h.file("a"), ours: { ino, mtimeMs, mode } }));
      renameSync(h.file("a"), join(h.bin, "taken"));
      expect(existsSync(h.file("a"))).toBe(false);
      await settleKnown(h);
      expect(readFileSync(h.file("a"), "utf8")).toBe("old");
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
      await h.files.look(true);
      expect(h.state.meta.own).toBe(ownBefore);
    }

    // Crash D: after `at -> taken` (before `stage -> at`), command created `a` in gap and old was modified (!known).
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      writeFileSync(h.file("a"), "old-modified");
      const stagePath = join(h.bin, "stage");
      writeFileSync(stagePath, "ours");
      const { ino, mtimeMs, mode } = lstatSync(stagePath);
      writeFileSync(join(h.bin, "note"), JSON.stringify({ path: h.file("a"), ours: { ino, mtimeMs, mode } }));
      renameSync(h.file("a"), join(h.bin, "taken"));
      writeFileSync(h.file("a"), "cmd-in-gap");
      await settleKnown(h);
      expect(readFileSync(h.file("a"), "utf8")).toBe("cmd-in-gap");
      expect(readFileSync(h.file("a.1"), "utf8")).toBe("old-modified");
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
    }

    // Crash E: after `stage -> at` (before `#judge`), unknown `taken` -> restored via no-EXCHANGE `#back`.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      writeFileSync(h.file("a"), "old-modified");
      renameSync(h.file("a"), join(h.bin, "taken"));
      writeFileSync(h.file("a"), "ours");
      const { ino, mtimeMs, mode } = lstatSync(h.file("a"));
      writeFileSync(join(h.bin, "note"), JSON.stringify({ path: h.file("a"), ours: { ino, mtimeMs, mode } }));
      const fx = failExchange("EINVAL");
      cleanups.push(() => fx.spy.mockRestore());
      await settleKnown(h);
      expect(readFileSync(h.file("a"), "utf8")).toBe("old-modified");
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
    }

    // Crash F1: inside `#back`, after `at -> swap` where `swap` is `ours`, before `taken -> at`.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      writeFileSync(h.file("a"), "old-modified");
      renameSync(h.file("a"), join(h.bin, "taken"));
      const swapPath = join(h.bin, "swap");
      writeFileSync(swapPath, "ours");
      const { ino, mtimeMs, mode } = lstatSync(swapPath);
      writeFileSync(join(h.bin, "note"), JSON.stringify({ path: h.file("a"), ours: { ino, mtimeMs, mode } }));
      await settleKnown(h);
      expect(readFileSync(h.file("a"), "utf8")).toBe("old-modified");
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
    }

    // Crash F2: inside `#back`, after `at -> swap` where `swap` is a command's file (`!isOurs`), before `#place`.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      writeFileSync(h.file("a"), "old-modified");
      renameSync(h.file("a"), join(h.bin, "taken"));
      writeFileSync(join(h.bin, "swap"), "cmd-over-ours");
      writeFileSync(join(h.bin, "note"), JSON.stringify({ path: h.file("a"), ours: { ino: 999999999, mtimeMs: 1, mode: 0o100644 } }));
      await settleKnown(h);
      expect(readFileSync(h.file("a"), "utf8")).toBe("cmd-over-ours");
      expect(readFileSync(h.file("a.1"), "utf8")).toBe("old-modified");
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
    }

    // Crash G: inside `#back`, after `taken -> at`, before `swap -> taken`.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      writeFileSync(h.file("a"), "old-modified");
      const swapPath = join(h.bin, "swap");
      writeFileSync(swapPath, "ours");
      const { ino, mtimeMs, mode } = lstatSync(swapPath);
      writeFileSync(join(h.bin, "note"), JSON.stringify({ path: h.file("a"), ours: { ino, mtimeMs, mode } }));
      await settleKnown(h);
      expect(readFileSync(h.file("a"), "utf8")).toBe("old-modified");
      expect(readdirSync(h.bin).filter((n) => n !== "note")).toEqual([]);
    }
  });

  for (const code of ["EINVAL", "ENOSPC", "ESTALE", "EIO"] as const) {
    for (const drift of ["none", "ctime", "ino"] as const) {
      test(`error ${code} on 2nd path (drift=${drift}) never refuses or sends old content back, even with scan before retry`, async () => {
        const h = await standalone();
        cleanups.push(() => h.close());
        await h.applyLot([h.entry("b", "old")]);
        const ownBefore = h.state.meta.own;

        // Fail on 2nd path (`b`) after 1st path (`a`) is placed on disk.
        let failed = false;
        const origPut = Tree.prototype.put;
        const spy = spyOn(Tree.prototype, "put").mockImplementation(function* (this: Tree, from, path, known) {
          if (!failed && path === h.file("b")) {
            failed = true;
            if (drift === "ctime") {
              const st = lstatSync(path);
              chmodSync(path, st.mode & 0o777);
            } else if (drift === "ino") {
              // New inode with identical bytes, mode, and mtime (FUSE/restore identity drift).
              const st = lstatSync(path);
              const tmp = join(h.dir, "ino-drift-copy");
              copyFileSync(path, tmp);
              chmodSync(tmp, st.mode & 0o777);
              utimesSync(tmp, st.atimeMs / 1000, st.mtimeMs / 1000);
              renameSync(tmp, path);
              expect(lstatSync(path).ino).not.toBe(st.ino);
            }
            throw errno(code);
          }
          return yield* origPut.call(this, from, path, known);
        });
        cleanups.push(() => spy.mockRestore());

        const lot2 = [h.entry("a", "v1"), h.entry("b", "new-b")];
        await expect(h.applyLot(lot2, { no: 2, after: 1, seen: 0 })).rejects.toThrow(code);
        expect(h.state.meta.us).toBe(1);

        // Simulate #pump running a full scan BEFORE the retry arrives.
        await h.files.look(true);
        expect(h.state.meta.own).toBe(ownBefore);
        expect(h.collectOutgoing()).toEqual([]);

        // Retry same lot: zero refusals, both files stand, nothing old goes back.
        const refused = await h.applyLot(lot2, { no: 2, after: 1, seen: 0 });
        expect(refused).toEqual([]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("v1");
        expect(readFileSync(h.file("b"), "utf8")).toBe("new-b");
        await h.files.look(true);
        expect(h.state.meta.own).toBe(ownBefore);
        expect(h.collectOutgoing()).toEqual([]);
      });
    }
  }

  test("superseded lot modifying 1st path succeeds after failure or SQLITE_FULL rollback on 2nd path, including delete prefix", async () => {
    for (const mode of ["non-sqlite", "sqlite-full", "delete-prefix-sqlite-full"] as const) {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "v0"), h.entry("b", "old-b"), h.entry("gone", "here")]);
      const ownBefore = h.state.meta.own;

      let failed = false;
      const origPut = Tree.prototype.put;
      const spy = spyOn(Tree.prototype, "put").mockImplementation(function* (this: Tree, from, path, known) {
        if (!failed && path === h.file("b")) {
          failed = true;
          throw errno(mode === "non-sqlite" ? "EINVAL" : "SQLITE_FULL");
        }
        return yield* origPut.call(this, from, path, known);
      });
      try {
        const firstItems =
          mode === "delete-prefix-sqlite-full"
            ? [h.entry("gone", null), h.entry("a", "v1"), h.entry("b", "new-b")]
            : [h.entry("a", "v1"), h.entry("b", "new-b")];
        await expect(h.applyLot(firstItems, { no: 2, after: 1, seen: 0 })).rejects.toThrow();

        // Full rescan (e.g. #pump) before superseded lot arrives must not turn prefix into local lot.
        await h.files.look(true);
        expect(h.state.meta.own).toBe(ownBefore);
        expect(h.collectOutgoing()).toEqual([]);

        // Superseded newer lot changes `a` to `v2`.
        const retryItems =
          mode === "delete-prefix-sqlite-full"
            ? [h.entry("gone", null), h.entry("a", "v2"), h.entry("b", "new-b")]
            : [h.entry("a", "v2"), h.entry("b", "new-b")];
        const refused = await h.applyLot(retryItems, { no: 3, after: 1, seen: 0 });
        expect(refused).toEqual([]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("v2");
        expect(readFileSync(h.file("b"), "utf8")).toBe("new-b");
        if (mode === "delete-prefix-sqlite-full") expect(existsSync(h.file("gone"))).toBe(false);
        await h.files.look(true);
        expect(h.state.meta.own).toBe(ownBefore);
      } finally {
        spy.mockRestore();
      }
    }
  });

  test("real command write or metadata change still wins even after a failed lot attempt", async () => {
    // Case 1: command modifies `b` bytes while `b` fails.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("b", "old")]);
      let failed = false;
      const origPut = Tree.prototype.put;
      const spy = spyOn(Tree.prototype, "put").mockImplementation(function* (this: Tree, from, path, known) {
        if (!failed && path === h.file("b")) {
          failed = true;
          writeFileSync(path, "user-wrote");
          throw errno("EINVAL");
        }
        return yield* origPut.call(this, from, path, known);
      });
      try {
        const lot2 = [h.entry("a", "v1"), h.entry("b", "keeper-b")];
        await expect(h.applyLot(lot2, { no: 2, after: 1, seen: 0 })).rejects.toThrow("EINVAL");
        const refused = await h.applyLot(lot2, { no: 2, after: 1, seen: 0 });
        expect(refused).toEqual([h.file("b")]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("v1");
        expect(readFileSync(h.file("b"), "utf8")).toBe("user-wrote");
        expect(h.collectOutgoing().find((e) => e.path === h.file("b"))?.text).toBe("user-wrote");
      } finally {
        spy.mockRestore();
      }
    }

    // Case 2: command edits `a` after a SQLITE_FULL rollback while `a` was in `#placed`.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("b", "old")]);
      let failed = false;
      const origPut = Tree.prototype.put;
      const spy = spyOn(Tree.prototype, "put").mockImplementation(function* (this: Tree, from, path, known) {
        if (!failed && path === h.file("b")) {
          failed = true;
          throw errno("SQLITE_FULL");
        }
        return yield* origPut.call(this, from, path, known);
      });
      try {
        await expect(h.applyLot([h.entry("a", "v1"), h.entry("b", "new-b")], { no: 2, after: 1, seen: 0 })).rejects.toThrow("SQLITE_FULL");
        // Genuine command edit to `a` before rescan/retry must still win!
        writeFileSync(h.file("a"), "user-over-v1");
        const refused = await h.applyLot([h.entry("a", "v2"), h.entry("b", "new-b")], { no: 3, after: 1, seen: 0 });
        expect(refused).toEqual([h.file("a")]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("user-over-v1");
        expect(readFileSync(h.file("b"), "utf8")).toBe("new-b");
      } finally {
        spy.mockRestore();
      }
    }

    // Case 3: command genuinely changes `b`'s mode or mtime.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("b", "old")]);
      chmodSync(h.file("b"), 0o755);
      const refused = await h.applyLot([h.entry("b", "keeper-b")], { no: 2, after: 1, seen: 0 });
      expect(refused).toEqual([h.file("b")]);
      expect(readFileSync(h.file("b"), "utf8")).toBe("old");
      expect(lstatSync(h.file("b")).mode & 0o777).toBe(0o755);
    }
  });

  test("unexpected EACCES/EPERM, exhausted TRIES, and partial-lot failure never produce false refusals or leak into owed", async () => {
    // 1. Unexpected EACCES on a normal writable file fails the transfer instead of returning refused.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      const spy = spyOn(Tree.prototype, "put").mockImplementationOnce(function* () {
        throw errno("EACCES");
      });
      try {
        await expect(h.applyLot([h.entry("a", "new")], { no: 2, after: 1, seen: 0 })).rejects.toThrow("EACCES");
        expect(h.state.meta.us).toBe(1);
        expect(h.state.db.query("SELECT path FROM owed").all()).toEqual([]);
        // Retry succeeds with no refusal.
        expect(await h.applyLot([h.entry("a", "new")], { no: 2, after: 1, seen: 0 })).toEqual([]);
        expect(readFileSync(h.file("a"), "utf8")).toBe("new");
      } finally {
        spy.mockRestore();
      }
    }

    // 2. Exhausted TRIES (100x ENOENT) fails the transfer instead of returning refused.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("a", "old")]);
      const spy = spyOn(Tree.prototype, "put").mockImplementation(function* () {
        throw errno("ENOENT");
      });
      try {
        await expect(h.applyLot([h.entry("a", "new")], { no: 2, after: 1, seen: 0 })).rejects.toThrow("ENOENT");
        expect(h.state.meta.us).toBe(1);
        expect(h.state.db.query("SELECT path FROM owed").all()).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    }

    // 3. Earlier genuine refusal in a lot that fails on a later path does not leak into `owed` before `state.took`.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      await h.applyLot([h.entry("r", "old-r"), h.entry("b", "old-b")]);
      writeFileSync(h.file("r"), "user-r");
      let failed = false;
      const origPut = Tree.prototype.put;
      const spy = spyOn(Tree.prototype, "put").mockImplementation(function* (this: Tree, from, path, known) {
        if (!failed && path === h.file("b")) {
          failed = true;
          throw errno("EIO");
        }
        return yield* origPut.call(this, from, path, known);
      });
      try {
        await expect(h.applyLot([h.entry("r", "keeper-r"), h.entry("b", "keeper-b")], { no: 2, after: 1, seen: 0 })).rejects.toThrow("EIO");
        expect(h.state.meta.us).toBe(1);
        expect(h.state.db.query("SELECT path FROM owed").all()).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    }
  });

  test("ESTALE/EIO in Files.known and libc.folderBeneath throw instead of collapsing to false/absent", async () => {
    const h = await standalone();
    cleanups.push(() => h.close());
    await h.applyLot([h.entry("a", "old")]);

    // Files.known: ESTALE and EIO must throw; ENOENT and EACCES still return false.
    for (const code of ["ESTALE", "EIO"] as const) {
      const spy = spyOn(Tree.prototype, "peek").mockImplementationOnce(() => {
        throw errno(code);
      });
      const run = () => {
        const g = h.files.known(h.file("a"), h.file("a"));
        for (;;) {
          const r = g.next();
          if (r.done) return r.value;
        }
      };
      expect(run).toThrow(code);
      spy.mockRestore();
    }
    for (const code of ["ENOENT", "EACCES"] as const) {
      const spy = spyOn(Tree.prototype, "peek").mockImplementationOnce(() => {
        throw errno(code);
      });
      const g = h.files.known(h.file("a"), h.file("a"));
      let result: boolean | undefined;
      for (;;) {
        const r = g.next();
        if (r.done) {
          result = r.value;
          break;
        }
      }
      expect(result).toBe(false);
      spy.mockRestore();
    }

    // libc.folderBeneath: genuine absent errnos return undefined; EBADF (non-absent errno) throws.
    mkdirSync(h.file("sub"));
    symlinkSync("sub", h.file("symsub"));
    const rootFd = openSync(h.work, 0);
    try {
      expect(libc.folderBeneath(rootFd, "missing")).toBeUndefined();
      expect(libc.folderBeneath(rootFd, "a")).toBeUndefined(); // ENOTDIR
      expect(libc.folderBeneath(rootFd, "symsub")).toBeUndefined(); // ELOOP
      expect(() => libc.folderBeneath(-1, "sub")).toThrow(); // EBADF must throw, not return undefined
    } finally {
      libc.closeQuietly(rootFd);
    }
  });

  test("lazy-restored FUSE hydration snapping mtime from whole-second to subsecond during read or put never causes a false refusal", async () => {
    const h = await standalone();
    cleanups.push(() => h.close());
    // Seed a file with whole-second mtime (as unhydrated lazyfs reports before hydration),
    // with its real subsecond mtime 148ms later within the exact same second.
    const wholeSec = 1_700_000_000_000;
    const realMs = 1_700_000_000_148;
    await h.applyLot([h.entry("a", "old-a", { mtime: wholeSec }), h.entry("b", "old-b", { mtime: wholeSec })]);
    utimesSync(h.file("a"), wholeSec / 1000, wholeSec / 1000);
    utimesSync(h.file("b"), wholeSec / 1000, wholeSec / 1000);
    // Sync SQLite to the pre-hydration whole-second mtime + known hash.
    h.state.db.query("UPDATE file SET mtime = ? WHERE name IN ('a', 'b')").run(wholeSec);

    // Case 1: hydration reveals subsecond mtime between initial scan and `tree.put` -> `files.known` (no EXCHANGE).
    const fx = failExchange("EINVAL");
    cleanups.push(() => fx.spy.mockRestore());
    utimesSync(h.file("a"), realMs / 1000, realMs / 1000);
    // Also simulate delayed hydration on `b` only after `files.look(true)` completes (inside `tree.put`, right before `known`).
    const origPeek = Tree.prototype.peek;
    const peekSpy = spyOn(Tree.prototype, "peek").mockImplementation(function (this: Tree, at) {
      const st = origPeek.call(this, at);
      if (st && at.endsWith("/taken")) {
        // Hydrate `b` in-place to its real subsecond mtime as FUSE does on rename/read.
        utimesSync(at, realMs / 1000, realMs / 1000);
        return origPeek.call(this, at);
      }
      return st;
    });
    try {
      const refused = await h.applyLot([h.entry("a", "new-a"), h.entry("b", "new-b")], { no: 2, after: 1, seen: 0 });
      expect(refused).toEqual([]);
      expect(h.state.meta.own).toBe(0);
      expect(readFileSync(h.file("a"), "utf8")).toBe("new-a");
      expect(readFileSync(h.file("b"), "utf8")).toBe("new-b");
    } finally {
      peekSpy.mockRestore();
    }
  });

  test("lazy-restored FUSE hydration during moved-walk read records post-hydration stat in SQLite", async () => {
    const h = await standalone();
    cleanups.push(() => h.close());
    const wholeSec = 1_700_000_000_000;
    const realMs = 1_700_000_000_250;
    await h.applyLot([h.entry("a", "pre-sleep", { mtime: wholeSec })]);
    utimesSync(h.file("a"), wholeSec / 1000, wholeSec / 1000);
    // Simulate a cold wake (`moved = true`): first lstat sees whole-second, opening/reading hydrates to subsecond.
    h.state.set({ roots: "moving" });
    h.notices.lost = true;
    const origOpen = Tree.prototype.open;
    const openSpy = spyOn(Tree.prototype, "open").mockImplementation(function (this: Tree, path) {
      const res = origOpen.call(this, path);
      if (res && path === h.file("a")) utimesSync(h.file("a"), realMs / 1000, realMs / 1000);
      return res;
    });
    try {
      await h.files.look(true);
      expect(h.state.meta.own).toBe(0);
      expect(Math.round(h.files.get(h.file("a"))!.mtime)).toBe(realMs);
    } finally {
      openSpy.mockRestore();
    }
  });

  test("lazy-restored FUSE hydration still detects a genuine command edit or mtime touch", async () => {
    const h = await standalone();
    cleanups.push(() => h.close());
    const wholeSec = 1_700_000_000_000;
    const realMs = 1_700_000_000_200;
    const nextSec = 1_700_000_001_000;
    await h.applyLot([
      h.entry("edited", "old-1", { mtime: wholeSec }),
      h.entry("same-sec-exact", "old-4", { mtime: wholeSec }),
      h.entry("same-sec-race", "old-5", { mtime: wholeSec }),
      h.entry("touched", "old-2", { mtime: wholeSec }),
      h.entry("subsec", "old-3", { mtime: realMs }),
    ]);
    for (const name of ["edited", "same-sec-exact", "same-sec-race", "touched"]) {
      utimesSync(h.file(name), wholeSec / 1000, wholeSec / 1000);
    }
    utimesSync(h.file("subsec"), realMs / 1000, realMs / 1000);
    h.state.db.query("UPDATE file SET mtime = ? WHERE name IN ('edited', 'same-sec-exact', 'same-sec-race', 'touched')").run(wholeSec);
    h.state.db.query("UPDATE file SET mtime = ? WHERE name = 'subsec'").run(realMs);

    // 1. Different bytes of the SAME size even with subsecond mtime inside the same second -> MUST be refused!
    writeFileSync(h.file("edited"), "NEW-1");
    utimesSync(h.file("edited"), realMs / 1000, realMs / 1000);
    // 2. Different bytes of the SAME size keeping the EXACT same whole-second mtime -> MUST be refused (ctime/hash catches it)!
    writeFileSync(h.file("same-sec-exact"), "NEW-4");
    utimesSync(h.file("same-sec-exact"), wholeSec / 1000, wholeSec / 1000);
    // 3. Same bytes touched to a different second -> MUST be refused!
    utimesSync(h.file("touched"), nextSec / 1000, nextSec / 1000);
    // 4. File that already had non-zero subsecond mtime touched 300ms later in the same second -> MUST be refused!
    utimesSync(h.file("subsec"), (realMs + 300) / 1000, (realMs + 300) / 1000);

    // 5. Same-size write keeping the EXACT same whole-second mtime in the race window AFTER caughtUp() and BEFORE rename(at, taken) ->
    //    `Files.#same` still hashes `taken` because `there.mtime % 1000 === 0`, so the command's write is restored and refused!
    const origRename = libc.rename;
    let raced = false;
    const raceSpy = spyOn(libc, "rename").mockImplementation((from, to, flags) => {
      if (!raced && flags === libc.NOREPLACE && from.endsWith("/same-sec-race") && to.endsWith("/taken")) {
        raced = true;
        writeFileSync(h.file("same-sec-race"), "NEW-5");
        utimesSync(h.file("same-sec-race"), wholeSec / 1000, wholeSec / 1000);
      }
      if (flags === libc.EXCHANGE) throw errno("EINVAL");
      return origRename(from, to, flags);
    });
    try {
      const refused = await h.applyLot(
        [
          h.entry("edited", "keeper-1"),
          h.entry("same-sec-exact", "keeper-4"),
          h.entry("same-sec-race", "keeper-5"),
          h.entry("touched", "keeper-2"),
          h.entry("subsec", "keeper-3"),
        ],
        { no: 2, after: 1, seen: 0 },
      );
      expect(raced).toBe(true);
      expect(refused.sort()).toEqual([
        h.file("edited"),
        h.file("same-sec-exact"),
        h.file("same-sec-race"),
        h.file("subsec"),
        h.file("touched"),
      ]);
      expect(readFileSync(h.file("edited"), "utf8")).toBe("NEW-1");
      expect(readFileSync(h.file("same-sec-exact"), "utf8")).toBe("NEW-4");
      expect(readFileSync(h.file("same-sec-race"), "utf8")).toBe("NEW-5");
    } finally {
      raceSpy.mockRestore();
    }
  });

  test("redress (`same` entry) succeeds when an unhydrated FUSE file snaps to subsecond mtime", async () => {
    const h = await standalone();
    cleanups.push(() => h.close());
    const wholeSec = 1_700_000_000_000;
    const realMs = 1_700_000_000_333;
    await h.applyLot([h.entry("s", "script", { mode: 0o644, mtime: wholeSec })]);
    utimesSync(h.file("s"), wholeSec / 1000, wholeSec / 1000);
    h.state.db.query("UPDATE file SET mtime = ? WHERE name = 's'").run(wholeSec);
    // Hydrate `s` to its real subsecond mtime before the keeper sends a `same` (chmod +x) lot.
    utimesSync(h.file("s"), realMs / 1000, realMs / 1000);

    const refused = await h.applyLot(
      [{ entry: { path: h.file("s"), kind: "same", mode: 0o755, mtime: wholeSec + 5_000, size: 0 }, bytes: Buffer.alloc(0) }],
      { no: 2, after: 1, seen: 0 },
    );
    expect(refused).toEqual([]);
    expect(lstatSync(h.file("s")).mode & 0o777).toBe(0o755);
    expect(h.state.meta.own).toBe(0);
  });

  test("failed lot after creating new/read-only dirs, chmodding local dir, clearing+recreating dir, or `same` with null hash leaves no phantom local changes", async () => {
    // 1a. SQLITE_FULL after read-only dir + implicit parent dir (`#way`) -> look(true) -> superseded lot replaces `newdir` and sets `ro` to 0o555.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      const origPut = h.files.put.bind(h.files);
      let fail = true;
      h.files.put = (p, ...a) => {
        if (fail && p === h.file("b")) {
          fail = false;
          throw errno("SQLITE_FULL");
        }
        return origPut(p, ...a);
      };
      const lot2 = [
        { entry: { path: h.file("ro"), kind: "dir" as const, size: 0, mode: 0o555 }, bytes: new Uint8Array(0) },
        h.entry("newdir/a", "hi"),
        h.entry("b", "b"),
      ];
      await expect(h.applyLot(lot2, { no: 2, after: 1, seen: 0 })).rejects.toThrow("SQLITE_FULL");
      await h.files.look(true);
      expect(h.state.meta.own).toBe(0);
      expect(h.collectOutgoing()).toEqual([]);

      const lot3 = [
        { entry: { path: h.file("ro"), kind: "dir" as const, size: 0, mode: 0o555 }, bytes: new Uint8Array(0) },
        h.entry("newdir", "file"),
        h.entry("b", "b"),
      ];
      expect(await h.applyLot(lot3, { no: 3, after: 1, seen: 0 })).toEqual([]);
      expect(lstatSync(h.file("ro")).mode & 0o777).toBe(0o555);
      expect(readFileSync(h.file("newdir"), "utf8")).toBe("file");
      chmodSync(h.file("ro"), 0o755);
    }

    // 1b. EIO in tree.mode after #make created newdir -> look(true) -> superseded lot deletes newdir.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      const origMode = h.tree.mode.bind(h.tree);
      let fail = true;
      h.tree.mode = (p, m) => {
        if (fail && p === h.file("newdir")) {
          fail = false;
          throw errno("EIO");
        }
        return origMode(p, m);
      };
      await expect(
        h.applyLot([{ entry: { path: h.file("newdir"), kind: "dir", size: 0, mode: 0o755 }, bytes: new Uint8Array(0) }], { no: 2, after: 1, seen: 0 }),
      ).rejects.toThrow("EIO");
      await h.files.look(true);
      expect(h.state.meta.own).toBe(0);
      expect(h.collectOutgoing()).toEqual([]);
      expect(await h.applyLot([h.entry("newdir", null)], { no: 3, after: 1, seen: 0 })).toEqual([]);
      expect(existsSync(h.file("newdir"))).toBe(false);
    }

    // 2. Keeper chmod on previously locally-created dir (`was.lot > 0 <= seen`) + SQLITE_FULL -> look(true) -> superseded delete succeeds.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      mkdirSync(h.file("d"), { mode: 0o755 });
      await h.files.look(true);
      const seen = h.files.seal();
      h.state.set({ got: seen });
      expect(h.files.get(h.file("d"))!.lot).toBe(seen);

      const origPut = h.files.put.bind(h.files);
      let fail = true;
      h.files.put = (p, ...a) => {
        if (fail && p === h.file("b")) {
          fail = false;
          throw errno("SQLITE_FULL");
        }
        return origPut(p, ...a);
      };
      await expect(
        h.applyLot(
          [{ entry: { path: h.file("d"), kind: "dir", size: 0, mode: 0o700 }, bytes: new Uint8Array(0) }, h.entry("b", "x")],
          { no: 2, after: 1, seen },
        ),
      ).rejects.toThrow("SQLITE_FULL");
      await h.files.look(true);
      expect(h.state.meta.own).toBe(seen);
      expect(h.collectOutgoing()).toEqual([]);
      expect(await h.applyLot([h.entry("d", null)], { no: 3, after: 1, seen })).toEqual([]);
      expect(existsSync(h.file("d"))).toBe(false);
    }

    // 3. Clearing a dir and recreating it in the same lot (`[d: gone, d/new: file]`) + SQLITE_FULL -> look(true) -> superseded restore of `d/old` succeeds,
    //    and a real command deleting `d/new` AFTER look(true) is still detected!
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      mkdirSync(h.file("d/sub"), { recursive: true });
      writeFileSync(h.file("d/old"), "old");
      writeFileSync(h.file("d/sub/deep"), "deep");
      await Bun.sleep(30);
      await h.files.look(true);
      const seen = h.files.seal();
      h.state.set({ got: seen });

      const origPut = h.files.put.bind(h.files);
      let fail = true;
      h.files.put = (p, ...a) => {
        if (fail && p === h.file("b")) {
          fail = false;
          throw errno("SQLITE_FULL");
        }
        return origPut(p, ...a);
      };
      await expect(
        h.applyLot([h.entry("d", null), h.entry("d/new", "new"), h.entry("b", "b")], { no: 2, after: 1, seen }),
      ).rejects.toThrow("SQLITE_FULL");
      await h.files.look(true);
      expect(h.state.meta.own).toBe(seen);
      expect(h.collectOutgoing()).toEqual([]);
      expect(h.files.get(h.file("d/old"))).toBeUndefined();
      expect(h.files.get(h.file("d/sub/deep"))).toBeUndefined();

      // Superseded lot restores `d/old` without refusal.
      expect(await h.applyLot([h.entry("d/old", "restored")], { no: 3, after: 1, seen })).toEqual([]);
      expect(readFileSync(h.file("d/old"), "utf8")).toBe("restored");

      // After recovery walk cleared `#cleared`, a real command deleting `d/new` must be detected as a local deletion!
      unlinkSync(h.file("d/new"));
      await h.files.look(true);
      expect(h.state.meta.own).toBeGreaterThan(seen);
      expect(h.files.get(h.file("d/new"))?.kind).toBe("gone");
    }

    // 4. `kind: "same"` on a non-empty file whose SQLite hash is null + SQLITE_FULL -> look(true) -> retry & superseded edit succeed,
    //    while a real command edit to the same file after rollback still wins.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      writeFileSync(h.file("s.sh"), "#!/bin/sh\necho hi\n", { mode: 0o644 });
      writeFileSync(h.file("s2.sh"), "#!/bin/sh\necho ok\n", { mode: 0o644 });
      await Bun.sleep(30);
      await h.files.look(true);
      const seen = h.files.seal();
      h.state.set({ got: seen });
      expect(h.files.get(h.file("s.sh"))!.hash).toBeNull();
      expect(h.files.get(h.file("s2.sh"))!.hash).toBeNull();

      const origPut = h.files.put.bind(h.files);
      let fail = true;
      h.files.put = (p, ...a) => {
        if (fail && p === h.file("b")) {
          fail = false;
          throw errno("SQLITE_FULL");
        }
        return origPut(p, ...a);
      };
      const lot2 = [
        { entry: { path: h.file("s.sh"), kind: "same" as const, size: 0, mode: 0o755, mtime: 1_700_000_000_000 }, bytes: new Uint8Array(0) },
        { entry: { path: h.file("s2.sh"), kind: "same" as const, size: 0, mode: 0o755, mtime: 1_700_000_000_000 }, bytes: new Uint8Array(0) },
        h.entry("b", "b"),
      ];
      await expect(h.applyLot(lot2, { no: 2, after: 1, seen })).rejects.toThrow("SQLITE_FULL");

      // Command edits `s2.sh` in-place with the SAME size and SAME mtime after rollback -> must still win!
      writeFileSync(h.file("s2.sh"), "#!/bin/sh\necho NO\n");
      utimesSync(h.file("s2.sh"), 1_700_000_000, 1_700_000_000);

      await h.files.look(true);
      expect(h.files.get(h.file("s.sh"))!.lot).toBe(0);
      expect(h.files.get(h.file("s2.sh"))!.lot).toBeGreaterThan(seen);

      // Superseded edit to `s.sh` succeeds; `s2.sh` is refused because a command genuinely changed it.
      const refused = await h.applyLot([h.entry("s.sh", "agent-edited\n"), h.entry("s2.sh", "keeper-over-cmd\n"), h.entry("b", "b")], { no: 3, after: 1, seen });
      expect(refused).toEqual([h.file("s2.sh")]);
      expect(readFileSync(h.file("s.sh"), "utf8")).toBe("agent-edited\n");
      expect(readFileSync(h.file("s2.sh"), "utf8")).toBe("#!/bin/sh\necho NO\n");
    }
  });

  test("mixed lot broken after every single entry with SQLITE_FULL or EIO retries cleanly with nothing refused and nothing sent back", async () => {
    const buildLot = (h: Awaited<ReturnType<typeof standalone>>) => [
      h.entry("d", null),
      h.entry("d/new", "in-recreated-dir"),
      { entry: { path: h.file("newdir"), kind: "dir" as const, size: 0, mode: 0o755 }, bytes: new Uint8Array(0) },
      { entry: { path: h.file("rodir"), kind: "dir" as const, size: 0, mode: 0o555 }, bytes: new Uint8Array(0) },
      { entry: { path: h.file("local-dir"), kind: "dir" as const, size: 0, mode: 0o700 }, bytes: new Uint8Array(0) },
      { entry: { path: h.file("file-to-dir"), kind: "dir" as const, size: 0, mode: 0o755 }, bytes: new Uint8Array(0) },
      h.entry("dir-to-file", "now-a-file"),
      { entry: { path: h.file("script.sh"), kind: "same" as const, size: 0, mode: 0o755, mtime: 1_700_000_005_000 }, bytes: new Uint8Array(0) },
      h.entry("existing.txt", "updated-file"),
      h.entry("new.txt", "brand-new"),
      h.entry("existing-link", "new-target", { kind: "link" }),
      h.entry("new-link", "brand-link", { kind: "link" }),
      h.entry("to-remove", null),
    ];

    const seedState = async (h: Awaited<ReturnType<typeof standalone>>) => {
      mkdirSync(h.file("d/nested"), { recursive: true });
      writeFileSync(h.file("d/old"), "old-in-d");
      writeFileSync(h.file("d/nested/old2"), "old-nested");
      mkdirSync(h.file("local-dir"), { mode: 0o755 });
      writeFileSync(h.file("file-to-dir"), "was-a-file");
      mkdirSync(h.file("dir-to-file"), { recursive: true });
      writeFileSync(h.file("dir-to-file/inner"), "was-inside-dir");
      writeFileSync(h.file("script.sh"), "#!/bin/sh\necho v1\n", { mode: 0o644 });
      writeFileSync(h.file("existing.txt"), "old-file");
      symlinkSync("old-target", h.file("existing-link"));
      writeFileSync(h.file("to-remove"), "remove-me");
      await Bun.sleep(30);
      await h.files.look(true);
      const seen = h.files.seal();
      h.state.set({ got: seen });
      return seen;
    };

    const assertFinal = (h: Awaited<ReturnType<typeof standalone>>, seen: number) => {
      expect(existsSync(h.file("d/old"))).toBe(false);
      expect(existsSync(h.file("d/nested"))).toBe(false);
      expect(readFileSync(h.file("d/new"), "utf8")).toBe("in-recreated-dir");
      expect(lstatSync(h.file("newdir")).isDirectory()).toBe(true);
      expect(lstatSync(h.file("newdir")).mode & 0o777).toBe(0o755);
      expect(lstatSync(h.file("rodir")).isDirectory()).toBe(true);
      expect(lstatSync(h.file("rodir")).mode & 0o777).toBe(0o555);
      expect(lstatSync(h.file("local-dir")).mode & 0o777).toBe(0o700);
      expect(lstatSync(h.file("file-to-dir")).isDirectory()).toBe(true);
      expect(lstatSync(h.file("file-to-dir")).mode & 0o777).toBe(0o755);
      expect(readFileSync(h.file("dir-to-file"), "utf8")).toBe("now-a-file");
      expect(lstatSync(h.file("script.sh")).mode & 0o777).toBe(0o755);
      expect(readFileSync(h.file("script.sh"), "utf8")).toBe("#!/bin/sh\necho v1\n");
      expect(readFileSync(h.file("existing.txt"), "utf8")).toBe("updated-file");
      expect(readFileSync(h.file("new.txt"), "utf8")).toBe("brand-new");
      expect(readlinkSync(h.file("existing-link"))).toBe("new-target");
      expect(readlinkSync(h.file("new-link"))).toBe("brand-link");
      expect(existsSync(h.file("to-remove"))).toBe(false);
      expect(h.state.meta.own).toBe(seen);
      expect(h.collectOutgoing()).toEqual([]);
    };

    const entryCount = 13;
    // Extra breakpoints: 13 = `last` pass chmod/put on `rodir`, 14 = `#way` chmod/put on recreated `d`.
    for (const errCode of ["SQLITE_FULL", "EIO"] as const) {
      for (let failAt = 0; failAt < entryCount + 2; failAt++) {
        const h = await standalone();
        try {
          const seen = await seedState(h);
          const items = buildLot(h);
          let failed = false;
          const origPut = h.files.put.bind(h.files);
          const origDrop = h.files.drop.bind(h.files);
          const origMode = h.tree.mode.bind(h.tree);

          if (failAt === entryCount) {
            // `last` pass on `rodir` (2nd put / chmod 0o555).
            if (errCode === "SQLITE_FULL") {
              let roPuts = 0;
              h.files.put = (p, ...a) => {
                if (!failed && p === h.file("rodir") && ++roPuts === 2) {
                  failed = true;
                  throw errno("SQLITE_FULL");
                }
                return origPut(p, ...a);
              };
            } else {
              h.tree.mode = (p, m) => {
                if (!failed && p === h.file("rodir") && m === 0o555) {
                  failed = true;
                  throw errno("EIO");
                }
                return origMode(p, m);
              };
            }
          } else if (failAt === entryCount + 1) {
            // `#way` recreating cleared `d` before `d/new` is put.
            if (errCode === "SQLITE_FULL") {
              h.files.put = (p, ...a) => {
                if (!failed && p === h.file("d")) {
                  failed = true;
                  throw errno("SQLITE_FULL");
                }
                return origPut(p, ...a);
              };
            } else {
              h.tree.mode = (p, m) => {
                if (!failed && p === h.file("d")) {
                  failed = true;
                  throw errno("EIO");
                }
                return origMode(p, m);
              };
            }
          } else {
            const targetPath = items[failAt]!.entry.path;
            const targetKind = items[failAt]!.entry.kind;
            if (errCode === "SQLITE_FULL") {
              // Fail right when committing the SQLite row for entry `failAt` (after its disk mutation ran).
              if (targetKind === "gone") {
                h.files.drop = (p, s) => {
                  if (!failed && p === targetPath) {
                    failed = true;
                    throw errno("SQLITE_FULL");
                  }
                  return origDrop(p, s);
                };
              } else {
                h.files.put = (p, ...a) => {
                  if (!failed && p === targetPath) {
                    failed = true;
                    throw errno("SQLITE_FULL");
                  }
                  return origPut(p, ...a);
                };
              }
            } else {
              // EIO: for dir entries with chmod, fail in `tree.mode`; otherwise fail right after disk mutation (before SQLite row).
              if (targetKind === "dir" && (items[failAt]!.entry.mode! & 0o700) === 0o700) {
                h.tree.mode = (p, m) => {
                  if (!failed && p === targetPath) {
                    failed = true;
                    throw errno("EIO");
                  }
                  return origMode(p, m);
                };
              } else if (targetKind === "gone") {
                h.files.drop = (p, s) => {
                  if (!failed && p === targetPath) {
                    failed = true;
                    throw errno("EIO");
                  }
                  return origDrop(p, s);
                };
              } else {
                h.files.put = (p, ...a) => {
                  if (!failed && p === targetPath) {
                    failed = true;
                    throw errno("EIO");
                  }
                  return origPut(p, ...a);
                };
              }
            }
          }

          await expect(h.applyLot(items, { no: 2, after: 1, seen })).rejects.toThrow(errCode);
          expect(failed).toBe(true);

          // Restore hooks, run full look(true) as #pump would: must produce zero local changes.
          h.files.put = origPut;
          h.files.drop = origDrop;
          h.tree.mode = origMode;
          await h.files.look(true);
          expect(h.state.meta.own).toBe(seen);
          expect(h.collectOutgoing()).toEqual([]);

          // Re-send the exact same lot: nothing refused, nothing sent back, final disk matches completely.
          const refused = await h.applyLot(buildLot(h), { no: 2, after: 1, seen });
          expect(refused).toEqual([]);
          await h.files.look(true);
          assertFinal(h, seen);
        } finally {
          if (existsSync(h.file("rodir"))) chmodSync(h.file("rodir"), 0o755);
          await h.close();
        }
      }
    }
  });

  test("kind:same never stores a live-disk hash and preserves writes across whole-second write, write+utimes, live mmap, and mmap+SQLITE_FULL", async () => {
    // 1. Plain write() in the same whole second on an unhashed file between caughtUp() and kind:"same" (after=1).
    {
      const h = await standalone();
      try {
        const p = h.file("plain.txt");
        writeFileSync(p, "AAAA", { mode: 0o644 });
        const sec = Math.floor(Date.now() / 1000);
        utimesSync(p, sec, sec);
        await Bun.sleep(30);
        await h.files.look(true);
        const seen = h.files.seal();
        h.state.set({ got: seen });
        expect(h.files.get(p)!.hash).toBeNull();

        let raced = false;
        const origCaughtUp = h.files.caughtUp.bind(h.files);
        h.files.caughtUp = function* () {
          yield* origCaughtUp();
          if (!raced) {
            raced = true;
            // Same-size plain write in the same whole second (no utimes, no mmap).
            writeFileSync(p, "BBBB");
          }
        };
        await h.applyLot([{ entry: { path: p, kind: "same", size: 0, mode: 0o755, mtime: sec * 1000 }, bytes: new Uint8Array(0) }], { no: 1, after: 0, seen });
        h.files.caughtUp = origCaughtUp;
        expect(h.files.get(p)!.hash).toBeNull();

        await h.files.look(true);
        expect(h.state.meta.own).toBeGreaterThan(seen);
        expect(h.files.get(p)!.lot).toBeGreaterThan(seen);
        expect(h.files.get(p)!.bytes).toBeGreaterThan(seen);
        expect(h.collectOutgoing()).toContainEqual({ path: p, kind: "file", text: "BBBB" });
      } finally {
        await h.close();
      }
    }

    // 2. write() + utimes() preserving subsecond mtime on an unhashed file between caughtUp() and kind:"same" (after=1).
    {
      const h = await standalone();
      try {
        const p = h.file("utimes.txt");
        writeFileSync(p, "AAAA", { mode: 0o644 });
        const origMtime = 1_700_000_000.456;
        utimesSync(p, origMtime, origMtime);
        await Bun.sleep(30);
        await h.files.look(true);
        const seen = h.files.seal();
        h.state.set({ got: seen });
        expect(h.files.get(p)!.hash).toBeNull();

        let raced = false;
        const origCaughtUp = h.files.caughtUp.bind(h.files);
        h.files.caughtUp = function* () {
          yield* origCaughtUp();
          if (!raced) {
            raced = true;
            writeFileSync(p, "BBBB");
            utimesSync(p, origMtime, origMtime);
          }
        };
        await h.applyLot([{ entry: { path: p, kind: "same", size: 0, mode: 0o755, mtime: origMtime * 1000 }, bytes: new Uint8Array(0) }], { no: 1, after: 0, seen });
        h.files.caughtUp = origCaughtUp;
        expect(h.files.get(p)!.hash).toBeNull();

        await h.files.look(true);
        expect(h.state.meta.own).toBeGreaterThan(seen);
        expect(h.files.get(p)!.lot).toBeGreaterThan(seen);
        expect(h.files.get(p)!.bytes).toBeGreaterThan(seen);
        expect(h.collectOutgoing()).toContainEqual({ path: p, kind: "file", text: "BBBB" });
      } finally {
        await h.close();
      }
    }

    // 3. Real live mmap(MAP_SHARED, PROT_WRITE) on an already-dirtied page (no mtime/ctime change, no inotify) during initial/resync kind:"same" (after=0).
    // 4. Same real live mmap write + SQLITE_FULL rollback during kind:"same".
    for (const withFull of [false, true]) {
      const mappedInos: number[] = [];
      const h = await standalone({ mapped: () => [...mappedInos] });
      try {
        h.state.wake(1);
        const p = h.file("mapped.txt");
        let mtimeMs = 0;
        let seen = 0;
        let view: Uint8Array | undefined;
        let unchanged = false;
        // Kernel writeback can clean the mapped page before the second write, causing a new page fault that moves
        // mtime/ctime; retry setup until a mapped write leaves both timestamps unchanged.
        for (let attempt = 0; attempt < 20; attempt++) {
          mappedInos.length = 0;
          if (attempt > 0) unlinkSync(p);
          writeFileSync(p, "AAAA", { mode: 0o644 });
          view = Bun.mmap(p, { shared: true });
          // Dirty the page once before indexing so the second mmap write leaves mtime and ctime untouched.
          view[0] = 65; // 'A'
          const st0 = lstatSync(p);
          await h.files.look(true);
          // Age the row without sleeping across ext4's background page writeback so prev.young === 0 while the page stays dirty.
          h.state.db.run("UPDATE file SET young = 0");
          seen = h.files.seal();
          h.state.set({ got: seen });
          const row = h.files.get(p)!;
          expect(row.hash).toBeNull();
          expect(row.young).toBe(0);
          expect(row.mtime).toBe(st0.mtimeMs);
          expect(row.ctime).toBe(st0.ctimeMs);

          mappedInos.push(st0.ino);
          // Write "BBBB" directly into the mapped page — neither mtime nor ctime changes and no inotify fires.
          view.set(Buffer.from("BBBB"));
          const stAfterMmap = lstatSync(p);
          if (stAfterMmap.mtimeMs === st0.mtimeMs && stAfterMmap.ctimeMs === st0.ctimeMs) {
            mtimeMs = st0.mtimeMs;
            unchanged = true;
            break;
          }
        }
        expect(unchanged).toBe(true);

        const items = [{ entry: { path: p, kind: "same" as const, size: 0, mode: 0o755, mtime: mtimeMs }, bytes: new Uint8Array(0) }];
        if (withFull) {
          const origPut = h.files.put.bind(h.files);
          let threw = false;
          h.files.put = (path, ...args) => {
            if (!threw && path === p) {
              threw = true;
              throw errno("SQLITE_FULL");
            }
            return origPut(path, ...args);
          };
          await expect(h.applyLot(items, { no: 1, after: 0, seen })).rejects.toThrow("SQLITE_FULL");
          h.files.put = origPut;
        } else {
          await h.applyLot(items, { no: 1, after: 0, seen });
          expect(h.files.get(p)!.hash).toBeNull();
        }

        await h.files.look(true);
        void view;
        expect(h.state.meta.own).toBeGreaterThan(seen);
        expect(h.files.get(p)!.lot).toBeGreaterThan(seen);
        expect(h.files.get(p)!.bytes).toBeGreaterThan(seen);
        expect(h.collectOutgoing()).toContainEqual({ path: p, kind: "file", text: "BBBB" });
      } finally {
        await h.close();
      }
    }

    // 5. Files.remember() never attaches a live-disk hash to a mapped, young, or write+utimes-drifted unhashed file.
    {
      const mappedInos: number[] = [];
      const h = await standalone({ mapped: () => [...mappedInos] });
      try {
        const pMap = h.file("rem-map.txt");
        const pMod = h.file("rem-mod.txt");
        writeFileSync(pMap, "AAAA");
        writeFileSync(pMod, "AAAA");
        const view = Bun.mmap(pMap, { shared: true });
        view[0] = 65;
        const mtimeMod = 1_700_000_000;
        utimesSync(pMod, mtimeMod, mtimeMod);
        await Bun.sleep(30);
        await h.files.look(true);
        const seen = h.files.seal();
        h.state.set({ got: seen });

        mappedInos.push(lstatSync(pMap).ino);
        view.set(Buffer.from("BBBB"));
        writeFileSync(pMod, "CCCC");
        utimesSync(pMod, mtimeMod + 0.25, mtimeMod + 0.25);

        await h.files.steps(h.files.remember(), "optional");
        expect(h.files.get(pMap)!.hash).toBeNull();
        expect(h.files.get(pMod)!.hash).toBeNull();

        await h.files.look(true);
        expect(h.collectOutgoing()).toEqual(
          expect.arrayContaining([
            { path: pMap, kind: "file", text: "BBBB" },
            { path: pMod, kind: "file", text: "CCCC" },
          ]),
        );
      } finally {
        await h.close();
      }
    }
  });

  test("cleared dir tracks exact removed paths so files deleted after look(false) or partial look(true) never revive", async () => {
    // 1. look(false) while notices.lost stays true (clearPlaced hasn't run): deleting `d/new` MUST record gone, not drop.
    for (const errCode of ["SQLITE_FULL", "EIO"] as const) {
      const h = await standalone();
      try {
        mkdirSync(h.file("d"), { recursive: true });
        writeFileSync(h.file("d/old"), "old");
        await Bun.sleep(30);
        await h.files.look(true);
        const seen = h.files.seal();
        h.state.set({ got: seen });

        const origPut = h.files.put.bind(h.files);
        let threw = false;
        h.files.put = (p, ...args) => {
          if (!threw && p === h.file("z")) {
            threw = true;
            throw errno(errCode);
          }
          return origPut(p, ...args);
        };
        await expect(h.applyLot([h.entry("d", null), h.entry("d/new", "from-lot"), h.entry("z", "boom")], { no: 2, after: 1, seen })).rejects.toThrow(errCode);
        h.files.put = origPut;
        expect(h.notices.lost).toBe(true);

        // Trigger a notice on `d/new` (same mode) and wait past QUIET_MS so look(false) commits `d/new` without running #walks or clearPlaced().
        chmodSync(h.file("d/new"), 0o644);
        await Bun.sleep(550);
        await h.files.look(false);
        expect(h.notices.lost).toBe(true);
        expect(h.files.get(h.file("d/new"))?.kind).toBe("file");
        expect(h.files.get(h.file("d/new"))!.lot).toBe(0);

        // Command deletes `d/new` while notices.lost is still true; look(true) must record gone and send the delete.
        unlinkSync(h.file("d/new"));
        await h.files.look(true);
        expect(h.files.get(h.file("d/new"))?.kind).toBe("gone");
        expect(h.files.get(h.file("d/new"))!.lot).toBeGreaterThan(seen);
        expect(h.collectOutgoing()).toContainEqual({ path: h.file("d/new"), kind: "gone" });
      } finally {
        await h.close();
      }
    }

    // 2. Partial look(true) stopping early for disk room after `d/new` commits (before clearPlaced runs):
    // deleting `d/new` before room returns MUST record gone and send the delete, never reviving `d/new`.
    {
      let stopAfterDNew = false;
      let stopped = false;
      let h!: Awaited<ReturnType<typeof standalone>>;
      h = await standalone({
        room: () => {
          if (stopAfterDNew && !h.state.db.inTransaction && h.files.get(h.file("d/new"))?.kind === "file") {
            stopped = true;
            return false;
          }
          return !stopped;
        },
      });
      try {
        mkdirSync(h.file("d"), { recursive: true });
        writeFileSync(h.file("d/old"), "old");
        await Bun.sleep(30);
        await h.files.look(true);
        const seen = h.files.seal();
        h.state.set({ got: seen });

        const origPut = h.files.put.bind(h.files);
        let threw = false;
        h.files.put = (p, ...args) => {
          if (!threw && p === h.file("z")) {
            threw = true;
            throw errno("SQLITE_FULL");
          }
          return origPut(p, ...args);
        };
        // `#walk` visits files in `d` (`d/new`) before recursing into child folders (`d/sub/tail`), independent of readdir order.
        await expect(h.applyLot([h.entry("d", null), h.entry("d/new", "from-lot"), h.entry("d/sub/tail", "tail"), h.entry("z", "boom")], { no: 2, after: 1, seen })).rejects.toThrow("SQLITE_FULL");
        h.files.put = origPut;

        // Force a slice boundary right after `d/new` is written so it commits while `d/sub/tail` remains, then stop before clearPlaced().
        stopAfterDNew = true;
        const origNow = performance.now.bind(performance);
        let fakeBoost = 0;
        const nowSpy = spyOn(performance, "now").mockImplementation(() => origNow() + fakeBoost);
        const origStat = h.tree.stat.bind(h.tree);
        h.tree.stat = (p) => {
          if (h.files.get(h.file("d/new"))?.kind === "file") fakeBoost += 50;
          return origStat(p);
        };
        const finished = await h.files.look(true);
        nowSpy.mockRestore();
        h.tree.stat = origStat;
        expect(finished).toBe(false);
        expect(stopped).toBe(true);
        expect(h.files.get(h.file("d/new"))?.kind).toBe("file");

        // Command deletes `d/new` before disk space recovers.
        unlinkSync(h.file("d/new"));
        stopAfterDNew = false;
        stopped = false;
        expect(await h.files.look(true)).toBe(true);
        expect(h.files.get(h.file("d/new"))?.kind).toBe("gone");
        expect(h.files.get(h.file("d/new"))!.lot).toBeGreaterThan(seen);
        expect(h.collectOutgoing()).toContainEqual({ path: h.file("d/new"), kind: "gone" });
      } finally {
        await h.close();
      }
    }

    // 3. Command recreates previously cleared `d/old` with matching pre-clear metadata after SQLITE_FULL rolled back `drop(d)`:
    // must NOT match the pre-clear SQLite row; must be recorded as a new local file.
    {
      const h = await standalone();
      try {
        mkdirSync(h.file("d"), { recursive: true });
        writeFileSync(h.file("d/old"), "same-bytes", { mode: 0o644 });
        const mtime = 1_700_000_000;
        utimesSync(h.file("d/old"), mtime, mtime);
        await Bun.sleep(30);
        await h.files.look(true);
        await h.files.steps(h.files.remember(), "optional");
        const seen = h.files.seal();
        h.state.set({ got: seen });

        const origDrop = h.files.drop.bind(h.files);
        let threw = false;
        h.files.drop = (p, s) => {
          if (!threw && p === h.file("d")) {
            threw = true;
            throw errno("SQLITE_FULL");
          }
          return origDrop(p, s);
        };
        await expect(h.applyLot([h.entry("d", null)], { no: 2, after: 1, seen })).rejects.toThrow("SQLITE_FULL");
        h.files.drop = origDrop;

        // Command recreates `d/old` with identical content, mode, and mtime (e.g. cp -p / tar extract).
        mkdirSync(h.file("d"), { recursive: true });
        writeFileSync(h.file("d/old"), "same-bytes", { mode: 0o644 });
        utimesSync(h.file("d/old"), mtime, mtime);

        await h.files.look(true);
        expect(h.files.get(h.file("d/old"))!.lot).toBeGreaterThan(seen);
        expect(h.collectOutgoing()).toContainEqual({ path: h.file("d/old"), kind: "file", text: "same-bytes" });
      } finally {
        await h.close();
      }
    }
  });

  test("Tree.#back does not reuse a closed #held descriptor after #place calls forget() in the no-EXCHANGE fallback", async () => {
    const home = tempHome();
    const decoyFds: number[] = [];
    let renameSpy: ReturnType<typeof spyOn> | undefined;
    let forgetSpy: ReturnType<typeof spyOn> | undefined;
    const work = join(home.dir, "work");
    const sub = join(work, "sub");
    const bin = join(home.dir, "bin");
    const decoy = join(home.dir, "decoy");
    mkdirSync(sub, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(decoy, { recursive: true });

    const tree = new Tree([{ path: work, dir: work }], bin);
    try {
      const target = join(sub, "f");
      writeFileSync(target, "ours");
      const st = lstatSync(target);
      writeFileSync(join(bin, "taken"), "from-command");
      writeFileSync(join(bin, "note"), JSON.stringify({ path: target, ours: { ino: st.ino, mtimeMs: st.mtimeMs, mode: st.mode } }));

      const realRename = libc.rename;
      const origForget = Tree.prototype.forget;
      let placeCalls = 0;
      let staleFd: number | undefined;

      forgetSpy = spyOn(Tree.prototype, "forget").mockImplementation(function (this: Tree) {
        origForget.call(this);
        if (placeCalls === 1 && staleFd !== undefined && !decoyFds.length) {
          // Immediately grab the fd number that #place's forget() just freed.
          for (let i = 0; i < 8; i++) {
            const fd = openSync(decoy, constants.O_RDONLY | constants.O_DIRECTORY | libc.O_CLOEXEC);
            decoyFds.push(fd);
            if (fd === staleFd) break;
          }
        }
      });

      renameSpy = spyOn(libc, "rename").mockImplementation((from, to, flags) => {
        if (flags === libc.EXCHANGE) throw errno("EINVAL", "no exchange");
        if (to.endsWith("/swap")) {
          const m = /^\/proc\/self\/fd\/(\d+)\//.exec(from);
          if (m) staleFd = Number(m[1]);
          unlinkSync(target);
          writeFileSync(target, "concurrent-command");
          return realRename(from, to, flags);
        }
        if (from.endsWith("/swap")) {
          placeCalls++;
          if (placeCalls === 1) {
            rmSync(sub, { recursive: true, force: true });
            mkdirSync(sub, { recursive: true });
            throw errno("ENOENT", "dir replaced");
          }
          return realRename(from, to, flags);
        }
        return realRename(from, to, flags);
      });

      const known = function* () {
        return false;
      };
      for (const _ of tree.settle(known)) {
      }

      expect(placeCalls).toBe(2);
      expect(staleFd).toBeDefined();
      expect(decoyFds).toContain(staleFd!);
      expect(readdirSync(decoy)).toEqual([]);
      expect(readFileSync(join(sub, "f"), "utf8")).toBe("concurrent-command");
      expect(readFileSync(join(sub, "f.1"), "utf8")).toBe("from-command");
    } finally {
      renameSpy?.mockRestore();
      forgetSpy?.mockRestore();
      for (const fd of decoyFds) libc.closeQuietly(fd);
      await tree.close();
      home.done();
    }
  });

  test("dangling relative symlink failing in tree.put unplaces itself via lstatSync so local creation is not dropped", async () => {
    const h = await standalone();
    cleanups.push(() => h.close());
    const lp = h.file("rel-link");
    const origPut = h.tree.put.bind(h.tree);
    h.tree.put = function* () {
      throw errno("EIO");
    };
    await expect(h.applyLot([h.entry("rel-link", "./target.txt", { kind: "link" })], { no: 1, after: 0, seen: 0 })).rejects.toThrow("EIO");
    h.tree.put = origPut;

    // Command creates the same relative symlink locally after the lot failed; it must be detected and sent.
    symlinkSync("./target.txt", lp);
    await h.files.look(true);
    expect(h.state.meta.own).toBeGreaterThan(0);
    expect(h.files.get(lp)?.lot).toBeGreaterThan(0);
    expect(h.files.get(lp)?.bytes).toBeGreaterThan(0);
    expect(h.collectOutgoing()).toContainEqual({ path: lp, kind: "link", text: "./target.txt" });
  });

  test("same-second writes during kind:same and write+utimes survive an intervening look(false) tick", async () => {
    const alignSecond = async () => {
      const ms = Date.now() % 1000;
      if (ms > 300) await Bun.sleep(1050 - ms);
      return Math.floor(Date.now() / 1000);
    };

    // 1. Hashed file: immediate same-second plain write during kind:same + look(false) at 100ms.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      const sec = await alignSecond();
      const p = h.file("h.txt");
      await h.applyLot([h.entry("h.txt", "AAAA", { mode: 0o644, mtime: sec * 1000 })], { no: 1, after: 0, seen: 0 });

      let raced = false;
      const origCaughtUp = h.files.caughtUp.bind(h.files);
      h.files.caughtUp = function* () {
        yield* origCaughtUp();
        if (!raced) {
          raced = true;
          writeFileSync(p, "BBBB");
        }
      };
      await h.applyLot([{ entry: { path: p, kind: "same", size: 0, mode: 0o755, mtime: sec * 1000 }, bytes: new Uint8Array(0) }], { no: 2, after: 1, seen: 0 });
      h.files.caughtUp = origCaughtUp;

      await Bun.sleep(100);
      await h.files.look(false);
      await Bun.sleep(150);
      await h.files.look(true);
      expect(readFileSync(p, "utf8")).toBe("BBBB");
      expect(lstatSync(p).mode & 0o777).toBe(0o644);
      expect(h.state.meta.own).toBeGreaterThan(0);
      expect(h.files.get(p)!.lot).toBeGreaterThan(0);
      expect(h.files.get(p)!.bytes).toBeGreaterThan(0);
      expect(h.collectOutgoing()).toContainEqual({ path: p, kind: "file", text: "BBBB" });
    }

    // 2. Unhashed file aged past YOUNG_MS: same-second plain write during kind:same + look(false) at 50ms.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      const sec = await alignSecond();
      const p = h.file("u.txt");
      writeFileSync(p, "AAAA", { mode: 0o644 });
      utimesSync(p, sec, sec);
      await Bun.sleep(30);
      await h.files.look(true);
      const seen = h.files.seal();
      h.state.set({ got: seen });

      let raced = false;
      const origCaughtUp = h.files.caughtUp.bind(h.files);
      h.files.caughtUp = function* () {
        yield* origCaughtUp();
        if (!raced) {
          raced = true;
          writeFileSync(p, "BBBB");
        }
      };
      await h.applyLot([{ entry: { path: p, kind: "same", size: 0, mode: 0o755, mtime: sec * 1000 }, bytes: new Uint8Array(0) }], { no: 1, after: 0, seen });
      h.files.caughtUp = origCaughtUp;

      await Bun.sleep(50);
      await h.files.look(false);
      await Bun.sleep(200);
      await h.files.look(true);
      expect(readFileSync(p, "utf8")).toBe("BBBB");
      expect(lstatSync(p).mode & 0o777).toBe(0o644);
      expect(h.state.meta.own).toBeGreaterThan(seen);
      expect(h.files.get(p)!.lot).toBeGreaterThan(seen);
      expect(h.files.get(p)!.bytes).toBeGreaterThan(seen);
      expect(h.collectOutgoing()).toContainEqual({ path: p, kind: "file", text: "BBBB" });
    }

    // 3. write() + utimes(origMtime) during kind:same: look(false) must not clear young while WRITTEN is deferred.
    {
      const h = await standalone();
      cleanups.push(() => h.close());
      const p = h.file("ut.txt");
      const origMtime = 1_700_000_000.456;
      await h.applyLot([h.entry("ut.txt", "AAAA", { mode: 0o644, mtime: origMtime * 1000 })], { no: 1, after: 0, seen: 0 });
      utimesSync(p, origMtime, origMtime);
      h.state.db.query("UPDATE file SET mtime = ? WHERE name = 'ut.txt'").run(lstatSync(p).mtimeMs);
      const exactMtime = lstatSync(p).mtimeMs;

      let raced = false;
      const origCaughtUp = h.files.caughtUp.bind(h.files);
      h.files.caughtUp = function* () {
        yield* origCaughtUp();
        if (!raced) {
          raced = true;
          writeFileSync(p, "BBBB");
          utimesSync(p, exactMtime / 1000, exactMtime / 1000);
        }
      };
      await h.applyLot([{ entry: { path: p, kind: "same", size: 0, mode: 0o755, mtime: exactMtime }, bytes: new Uint8Array(0) }], { no: 2, after: 1, seen: 0 });
      h.files.caughtUp = origCaughtUp;

      await Bun.sleep(100);
      await h.files.look(false);
      expect(h.files.get(p)!.young).toBe(1);
      await Bun.sleep(150);
      await h.files.look(true);
      expect(h.state.meta.own).toBeGreaterThan(0);
      expect(h.files.get(p)!.lot).toBeGreaterThan(0);
      expect(h.files.get(p)!.bytes).toBeGreaterThan(0);
      expect(h.collectOutgoing()).toContainEqual({ path: p, kind: "file", text: "BBBB" });
    }
  });

  test("post-hash re-stat in Files.#one rejects concurrent same-second writes in both sameBytes and placed branches", async () => {
    const alignSecond = async () => {
      const ms = Date.now() % 1000;
      if (ms > 300) await Bun.sleep(1050 - ms);
      return Math.floor(Date.now() / 1000);
    };

    // 1. sameBytes post-hash re-stat (files.ts:425).
    {
      let raced = false;
      let target = "";
      const h = await standalone({
        *hashOf(tree, path) {
          const res = yield* hashOf(tree, path);
          if (!raced && path === target) {
            raced = true;
            writeFileSync(target, "BBBB");
          }
          return res;
        },
      });
      cleanups.push(() => h.close());
      const sec = await alignSecond();
      const p = h.file("r.txt");
      writeFileSync(p, "AAAA", { mode: 0o644 });
      utimesSync(p, sec, sec);
      await Bun.sleep(30);
      await h.files.look(true);
      const gen = hashOf(h.tree, p);
      let step = gen.next();
      while (!step.done) step = gen.next();
      const hAAAA = step.value!;
      h.files.sent(h.files.get(p)!, hAAAA);
      const seen = h.files.seal();
      h.state.set({ got: seen });

      // Rewrite same bytes with whole-second mtime so ctime differs and #one calls getHash().
      writeFileSync(p, "AAAA");
      utimesSync(p, sec, sec);
      await Bun.sleep(30);
      target = p;
      await h.files.look(true);
      target = "";
      expect(raced).toBe(true);

      await Bun.sleep(50);
      await h.files.look(false);
      await Bun.sleep(200);
      await h.files.look(true);
      expect(readFileSync(p, "utf8")).toBe("BBBB");
      expect(h.state.meta.own).toBeGreaterThan(seen);
      expect(h.files.get(p)!.lot).toBeGreaterThan(seen);
      expect(h.files.get(p)!.bytes).toBeGreaterThan(seen);
      expect(h.files.get(p)!.hash).not.toBe(hAAAA);
      expect(h.collectOutgoing()).toContainEqual({ path: p, kind: "file", text: "BBBB" });
    }

    // 2. placed post-hash re-stat (files.ts:450) during recovery walk after SQLITE_FULL rollback.
    {
      let raced = false;
      let target = "";
      const h = await standalone({
        *hashOf(tree, path) {
          const res = yield* hashOf(tree, path);
          if (!raced && path === target) {
            raced = true;
            writeFileSync(target, "BBBB");
          }
          return res;
        },
      });
      cleanups.push(() => h.close());
      const sec = await alignSecond();
      const p = h.file("p.txt");
      const origPut = h.files.put.bind(h.files);
      let fail = true;
      h.files.put = (path, ...args) => {
        if (fail && path === h.file("b")) {
          fail = false;
          throw errno("SQLITE_FULL");
        }
        return origPut(path, ...args);
      };
      await expect(
        h.applyLot([h.entry("p.txt", "AAAA", { mode: 0o644, mtime: sec * 1000 }), h.entry("b", "b")], { no: 1, after: 0, seen: 0 }),
      ).rejects.toThrow("SQLITE_FULL");
      h.files.put = origPut;

      await Bun.sleep(30);
      target = p;
      await h.files.look(true);
      target = "";
      expect(raced).toBe(true);

      await Bun.sleep(50);
      await h.files.look(false);
      await Bun.sleep(200);
      await h.files.look(true);
      expect(readFileSync(p, "utf8")).toBe("BBBB");
      expect(h.state.meta.own).toBeGreaterThan(0);
      expect(h.files.get(p)!.lot).toBeGreaterThan(0);
      expect(h.files.get(p)!.bytes).toBeGreaterThan(0);
      expect(h.collectOutgoing()).toContainEqual({ path: p, kind: "file", text: "BBBB" });
    }
  });
});

describe.skipIf(!useCgroup())("end-to-end Place retry on new connection after 2nd-path error", () => {
  test("real git commit lot fails on 2nd path, then succeeds on a new connection with no refusal and nothing old sent back", async () => {
    const at = await setup();
    const mirrorHome = tempHome();
    done.push(mirrorHome.done);
    const mirror = join(mirrorHome.dir, "repo");
    const env = { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.org" };
    mkdirSync(mirror, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: mirror, env }).exitCode).toBe(0);
    rmSync(join(mirror, ".git/hooks"), { recursive: true, force: true });
    writeFileSync(join(mirror, "base"), "v1\n");
    expect(Bun.spawnSync(["git", "add", "base"], { cwd: mirror, env }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-c", "maintenance.auto=false", "commit", "-qm", "initial"], { cwd: mirror, env }).exitCode).toBe(0);
    const snap1 = snapCheckout(mirror);

    // Send lots through a raw link to Place (split into small pieces under LIMITS).
    const sendLot = async (items: { entry: Entry; bytes: Uint8Array }[], no: number, after: number, seen: number) => {
      const [mine, its] = link();
      const got: { no: number; refused: string[] }[] = [];
      const localLots: Lot[] = [];
      let closed = false;
      const reader = new Reader(keeperward);
      mine.listen({
        closed: () => {
          closed = true;
        },
        bytes(chunk) {
          for (const { message: m } of reader.push(chunk)) {
            if (m.t === "got" && m.last) got.push({ no: m.no, refused: m.refused ?? [] });
            if (m.t === "lot") localLots.push(m);
          }
        },
      });
      at.place.join(its);
      mine.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: at.record.disk, us: after, own: seen }));
      const chunkSize = 8;
      for (let i = 0, piece = 0; i < items.length || piece === 0; i += chunkSize, piece++) {
        const slice = items.slice(i, i + chunkSize);
        const last = i + chunkSize >= items.length;
        mine.send(
          encode(
            { t: "lot", no, after, seen, piece, last, entries: slice.map((x) => x.entry) },
            Buffer.concat(slice.map((x) => x.bytes)),
          ),
        );
      }
      await waitFor(() => closed || got.some((g) => g.no === no), 10_000, `lot ${no} result`);
      const wasClosed = closed;
      mine.close();
      return { got, localLots, closed: wasClosed };
    };

    const r1 = await sendLot(diffEntries(at.work, new Map(), snap1), 1, 0, 0);
    expect(r1.closed).toBe(false);
    expect(r1.got).toEqual([{ no: 1, refused: [] }]);

    // Commit 2: edits `base`, `.git/index`, `.git/refs/heads/main`, logs, new object.
    writeFileSync(join(mirror, "base"), "v2-committed\n");
    expect(Bun.spawnSync(["git", "-c", "maintenance.auto=false", "commit", "-qam", "second"], { cwd: mirror, env }).exitCode).toBe(0);
    const head2 = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: mirror, env }).stdout.toString().trim();
    const snap2 = snapCheckout(mirror);
    const lot2 = diffEntries(at.work, snap1, snap2);
    expect(lot2.length).toBeGreaterThanOrEqual(3);

    // Fail on the 2nd path of lot 2 (with ctime drift on `.git/refs/heads/main` and `base`) -> peer closes connection.
    const logSpy = spyOn(console, "error").mockImplementation(() => {});
    done.push(() => logSpy.mockRestore());
    let injected = false;
    const origPut = Tree.prototype.put;
    const putSpy = spyOn(Tree.prototype, "put").mockImplementation(function* (this: Tree, from, path, known) {
      if (!injected && path === lot2[1]!.entry.path) {
        injected = true;
        for (const p of [at.file("base"), at.file(".git/index"), at.file(".git/refs/heads/main")]) {
          if (existsSync(p)) chmodSync(p, lstatSync(p).mode & 0o777);
        }
        throw errno("EINVAL");
      }
      return yield* origPut.call(this, from, path, known);
    });
    done.push(() => putSpy.mockRestore());

    const r2Fail = await sendLot(lot2, 2, 1, 0);
    expect(r2Fail.closed).toBe(true);
    expect(r2Fail.got).toEqual([]);
    expect(r2Fail.localLots).toEqual([]);

    // Retry the exact same lot on a brand-new connection, with EXCHANGE still failing (FUSE):
    const fx = failExchange("EINVAL");
    done.push(() => fx.spy.mockRestore());
    const r2Retry = await sendLot(lot2, 2, 1, 0);
    expect(r2Retry.closed).toBe(false);
    expect(r2Retry.got).toEqual([{ no: 2, refused: [] }]);
    expect(r2Retry.localLots).toEqual([]);

    // Verify disk has the agent's edit, index, and ref intact; run a command to confirm clean git state.
    expect(at.read("base")).toBe("v2-committed\n");
    expect(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: at.work, env }).stdout.toString().trim()).toBe(head2);
    expect(Bun.spawnSync(["git", "--no-optional-locks", "status", "--porcelain"], { cwd: at.work, env }).stdout.toString().trim()).toBe("");
    at.record.us = 2;
    at.record.lot = 2;
    at.join();
    at.begin("1.1", "git rev-parse HEAD && cat base");
    expect(await at.end("1.1")).toEqual(OK);
    expect(at.record.output("1.1")[0]).toBe(`${head2}\nv2-committed\n`);
    expect(at.record.own).toBe(0);
  });

  test("running command's same-second write during kind:same is preserved and delivered across real 100ms Place ticks", async () => {
    const at = await setup();
    const p = at.file("f.txt");
    const [mine, its] = link();
    const got: { no: number; refused: string[] }[] = [];
    const localLots: { path: string; text: string }[] = [];
    const reader = new Reader(keeperward);
    let ended = false;
    mine.listen({
      closed() {},
      bytes(chunk) {
        for (const { message: m, data } of reader.push(chunk)) {
          if (m.t === "got" && m.last) got.push({ no: m.no, refused: m.refused ?? [] });
          if (m.t === "lot") {
            let off = 0;
            for (const e of m.entries) {
              const slice = data.subarray(off, (off += e.size));
              if (e.kind === "file") localLots.push({ path: e.path, text: Buffer.from(slice).toString("utf8") });
            }
          }
          if (m.t === "end") ended = true;
        }
      },
    });
    at.place.join(its);
    done.push(() => mine.close());
    mine.send(encode({ t: "hello", protocol: PROTOCOL, holder: 1, disk: at.record.disk, us: 0, own: 0 }));

    const ms = Date.now() % 1000;
    if (ms > 300) await Bun.sleep(1050 - ms);
    const sec = Math.floor(Date.now() / 1000);
    mine.send(
      encode(
        { t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries: [{ path: p, kind: "file", size: 4, mode: 0o644, mtime: sec * 1000 }] },
        Buffer.from("AAAA"),
      ),
    );
    await waitFor(() => got.some((g) => g.no === 1), 5_000, "lot 1 got");

    // Start a real command so Place.#tick calls files.look(false) every 100ms.
    mine.send(encode({ t: "begin", op: "1.1", disk: at.record.disk, argv: ["/bin/sh", "-c", "sleep 0.4"], cwd: at.work, env: {}, secrets: [], input: false, merge: false, edits: { after: 1, to: 1 } }));
    await Bun.sleep(50);

    const origRedress = Tree.prototype.redress;
    let raced = false;
    const redressSpy = spyOn(Tree.prototype, "redress").mockImplementation(function (this: Tree, path, mode, mt, was) {
      if (!raced && path === p) {
        raced = true;
        writeFileSync(p, "BBBB");
      }
      return origRedress.call(this, path, mode, mt, was);
    });
    try {
      mine.send(
        encode(
          { t: "lot", no: 2, after: 1, seen: 0, piece: 0, last: true, entries: [{ path: p, kind: "same", size: 0, mode: 0o755, mtime: sec * 1000 }] },
          Buffer.alloc(0),
        ),
      );
      await waitFor(() => got.some((g) => g.no === 2), 5_000, "lot 2 got");
    } finally {
      redressSpy.mockRestore();
    }
    await waitFor(() => ended, 3_000, "command end");
    await waitFor(() => localLots.some((e) => e.path === p && e.text === "BBBB"), 2_500, "local lot for BBBB");

    expect(raced).toBe(true);
    expect(readFileSync(p, "utf8")).toBe("BBBB");
    expect(lstatSync(p).mode & 0o777).toBe(0o644);
    expect(localLots).toContainEqual({ path: p, text: "BBBB" });
  });
});
