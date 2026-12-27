import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolError } from "../../shared/errors.ts";
import { lock, tryLock } from "../flock.ts";

export const FLOOR = 20e9;
export const LOW_FREE = 30e9;
const footprint = { build: 7e9, boot: 4e9 };
/** Free space a simulator needs to boot, with nothing reserved. */
export const BOOT_ROOM = FLOOR + footprint.boot;
/** Free space a build needs to start (with none reserved): below it builds are refused, so the Mac's sweep frees
 * everything it safely can until it is back above it, not only below FLOOR. */
export const BUILD_ROOM = FLOOR + footprint.build;
/** What the Mac's last sweep found holding the disk while short of BUILD_ROOM (host.ts `noteHolders`), one line. */
export const holdersPath = (home: string) => join(home, "mac", "disk-holders");
/** A sweep's note older than this no longer says what holds the disk. */
export const HOLDERS_FRESH = 30 * 60_000;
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
/** How long a build waits for room, and how often it asks the node for another sweep meanwhile. */
const WAIT = { most: 15 * 60_000, again: 30_000 };

/** Refused for room: what is free, and what it takes with what others reserved. */
export class NoRoom extends ToolError {
  constructor(
    message: string,
    readonly free: number,
    readonly needed: number,
  ) {
    super("failed", message, "Retry after other builds or simulator boots finish.");
  }
}

/** `reserveMacDisk` for a build: short of room, it `say`s so, asks the Mac's node again and again to free some, and
 * starts as soon as there is enough. On Dec 22 a build was refused 0.08 GB short after 3 minutes, and there was room 10
 * minutes later: another build had ended, and what it wrote could go once it was quiet. It is refused only at the end of
 * its wait, since a sweep can't tell what will be free by then. A node that starts drops an ask its predecessor left
 * unfinished (index.ts), and the build asks again. */
export async function reserveBuild(home: string, free?: () => number, say: (line: string) => void = () => {}, wait = WAIT): Promise<() => void> {
  const path = askPath(home);
  const until = Date.now() + wait.most;
  let asked = 0;
  let said = false;
  for (;;) {
    try {
      return reserveMacDisk(home, "build", free);
    } catch (error) {
      if (!(error instanceof NoRoom)) throw error;
      if (Date.now() >= until) throw new ToolError(error.code, `${error.message} It waited ${Math.round(wait.most / 60_000)} minutes for room. Deleting ${OWN_OUTPUT} makes room.`, error.fix);
      if (!said) say(waitingForRoom(error, until));
      said = true;
    }
    if (!existsSync(path) && Date.now() - asked >= wait.again) {
      writeFileSync(path, "asked");
      asked = Date.now();
    }
    await Bun.sleep(200);
  }
}

const OWN_OUTPUT = "old build output in your own folder (mac run 'rm -rf <full path>')";
/** What a waiting build's agent is told: its own command may end first. */
export const KEEPS_ON = "If your command ends first, the job keeps waiting: don't start another, follow it with mac logs <job> -f (mac ps lists it). Once its builds no longer wait, a job nobody follows ends within about 15 minutes.";
const waitingForRoom = ({ free, needed }: NoRoom, until: number) =>
  `fleetd: this build waits for disk space on the Mac: ${gb(Math.floor(free / 1e8) * 1e8)} free, ${gb(needed)} needed. It starts by itself as soon as there is room, and waits until ${new Date(until).toISOString().slice(11, 16)} UTC. Deleting ${OWN_OUTPUT} gets it going sooner. ${KEEPS_ON}`;

/** Set in a Mac job's environment: its record (host.ts `JobRecord`). */
export const JOB_ENV = "FLEETD_MAC_JOB";

/** Notes in this job's record until when a build in it may wait for its turn or for room: until then the job goes on with
 * nobody following it (host.ts `endUnfollowed`), since its agent's command ends after minutes. The latest time counts and
 * no build clears it: another in the same job may still wait. */
export function noteWaiting(path = process.env[JOB_ENV]): void {
  if (!path) return;
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as { waitsUntil?: number };
    const waitsUntil = Math.max(record.waitsUntil ?? 0, Date.now() + WAIT.most);
    writeFileSync(`${path}.${process.pid}`, JSON.stringify({ ...record, waitsUntil }));
    renameSync(`${path}.${process.pid}`, path);
  } catch {}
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
      throw new NoRoom(
        `Mac ${kind} needs ${gb(footprint[kind])} above the ${gb(floor)} floor; ${gb(left)} free, ${gb(reserved)} reserved.${holders ? ` ${holders}` : ""}`,
        left,
        floor + reserved + footprint[kind],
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
