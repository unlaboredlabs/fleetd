// What a server's own Linux says and keeps: its clock, its free room, the parts' disks. Read from the kernel each
// time, so a rented server of 4 GB and a machine of our own with 1 TB are the same thing here.
import { createHash } from "node:crypto";
import { chownSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock, Disks, Room } from "./server.ts";

/** The kernel's time since the server started (/proc/uptime), which nothing sets and nothing moves back. Measured on
 * a rented server: it stands still while the server is saved with its memory and goes on from there when it is woken,
 * so a server that held machines must not be saved that way and woken: their permits would count on from where they
 * were. */
export function clock(): Clock {
  return {
    boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    now: () => Math.round(Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000),
  };
}

/** Processors are measured over the last seconds, not the last moment. */
const CPU_OVER_MS = 5_000;

/** Memory and processors of the server. */
export function room(): () => Room {
  let last = { at: -Infinity, idle: 0, all: 0, freeCpus: 0 };
  return () => {
    const meminfo = readFileSync("/proc/meminfo", "utf8");
    const mb = (name: string) => Math.floor(Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(meminfo)?.[1] ?? 0) / 1024);
    const stat = readFileSync("/proc/stat", "utf8");
    const cpus = stat.match(/^cpu\d+ /gm)?.length ?? 1;
    const now = performance.now();
    if (now - last.at >= CPU_OVER_MS) {
      // user nice system idle iowait irq softirq steal: waiting for the disk is free processor too.
      const times = stat.slice(0, stat.indexOf("\n")).trim().split(/\s+/).slice(1, 9).map(Number);
      const idle = (times[3] ?? 0) + (times[4] ?? 0);
      const all = times.reduce((sum, t) => sum + t, 0);
      const share = all > last.all ? (idle - last.idle) / (all - last.all) : 1;
      last = { at: now, idle, all, freeCpus: Math.round(cpus * Math.min(1, Math.max(0, share)) * 100) / 100 };
    }
    return { memoryMb: mb("MemTotal"), availableMb: mb("MemAvailable"), cpus, freeCpus: last.freeCpus };
  };
}

const GB = 2 ** 30;
/** Allow 1 GiB for downloads and logs after sizing, leaving at least 2 GiB free even then. */
const SPARE = 2 * GB;
const fileOf = (part: string): string => `${createHash("sha256").update(part).digest("hex").slice(0, 24)}.disk`;

function available(dir: string): number {
  const disk = statfsSync(dir);
  return disk.bavail * disk.bsize;
}

/** Two full machines fit beside the server's own files. Size once, counting back what the sparse files already
 * occupy. A running machine keeps its disk across a server restart, even if the new size is different. */
export function disks(dir: string, owner?: { uid: number; gid: number }, space = available): Disks {
  mkdirSync(dir, { recursive: true, mode: 0o711 });
  const files = () => readdirSync(dir).filter((name) => name.endsWith(".disk")).map((name) => {
    const path = join(dir, name);
    const { blocks, size, mtimeMs } = statSync(path);
    return { name, path, size, used: blocks * 512, at: mtimeMs };
  });
  const reusable = files().reduce((n, file) => n + file.used, 0);
  const size = Math.min(16, Math.max(0, Math.floor((space(dir) + reusable - SPARE - GB) / (2 * GB)))) * GB;
  const budget = (busy: Set<string>) => {
    const active = new Set([...busy].map(fileOf));
    const idle = [];
    let promised = 0;
    for (const file of files()) {
      if (active.delete(file.name)) promised += file.size - file.used;
      else idle.push(file);
    }
    // Starts count from admission, even before the file is made.
    return { left: space(dir) - SPARE - promised - active.size * size, idle };
  };
  const spare = (busy: Set<string>) => {
    let { left, idle } = budget(busy);
    for (const file of idle.sort((a, b) => a.at - b.at)) {
      if (left >= 0) break;
      rmSync(file.path);
      left += file.used;
    }
  };
  return {
    sizeGb: size / GB,
    free(busy) {
      const { left, idle } = budget(busy);
      const room = left + idle.reduce((n, file) => n + file.used, 0);
      return size && room >= size ? Math.floor(room / GB) : 0;
    },
    async path(part, busy) {
      const path = join(dir, fileOf(part));
      // Only called after the previous machine on this disk has stopped. A different size needs a fresh filesystem.
      if (existsSync(path) && statSync(path).size !== size) rmSync(path);
      spare(busy);
      if (!size || budget(busy).left < 0) throw new Error("no room for another machine's disk");
      if (existsSync(path)) utimesSync(path, new Date(), new Date());
      else {
        const fd = openSync(path, "wx", 0o600);
        try {
          ftruncateSync(fd, size);
        } finally {
          closeSync(fd);
        }
        if (owner) chownSync(path, owner.uid, owner.gid);
      }
      return path;
    },
    spare,
  };
}

/** Switches the server off, machines and all: nothing on it is the only copy of anything. Asked of its init first,
 * and of the kernel itself when it still runs a while later. */
export function powerOff(): void {
  const kernel = () => {
    try {
      writeFileSync("/proc/sysrq-trigger", "o");
    } catch {
      // Nothing more a program can do: the service ends a server it can't account for from outside.
    }
  };
  try {
    Bun.spawn(["poweroff"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    setTimeout(kernel, 30_000);
  } catch {
    kernel();
  }
}
