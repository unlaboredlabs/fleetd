import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Incoming } from "../src/managed/hands/in.ts";
import * as libc from "../src/managed/hands/libc.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { hashOf, outgoing } from "../src/managed/hands/out.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import type { Entry, Lot } from "../src/shared/managed/files.ts";
import { encode, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { link } from "./fake-managed.ts";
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
async function standalone() {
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
  const files = new Files(state, tree, notices, (p) => hashOf(tree, p), () => []);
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
    expect(incoming.add(lot, data)).toBe(true);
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

/** Snapshots regular files and symlinks in a local git checkout for sending real commit diffs. */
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
    expect(Bun.spawnSync(["git", "commit", "-qm", "first"], { cwd: mirror, env }).exitCode).toBe(0);
    const snap1 = snapCheckout(mirror);
    expect(await h.applyLot(diffEntries(h.work, new Map(), snap1))).toEqual([]);
    const ownBefore = h.state.meta.own;

    // Second commit on the keeper side, modifying tracked, untracked, .git/index, refs/heads/main, logs.
    writeFileSync(join(mirror, "tracked"), "committed-v2\n");
    writeFileSync(join(mirror, "untracked"), "local-2\n");
    expect(Bun.spawnSync(["git", "commit", "-qam", "second"], { cwd: mirror, env }).exitCode).toBe(0);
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
    expect(Bun.spawnSync(["git", "commit", "-qm", "initial"], { cwd: mirror, env }).exitCode).toBe(0);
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
    expect(Bun.spawnSync(["git", "commit", "-qam", "second"], { cwd: mirror, env }).exitCode).toBe(0);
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
});
