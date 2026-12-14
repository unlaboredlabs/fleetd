import { dlopen, FFIType } from "bun:ffi";
import { createHash } from "node:crypto";
import { constants, copyFileSync, lstatSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readFile, readdir, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

const flags = constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL;
const volumes = new Map<number, boolean>();
const loadClone = () => dlopen("/usr/lib/libSystem.B.dylib", {
  clonefile: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
}).symbols.clonefile;
let clonefile: ReturnType<typeof loadClone> | undefined;

function cloneMac(source: string, dest: string): void {
  clonefile ??= loadClone();
  if (clonefile(Buffer.from(`${source}\0`), Buffer.from(`${dest}\0`), 0) !== 0) throw new Error("clonefile failed");
}

const cloneFile = (source: string, dest: string) => process.platform === "darwin" ? cloneMac(source, dest) : copyFile(source, dest, flags);

export function supportsClones(dir: string): boolean {
  try {
    const { dev } = statSync(dir);
    const known = volumes.get(dev);
    if (known !== undefined) return known;
    const probe = mkdtempSync(join(dir, ".clone-"));
    try {
      writeFileSync(join(probe, "file"), Buffer.alloc(4096));
      if (process.platform === "darwin") cloneMac(join(probe, "file"), join(probe, "copy"));
      else copyFileSync(join(probe, "file"), join(probe, "copy"), flags);
      volumes.set(dev, true);
      return true;
    } catch {
      volumes.set(dev, false);
    } finally {
      rmSync(probe, { recursive: true, force: true });
    }
  } catch {}
  return false;
}

export function mounted(home: string): boolean {
  const dir = join(home, "worktrees", ".cow");
  const info = lstatSync(dir, { throwIfNoEntry: false });
  return !!info?.isDirectory() && info.dev !== statSync(dirname(dir)).dev;
}

export function worktrees(home: string, project: string): string {
  const root = join(home, "worktrees");
  const volume = join(root, ".cow");
  return join(mounted(home) && supportsClones(volume) ? volume : root, project);
}

export const onVolume = (home: string, cwd: string) => cwd.startsWith(join(home, "worktrees", ".cow") + "/");

type Git = (dir: string, args: string[]) => Promise<string>;

export async function shareCheckout(path: string, template: string, git: Git): Promise<void> {
  if (!supportsClones(dirname(path))) return;
  try {
    const tree = await git(path, ["ls-tree", "-rlz", "HEAD"]);
    await shareFiles(path, template, tree);
  } catch {}
}

export async function shareFiles(path: string, template: string, tree: string, clone = cloneFile): Promise<void> {
  await mkdir(template, { mode: 0o700, recursive: true });
  if (!(await lstat(template)).isDirectory()) return;
  const root = await realpath(path);
  const previous = new Set((await readdir(template)).filter((name) => /^[a-f0-9]{40,64}$/.test(name)));
  const current = new Set<string>();
  const temp = join(template, `.clone-${crypto.randomUUID()}`);
  for (const entry of tree.split("\0")) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +(\d+)\t(.+)$/s.exec(entry);
    if (!match || Number(match[2]) < 16384 || Number(match[2]) > 32 * 1024 * 1024) continue;
    const key = match[1]!;
    const file = join(root, match[3]!);
    const cached = join(template, key);
    try {
      if (!file.startsWith(`${root}/`) || await realpath(file) !== file) continue;
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1 || info.size !== Number(match[2])) continue;
      if (!previous.has(key) && !current.has(key)) {
        const digest = createHash(key.length === 40 ? "sha1" : "sha256").update(`blob ${info.size}\0`).update(await readFile(file)).digest("hex");
        if (digest !== key) continue;
        await clone(file, cached);
      } else {
        const source = await lstat(cached);
        if (!source.isFile() || source.size !== info.size) continue;
        await clone(cached, temp);
        try {
          if (!(await readFile(temp)).equals(await readFile(file))) continue;
          await chmod(temp, info.mode & 0o777);
          const now = await lstat(file);
          if (info.ino !== now.ino || info.ctimeMs !== now.ctimeMs) continue;
          await rename(temp, file);
        } finally {
          await unlink(temp).catch(() => undefined);
        }
      }
      current.add(key);
    } catch {}
  }
  for (const key of previous) if (!current.has(key)) await unlink(join(template, key)).catch(() => undefined);
}
