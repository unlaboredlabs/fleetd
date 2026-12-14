// The node's binary pinned where `fleetd update` can't replace it: the binary
// its sessions' hosts run from, and their `fleetd agent-mcp`, hold hook, `mac` and forwarding agent-device. An update
// writes a new binary beside the installed one and renames it over, so the installed path then names the new file; on
// macOS that's the file a later start opens, which may not speak the running node's socket. At start the node
// hard-links itself to `<node home>/bin/fleetd-bun-<pid>` (copying it on macOS, or when the home is on another
// filesystem), and its sessions use that for as long as the node runs. The next start removes the pins of nodes that
// are gone, but not one a running process was started from (a re-adopted session's host among them): those sessions
// keep starting their fleetd tools from it. Run from source, the node has nothing of its own to pin, and they run Bun
// with its entry.
//
// Nodes before the TypeScript session host pinned the Rust build that hosted their sessions as `fleetd-agent-<pid>`;
// those pins go the same way once nothing runs from them.
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, copyFileSync, existsSync, linkSync, mkdtempSync, openSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdirPrivate } from "./config.ts";

const DIR = "bin";
/** The Rust session host's pins, from nodes before the TypeScript one. */
const RUST_PREFIX = "fleetd-agent-";
/** The node's own. */
const PREFIX = "fleetd-bun-";
const system = { alive, runningExes, copyFileSync, linkSync, openSync };

const O_TMPFILE = 0o20000000 | constants.O_DIRECTORY;
const AT_FDCWD = -100;
const AT_SYMLINK_FOLLOW = 0x400;
const loadLinkat = () => dlopen("libc.so.6", {
  linkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
}).symbols.linkat;
let linkat: ReturnType<typeof loadLinkat> | undefined;

/** Links (on macOS, or across filesystems, copies) `exe` to `<home>/bin/<prefix><pid>`, and removes the pins of
 * processes that are gone. */
export function pinFrom(exe: string, home: string, pid: number, platform: NodeJS.Platform = process.platform, prefix = PREFIX, ops = system): string {
  const dir = join(home, DIR);
  mkdirPrivate(dir);
  const isRunning = runningPins(dir, ops.runningExes());
  sweep(dir, pid, prefix, isRunning, ops.alive);
  // The file itself, not a symlink to it (an installed `fleetd` is often one), which the update would retarget.
  let source = exe;
  try {
    source = realpathSync(exe);
  } catch {}
  const name = `${prefix}${pid}`;
  const target = join(dir, name);
  if (isRunning(name)) {
    const pinned = statSync(target, { bigint: true });
    const installed = statSync(source, { bigint: true });
    if (pinned.dev === installed.dev && pinned.ino === installed.ino) return target;
    throw new Error("another running executable is using the pin");
  }
  if (platform !== "darwin") {
    const linked = staged(target, (tmp) => {
      try {
        ops.linkSync(source, tmp);
        return true;
      } catch {
        return false;
      }
    });
    if (linked) return target;
  }
  if (platform === "linux" && process.platform === "linux" && copyUnnamed(source, target, ops)) return target;
  staged(target, (tmp) => {
    // A clone where the filesystem makes one (APFS), as cheap as a link; else a copy.
    ops.copyFileSync(source, tmp, constants.COPYFILE_FICLONE);
    return true;
  });
  return target;
}

function copyUnnamed(source: string, target: string, ops: typeof system): boolean {
  try {
    linkat ??= loadLinkat();
  } catch {
    return false;
  }
  let fd: number;
  try {
    fd = ops.openSync(dirname(target), O_TMPFILE | constants.O_RDWR, 0o700);
  } catch (error) {
    if (["EOPNOTSUPP", "ENOTSUP", "EINVAL", "EISDIR", "ENOENT", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  try {
    const file = `/proc/self/fd/${fd}`;
    if (!existsSync(file)) return false;
    ops.copyFileSync(source, file, constants.COPYFILE_FICLONE);
    const from = Buffer.from(`${file}\0`);
    const link = (to: string) => linkat!(AT_FDCWD, from, AT_FDCWD, Buffer.from(`${to}\0`), AT_SYMLINK_FOLLOW) === 0;
    if (link(target)) return true;
    if (!existsSync(target) || !staged(target, link)) throw new Error("cannot link the copied binary into place");
    return true;
  } finally {
    closeSync(fd);
  }
}

function staged(target: string, write: (tmp: string) => boolean): boolean {
  const stage = mkdtempSync(join(dirname(target), ".fleetd-pin-"));
  const tmp = join(stage, "binary");
  try {
    if (!write(tmp)) return false;
    renameSync(tmp, target);
    return true;
  } finally {
    try {
      rmSync(tmp, { force: true });
      rmdirSync(stage);
    } catch {}
  }
}

/** This node's own command line for its sessions' hosts and agents' commands: its pinned binary when it is a compiled
 * build, else Bun with its entry (run from source); the running binary itself when it can't be pinned. */
export function pinSelf(home: string, main: string = Bun.main, exe: string = process.execPath): string[] {
  if (!main.startsWith("/$bunfs/")) return [exe, main];
  // Linux names a binary replaced under a running process `<path> (deleted)`; /proc still opens it.
  const running = exe.replace(/ \(deleted\)$/, "");
  const source = existsSync(running) || process.platform !== "linux" ? running : "/proc/self/exe";
  try {
    const pinned = pinFrom(source, home, process.pid, process.platform);
    sweep(join(home, DIR), process.pid, RUST_PREFIX);
    return [pinned];
  } catch (e) {
    console.warn(`${new Date().toISOString()} WARN the node's binary was not pinned for its sessions; a self-update may leave new sessions without fleetd {"error":${JSON.stringify(String(e))}}`);
    return [running];
  }
}

function runningPins(dir: string, running: Set<string>) {
  const resolved = realpathSync(dir);
  return (name: string) => running.has(join(dir, name)) || (resolved !== dir && running.has(join(resolved, name)));
}

/** Removes the pins of processes that no longer run, unless a running process was started from one; never `pid`'s. */
function sweep(dir: string, pid: number, prefix: string, isRunning = runningPins(dir, runningExes()), isAlive = alive): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const other = Number(name.slice(prefix.length));
    if (!Number.isInteger(other) || other <= 0) continue;
    if (other === pid || isAlive(other) || isRunning(name)) continue;
    rmSync(join(dir, name), { force: true });
  }
}

/** The binaries this machine's processes run: `/proc/<pid>/exe` on Linux, `ps`'s command paths on macOS. */
export function runningExes(): Set<string> {
  const out = new Set<string>();
  if (process.platform === "linux") {
    let pids: string[] = [];
    try {
      pids = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
    } catch {}
    for (const p of pids) {
      try {
        out.add(readlinkSync(`/proc/${p}/exe`).replace(/ \(deleted\)$/, ""));
      } catch {}
    }
  } else if (process.platform === "darwin") {
    const ps = Bun.spawnSync(["ps", "-axo", "comm="], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    if (ps.success) for (const line of ps.stdout.toString().split("\n")) if (line.trim()) out.add(line.trim());
  }
  return out;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // Someone else's process: it runs.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
