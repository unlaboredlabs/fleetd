// Each emulator's temporary files, in a folder of its own. The emulator makes them in ANDROID_TMP (`emulator-XXXXXX`,
// copies of the device's writable images) and deletes them only on a clean exit, from an atexit handler, while a
// session's copy is killed with SIGKILL: in one shared folder they piled up with every session. Apart, each folder goes
// once its emulator's whole process group is proven gone, and stays whenever that can't be proven.
//
// What proves it: the node's own record in the folder (`owner.json`, written once the emulator is spawned) names the
// emulator's pid, the kernel's start time of that pid, the boot and the pid namespace. The emulator runs detached, so
// its pid is its process group's, which its qemu child shares. The group is gone when the machine has booted since,
// or, in the same boot and pid namespace, when /proc shows no live leader or group member and signal 0 to the group
// returns ESRCH. With hidepid=2, /proc alone can hide a running emulator after `sg kvm` changes its group id.
// Anything else (no record yet, a record that doesn't parse, another namespace, a stat file that can't be read, /proc
// unreadable) keeps the folder. Files beside the run folders, an older node's among them, are never touched.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFresh } from "../secrets/files.ts";
import type { Sdk } from "./pins.ts";

export const runsDir = (sdk: Sdk) => join(sdk.emulatorHome, "tmp", "fleetd-runs");

/** A run folder's name: the console port and a nonce. Nothing else under `runsDir` is ever removed. */
const RUN = /^\d+-[0-9a-f]{12}$/;
const OWNER = "owner.json";

/** The node's record of the emulator a run folder is for. */
export type Owner = { pid: number; start: string; boot: string; pidns: string };

/** A process as its stat file has it: state, process group and start time (clock ticks since boot). */
type Stat = { state: string; pgrp: number; start: string };

/** Reads /proc/<pid>/stat: undefined when the process is gone or hidden, "unreadable" on other read failures. */
function stat(proc: string, pid: string): Stat | undefined | "unreadable" {
  let text: string;
  try {
    text = readFileSync(join(proc, pid, "stat"), "latin1");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
  }
  // The command name (field 2) is in parentheses and may hold spaces: fields count from its closing one.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const pgrp = Number(fields[2]);
  const start = fields[19];
  if (!fields[0] || !Number.isInteger(pgrp) || !start || !/^\d+$/.test(start)) return "unreadable";
  return { state: fields[0], pgrp, start };
}

/** A zombie (Z) or dead (X) process has exited: it holds no files. */
const exited = (s: Stat) => s.state === "Z" || s.state === "X";

/** This boot and pid namespace, as `proc` has them; undefined when either can't be read. */
function here(proc: string): { boot: string; pidns: string } | undefined {
  try {
    return { boot: readFileSync(join(proc, "sys/kernel/random/boot_id"), "utf8").trim(), pidns: readlinkSync(join(proc, "self/ns/pid")) };
  } catch {
    return undefined;
  }
}

/** A new, empty run folder for an emulator on `port`. */
export async function newRun(sdk: Sdk, port: number): Promise<string> {
  const dir = join(runsDir(sdk), `${port}-${randomBytes(6).toString("hex")}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** The record for the emulator just spawned as `pid`; undefined when /proc can't say (the folder then stays on a crash). */
export function ownerOf(pid: number, proc = "/proc"): Owner | undefined {
  const now = here(proc);
  const s = stat(proc, String(pid));
  if (!now || !s || s === "unreadable") return undefined;
  return { pid, start: s.start, ...now };
}

export const writeOwner = (dir: string, owner: Owner): Promise<void> => writeFresh(join(dir, OWNER), JSON.stringify(owner));

async function readOwner(dir: string): Promise<Owner | undefined> {
  try {
    const o = JSON.parse(await readFile(join(dir, OWNER), "utf8")) as Partial<Owner>;
    const ok = Number.isInteger(o.pid) && (o.pid ?? 0) > 1 && [o.start, o.boot, o.pidns].every((v) => typeof v === "string" && v !== "");
    return ok ? (o as Owner) : undefined;
  } catch {
    return undefined;
  }
}

/** Every process's stat in `proc`, read once per sweep; undefined when /proc can't be listed or one can't be read. */
function everyStat(proc: string): Stat[] | undefined {
  let pids: string[];
  try {
    pids = readdirSync(proc).filter((n) => /^\d+$/.test(n));
  } catch {
    return undefined;
  }
  const all: Stat[] = [];
  for (const pid of pids) {
    const s = stat(proc, pid);
    if (s === "unreadable") return undefined;
    if (s) all.push(s);
  }
  return all;
}

type Probe = (pid: number, signal: 0) => void;

/** Whether `owner`'s emulator and every process of its group are proven gone. `all` is every visible process's stat, read lazily. */
function gone(owner: Owner, proc: string, all: () => Stat[] | undefined, probe: Probe = process.kill): boolean {
  const now = here(proc);
  if (!now) return false;
  if (owner.boot !== now.boot) return true;
  if (owner.pidns !== now.pidns) return false;
  const leader = stat(proc, String(owner.pid));
  if (leader === "unreadable") return false;
  if (leader && leader.start === owner.start && !exited(leader)) return false;
  const stats = all();
  if (!stats || stats.some((s) => s.pgrp === owner.pid && !exited(s))) return false;
  try {
    probe(-owner.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

/** Removes a run folder; whether it did. */
async function remove(dir: string): Promise<boolean> {
  try {
    await rm(dir, { recursive: true, force: true });
    return true;
  } catch (e) {
    console.warn(`emulator temporary files at ${dir} not removed: ${(e as Error).message}`);
    return false;
  }
}

/** Removes `dir` (a run folder or one never used) when its emulator is proven gone, or when none was ever started. */
export async function endRun(dir: string, owner: Owner | undefined, proc = "/proc"): Promise<boolean> {
  if (!owner) return false;
  let cache: Stat[] | undefined | null = null;
  return gone(owner, proc, () => (cache === null ? (cache = everyStat(proc)) : cache)) && remove(dir);
}

/** Removes a folder no emulator was started in (spawning failed). */
export const dropRun = (dir: string) => remove(dir);

/**
 * Removes the run folders under `runsDir` whose emulators are proven gone: those a node that stopped or crashed, or a
 * lingering child, kept from going when their emulator ended. Safe beside a start under way: a folder with no record
 * yet stays. Returns how many went.
 */
export async function sweepRuns(sdk: Sdk, proc = "/proc", probe?: Probe): Promise<number> {
  const dir = runsDir(sdk);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => RUN.test(name));
  } catch {
    return 0;
  }
  let cache: Stat[] | undefined | null = null;
  const all = () => (cache === null ? (cache = everyStat(proc)) : cache);
  let removed = 0;
  for (const name of names) {
    const run = join(dir, name);
    const owner = await readOwner(run);
    if (owner && gone(owner, proc, all, probe) && (await remove(run))) removed++;
  }
  return removed;
}
