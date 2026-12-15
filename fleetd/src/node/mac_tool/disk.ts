import { closeSync, mkdirSync, openSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { ToolError } from "../../shared/errors.ts";
import { lock, tryLock } from "../flock.ts";

export const FLOOR = 20e9;
export const LOW_FREE = 30e9;
const footprint = { build: 7e9, boot: 4e9 };
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

export function freeBytes(path: string): number {
  const stats = statfsSync(path);
  return stats.bavail * stats.bsize;
}

export function reserveMacDisk(home: string, kind: keyof typeof footprint, free = () => freeBytes(home), floor = FLOOR): () => void {
  const dir = join(home, "mac", "disk-slots");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const gate = openSync(join(dir, "admission"), "a");
  let slot: number | undefined;
  try {
    lock(gate);
    let reserved = 0;
    const files = readdirSync(dir);
    for (const file of files) {
      const match = /^(boot|build)-\d+$/.exec(file);
      if (!match) continue;
      const fd = openSync(join(dir, file), "a");
      if (!tryLock(fd)) reserved += footprint[match[1] as keyof typeof footprint];
      else if (slot === undefined && match[1] === kind) {
        slot = fd;
        continue;
      }
      closeSync(fd);
    }
    const left = free();
    if (!Number.isFinite(left) || left < floor + reserved + footprint[kind]) {
      throw new ToolError(
        "failed",
        `Mac ${kind} needs ${gb(footprint[kind])} above the ${gb(floor)} floor; ${gb(left)} free, ${gb(reserved)} reserved.`,
        "Retry after other builds or simulator boots finish.",
      );
    }
    if (slot === undefined) {
      let index = 0;
      while (files.includes(`${kind}-${index}`)) index++;
      slot = openSync(join(dir, `${kind}-${index}`), "wx");
      lock(slot);
    }
    const held = slot;
    slot = undefined;
    return () => closeSync(held);
  } finally {
    if (slot !== undefined) closeSync(slot);
    closeSync(gate);
  }
}

export function reserveMacBoot(home: string, free: (() => number) | undefined, mode: "wrapper"): () => void;
export function reserveMacBoot(home: string, free: () => number, mode: "ahead" | "requested"): (() => void) | undefined;
export function reserveMacBoot(home: string, free: (() => number) | undefined, mode: "ahead" | "requested" | "wrapper"): (() => void) | undefined {
  const dir = join(home, "mac");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const boot = openSync(join(dir, "simulator-boot"), "a");
  let release: (() => void) | undefined;
  try {
    if (mode === "wrapper") lock(boot);
    else if (!tryLock(boot)) return undefined;
    release = reserveMacDisk(home, "boot", free, mode === "ahead" ? LOW_FREE : FLOOR);
    return () => {
      release!();
      closeSync(boot);
    };
  } catch (error) {
    if (mode === "ahead" && error instanceof ToolError) return undefined;
    throw error;
  } finally {
    if (!release) closeSync(boot);
  }
}
