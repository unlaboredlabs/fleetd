// The thread that watches the node's one thread (./held.ts): ten times a second it asks the kernel which call that thread
// waits in. Three looks in a row at a thread that waits, and not for its next event, are a hold.
import { openSync, readdirSync, readFileSync, readlinkSync, readSync } from "node:fs";
import type { Hold } from "./held.ts";

const LOOK_MS = 100;
const LOOKS = 3;
/** The calls a thread waits for its next event in (epoll_wait, epoll_pwait, epoll_pwait2). */
const IDLE = process.arch === "arm64" ? ["22", "441"] : ["232", "281", "441"];
/** The folder of a path's call when it is the program's own (AT_FDCWD), as Bun and as libc pass it. */
const HERE = ["0xffffff9c", "0xffffffffffffff9c"];

/** What the process's file `fd` is, as the kernel names it. */
function fileOf(fd: number): string | undefined {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return undefined;
  }
}

/** The epoll the node's one thread waits for its next event in: made before every other, so the lowest. `Bun.spawnSync`
 * waits for its child in one of its own. */
let loop: number | undefined;
const loopOf = () => Math.min(...readdirSync("/proc/self/fd").map(Number).filter((fd) => fileOf(fd) === "anon_inode:[eventpoll]"));

/** The process's own memory: a call names its path by where it is. */
let memory: number | undefined;

/** The path at `address`, if one is there. */
function pathAt(address: number): string | undefined {
  try {
    memory ??= openSync("/proc/self/mem", "r");
    const bytes = Buffer.alloc(Math.min(512, 4096 - (address % 4096)));
    const text = bytes.toString("latin1", 0, readSync(memory, bytes, 0, bytes.length, address));
    return /^\/[^\0-\x1f]*/.exec(text)?.[0];
  } catch {
    return undefined;
  }
}

/** The program an epoll waits for the end of: its name, never what it was started with. */
function childOf(epoll: number): string | undefined {
  try {
    for (const [, fd] of readFileSync(`/proc/self/fdinfo/${epoll}`, "latin1").matchAll(/^tfd:\s*(\d+)/gm)) {
      const pid = /^Pid:\s*(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "latin1"))?.[1];
      if (pid) return readFileSync(`/proc/${pid}/comm`, "latin1").trim();
    }
  } catch {}
  return undefined;
}

/** What the thread waits in by its line of `/proc/<pid>/task/<tid>/syscall`, in words: the call's number, and the file or
 * the child it is about. Never what is read or written: only a path, or the file an open one is of. Undefined while it
 * runs or waits for its next event. */
export function waitOf(line: string): string | undefined {
  if (line.startsWith("running")) return undefined;
  const [call = "", a = "", b = ""] = line.split(" ");
  // In no call, and not running: what it touched was let go of, and comes from the disk again.
  if (call === "-1") return "a page of its memory";
  let on: string | undefined;
  if (IDLE.includes(call)) {
    loop ??= loopOf();
    if (Number(a) === loop) return undefined;
    on = childOf(Number(a));
  } else {
    const first = Number(HERE.includes(a) ? b : a);
    on = first < 65536 ? fileOf(first) : pathAt(first);
  }
  return on ? `call ${call} ${on}` : `call ${call}`;
}

/** Takes the thread's line at each look and says a hold once it is over: every call it was in, a short one right beside a
 * long one too. */
export function looker(say: (hold: Hold) => void): (line: string, now: number) => void {
  let since = 0;
  let looks = 0;
  const on = new Set<string>();
  return (line, now) => {
    const wait = waitOf(line);
    if (wait !== undefined) {
      if (!looks++) since = now;
      if (on.size < 8) on.add(wait);
      return;
    }
    if (looks >= LOOKS) say({ ms: Math.round(now - since), on: [...on] });
    looks = 0;
    on.clear();
  };
}

if (!Bun.isMainThread) {
  const look = looker((hold) => postMessage(hold));
  setInterval(() => look(readFileSync(`/proc/self/task/${process.pid}/syscall`, "latin1"), performance.now()), LOOK_MS);
}
