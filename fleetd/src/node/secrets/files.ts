// Writing secrets to disk as the Rust node does: a sibling temp file
// (exclusive create, 0600 by default), fsync, then a rename over the target. PATH shims must be executable at rename.
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";

const beside = (target: string) => join(dirname(target), `.${basename(target)}.fleetd-${randomBytes(6).toString("hex")}`);

/** What is under way for each file, folder or set of files: one's changes are made in the order they were asked for. */
const under = new Map<string, Promise<unknown>>();

/** Does `change` once every one asked for before it under `key` is over. */
export function inOrder<T>(key: string, change: () => Promise<T>): Promise<T> {
  const done = (under.get(key) ?? Promise.resolve()).then(change, change);
  under.set(key, done);
  const over = () => void (under.get(key) === done && under.delete(key));
  done.then(over, over);
  return done;
}

/** Once every change asked for so far is made: the node stops only then. */
export const changesMade = async (): Promise<void> => void (await Promise.allSettled([...under.values()]));

/** `writeAtomic` off the event loop and without the fsync, which waits as long as the disk is busy: for what is
 * written afresh before it is next needed (a launch's files, the node's own commands), so nothing reads it after a
 * power cut. */
export const writeFresh = (target: string, bytes: Uint8Array | string, mode = 0o600): Promise<void> =>
  inOrder(target, () => replaceOff(target, bytes, mode, false));

/** `writeFresh`, its folder made (only the node's to read) where there is none. */
export const writeInto = (target: string, bytes: Uint8Array | string, mode = 0o600): Promise<void> =>
  inOrder(target, async () => {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await replaceOff(target, bytes, mode, false);
  });

/** `writeAtomic` off the event loop: the disk holds it once this is done, for what no one writes again. */
export const writeSynced = (target: string, bytes: Uint8Array | string, mode = 0o600): Promise<void> =>
  inOrder(target, () => replaceOff(target, bytes, mode, true));

/** `writeFresh`, unless the file already says the same: a change to a bot's variables looks at every session's. */
export const writeChanged = (target: string, text: string): Promise<void> => inOrder(target, () => unlessSame(target, text, false));

/** `writeSynced`, its folder made, unless the file already says the same: a key or sign-in, which the workspace hands
 * a machine again each time it links. */
export const writeKept = (target: string, text: string): Promise<void> =>
  inOrder(target, async () => {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await unlessSame(target, text, true);
  });

async function unlessSame(target: string, text: string, synced: boolean): Promise<void> {
  const info = await lstat(target).catch(() => undefined);
  if (info?.isFile() && (info.mode & 0o777) === 0o600 && (await readFile(target, "utf8")) === text) return;
  await replaceOff(target, text, 0o600, synced);
}

async function replaceOff(target: string, bytes: Uint8Array | string, mode: number, synced: boolean): Promise<void> {
  const tmp = beside(target);
  try {
    const file = await open(tmp, "wx", mode);
    try {
      await file.writeFile(bytes);
      if (synced) await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/** `writeSynced`, holding up every agent of the machine for as long as the disk is busy: only for what is written now
 * and then by a person's hand, or by a program of its own. */
export function writeAtomic(target: string, bytes: Uint8Array | string, mode = 0o600): void {
  const tmp = beside(target);
  const fd = openSync(tmp, "wx", mode);
  try {
    writeSync(fd, typeof bytes === "string" ? Buffer.from(bytes) : bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export { fingerprintOf } from "./sink.ts";

/** A name fleetd keeps for itself (project_settings.rs `env_name_reserved`). */
export const envNameReserved = (name: string) =>
  ["HOME", "PATH", "USER", "TMPDIR", "TMP", "TEMP"].includes(name) || name.startsWith("FLEETD_");

export const ENV_VALUE_MAX_BYTES = 64 * 1024;
export const ENV_TOTAL_MAX_BYTES = 512 * 1024;
export const PROJECT_ENV_MAX = 100;

/** `value` quoted for a shell: in single quotes, each of its own as `'\''`. */
export const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
