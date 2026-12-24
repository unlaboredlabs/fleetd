// The temp dir a Chrome is given. Chrome puts a Unix socket in it, and a socket's path holds 107 characters at most,
// Chrome's own part of it 45: a node's temp dir (own-tmp/<uuid>) in a home of any length, or a held Chrome's folder, is
// soon too long, and Chrome then stops as it starts ("Socket path too long"). Only the path's own length counts, so a
// long one is reached through a short link in the user's runtime dir, else in /tmp.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/** What a Unix socket's path holds on Linux, its closing zero aside. */
const SOCKET_PATH_MAX = 107;
/** What Chrome adds to its temp dir for its socket. */
const CHROME_ADDS = "/org.chromium.Chromium.XXXXXX/SingletonSocket".length;
const PREFIX = "fleetd-tmp-";

export const fits = (dir: string) => Buffer.byteLength(dir) + CHROME_ADDS <= SOCKET_PATH_MAX;

/** Where `link` leads, when it is a link of this user's: nobody else's in a /tmp everyone may write to. */
function ours(link: string): string | undefined {
  try {
    return lstatSync(link).uid === process.getuid?.() ? readlinkSync(link) : undefined;
  } catch {
    return undefined;
  }
}

/** Removes this user's links in `root` whose folder is gone: each node start and each held Chrome has a folder of its
 * own. */
function sweep(root: string): void {
  try {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(PREFIX)) continue;
      const target = ours(join(root, name));
      if (target !== undefined && !existsSync(target)) rmSync(join(root, name), { force: true });
    }
  } catch {}
}

/** `dir`, or a short link to it where its path is too long for Chrome's socket. */
export function shortTmp(dir: string, runtime = process.env.XDG_RUNTIME_DIR): string {
  if (process.platform !== "linux" || fits(dir)) return dir;
  const isRuntime = (path: string) => {
    try {
      return statSync(path).isDirectory() && statSync(path).uid === process.getuid?.();
    } catch {
      return false;
    }
  };
  const named = `${PREFIX}${createHash("sha256").update(dir).digest("hex").slice(0, 12)}`;
  for (const root of [runtime, "/tmp"]) {
    if (!root || !fits(join(root, `${named}-00000000`)) || (root === runtime && !isRuntime(root))) continue;
    sweep(root);
    for (const name of [named, `${named}-${randomBytes(4).toString("hex")}`]) {
      const link = join(root, name);
      if (ours(link) === dir) return link;
      try {
        symlinkSync(dir, link);
        return link;
      } catch {}
    }
  }
  return dir;
}

/** A Chrome's temp dir in its environment: `dir` through a path short enough for it, and `dir` itself as TMP, which
 * Chrome doesn't read: the node's clean-up knows by it which folder the browser uses (storage_guard.ts). */
export const chromeTmp = (dir: string): { TMPDIR: string; TMP: string } => ({ TMPDIR: shortTmp(dir), TMP: dir });
