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

/** Memory and processors of the server, and the disk under `dir`. */
export function room(dir: string): () => Room {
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
    const disk = statfsSync(dir);
    return { memoryMb: mb("MemTotal"), availableMb: mb("MemAvailable"), cpus, freeCpus: last.freeCpus, diskGb: Math.floor((disk.bavail * disk.bsize) / 2 ** 30) };
  };
}

/** The most a part's disk can grow to. It takes only what is written to it. Not measured yet. */
const DISK_GB = 16;
/** Kept disks go while less than this share of the disk under them is free. */
const KEEP_FREE = 0.1;

const fileOf = (part: string): string => `${createHash("sha256").update(part).digest("hex").slice(0, 24)}.disk`;

/** One file per part under `dir`, the machines' user's. */
export function disks(dir: string, owner?: { uid: number; gid: number }): Disks {
  mkdirSync(dir, { recursive: true, mode: 0o711 });
  return {
    async path(part) {
      const path = join(dir, fileOf(part));
      if (existsSync(path)) utimesSync(path, new Date(), new Date());
      else {
        const fd = openSync(path, "wx", 0o600);
        ftruncateSync(fd, DISK_GB * 2 ** 30);
        closeSync(fd);
        if (owner) chownSync(path, owner.uid, owner.gid);
      }
      return path;
    },
    spare(busy) {
      const short = () => {
        const disk = statfsSync(dir);
        return disk.bavail < disk.blocks * KEEP_FREE;
      };
      if (!short()) return;
      const used = new Set([...busy].map(fileOf));
      const kept = readdirSync(dir)
        .filter((file) => file.endsWith(".disk") && !used.has(file))
        .map((file) => ({ path: join(dir, file), at: statSync(join(dir, file)).mtimeMs }))
        .sort((a, b) => a.at - b.at);
      for (const { path } of kept) {
        rmSync(path, { force: true });
        if (!short()) return;
      }
    },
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
