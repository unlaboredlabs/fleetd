// The thread that watches the node's one thread (./held.ts): ten times a second it asks the kernel which call that thread
// waits in. Three looks in a row at a thread that waits, and not for its next event, are a hold.
import { openSync, readFileSync, readlinkSync, readSync } from "node:fs";
import type { Hold } from "./held.ts";

const LOOK_MS = 100;
const LOOKS = 3;
/** The calls a thread waits for its next event in (epoll_wait, epoll_pwait, epoll_pwait2). */
const IDLE = process.arch === "arm64" ? ["22", "441"] : ["232", "281", "441"];
/** The folder of a path's call when it is the program's own (AT_FDCWD). */
const HERE = 0xffffff9c;

/** The process's own memory: a call names its path by where it is. */
const memory = openSync("/proc/self/mem", "r");

/** The path at `address`, if one is there. */
function pathAt(address: number): string | undefined {
  try {
    const bytes = Buffer.alloc(Math.min(512, 4096 - (address % 4096)));
    const text = bytes.toString("latin1", 0, readSync(memory, bytes, 0, bytes.length, address));
    return /^\/[^\0-\x1f]*/.exec(text)?.[0];
  } catch {
    return undefined;
  }
}

/** A line of `/proc/<pid>/task/<tid>/syscall` in words: the call's number, and the file it is about. Never what is read
 * or written: only a path, or the file an open one is of. */
function named(line: string): string {
  const [call, a = "", b = ""] = line.split(" ");
  const first = Number(a) % 2 ** 32 === HERE ? Number(b) : Number(a);
  let file: string | undefined;
  try {
    file = first < 65536 ? readlinkSync(`/proc/self/fd/${first}`) : pathAt(first);
  } catch {}
  return file ? `call ${call} ${file}` : `call ${call}`;
}

let since = 0;
let looks = 0;
const on = new Set<string>();

setInterval(() => {
  const line = readFileSync(`/proc/self/task/${process.pid}/syscall`, "latin1");
  if (/^\d/.test(line) && !IDLE.includes(line.slice(0, line.indexOf(" ")))) {
    if (!looks++) since = performance.now();
    if (on.size < 8) on.add(named(line));
    return;
  }
  if (looks >= LOOKS) postMessage({ ms: Math.round(performance.now() - since), on: [...on] } satisfies Hold);
  looks = 0;
  on.clear();
}, LOOK_MS);
