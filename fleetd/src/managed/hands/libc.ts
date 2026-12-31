// The few calls of the system that Bun has no name for: a pipe of our own, the notices of changed files, and as whom this
// process is seen when it asks for a file.
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { constants } from "node:os";

const { i32, i64, u32, u64, ptr: pointer } = FFIType;
const open = () =>
  dlopen("libc.so.6", {
    pipe2: { args: [pointer, i32], returns: i32 },
    inotify_init1: { args: [i32], returns: i32 },
    inotify_add_watch: { args: [i32, pointer, u32], returns: i32 },
    setfsuid: { args: [i32], returns: i32 },
    setfsgid: { args: [i32], returns: i32 },
    setgroups: { args: [u64, pointer], returns: i32 },
    capget: { args: [pointer, pointer], returns: i32 },
    capset: { args: [pointer, pointer], returns: i32 },
    renameat2: { args: [i32, pointer, i32, pointer, u32], returns: i32 },
    __errno_location: { args: [], returns: pointer },
    // glibc has no name for openat2 yet.
    syscall: { args: [i64, i64, pointer, pointer, u64], returns: i64 },
  }).symbols;
let symbols: ReturnType<typeof open> | undefined;
/** Loaded at the first use, so that a program that only imports this starts anywhere. */
const libc = () => (symbols ??= open());

/** Read thread-local errno directly after a failing libc call, before any allocation or string work. */
const errno = (): number => read.i32(libc().__errno_location()!, 0);
/** Why the last call failed, as Node says it. */
function failed(num: number, what: string): NodeJS.ErrnoException {
  const code = Object.entries(constants.errno).find(([, n]) => n === num)?.[0] ?? `E${num}`;
  return Object.assign(new Error(`${code}: ${what}`), { code });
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
export function folderBeneath(fd: number, path: string | Buffer): number | undefined {
  const raw = Buffer.concat([Buffer.from(path), Buffer.alloc(1)]);
  const how = new BigUint64Array([BigInt(O_PATH | O_DIRECTORY | O_CLOEXEC), 0n, BigInt(RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH)]);
  const got = Number(libc().syscall(OPENAT2, fd, ptr(raw), ptr(how), how.byteLength));
  if (got >= 0) return got;
  const err = errno();
  const why = failed(err, raw.subarray(0, -1).toString());
  if (ABSENT.has(why.code ?? "")) return undefined;
  throw why;
}

/** Moves what is at `from` to `to`, only if nothing is there (NOREPLACE), or each to the other's place (EXCHANGE). */
export function rename(from: string, to: string, how: typeof NOREPLACE | typeof EXCHANGE): void {
  if (libc().renameat2(AT_FDCWD, text(from), AT_FDCWD, text(to), how) !== 0) {
    const err = errno();
    throw failed(err, `${from} to ${to}`);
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
const HEAD = new Uint32Array([0x20080522, 0]);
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
export function watch(fd: number, dir: string, mask: number): number | undefined {
  const wd = libc().inotify_add_watch(fd, text(dir), mask);
  if (wd >= 0) return wd;
  const err = errno();
  const why = failed(err, dir);
  if (UNWATCHED.has(why.code ?? "")) return undefined;
  throw why;
}
