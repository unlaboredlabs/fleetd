// The few calls of the system that Bun has no name for: a pipe of our own, and the notices of changed files.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const { i32, i64, u32, u64, ptr: pointer } = FFIType;
const open = () =>
  dlopen("libc.so.6", {
    pipe2: { args: [pointer, i32], returns: i32 },
    inotify_init1: { args: [i32], returns: i32 },
    inotify_add_watch: { args: [i32, pointer, u32], returns: i32 },
    sync_file_range: { args: [i32, i64, i64, u32], returns: i32 },
    // glibc has no name for openat2 yet.
    syscall: { args: [i64, i64, pointer, pointer, u64], returns: i64 },
  }).symbols;
let symbols: ReturnType<typeof open> | undefined;
/** Loaded at the first use, so that a program that only imports this starts anywhere. */
const libc = () => (symbols ??= open());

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

/** Holds the folder `path` below the folder `fd`, "." for itself. Undefined when it isn't there, isn't a folder or a link
 * is on the way: whoever works in these folders can put one there at any moment, also between a check and its use. */
export function folderBeneath(fd: number, path: string | Buffer): number | undefined {
  const how = new BigUint64Array([BigInt(O_PATH | O_DIRECTORY | O_CLOEXEC), 0n, BigInt(RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH)]);
  const got = Number(libc().syscall(OPENAT2, fd, ptr(Buffer.concat([Buffer.from(path), Buffer.alloc(1)])), ptr(how), how.byteLength));
  return got < 0 ? undefined : got;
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

/** Starts to write out what a file has in memory only, and doesn't wait for the disk. A page on its way out can't be
 * written to through a memory map but by asking first, and that gives the file a new time. */
export function writeOut(fd: number): void {
  const WAIT_BEFORE = 1;
  const WRITE = 2;
  libc().sync_file_range(fd, 0, 0, WAIT_BEFORE | WRITE);
}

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
  const wd = libc().inotify_add_watch(fd, ptr(Buffer.from(`${dir}\0`)), mask);
  return wd < 0 ? undefined : wd;
}
