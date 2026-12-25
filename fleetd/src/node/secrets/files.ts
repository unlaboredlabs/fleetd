// Writing secrets to disk as the Rust node does: a sibling temp file
// (exclusive create, 0600 by default), fsync, then a rename over the target. PATH shims must be executable at rename.
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export function writeAtomic(target: string, bytes: Uint8Array | string, mode = 0o600): void {
  const tmp = join(dirname(target), `.${basename(target)}.fleetd-${randomBytes(6).toString("hex")}`);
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
