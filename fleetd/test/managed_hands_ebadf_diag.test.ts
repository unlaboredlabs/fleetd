import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { closeSync, constants as fsConstants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import {
  ebadfInfo,
  errorTag,
  folderBeneath,
  IN,
  inotify,
  isBadFd,
  longFd,
  NOREPLACE,
  O_CLOEXEC,
  raw,
  rename,
  shortFd,
  tagError,
  traced,
  watch,
} from "../src/managed/hands/libc.ts";
import { errorDetail, type Options, Place } from "../src/managed/hands/place.ts";
import { keeperward } from "../src/shared/managed/operation.ts";
import { encode, ID, PROTOCOL, Reader } from "../src/shared/managed/wire.ts";
import { link } from "./fake-managed.ts";
import { tempHome, waitFor } from "./helpers.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function fdsMatching(pred: (target: string) => boolean): number[] {
  const found: number[] = [];
  for (const name of readdirSync("/proc/self/fd")) {
    try {
      if (pred(readlinkSync(`/proc/self/fd/${name}`))) found.push(Number(name));
    } catch {}
  }
  return found;
}

function closedFd(path: string): number {
  const fd = openSync(path, "r");
  closeSync(fd);
  return fd;
}

async function connect(place: Place, holder: number, us = 0) {
  const [mine, its] = link();
  const refusals: { t: "refused"; why: string; detail?: string }[] = [];
  const took: number[] = [];
  let ready = false;
  let closed = false;
  const reader = new Reader(keeperward);
  mine.listen({
    closed: () => {
      closed = true;
    },
    bytes(chunk) {
      for (const { message: m } of reader.push(chunk)) {
        if (m.t === "ready") ready = true;
        if (m.t === "refused") refusals.push(m);
        if (m.t === "got" && m.last) took.push(m.no);
      }
    },
  });
  place.join(its);
  mine.send(encode({ t: "hello", protocol: PROTOCOL, holder, disk: "d1", us, own: 0 }));
  await waitFor(() => ready, 5_000, "ready");
  return { mine, refusals, took, isClosed: () => closed };
}

describe.skipIf(process.platform !== "linux")("EBADF diagnostics and recovery", () => {
  test("case A (wrong errno): read-only openat2 and inotify_add_watch log open+same and retry once", () => {
    const home = tempHome();
    cleanup.push(home.done);
    const work = join(realpathSync(home.dir), "secret-work");
    mkdirSync(work);

    const rootFd = openSync(work, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | O_CLOEXEC);
    cleanup.push(() => closeSync(rootFd));
    const rootId = longFd(rootFd);

    const inotifyFd = inotify();
    cleanup.push(() => closeSync(inotifyFd));
    const inotifyId = longFd(inotifyFd);

    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => errSpy.mockRestore());

    // 1. openat2: first errno read returns wrong EBADF, retry reads real ENOENT -> returns undefined.
    const realErrno = raw.errno;
    let openCalls = 0;
    const openSpy = spyOn(raw, "errno").mockImplementation(() => (++openCalls === 1 ? osConstants.errno.EBADF : realErrno()));
    try {
      expect(folderBeneath(rootFd, "missing-secret-dir", "dir", rootId)).toBeUndefined();
      expect(openCalls).toBe(2);
    } finally {
      openSpy.mockRestore();
    }

    // 2. inotify_add_watch: first errno read returns wrong EBADF, retry reads real ENOENT -> returns undefined.
    let watchCalls = 0;
    const watchSpy = spyOn(raw, "errno").mockImplementation(() => (++watchCalls === 1 ? osConstants.errno.EBADF : realErrno()));
    try {
      expect(watch(inotifyFd, join(work, "missing-secret-watch"), IN.CREATE, inotifyId)).toBeUndefined();
      expect(watchCalls).toBe(2);
    } finally {
      watchSpy.mockRestore();
    }

    // 3. Repeated wrong EBADF stops after one retry and throws (never loops or marks bad-fd).
    let repeatCalls = 0;
    const repeatSpy = spyOn(raw, "errno").mockImplementation(() => {
      repeatCalls++;
      return osConstants.errno.EBADF;
    });
    let caught: unknown;
    try {
      folderBeneath(rootFd, "missing-secret-dir", "dir", rootId);
    } catch (e) {
      caught = e;
    } finally {
      repeatSpy.mockRestore();
    }
    expect(repeatCalls).toBe(2);
    expect((caught as NodeJS.ErrnoException).code).toBe("EBADF");
    expect(ebadfInfo(caught)?.verdict).toBe("wrong-errno");
    expect(isBadFd(caught)).toBe(false);
    expect(errorDetail(caught)).toBe("EBADF.openat2.dir.same");

    const logged = errSpy.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("EBADF: call=openat2 lifetime=long-lived number still open: yes, same file: yes, kind=dir");
    expect(logged).toContain("EBADF: call=inotify_add_watch lifetime=long-lived number still open: yes, same file: yes, kind=dir");
    for (const forbidden of ["secret-work", "missing-secret-dir", "missing-secret-watch"]) {
      expect(logged).not.toContain(forbidden);
    }
  });

  test("case A (wrong errno): mutating renameat2 does not retry, refuses the lot, and keeps Place open", async () => {
    const home = tempHome();
    cleanup.push(home.done);
    const base = realpathSync(home.dir);
    const work = join(base, "secret-work");
    const cgroup = join(base, "cgroup");
    mkdirSync(work);
    mkdirSync(cgroup);

    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => errSpy.mockRestore());

    // Direct renameat2 with a long-lived check: fails once without retrying, logs open=yes + same=yes.
    const from = join(work, "secret-from.txt");
    const to = join(work, "secret-to.txt");
    writeFileSync(from, "a");
    writeFileSync(to, "b");
    const workFd = openSync(work, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | O_CLOEXEC);
    cleanup.push(() => closeSync(workFd));
    const workId = longFd(workFd);
    let directCalls = 0;
    const directSpy = spyOn(raw, "errno").mockImplementation(() => {
      directCalls++;
      return osConstants.errno.EBADF;
    });
    let directErr: unknown;
    try {
      rename(from, to, NOREPLACE, "entry", workId);
    } catch (e) {
      directErr = e;
    } finally {
      directSpy.mockRestore();
    }
    expect(directCalls).toBe(1);
    expect((directErr as NodeJS.ErrnoException).code).toBe("EBADF");
    expect(ebadfInfo(directErr)?.verdict).toBe("wrong-errno");
    expect(isBadFd(directErr)).toBe(false);
    expect(errorDetail(directErr)).toBe("EBADF.renameat2_noreplace.entry.same");

    // End-to-end in Place.#lot: replacing an existing file hits renameat2_noreplace EEXIST -> inject wrong EBADF once.
    const place = await Place.open({
      disk: "d1",
      state: join(base, "state"),
      files: [{ path: work, dir: work }],
      cgroup,
      output: { path: join(base, "output"), dir: join(base, "output") },
    });
    cleanup.push(() => place.close());

    const link1 = await connect(place, 1, 0);
    const target = join(work, "secret-replaced.txt");
    const v1 = new TextEncoder().encode("version-one");
    link1.mine.send(
      encode(
        { t: "lot", no: 1, after: 0, seen: 0, piece: 0, last: true, entries: [{ path: target, kind: "file", mode: 0o644, mtime: 1_000, size: v1.length }] },
        v1,
      ),
    );
    await waitFor(() => link1.took.includes(1), 5_000, "lot 1 applied");

    const realErrno = raw.errno;
    let injected = false;
    const lotSpy = spyOn(raw, "errno").mockImplementation(() => {
      if (!injected) {
        injected = true;
        return osConstants.errno.EBADF;
      }
      return realErrno();
    });
    const v2 = new TextEncoder().encode("version-two-secret-body");
    try {
      link1.mine.send(
        encode(
          { t: "lot", no: 2, after: 1, seen: 0, piece: 0, last: true, entries: [{ path: target, kind: "file", mode: 0o644, mtime: 2_000, size: v2.length }] },
          v2,
        ),
      );
      await waitFor(() => link1.isClosed(), 5_000, "link 1 closed after wrong-errno renameat2");
    } finally {
      lotSpy.mockRestore();
    }

    expect(injected).toBe(true);
    expect(link1.refusals).toEqual([{ t: "refused", why: "files", detail: "EBADF.renameat2_noreplace.entry.open" }]);
    // Place stays open for case A: a reconnect on the SAME Place retries lot 2 and succeeds.
    expect(place.closed).toBe(false);
    const link2 = await connect(place, 2, 1);
    link2.mine.send(
      encode(
        { t: "lot", no: 2, after: 1, seen: 0, piece: 0, last: true, entries: [{ path: target, kind: "file", mode: 0o644, mtime: 2_000, size: v2.length }] },
        v2,
      ),
    );
    await waitFor(() => link2.took.includes(2), 5_000, "lot 2 applied on same Place");
    expect(readFileSync(target, "utf8")).toBe("version-two-secret-body");

    const logged = errSpy.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("EBADF: call=renameat2_noreplace lifetime=long-lived number still open: yes, same file: yes, kind=entry");
    expect(logged).toContain("EBADF: call=renameat2_noreplace lifetime=short-lived number still open: yes, same file: unknown, kind=entry");
    for (const forbidden of ["secret-work", "secret-from", "secret-to", "secret-replaced", "version-two-secret-body"]) {
      expect(logged).not.toContain(forbidden);
    }
  });

  test("case B (closed fd): logs open=no + same=no, refuses lot, closes Place, and reopening recovers", async () => {
    const home = tempHome();
    cleanup.push(home.done);
    const base = realpathSync(home.dir);
    const work = join(base, "secret-workspace");
    const cgroup = join(base, "cgroup");
    mkdirSync(work);
    mkdirSync(cgroup);

    const options: Options = {
      disk: "d1",
      state: join(base, "state"),
      files: [{ path: work, dir: work }],
      cgroup,
      output: { path: join(base, "output"), dir: join(base, "output") },
    };

    const beforeFds = new Set(fdsMatching((t) => t === work));
    const place = await Place.open(options);
    cleanup.push(() => place.close());
    const rootFds = fdsMatching((t) => t === work).filter((fd) => !beforeFds.has(fd));
    expect(rootFds.length).toBeGreaterThanOrEqual(1);

    const conn = await connect(place, 1, 0);
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => errSpy.mockRestore());

    for (const fd of rootFds) closeSync(fd);
    const secretPayload = new TextEncoder().encode("TOP_SECRET_FILE_CONTENTS_XYZ");
    const secretDir = join(work, "secret-sub-folder");
    const secretPath = join(secretDir, "secret-leaf-name.txt");
    const lotFrame = encode(
      {
        t: "lot",
        no: 1,
        after: 0,
        seen: 0,
        piece: 0,
        last: true,
        entries: [
          { path: secretDir, kind: "dir", mode: 0o755, size: 0 },
          { path: secretPath, kind: "file", mode: 0o644, mtime: 1_000, size: secretPayload.length },
        ],
      },
      secretPayload,
    );
    conn.mine.send(lotFrame);
    await waitFor(() => conn.isClosed(), 5_000, "link closed on closed-fd EBADF");

    expect(conn.refusals).toEqual([{ t: "refused", why: "files", detail: "EBADF.openat2.root.closed" }]);
    expect(ID.test(conn.refusals[0]!.detail!)).toBe(true);
    expect(place.closed).toBe(true);
    await place.close();

    // A closed Place refuses any further link immediately without listening to it.
    let lateClosed = false;
    let lateListened = false;
    place.join({ send: () => {}, close: () => void (lateClosed = true), listen: () => void (lateListened = true) });
    expect(lateClosed).toBe(true);
    expect(lateListened).toBe(false);

    // Reopening a fresh Place applies the exact same lot cleanly.
    const fresh = await Place.open(options);
    cleanup.push(() => fresh.close());
    const conn2 = await connect(fresh, 2, 0);
    conn2.mine.send(lotFrame);
    await waitFor(() => conn2.took.includes(1), 5_000, "lot applied on reopened Place");
    expect(readFileSync(secretPath, "utf8")).toBe("TOP_SECRET_FILE_CONTENTS_XYZ");

    const logged = errSpy.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("EBADF: call=openat2 lifetime=long-lived number still open: no, same file: no, kind=root");
    for (const forbidden of ["secret-workspace", "secret-sub-folder", "secret-leaf-name", "TOP_SECRET_FILE_CONTENTS_XYZ"]) {
      expect(logged).not.toContain(forbidden);
      expect(conn.refusals[0]!.detail).not.toContain(forbidden);
    }
  });

  test("case B (reused fd pointing to another file): logs open=yes + same=no, closes Place without closing the reused fd", async () => {
    const home = tempHome();
    cleanup.push(home.done);
    const base = realpathSync(home.dir);
    const work = join(base, "secret-reused-work");
    const cgroup = join(base, "cgroup");
    mkdirSync(work);
    mkdirSync(cgroup);

    const options: Options = {
      disk: "d1",
      state: join(base, "state"),
      files: [{ path: work, dir: work }],
      cgroup,
      output: { path: join(base, "output"), dir: join(base, "output") },
    };

    const beforeInotify = new Set(fdsMatching((t) => t === "anon_inode:inotify"));
    const place = await Place.open(options);
    cleanup.push(() => place.close());
    const addedInotify = fdsMatching((t) => t === "anon_inode:inotify").filter((fd) => !beforeInotify.has(fd));
    expect(addedInotify.length).toBe(1);
    const inotifyFd = addedInotify[0]!;

    const conn = await connect(place, 1, 0);
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => errSpy.mockRestore());

    // Simulate another owner reusing the exact same fd number for a write-only /dev/null handle:
    // Notices.read() calling readSync() on an O_WRONLY fd gets genuine kernel EBADF on an OPEN, different file.
    closeSync(inotifyFd);
    const reusedFd = openSync("/dev/null", "w");
    cleanup.push(() => closeSync(reusedFd));
    expect(reusedFd).toBe(inotifyFd);

    const secretPayload = new TextEncoder().encode("SECRET_REUSED_FD_BODY");
    const secretPath = join(work, "secret-reused-file.txt");
    const lotFrame = encode(
      {
        t: "lot",
        no: 1,
        after: 0,
        seen: 0,
        piece: 0,
        last: true,
        entries: [{ path: secretPath, kind: "file", mode: 0o644, mtime: 1_000, size: secretPayload.length }],
      },
      secretPayload,
    );
    conn.mine.send(lotFrame);
    await waitFor(() => conn.isClosed(), 5_000, "link closed on reused-fd EBADF");

    expect(conn.refusals).toEqual([{ t: "refused", why: "files", detail: "EBADF.read.inotify.reused" }]);
    expect(ID.test(conn.refusals[0]!.detail!)).toBe(true);
    expect(place.closed).toBe(true);
    await place.close();

    // Closing the damaged Place must NEVER close the reused descriptor that now belongs to another file/owner.
    expect(fstatSync(reusedFd).isCharacterDevice()).toBe(true);

    // Reopening a fresh Place applies the lot cleanly.
    const fresh = await Place.open(options);
    cleanup.push(() => fresh.close());
    const conn2 = await connect(fresh, 2, 0);
    conn2.mine.send(lotFrame);
    await waitFor(() => conn2.took.includes(1), 5_000, "lot applied after reused-fd reopen");
    expect(readFileSync(secretPath, "utf8")).toBe("SECRET_REUSED_FD_BODY");

    const logged = errSpy.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("EBADF: call=read lifetime=long-lived number still open: yes, same file: no, kind=inotify");
    for (const forbidden of ["secret-reused-work", "secret-reused-file", "SECRET_REUSED_FD_BODY"]) {
      expect(logged).not.toContain(forbidden);
      expect(conn.refusals[0]!.detail).not.toContain(forbidden);
    }
  });

  test("short-lived fd inspection and errorDetail sanitization", () => {
    const home = tempHome();
    cleanup.push(home.done);
    const dir = realpathSync(home.dir);
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => errSpy.mockRestore());

    const stale = closedFd(dir);
    let caught: unknown;
    try {
      traced("fstat", "file", () => fstatSync(stale), shortFd(stale));
    } catch (e) {
      caught = e;
    }
    expect((caught as NodeJS.ErrnoException).code).toBe("EBADF");
    expect(errorTag(caught)).toEqual({ call: "fstat", kind: "file" });
    expect(isBadFd(caught)).toBe(true);
    expect(errorDetail(caught)).toBe("EBADF.fstat.file.closed");
    expect(errSpy.mock.calls.flat().map(String).join("\n")).toContain(
      "EBADF: call=fstat lifetime=short-lived number still open: no, same file: no, kind=file",
    );

    const untagged = Object.assign(new Error("EBADF: /private/secret/file.txt"), { code: "EBADF", syscall: "fstat" });
    expect(errorDetail(untagged)).toBe("EBADF.fstat.unknown");
    expect(ID.test(errorDetail(untagged))).toBe(true);

    const unsafeSyscall = Object.assign(new Error("EBADF: /private/secret/file.txt"), { code: "EBADF", syscall: "/private/secret" });
    expect(errorDetail(unsafeSyscall)).toBe("EBADF");
    expect(ID.test(errorDetail(unsafeSyscall))).toBe(true);

    const overLimit = tagError(Object.assign(new Error("too long"), { code: `SQLITE_${"A".repeat(48)}` }), "a".repeat(24), "b".repeat(24) as never);
    expect(errorDetail(overLimit)).toBe(`SQLITE_${"A".repeat(48)}`);
    expect(ID.test(errorDetail(overLimit))).toBe(true);

    const plain = new Error("secret path /home/devbox/repo/file.ts");
    expect(errorDetail(plain, "apply-failed")).toBe("apply-failed");
    expect(errorDetail(plain)).toBe("Error");
  });
});
