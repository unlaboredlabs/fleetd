import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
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

/** Refused for room: how much is missing, and how much others under way have reserved. */
class NoRoom extends ToolError {
  constructor(
    message: string,
    readonly missing: number,
    readonly reserved: number,
  ) {
    super("failed", message, "Retry after other builds or simulator boots finish.");
  }
}

/** A build's ask for room: `asked`, then `freeing` while the node sweeps, then gone, or `nothing` where the sweep left
 * nothing that could still make enough. */
const askPath = (home: string) => join(home, "mac", "room-asked");
/** How long a build waits for room in all, how often it asks the node for another sweep, and how long it stays silent
 * while the first one runs. */
const WAIT = { most: 15 * 60_000, again: 30_000, silent: 10_000 };

function readAsk(home: string): string | undefined {
  try {
    return readFileSync(askPath(home), "utf8");
  } catch {
    return undefined;
  }
}

/** `reserveMacDisk` for a build: short of room, it asks the Mac's node to free some, since a build may come long after
 * its job's own start made room, and waits for it, `say`ing so once. On Dec 22 a build was refused 0.08 GB short after 3
 * minutes, and there was room 10 minutes later: another build ended, and what it wrote could go once it was quiet. Room
 * can't come with nothing reserved and nothing left that could go: then it is refused at once. A node that restarts
 * drops the ask (`forgetAsk`), and the build asks the new one. */
export async function reserveBuild(home: string, free?: () => number, say: (line: string) => void = () => {}, wait = WAIT): Promise<() => void> {
  const start = Date.now();
  const until = start + wait.most;
  let asked = 0;
  /** Whether nothing was reserved since the last ask: only then does its `nothing` say no room will come. */
  let alone = false;
  let said = false;
  for (;;) {
    let short: NoRoom;
    try {
      return reserveMacDisk(home, "build", free);
    } catch (error) {
      if (!(error instanceof NoRoom)) throw error;
      short = error;
    }
    const now = Date.now();
    if (now >= until) throw new ToolError(short.code, `${short.message} It waited ${Math.round(wait.most / 60_000)} minutes for room.`, short.fix);
    const answer = readAsk(home);
    if (short.reserved > 0) alone = false;
    if (alone && answer === "nothing") throw short;
    if (!said && ((asked && answer === undefined) || now - start >= wait.silent)) {
      said = true;
      say(waitingForRoom(short.missing, until));
    }
    if ((answer === undefined || answer === "nothing") && now - asked >= wait.again) {
      writeFileSync(askPath(home), "asked");
      asked = now;
      alone = short.reserved === 0;
    }
    await Bun.sleep(200);
  }
}

const waitingForRoom = (missing: number, until: number) =>
  `fleetd: this build waits for disk space on the Mac: ${(Math.ceil(missing / 1e8) / 10).toFixed(1)} GB missing. It starts by itself as soon as there is room, and waits until ${new Date(until).toISOString().slice(11, 16)} UTC. ${KEEPS_ON}`;
/** What a waiting build's agent is told: its own command may end first. */
export const KEEPS_ON = "If your command ends first, the job goes on: don't start another, find it with mac ps and follow it with mac logs <job> -f.";

/** Set in a Mac job's environment: its record (host.ts `JobRecord`). */
export const JOB_ENV = "FLEETD_MAC_JOB";

/** Notes in this job's record whether it `waits` for its turn or for room. Once it did, it is a background job: an
 * agent's command ends after minutes, and the job would go a minute later (host.ts `endUnfollowed`). */
export function noteWaiting(waits: boolean, path = process.env[JOB_ENV]): void {
  if (!path) return;
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!waits && !record.waits) return;
    writeFileSync(`${path}.new`, JSON.stringify({ ...record, background: true, waits }));
    renameSync(`${path}.new`, path);
  } catch {}
}

/** On the node: a build's ask for room (`reserveBuild`) answered with a sweep, which says whether room may still come.
 * False with none waiting. */
export async function answerAsk(home: string, sweep: () => Promise<boolean>): Promise<boolean> {
  if (readAsk(home) !== "asked") return false;
  writeFileSync(askPath(home), "freeing");
  let more = true;
  try {
    more = await sweep();
  } finally {
    if (more) forgetAsk(home);
    else writeFileSync(askPath(home), "nothing");
  }
  return true;
}

/** At a node's start: one that stopped mid-sweep left its answer unfinished. */
export const forgetAsk = (home: string) => rmSync(askPath(home), { force: true });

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
        floor + reserved + footprint[kind] - left,
        reserved,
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
