// Laying a writable layer over read-only folders (overlayfs), by the kernel's own calls. Needs root.
import { readFileSync } from "node:fs";
import { getSystemErrorName } from "node:util";
import { linux } from "../linux.ts";

const NOSUID_NODEV_NOATIME = 2n | 4n | 1024n;
const text = (s: string) => Buffer.from(`${s}\0`);

/**
 * Shows `lowers` (the first on top) at `at`, everything written going to `up`, an empty folder beside `work`, which is
 * the kernel's own. The options, each for a reason: `redirect_dir`, or a folder of a lower can't be renamed, which
 * `git mv` doesn't expect; `volatile`, so nothing waits for the disk: a layer never outlives the Linux it was made
 * under; `metacopy` and `index` off, so the `up` of one mount can be a lower of the next; `xino`, so a file keeps its
 * number through the layer and git's index stays true.
 */
export function overlay(at: string, lowers: string[], up: string, work: string): void {
  for (const path of [at, ...lowers, up, work]) if (/[\\,:\0]/.test(path)) throw new Error(`${path} can't be layered: a character in its name means something to the kernel`);
  const options = `lowerdir=${lowers.join(":")},upperdir=${up},workdir=${work},redirect_dir=on,metacopy=off,index=off,xino=auto,volatile`;
  const result = linux().mount_fs(text("fleetd"), text(at), text("overlay"), NOSUID_NODEV_NOATIME, text(options));
  if (result < 0) {
    const code = getSystemErrorName(result);
    throw Object.assign(new Error(`${at} couldn't be layered: ${code}`), { code });
  }
}

const MNT_DETACH = 2;

/** Takes away what is mounted at `at`. False while something still uses it, unless `inUse` has it go from there all the same. */
export function unmount(at: string, { inUse = false } = {}): boolean {
  const result = linux().unmount_fs(text(at), inUse ? MNT_DETACH : 0);
  if (result === 0) return true;
  const why = getSystemErrorName(result);
  if (why === "EINVAL" || why === "ENOENT") return true; // Nothing is mounted there.
  if (why === "EBUSY") return false;
  throw new Error(`${at} couldn't be unmounted: ${why}`);
}

/** Every place something is mounted now, the newest last. */
export function mounts(): string[] {
  // A space, tab, newline or backslash in a path is written as its octal code.
  return readFileSync("/proc/self/mountinfo", "utf8").split("\n").flatMap((line) => line.split(" ")[4]?.replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))) ?? []);
}
