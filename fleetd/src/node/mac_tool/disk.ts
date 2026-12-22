import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolError } from "../../shared/errors.ts";
import { lock, tryLock } from "../flock.ts";

export const FLOOR = 20e9;
export const LOW_FREE = 30e9;
const footprint = { build: 7e9, boot: 4e9 };
/** Free space a build needs to start (with none reserved): below it builds are refused, so the Mac's sweep frees
 * everything it safely can until it is back above it, not only below FLOOR. */
export const BUILD_ROOM = FLOOR + footprint.build;
/** What the Mac's last sweep found holding the disk while short of BUILD_ROOM (host.ts `noteHolders`), one line. */
export const holdersPath = (home: string) => join(home, "mac", "disk-holders");
/** A sweep's note older than this no longer says what holds the disk. */
const HOLDERS_FRESH = 30 * 60_000;
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

export function freeBytes(path: string): number {
  const stats = statfsSync(path);
  return stats.bavail * stats.bsize;
}

/** What the builds and simulator boots under way have reserved: the next build needs this much above BUILD_ROOM. */
export function reservedBytes(home: string): number {
  const dir = join(home, "mac", "disk-slots");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const gate = openSync(join(dir, "admission"), "a");
  try {
    lock(gate);
    let reserved = 0;
    for (const file of readdirSync(dir)) {
      const kind = /^(boot|build)-\d+$/.exec(file)?.[1] as keyof typeof footprint | undefined;
      if (!kind) continue;
      const fd = openSync(join(dir, file), "a");
      if (!tryLock(fd)) reserved += footprint[kind];
      closeSync(fd);
    }
    return reserved;
  } finally {
    closeSync(gate);
  }
}

const askPath = (home: string) => join(home, "mac", "room-asked");
/** How long a build waits for the node to take its ask, between two asks, and in all. */
const WAIT = { taken: 10_000, again: 10_000, most: 180_000 };

/** `reserveMacDisk` for a build: short of room, it asks the Mac's node to free some, since a build may come long after
 * its job's own start made room. Still short after that sweep it asks again: another build may have taken the room. */
export async function reserveBuild(home: string, free?: () => number, wait = WAIT): Promise<() => void> {
  const path = askPath(home);
  const until = Date.now() + wait.most;
  let asked = 0;
  for (;;) {
    try {
      return reserveMacDisk(home, "build", free);
    } catch (error) {
      if (!(error instanceof ToolError) || Date.now() >= until || untaken(path, wait.taken)) throw error;
    }
    if (!existsSync(path) && Date.now() - asked >= wait.again) {
      writeFileSync(path, "asked");
      asked = Date.now();
    }
    await Bun.sleep(200);
  }
}

/** Whether an ask has waited `ms` with no node taking it. */
function untaken(path: string, ms: number): boolean {
  try {
    return readFileSync(path, "utf8") === "asked" && Date.now() - statSync(path).mtimeMs >= ms;
  } catch {
    return false;
  }
}

/** On the node: a build's ask for room (`reserveBuild`) answered with a sweep. False with none waiting. */
export async function answerAsk(home: string, sweep: () => Promise<unknown>): Promise<boolean> {
  const path = askPath(home);
  try {
    if (readFileSync(path, "utf8") !== "asked") return false;
  } catch {
    return false;
  }
  writeFileSync(path, "freeing");
  try {
    await sweep();
  } finally {
    rmSync(path, { force: true });
  }
  return true;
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
      const holders = readHolders(holdersPath(home));
      throw new ToolError(
        "failed",
        `Mac ${kind} needs ${gb(footprint[kind])} above the ${gb(floor)} floor; ${gb(left)} free, ${gb(reserved)} reserved.${holders ? ` ${holders}` : ""}`,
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

/** The Mac's last sweep's note at `path` (`holdersPath`) of what holds its disk, if it is fresh. */
export function readHolders(path: string, now = Date.now()): string | undefined {
  try {
    if (statSync(path).mtimeMs < now - HOLDERS_FRESH) return undefined;
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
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
