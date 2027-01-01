// `Tree.#call` / `Tree.#may` with an `owner` (as in the managed VM guest box):
// - Owned entries (including 0555 and 000 directories) directly under a shared root-owned folder like `/tmp` (01777)
//   can be removed, replaced (EXCHANGE and no-EXCHANGE fallback), put back on concurrent edit, and settled after a crash.
// - Deleting a missing file under an owned 000 directory sees ENOENT instead of getting stuck on EACCES.
// - Extra rights are NEVER granted for another user's entry in `/tmp`, for non-writable non-owned parent folders,
//   or through a symlink (neither a root-owned symlink pointing to an agent dir nor an agent-owned symlink pointing to root/outside).
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Files } from "../src/managed/hands/files.ts";
import { Incoming } from "../src/managed/hands/in.ts";
import * as libc from "../src/managed/hands/libc.ts";
import { Notices } from "../src/managed/hands/notices.ts";
import { hashOf } from "../src/managed/hands/out.ts";
import { State } from "../src/managed/hands/state.ts";
import { Tree } from "../src/managed/hands/tree.ts";
import { User } from "../src/managed/hands/user.ts";
import type { Entry, Lot } from "../src/shared/managed/files.ts";
import { tempHome } from "./helpers.ts";

const AGENT_UID = process.getuid!();
const AGENT_GID = process.getgid!();
const OTHER_UID = AGENT_UID === 0 ? 12_345 : 0;
const OTHER_GID = AGENT_GID === 0 ? 12_345 : 0;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const errno = (code: string, msg = code) => Object.assign(new Error(msg), { code });

/**
 * Simulates the live VM box environment (`owner = { uid: AGENT_UID, gid: AGENT_GID }`, `sudo` unset) without root:
 * - Real `/work` (`uid: AGENT_UID`, `0755`) and `/tmp` (`uid: OTHER_UID`, `gid: OTHER_GID`, `01777`) on disk.
 * - Real `Tree`, `Incoming`, `Files`, `State`, `Notices`, `renameSync`, `renameat2`, `openat2`, `lstatSync`, `fstatSync`.
 * - Inodes registered in `otherOwned` are reported by `fstatSync`/`lstatSync` as owned by another user (`OTHER_UID`),
 *   and sticky-bit / non-owner DAC checks are enforced during unprivileged `User.as(work, false)`.
 * - `User.prototype.as(work, false)` runs unprivileged (real kernel EACCES on 0555/000 dirs).
 * - `User.prototype.as(work, true)` is ONLY entered when `Tree.#call` + `Tree.#may` allowed extra rights; it records
 *   each elevation and emulates `CAP_DAC_OVERRIDE | CAP_DAC_READ_SEARCH` on agent-owned dirs only.
 */
async function boxHarness(opts: { noExchange?: boolean } = {}) {
  const home = tempHome();
  const dir = home.dir;
  const work = join(dir, "work");
  const tmp = join(dir, "tmp");
  const outside = join(dir, "outside");
  const stateDir = join(dir, "state");
  const bin = join(stateDir, "bin");
  const aside = join(stateDir, "in");
  mkdirSync(work, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  chmodSync(tmp, 0o1777);
  mkdirSync(outside, { recursive: true });
  mkdirSync(bin, { recursive: true });

  const realLstat = fs.lstatSync;
  const realFstat = fs.fstatSync;
  const realStat = fs.statSync;
  const realRenameSync = fs.renameSync;
  const realRename = libc.rename;
  const realFolderBeneath = libc.folderBeneath;
  const realOpenSync = fs.openSync;
  const realChmodSync = fs.chmodSync;
  const realCloseSync = fs.closeSync;

  /** Inodes presented as owned by another user. */
  const otherOwned = new Map<number, { uid: number; gid: number }>();
  const tmpIno = realStat(tmp).ino;
  otherOwned.set(tmpIno, { uid: OTHER_UID, gid: OTHER_GID });

  /** Agent-owned paths whose permissions may be 0555/000 so root / CAP_DAC_OVERRIDE can traverse them without real root. */
  const restrictedDirs = new Set<string>();
  const trackRestricted = (p: string) => restrictedDirs.add(p);

  const withBypass = <T>(fn: () => T): T => {
    const saved: { fd: number; mode: number }[] = [];
    try {
      for (const dirPath of restrictedDirs) {
        let fd: number | undefined;
        try {
          fd = realOpenSync(dirPath, libc.O_PATH | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | libc.O_CLOEXEC);
          const st = realFstat(fd);
          if (!otherOwned.has(st.ino) && (st.mode & 0o700) !== 0o700) {
            const mode = st.mode & 0o7777;
            realChmodSync(libc.self(fd), mode | 0o700);
            saved.push({ fd, mode });
            fd = undefined;
          }
        } catch {
          // Absent or symlink: skip.
        } finally {
          if (fd !== undefined) realCloseSync(fd);
        }
      }
      return fn();
    } finally {
      for (const { fd, mode } of saved.reverse()) {
        try {
          realChmodSync(libc.self(fd), mode);
        } finally {
          realCloseSync(fd);
        }
      }
    }
  };

  const patchStat = <T extends fs.Stats | fs.BigIntStats | undefined>(st: T): T => {
    if (!st) return st;
    const fake = otherOwned.get(Number(st.ino));
    if (!fake) return st;
    const patched = Object.create(Object.getPrototypeOf(st)) as Record<string, unknown>;
    for (const key of Object.keys(st)) patched[key] = (st as unknown as Record<string, unknown>)[key];
    patched.uid = typeof st.uid === "bigint" ? BigInt(fake.uid) : fake.uid;
    patched.gid = typeof st.gid === "bigint" ? BigInt(fake.gid) : fake.gid;
    return patched as T;
  };

  /** Enforces Linux DAC & sticky-bit rules on simulated other-owned parents/entries when running unprivileged. */
  const checkOtherRights = (target: string, mode: "modify" | "access") => {
    const parent = target.slice(0, target.lastIndexOf("/"));
    let pst: fs.Stats | undefined;
    try {
      pst = realStat(parent);
    } catch {
      return;
    }
    const pFake = otherOwned.get(pst.ino);
    if (pFake) {
      const need = mode === "modify" ? 0o3 : 0o1;
      const bits = pFake.gid === AGENT_GID ? (pst.mode >> 3) & 0o7 : pst.mode & 0o7;
      if ((bits & need) !== need) throw errno("EACCES", `other-owned dir ${parent} denies ${mode}`);
      if (mode === "modify" && pst.mode & 0o1000) {
        let st: fs.Stats | undefined;
        try {
          st = realLstat(target);
        } catch {
          return;
        }
        if (st && otherOwned.has(st.ino)) throw errno("EPERM", `sticky bit forbids moving other-owned ${target}`);
      }
    }
  };

  let inPlain = false;
  let elevations = 0;

  const spies: { mockRestore(): void }[] = [];
  spies.push(
    spyOn(libc, "clearGroups").mockImplementation(() => {}),
    spyOn(libc, "capabilities").mockImplementation(() => new Uint32Array([0, 0x7, 0, 0, 0, 0])),
    spyOn(libc, "setCapabilities").mockImplementation(() => {}),
    spyOn(libc, "setFsUser").mockImplementation((u: number) => (u === -1 ? AGENT_UID : 0)),
    spyOn(libc, "setFsGroup").mockImplementation((g: number) => (g === -1 ? AGENT_GID : 0)),
    spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      if (inPlain) {
        checkOtherRights(String(args[0]), "access");
        return patchStat(realLstat(...args));
      }
      // Outside User.as() the helper runs as root (e.g. lstat_owner inside #may can stat inside a 000 dir).
      try {
        return patchStat(realLstat(...args));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EACCES") throw e;
        return withBypass(() => patchStat(realLstat(...args)));
      }
    }) as typeof fs.lstatSync),
    spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) =>
      patchStat(realFstat(...args))) as typeof fs.fstatSync),
    spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (inPlain) {
        checkOtherRights(String(from), "modify");
        checkOtherRights(String(to), "modify");
      }
      return realRenameSync(from, to);
    }) as typeof fs.renameSync),
    spyOn(libc, "rename").mockImplementation((from, to, how, kind, check) => {
      if (opts.noExchange && how === libc.EXCHANGE) throw errno("EINVAL", "no exchange");
      if (inPlain) {
        checkOtherRights(from, "modify");
        checkOtherRights(to, "modify");
      }
      return realRename(from, to, how, kind, check);
    }),
    spyOn(libc, "folderBeneath").mockImplementation((fd, path, kind, check) => {
      if (inPlain) {
        const name = typeof path === "string" ? path : path.toString();
        const parts = name === "." ? [] : name.split("/");
        let cur = libc.self(fd);
        for (const part of parts) {
          const pst = realStat(cur);
          const pFake = otherOwned.get(pst.ino);
          if (pFake) {
            const bits = pFake.gid === AGENT_GID ? (pst.mode >> 3) & 0o7 : pst.mode & 0o7;
            if ((bits & 0o1) !== 0o1) throw errno("EACCES", `other-owned dir ${cur} denies search`);
          }
          cur = `${cur}/${part}`;
          let cst: fs.Stats | undefined;
          try {
            cst = realLstat(cur);
          } catch {
            break;
          }
          if (cst.isSymbolicLink()) break;
          const cFake = otherOwned.get(cst.ino);
          if (cFake) {
            const bits = cFake.gid === AGENT_GID ? (cst.mode >> 3) & 0o7 : cst.mode & 0o7;
            if ((bits & 0o4) !== 0o4) throw errno("EACCES", `other-owned dir ${cur} denies read`);
          }
        }
      }
      return realFolderBeneath(fd, path, kind, check);
    }),
    spyOn(fs, "chmodSync").mockImplementation(((path: fs.PathLike, mode: fs.Mode) => {
      if (inPlain) {
        const st = realStat(String(path));
        if (otherOwned.has(st.ino)) throw errno("EPERM", `chmod denied on other-owned ${String(path)}`);
      }
      return realChmodSync(path, mode);
    }) as typeof fs.chmodSync),
    spyOn(User.prototype, "as").mockImplementation(function <T>(workFn: () => T, past = false): T {
      if (!past) {
        const prev = inPlain;
        inPlain = true;
        try {
          return workFn();
        } finally {
          inPlain = prev;
        }
      }
      elevations++;
      return withBypass(workFn);
    }),
  );

  const owner = { uid: AGENT_UID, gid: AGENT_GID };
  const roots = [
    { path: "/work", dir: work },
    { path: "/tmp", dir: tmp },
  ];
  const rootIds = roots.map(({ dir: d }) => realStat(d)).map(({ dev, ino }) => `${dev}:${ino}`).join(" ");
  const state = new State(join(stateDir, "state.sqlite"), "d1", 0, rootIds);
  const tree = new Tree(roots, bin, owner);
  const notices = new Notices();
  const files = new Files(state, tree, notices, (p) => hashOf(tree, p), () => []);
  const incoming = new Incoming(files, tree, aside, owner);
  await files.first();
  let nextNo = 0;

  const dirEntry = (path: string, mode = 0o755): { entry: Entry; bytes: Uint8Array } => ({
    entry: { path, kind: "dir", size: 0, mode },
    bytes: new Uint8Array(0),
  });
  const fileEntry = (path: string, content: string, mode = 0o644): { entry: Entry; bytes: Uint8Array } => {
    const bytes = Buffer.from(content);
    return {
      entry: { path, kind: "file", size: bytes.length, mode, mtime: 1_700_000_000_000 },
      bytes,
    };
  };
  const linkEntry = (path: string, target: string): { entry: Entry; bytes: Uint8Array } => {
    const bytes = Buffer.from(target);
    return { entry: { path, kind: "link", size: bytes.length }, bytes };
  };
  const goneEntry = (path: string): { entry: Entry; bytes: Uint8Array } => ({
    entry: { path, kind: "gone", size: 0 },
    bytes: new Uint8Array(0),
  });

  const applyLot = async (items: { entry: Entry; bytes: Uint8Array }[]) => {
    const no = ++nextNo;
    const after = state.meta.us;
    const seen = state.meta.own;
    const lot: Lot = { t: "lot", no, after, seen, piece: 0, last: true, entries: items.map((i) => i.entry) };
    const data = Buffer.concat(items.map((i) => i.bytes));
    expect(await incoming.add(lot, data)).toBe(true);
    return await incoming.apply(lot, (refused) => state.took(no, refused));
  };

  const real = (p: string) => (p.startsWith("/tmp") ? join(tmp, p.slice(4)) : join(work, p.slice(5)));

  const markOther = (pathOnDisk: string, uid = OTHER_UID, gid = OTHER_GID) => {
    otherOwned.set(realLstat(pathOnDisk).ino, { uid, gid });
  };

  const widenAll = (d: string) => {
    let st: fs.Stats;
    try {
      st = realLstat(d);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;
    try {
      realChmodSync(d, 0o700);
    } catch {}
    for (const name of readdirSync(d)) widenAll(join(d, name));
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    incoming.close();
    notices.close();
    await tree.close();
    state.close();
    for (const s of spies.splice(0).reverse()) s.mockRestore();
    widenAll(dir);
    home.done();
  };
  let closed = false;

  cleanups.push(close);
  return {
    dir,
    work,
    tmp,
    outside,
    stateDir,
    bin,
    aside,
    owner,
    roots,
    state,
    tree,
    files,
    incoming,
    dirEntry,
    fileEntry,
    linkEntry,
    goneEntry,
    applyLot,
    real,
    markOther,
    trackRestricted,
    close,
    elevations: () => elevations,
    resetElevations: () => {
      elevations = 0;
    },
  };
}

describe("managed hands with owner: /tmp read-only entries and 000 missing deletes", () => {
  test("removes owned 555 and 000 directories directly under root-owned /tmp (01777) and keeps accepting lots", async () => {
    const h = await boxHarness();
    h.trackRestricted(h.real("/tmp/ro"));
    h.trackRestricted(h.real("/tmp/shut"));
    h.trackRestricted(join(h.bin, "taken"));

    expect(
      await h.applyLot([
        h.dirEntry("/tmp/ro", 0o555),
        h.fileEntry("/tmp/ro/f", "v1"),
        h.dirEntry("/tmp/shut", 0o000),
        h.fileEntry("/tmp/shut/g", "v2"),
      ]),
    ).toEqual([]);
    expect(lstatSync(h.real("/tmp/ro")).mode & 0o777).toBe(0o555);
    expect(lstatSync(h.real("/tmp/shut")).mode & 0o777).toBe(0o000);

    // Removing both directly under root-owned /tmp must succeed (failed with EACCES.rename.entry on main).
    expect(await h.applyLot([h.goneEntry("/tmp/ro"), h.goneEntry("/tmp/shut")])).toEqual([]);
    expect(existsSync(h.real("/tmp/ro"))).toBe(false);
    expect(existsSync(h.real("/tmp/shut"))).toBe(false);

    // Subsequent lots continue normally.
    expect(await h.applyLot([h.fileEntry("/tmp/after", "ok")])).toEqual([]);
    expect(readFileSync(h.real("/tmp/after"), "utf8")).toBe("ok");
  });

  test("replaces owned 555 and 000 directories directly under /tmp with a file or symlink (EXCHANGE and no-EXCHANGE fallback)", async () => {
    for (const noExchange of [false, true]) {
      const h = await boxHarness({ noExchange });
      h.trackRestricted(h.real("/tmp/ro"));
      h.trackRestricted(h.real("/tmp/shut"));
      h.trackRestricted(join(h.bin, "taken"));

      try {
        expect(
          await h.applyLot([
            h.dirEntry("/tmp/ro", 0o555),
            h.fileEntry("/tmp/ro/f", "old"),
            h.dirEntry("/tmp/shut", 0o000),
            h.fileEntry("/tmp/shut/g", "old2"),
          ]),
        ).toEqual([]);

        expect(await h.applyLot([h.fileEntry("/tmp/ro", "now-a-file"), h.linkEntry("/tmp/shut", "target-name")])).toEqual([]);
        expect(readFileSync(h.real("/tmp/ro"), "utf8")).toBe("now-a-file");
        expect(readlinkSync(h.real("/tmp/shut"))).toBe("target-name");
      } finally {
        await h.close();
      }
    }
  });

  test("edits, adds, deletes files inside 555/000 and nested 555 dirs under /tmp and /work while preserving exact mode", async () => {
    const h = await boxHarness();
    for (const root of ["/work", "/tmp"]) {
      h.trackRestricted(h.real(`${root}/a`));
      h.trackRestricted(h.real(`${root}/a/b`));
      h.trackRestricted(h.real(`${root}/z`));
      h.trackRestricted(join(h.bin, "taken"));
      h.trackRestricted(join(h.bin, "taken/b"));

      expect(
        await h.applyLot([
          h.dirEntry(`${root}/a`, 0o555),
          h.dirEntry(`${root}/a/b`, 0o555),
          h.fileEntry(`${root}/a/f`, "v1"),
          h.fileEntry(`${root}/a/b/nested`, "n1"),
          h.dirEntry(`${root}/z`, 0o000),
          h.fileEntry(`${root}/z/f`, "z1"),
        ]),
      ).toEqual([]);

      // Change, add, and delete inside read-only and 000 dirs.
      expect(
        await h.applyLot([
          h.dirEntry(`${root}/a`, 0o555),
          h.dirEntry(`${root}/a/b`, 0o555),
          h.fileEntry(`${root}/a/f`, "v2"),
          h.fileEntry(`${root}/a/added`, "add"),
          h.fileEntry(`${root}/a/b/nested`, "n2"),
          h.dirEntry(`${root}/z`, 0o000),
          h.fileEntry(`${root}/z/f`, "z2"),
          h.fileEntry(`${root}/z/added`, "zadd"),
        ]),
      ).toEqual([]);
      expect(lstatSync(h.real(`${root}/a`)).mode & 0o777).toBe(0o555);
      expect(lstatSync(h.real(`${root}/a/b`)).mode & 0o777).toBe(0o555);
      expect(lstatSync(h.real(`${root}/z`)).mode & 0o777).toBe(0o000);

      expect(await h.applyLot([h.goneEntry(`${root}/a/added`), h.goneEntry(`${root}/z/added`)])).toEqual([]);
      expect(lstatSync(h.real(`${root}/a`)).mode & 0o777).toBe(0o555);
      expect(lstatSync(h.real(`${root}/z`)).mode & 0o777).toBe(0o000);

      expect(await h.applyLot([h.goneEntry(`${root}/a`), h.goneEntry(`${root}/z`)])).toEqual([]);
      expect(existsSync(h.real(`${root}/a`))).toBe(false);
      expect(existsSync(h.real(`${root}/z`))).toBe(false);
    }
  });

  test("preserves concurrent program edits inside a 555 dir under /tmp and puts it back with exact mode", async () => {
    const h = await boxHarness();
    h.trackRestricted(h.real("/tmp/ro"));
    h.trackRestricted(join(h.bin, "taken"));

    expect(await h.applyLot([h.dirEntry("/tmp/ro", 0o555), h.fileEntry("/tmp/ro/f", "v1")])).toEqual([]);

    // Program edits /tmp/ro/f right as clear runs (after the index checked it): known() returns false, #back puts it back.
    const origClear = Tree.prototype.clear;
    const spy = spyOn(Tree.prototype, "clear").mockImplementationOnce(function* (this: Tree, path, known) {
      chmodSync(h.real("/tmp/ro"), 0o755);
      writeFileSync(h.real("/tmp/ro/f"), "program-edit");
      chmodSync(h.real("/tmp/ro"), 0o555);
      return yield* origClear.call(this, path, known);
    });
    try {
      expect(await h.applyLot([h.goneEntry("/tmp/ro")])).toEqual(["/tmp/ro"]);
    } finally {
      spy.mockRestore();
    }
    expect(lstatSync(h.real("/tmp/ro")).mode & 0o777).toBe(0o555);
    expect(readFileSync(h.real("/tmp/ro/f"), "utf8")).toBe("program-edit");
  });

  test("deleting a missing file under an owned 000 folder succeeds and does not stall later lots", async () => {
    const h = await boxHarness();
    for (const root of ["/work", "/tmp"]) {
      h.trackRestricted(h.real(`${root}/d`));
      expect(await h.applyLot([h.dirEntry(`${root}/d`, 0o000), h.fileEntry(`${root}/d/present`, "yes")])).toEqual([]);
      expect(lstatSync(h.real(`${root}/d`)).mode & 0o777).toBe(0o000);

      // Delete a file that the box already lacks under the 000 folder (failed with EACCES.rename.entry on main).
      expect(await h.applyLot([h.goneEntry(`${root}/d/missing`)])).toEqual([]);
      expect(lstatSync(h.real(`${root}/d`)).mode & 0o777).toBe(0o000);

      // Follow-up lot still goes through.
      expect(await h.applyLot([h.fileEntry(`${root}/after`, "ok")])).toEqual([]);
      expect(readFileSync(h.real(`${root}/after`), "utf8")).toBe("ok");
    }
  });

  test("never grants extra rights for another user's entry in /tmp or under a non-writable non-owned folder", async () => {
    const h = await boxHarness();
    // Establish initial lot (after > 0 for subsequent incremental lots).
    expect(await h.applyLot([h.fileEntry("/work/init", "1")])).toEqual([]);

    // Another user's dir (0555, 0700) and file (0600) directly under /tmp.
    mkdirSync(h.real("/tmp/rootro"));
    writeFileSync(h.real("/tmp/rootro/secret"), "stay-ro");
    chmodSync(h.real("/tmp/rootro"), 0o555);
    h.trackRestricted(h.real("/tmp/rootro"));
    h.markOther(h.real("/tmp/rootro"));
    h.markOther(h.real("/tmp/rootro/secret"));

    mkdirSync(h.real("/tmp/rootdir"));
    writeFileSync(h.real("/tmp/rootdir/secret"), "stay-dir");
    chmodSync(h.real("/tmp/rootdir"), 0o700);
    h.markOther(h.real("/tmp/rootdir"));
    h.markOther(h.real("/tmp/rootdir/secret"));

    writeFileSync(h.real("/tmp/rootfile"), "stay-file", { mode: 0o600 });
    h.markOther(h.real("/tmp/rootfile"));

    // Non-writable non-owned folder (/work/rootrx 0755) containing an agent-owned 555 dir, and a gid-matched 0707 folder.
    mkdirSync(h.real("/work/rootrx/mine"), { recursive: true });
    chmodSync(h.real("/work/rootrx/mine"), 0o555);
    chmodSync(h.real("/work/rootrx"), 0o755);
    h.trackRestricted(h.real("/work/rootrx/mine"));
    h.markOther(h.real("/work/rootrx"));

    mkdirSync(h.real("/work/rootgid/mine"), { recursive: true });
    chmodSync(h.real("/work/rootgid/mine"), 0o555);
    chmodSync(h.real("/work/rootgid"), 0o707);
    h.trackRestricted(h.real("/work/rootgid/mine"));
    // Same gid as agent, different uid, group bits are 000 (Linux DAC denies group member even though other is 007).
    h.markOther(h.real("/work/rootgid"), OTHER_UID, AGENT_GID);

    // Non-owned 000 folder: deleting a missing entry inside it must never elevate.
    mkdirSync(h.real("/work/root000"));
    chmodSync(h.real("/work/root000"), 0o000);
    h.trackRestricted(h.real("/work/root000"));
    h.markOther(h.real("/work/root000"));

    h.resetElevations();
    // Never elevate to enter root's 0700 directory under /tmp or to chmod /tmp itself.
    expect(() => h.tree.has("/tmp/rootdir")).toThrow();
    expect(() => h.tree.mode("/tmp", 0o700)).toThrow();
    expect(h.elevations()).toBe(0);

    const refused = await h.applyLot([
      h.goneEntry("/tmp/rootro"),
      h.goneEntry("/tmp/rootdir/secret"),
      h.fileEntry("/tmp/rootdir", "hijack"),
      h.goneEntry("/tmp/rootfile"),
      h.fileEntry("/tmp/rootfile", "hijack-file"),
      h.goneEntry("/work/rootrx/mine"),
      h.goneEntry("/work/rootgid/mine"),
      h.goneEntry("/work/root000/missing"),
      h.fileEntry("/tmp/ok", "allowed"),
    ]);

    expect(h.elevations()).toBe(0);
    expect(refused).toEqual([
      "/tmp/rootro",
      "/tmp/rootdir/secret",
      "/tmp/rootdir",
      "/tmp/rootfile",
      "/tmp/rootfile",
      "/work/rootrx/mine",
      "/work/rootgid/mine",
      "/work/root000/missing",
    ]);
    expect(readFileSync(h.real("/tmp/rootro/secret"), "utf8")).toBe("stay-ro");
    expect(readFileSync(h.real("/tmp/rootdir/secret"), "utf8")).toBe("stay-dir");
    expect(readFileSync(h.real("/tmp/rootfile"), "utf8")).toBe("stay-file");
    expect(existsSync(h.real("/work/rootrx/mine"))).toBe(true);
    expect(existsSync(h.real("/work/rootgid/mine"))).toBe(true);
    expect(readFileSync(h.real("/tmp/ok"), "utf8")).toBe("allowed");
  });

  test("never follows a symlink or grants extra rights for a root-owned symlink in /tmp", async () => {
    const h = await boxHarness();
    // 1. Agent-owned symlinks in /tmp pointing to a root-owned dir and to a folder outside kept roots.
    mkdirSync(h.real("/tmp/rootdir"));
    writeFileSync(h.real("/tmp/rootdir/secret"), "root-secret");
    h.markOther(h.real("/tmp/rootdir"));
    h.markOther(h.real("/tmp/rootdir/secret"));

    writeFileSync(join(h.outside, "secret"), "outside-secret");

    expect(
      await h.applyLot([
        h.linkEntry("/tmp/userlink", h.real("/tmp/rootdir")),
        h.linkEntry("/tmp/outlink", h.outside),
      ]),
    ).toEqual([]);

    // 2. Root-owned symlink in /tmp pointing to an agent-owned 555 dir: must be refused without elevation; target untouched.
    mkdirSync(h.real("/tmp/mine"));
    writeFileSync(h.real("/tmp/mine/keep"), "mine");
    chmodSync(h.real("/tmp/mine"), 0o555);
    h.trackRestricted(h.real("/tmp/mine"));
    symlinkSync(h.real("/tmp/mine"), h.real("/tmp/rootlink"));
    h.markOther(h.real("/tmp/rootlink"));

    h.resetElevations();
    const refused = await h.applyLot([
      h.goneEntry("/tmp/rootlink"),
      h.fileEntry("/tmp/rootlink", "overwrite"),
      h.goneEntry("/tmp/userlink/secret"),
      h.goneEntry("/tmp/outlink/secret"),
      h.fileEntry("/tmp/userlink", "replaced-link-itself"),
      h.goneEntry("/tmp/outlink"),
    ]);

    expect(h.elevations()).toBe(0);
    expect(refused).toEqual(["/tmp/rootlink", "/tmp/rootlink"]);
    expect(lstatSync(h.real("/tmp/rootlink")).isSymbolicLink()).toBe(true);
    expect(readFileSync(h.real("/tmp/mine/keep"), "utf8")).toBe("mine");
    expect(readFileSync(h.real("/tmp/rootdir/secret"), "utf8")).toBe("root-secret");
    expect(readFileSync(join(h.outside, "secret"), "utf8")).toBe("outside-secret");
    expect(readFileSync(h.real("/tmp/userlink"), "utf8")).toBe("replaced-link-itself");
    expect(existsSync(h.real("/tmp/outlink"))).toBe(false);
  });

  test("recovers cleanly via settle() after a crash mid-clear or mid-replace of a 555 dir in /tmp", async () => {
    const h = await boxHarness();
    h.trackRestricted(h.real("/tmp/ro"));
    h.trackRestricted(join(h.bin, "taken"));

    // Crash after moving /tmp/ro (555) to bin/taken during no-EXCHANGE replace (stage + taken present).
    mkdirSync(join(h.bin, "taken"));
    writeFileSync(join(h.bin, "taken/keep"), "still-here");
    chmodSync(join(h.bin, "taken"), 0o555);
    writeFileSync(join(h.bin, "stage"), "new-file");
    writeFileSync(join(h.bin, "note"), JSON.stringify({ path: "/tmp/ro" }), { mode: 0o600 });

    const recovered = new Tree(h.roots, h.bin, h.owner);
    try {
      for (const _ of recovered.settle(h.incoming.known, true)) {
        // drive generator
      }
    } finally {
      await recovered.close();
    }
    expect(lstatSync(h.real("/tmp/ro")).mode & 0o777).toBe(0o555);
    expect(readFileSync(h.real("/tmp/ro/keep"), "utf8")).toBe("still-here");
    expect(existsSync(join(h.bin, "stage"))).toBe(false);
    expect(existsSync(join(h.bin, "taken"))).toBe(false);
  });
});
