// Writing secrets to disk as the Rust node does: a sibling temp file
// (exclusive create, 0600 by default), fsync, then a rename over the target. PATH shims must be executable at rename.
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";

const beside = (target: string) => join(dirname(target), `.${basename(target)}.fleetd-${randomBytes(6).toString("hex")}`);

/** `writeAtomic` off the event loop and without the fsync, which waits as long as the disk is busy: for what is
 * written afresh before it is next needed (a launch's files, the node's own commands), so nothing reads it after a
 * power cut. */
export const writeFresh = (target: string, bytes: Uint8Array | string, mode = 0o600): Promise<void> => writeOff(target, bytes, mode, false);

/** `writeAtomic` off the event loop: the disk holds it once this is done, for what no one writes again. */
export const writeSynced = (target: string, bytes: Uint8Array | string, mode = 0o600): Promise<void> => writeOff(target, bytes, mode, true);

async function writeOff(target: string, bytes: Uint8Array | string, mode: number, synced: boolean): Promise<void> {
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

/** `writeAtomic` for a session's files that every start writes again: the next read finds it, and it goes to the disk
 * behind the answer. */
export function writeNow(target: string, bytes: Uint8Array | string, mode = 0o600): void {
  replaceWith(target, bytes, mode, false);
  void open(target)
    .then((file) => file.sync().finally(() => file.close()))
    // Written again or gone with its session meanwhile.
    .catch(() => {});
}

export function writeAtomic(target: string, bytes: Uint8Array | string, mode = 0o600): void {
  replaceWith(target, bytes, mode, true);
}

function replaceWith(target: string, bytes: Uint8Array | string, mode: number, synced: boolean): void {
  const tmp = beside(target);
  const fd = openSync(tmp, "wx", mode);
  try {
    writeSync(fd, typeof bytes === "string" ? Buffer.from(bytes) : bytes);
    if (synced) fsyncSync(fd);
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
