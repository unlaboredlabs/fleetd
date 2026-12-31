// The few calls of the system that Bun has no name for: a pipe of our own, the notices of changed files, and as whom this
// process is seen when it asks for a file.
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { closeSync, fstatSync, openSync, readlinkSync, unlinkSync } from "node:fs";
import { constants } from "node:os";

const { i32, i64, u32, u64, ptr: pointer } = FFIType;
const open = () =>
  dlopen("libc.so.6", {
    pipe2: { args: [pointer, i32], returns: i32 },
    fcntl: { args: [i32, i32], returns: i32 },
    inotify_init1: { args: [i32], returns: i32 },
    inotify_add_watch: { args: [i32, pointer, u32], returns: i32 },
    setfsuid: { args: [i32], returns: i32 },
    setfsgid: { args: [i32], returns: i32 },
    setgroups: { args: [u64, pointer], returns: i32 },
    capget: { args: [pointer, pointer], returns: i32 },
    capset: { args: [pointer, pointer], returns: i32 },
    renameat2: { args: [i32, pointer, i32, pointer, u32], returns: i32 },
    mknodat: { args: [i32, pointer, u32, u64], returns: i32 },
    statx: { args: [i32, pointer, i32, u32, pointer], returns: i32 },
    __errno_location: { args: [], returns: pointer },
    // glibc has no name for openat2 yet.
    syscall: { args: [i64, i64, pointer, pointer, u64], returns: i64 },
  }).symbols;
let symbols: ReturnType<typeof open> | undefined;
/** Loaded at the first use, so that a program that only imports this starts anywhere. */
const libc = () => (symbols ??= open());

/** Exposed for tests that inject a wrong thread-local errno after a failing syscall. */
export const raw = {
  /** Read thread-local errno directly after a failing libc call, before any allocation or string work. */
  errno: (): number => read.i32(libc().__errno_location()!, 0),
};
/** Why the last call failed, as Node says it. */
function failed(num: number, what: string): NodeJS.ErrnoException {
  const code = Object.entries(constants.errno).find(([, n]) => n === num)?.[0] ?? `E${num}`;
  return Object.assign(new Error(`${code}: ${what}`), { code });
}

const F_GETFD = 1;

/** Safe, path-free diagnostic tag naming the failing call and the kind of path it operated on. */
export type CallKind = "root" | "dir" | "file" | "link" | "entry" | "aside" | "bin" | "note" | "inotify" | "output" | "state";
export type CallTag = { call: string; kind: CallKind };
export type FdLifetime = "long" | "short";
export type FdCheck = {
  readonly fd: number;
  readonly lifetime: FdLifetime;
  readonly dev?: bigint;
  readonly ino?: bigint;
  /** On Linux, `anon_inode:*` descriptors (inotify, eventpoll, eventfd) share one synthetic `(dev, ino)` across instances. */
  readonly anon?: string;
};
export type EbadfVerdict = "wrong-errno" | "bad-fd" | "unknown";
export type EbadfInfo = {
  readonly fd: number;
  readonly call: string;
  readonly kind: CallKind;
  readonly lifetime: FdLifetime;
  readonly open: boolean;
  readonly sameFile: boolean | "unknown";
  readonly verdict: EbadfVerdict;
};
const CALL_TAG = Symbol("fleetd.callTag");
const EBADF_INFO = Symbol("fleetd.ebadfInfo");

const anonTarget = (fd: number): string | undefined => {
  try {
    const target = readlinkSync(self(fd));
    return target.startsWith("anon_inode:") ? target : undefined;
  } catch {
    return undefined;
  }
};

/** Records a long-lived descriptor's identity so EBADF checks and close can tell reuse from the same file. */
export function longFd(fd: number): FdCheck {
  const anon = anonTarget(fd);
  if (anon) return { fd, lifetime: "long", anon };
  const { dev, ino } = fstatSync(fd, { bigint: true });
  return { fd, lifetime: "long", dev, ino };
}
export const shortFd = (fd: number): FdCheck => ({ fd, lifetime: "short" });

/** Closes a long-lived descriptor only if it still refers to the same file and wasn't flagged as bad, never closing another owner's reused number. */
export function closeLongFd(check: FdCheck | undefined, skip?: ReadonlySet<number>): void {
  if (!check || skip?.has(check.fd)) return;
  try {
    if (check.anon !== undefined) {
      if (anonTarget(check.fd) !== check.anon) return;
    } else if (check.dev !== undefined && check.ino !== undefined) {
      const { dev, ino } = fstatSync(check.fd, { bigint: true });
      if (dev !== check.dev || ino !== check.ino) return;
    }
    closeSync(check.fd);
  } catch {}
}

/** Closes a short-lived descriptor after a `try` block without closing a flagged bad fd or masking an earlier error. */
export function closeAfter(fd: number, kind: CallKind, error: unknown): void {
  if (error !== undefined) {
    if (ebadfInfo(error)?.fd === fd && isBadFd(error)) return;
    closeQuietly(fd);
    return;
  }
  traced("close", kind, () => closeSync(fd), shortFd(fd));
}

/** Attaches a call/kind tag to an error if it does not already carry one (innermost wins). */
export function tagError<E>(error: E, call: string, kind: CallKind): E {
  if (error && typeof error === "object" && !(CALL_TAG in error)) {
    Object.defineProperty(error, CALL_TAG, { value: { call, kind } satisfies CallTag });
  }
  return error;
}

export function errorTag(error: unknown): CallTag | undefined {
  return error && typeof error === "object" ? (error as { [CALL_TAG]?: CallTag })[CALL_TAG] : undefined;
}

export function attachEbadf<E>(error: E, info: EbadfInfo): E {
  if (error && typeof error === "object" && !(EBADF_INFO in error)) {
    Object.defineProperty(error, EBADF_INFO, { value: info });
  }
  return error;
}

export function ebadfInfo(error: unknown): EbadfInfo | undefined {
  return error && typeof error === "object" ? (error as { [EBADF_INFO]?: EbadfInfo })[EBADF_INFO] : undefined;
}

export const isBadFd = (error: unknown): boolean => ebadfInfo(error)?.verdict === "bad-fd";

/** Checks whether `check.fd` is still open and still the same file after an EBADF, and logs the result without paths. */
export function inspectEbadf(call: string, kind: CallKind, check: FdCheck): EbadfInfo {
  let open = false;
  let sameFile: boolean | "unknown" = false;
  try {
    const st = fstatSync(check.fd, { bigint: true });
    open = true;
    if (check.anon !== undefined) {
      // Linux shares one synthetic (dev, ino) across anon_inode instances, so matching the target only rules out other types.
      sameFile = anonTarget(check.fd) === check.anon ? "unknown" : false;
    } else {
      sameFile = check.dev !== undefined && check.ino !== undefined ? st.dev === check.dev && st.ino === check.ino : "unknown";
    }
  } catch {
    open = libc().fcntl(check.fd, F_GETFD) >= 0;
    sameFile = open ? "unknown" : false;
  }
  const verdict: EbadfVerdict = !open || sameFile === false ? "bad-fd" : sameFile === true ? "wrong-errno" : "unknown";
  const yn = (v: boolean | "unknown") => (v === true ? "yes" : v === false ? "no" : "unknown");
  console.error(
    `EBADF: call=${call} lifetime=${check.lifetime}-lived number still open: ${yn(open)}, same file: ${yn(sameFile)}, kind=${kind}`,
  );
  return { fd: check.fd, call, kind, lifetime: check.lifetime, open, sameFile, verdict };
}

export function traced<T>(call: string, kind: CallKind, work: () => T, check?: FdCheck): T {
  try {
    return work();
  } catch (e) {
    tagError(e, call, kind);
    if ((e as NodeJS.ErrnoException | undefined)?.code === "EBADF" && check && !ebadfInfo(e)) {
      attachEbadf(e, inspectEbadf(call, kind, check));
    }
    throw e;
  }
}

export const denied = (e: unknown): boolean => ["EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "");
const text = (path: string): Buffer => Buffer.from(`${path}\0`);

export const O_CLOEXEC = 0o2000000;
export const O_NONBLOCK = 0o4000;
const O_WRONLY = 1;
const O_NOCTTY = 0o400;
export const O_PATH = 0o10000000;
const O_DIRECTORY = 0o200000;
const OPENAT2 = 437;
const RESOLVE_NO_MAGICLINKS = 0x02;
const RESOLVE_NO_SYMLINKS = 0x04;
const RESOLVE_BENEATH = 0x08;
const AT_FDCWD = -100;
export const NOREPLACE = 1;
export const EXCHANGE = 2;

/** Errnos from openat2 that genuinely mean no folder is at `path` below `fd` (never ESTALE/EIO/ENOTCONN). */
const ABSENT = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EXDEV", "ENAMETOOLONG"]);
/** Errnos from inotify_add_watch that mean watches are full or the folder is already gone. */
const UNWATCHED = new Set(["ENOSPC", "ENOMEM", "ENOENT", "ENOTDIR"]);

/** Holds the folder `path` below the folder `fd`, "." for itself. Undefined when it isn't there, isn't a folder or a link
 * is on the way: whoever works in these folders can put one there at any moment, also between a check and its use. Throws
 * on permission or filesystem errors (such as EACCES, ESTALE, EIO). */
export function folderBeneath(fd: number, path: string | Buffer, kind: CallKind = "dir", check?: FdCheck): number | undefined {
  const rawPath = Buffer.concat([Buffer.from(path), Buffer.alloc(1)]);
  const how = new BigUint64Array([BigInt(O_PATH | O_DIRECTORY | O_CLOEXEC), 0n, BigInt(RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH)]);
  const ask = () => Number(libc().syscall(OPENAT2, fd, ptr(rawPath), ptr(how), how.byteLength));
  const got = ask();
  if (got >= 0) return got;
  let err = raw.errno();
  let info: EbadfInfo | undefined;
  if (err === constants.errno.EBADF) {
    info = inspectEbadf("openat2", kind, check ?? shortFd(fd));
    if (info.verdict === "wrong-errno") {
      const again = ask();
      if (again >= 0) return again;
      err = raw.errno();
      info = err === constants.errno.EBADF ? inspectEbadf("openat2", kind, check ?? shortFd(fd)) : undefined;
    }
  }
  const why = failed(err, rawPath.subarray(0, -1).toString());
  if (ABSENT.has(why.code ?? "")) return undefined;
  tagError(why, "openat2", kind);
  if (info) attachEbadf(why, info);
  throw why;
}

/** Moves what is at `from` to `to`, only if nothing is there (NOREPLACE), or each to the other's place (EXCHANGE). */
export function rename(from: string, to: string, how: typeof NOREPLACE | typeof EXCHANGE, kind: CallKind = "entry", check?: FdCheck): void {
  if (libc().renameat2(AT_FDCWD, text(from), AT_FDCWD, text(to), how) !== 0) {
    const err = raw.errno();
    const call = how === EXCHANGE ? "renameat2_exchange" : "renameat2_noreplace";
    const why = tagError(failed(err, `${from} to ${to}`), call, kind);
    if (err === constants.errno.EBADF) {
      if (check) attachEbadf(why, inspectEbadf(call, kind, check));
      else console.error(`EBADF: call=${call} lifetime=short-lived number still open: unknown, same file: unknown, kind=${kind}`);
    }
    throw why;
  }
}

const HEAD = new Uint32Array([0x20080522, 0]);
const AT_EMPTY_PATH = 0x1000;
const AT_STATX_DONT_SYNC = 0x4000;
const STATX_NLINK = 0x4;
const EMPTY_PATH = Buffer.from("\0");
/** `struct statx` is 256 bytes with `stx_mask` at u32[0] and `stx_nlink` at u32[4]. */
const PROBE_STATX = new Uint32Array(64);
const S_IFCHR = 0o020000;
const CAP_MKNOD = 1 << 27;
/** Non-zero char device number: 0:0 is WHITEOUT_DEV, which bypasses CAP_MKNOD. */
const PROBE_DEV = 259n;
/** Exceeds FUSE_NAME_MAX (1024) and NAME_MAX (255), so living dirs fail with ENAMETOOLONG in-kernel without a lookup. */
const PROBE_ENTRY = "a".repeat(1100);
const PROBE_NAME = Buffer.from(`${PROBE_ENTRY}\0`);
const PROBE_CAPS = new Uint32Array(6);

/** Checks whether a held directory descriptor is S_DEAD without creating anything or hitting the filesystem:
 * an unlinked directory has cached stx_nlink === 0 (checked with AT_STATX_DONT_SYNC so FUSE_GETATTR is not sent);
 * otherwise mknodat checks IS_DEADDIR (ENOENT) before rejecting the overlong name (ENAMETOOLONG) or missing CAP_MKNOD (EPERM). */
export function probeDeadDir(fd: number, check?: FdCheck): "dead" | "denied" | "alive" {
  PROBE_STATX[0] = 0;
  if (
    libc().statx(fd, ptr(EMPTY_PATH), AT_EMPTY_PATH | AT_STATX_DONT_SYNC, STATX_NLINK, ptr(PROBE_STATX)) === 0 &&
    (PROBE_STATX[0]! & STATX_NLINK) !== 0 &&
    PROBE_STATX[4] === 0
  ) {
    return "dead";
  }
  if (libc().capget(ptr(HEAD), ptr(PROBE_CAPS)) !== 0) throw new Error("this process's rights can't be read");
  let saved: Uint32Array | undefined;
  if (PROBE_CAPS[0]! & CAP_MKNOD) {
    saved = PROBE_CAPS.slice();
    const without = saved.slice();
    without[0]! &= ~CAP_MKNOD;
    setCapabilities(without);
  }
  try {
    const r = libc().mknodat(fd, ptr(PROBE_NAME), S_IFCHR | 0o600, PROBE_DEV);
    if (r === 0) {
      try {
        unlinkSync(`${self(fd)}/${PROBE_ENTRY}`);
      } catch {}
      return "alive";
    }
    const err = raw.errno();
    if (err === constants.errno.ENOENT) return "dead";
    if (err === constants.errno.EACCES) return "denied";
    if (err === constants.errno.EBADF) {
      const why = tagError(failed(err, "dead-dir-probe"), "mknodat", "dir");
      attachEbadf(why, inspectEbadf("mknodat", "dir", check ?? shortFd(fd)));
      throw why;
    }
    return "alive";
  } finally {
    if (saved) setCapabilities(saved);
  }
}

/** Whose this thread's calls on files are, the one before returned; -1 changes nothing. One that isn't root's any more
 * loses root's rights over files with it, and gets them back as it is root's again. */
export const setFsUser = (uid: number): number => libc().setfsuid(uid);
export const setFsGroup = (gid: number): number => libc().setfsgid(gid);
/** Leaves this process in no group but its own. */
export function setGroups(): void {
  if (libc().setgroups(0, null) !== 0) throw new Error("the groups can't be changed");
}
const SETGROUPS = process.arch === "x64" ? 116 : process.arch === "arm64" ? 159 : -1;
/** Leaves this thread in no supplementary group, directly through the kernel so glibc never signals other threads. */
export function clearGroups(): void {
  if (SETGROUPS < 0 || Number(libc().syscall(SETGROUPS, 0, null, null, 0)) !== 0) throw new Error("the groups can't be changed");
}

/** This thread's rights: those it uses, may use and hands on, 32 of them to a number, and then the same of the rest. */
export function capabilities(): Uint32Array {
  const have = new Uint32Array(6);
  if (libc().capget(ptr(HEAD), ptr(have)) !== 0) throw new Error("this process's rights can't be read");
  return have;
}
export function setCapabilities(to: Uint32Array): void {
  if (libc().capset(ptr(HEAD), ptr(to)) !== 0) throw new Error("this process's rights can't be changed");
}

/** Both ends of a new pipe. A real one, not the socket Bun gives a command: `/dev/stdout` opens on it. */
export function pipe(): { read: number; write: number } {
  const fds = new Int32Array(2);
  if (libc().pipe2(ptr(fds), O_CLOEXEC) !== 0) throw new Error("no pipe to be had");
  return { read: fds[0]!, write: fds[1]! };
}

/** What a descriptor of ours has open, as a path. */
export const self = (fd: number): string => `/proc/self/fd/${fd}`;

/** The write end of what `fd` writes to, opened anew and never waiting, whatever the one who has `fd` does with his. */
export const another = (fd: number | string): number => openSync(typeof fd === "number" ? self(fd) : fd, O_WRONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY);

export function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {}
}

export const IN = {
  MODIFY: 0x2,
  ATTRIB: 0x4,
  CLOSE_WRITE: 0x8,
  CLOSE_NOWRITE: 0x10,
  OPEN: 0x20,
  MOVED_FROM: 0x40,
  MOVED_TO: 0x80,
  CREATE: 0x100,
  DELETE: 0x200,
  Q_OVERFLOW: 0x4000,
  IGNORED: 0x8000,
  ONLYDIR: 0x1000000,
  ISDIR: 0x40000000,
} as const;

export function inotify(): number {
  const fd = libc().inotify_init1(O_CLOEXEC | O_NONBLOCK);
  if (fd < 0) throw new Error("no notices of changed files to be had");
  return fd;
}

/** The watch's number, the same for the same folder wherever it is moved. Undefined when there is no room for one more. */
export function watch(fd: number, dir: string, mask: number, check?: FdCheck): number | undefined {
  const path = text(dir);
  const ask = () => libc().inotify_add_watch(fd, path, mask);
  const wd = ask();
  if (wd >= 0) return wd;
  let err = raw.errno();
  let info: EbadfInfo | undefined;
  if (err === constants.errno.EBADF) {
    info = inspectEbadf("inotify_add_watch", "dir", check ?? shortFd(fd));
    if (info.verdict === "wrong-errno") {
      const again = ask();
      if (again >= 0) return again;
      err = raw.errno();
      info = err === constants.errno.EBADF ? inspectEbadf("inotify_add_watch", "dir", check ?? shortFd(fd)) : undefined;
    }
  }
  const why = failed(err, dir);
  if (UNWATCHED.has(why.code ?? "")) return undefined;
  tagError(why, "inotify_add_watch", "dir");
  if (info) attachEbadf(why, info);
  throw why;
}
