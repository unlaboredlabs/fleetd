import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { exec, type Exec, homeDir } from "./util.ts";

async function output(argv: string[]): Promise<string> {
  const result = await exec(argv, 30_000);
  if (result.error) throw new Error(`Could not verify storage with ${argv[0]}`);
  return result.stdout;
}

export function mountedUnder(path: string, mounts: string[]): boolean {
  return mounts.some((mount) => mount === path || mount.startsWith(`${path}/`));
}

export function runningContainers(listing: Exec): string[] {
  if (!listing.error) return listing.stdout.trim().split(/\s+/).filter(Boolean);
  if (/permission denied|cannot connect to the docker daemon|connect: (connection refused|no such file or directory)/i.test(listing.error)) return [];
  throw new Error("Could not verify storage with docker");
}

async function mounts(): Promise<string[]> {
  const paths: string[] = [];
  if (process.platform === "linux") {
    for (const row of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
      const mount = row.split(" ")[4];
      if (mount) paths.push(mount.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))));
    }
  } else if (process.platform === "darwin") {
    for (const row of (await output(["/sbin/mount"])).split("\n")) {
      const path = / on (.+) \([^)]*\)$/.exec(row)?.[1];
      if (path) paths.push(path);
    }
  }
  if (Bun.which("docker") && (existsSync("/var/run/docker.sock") || existsSync(join(homeDir(), ".docker/run/docker.sock")))) {
    const ids = runningContainers(await exec(["docker", "ps", "--quiet", "--no-trunc"], 30_000));
    if (ids.length) {
      const lines = await output(["docker", "inspect", "--format", "{{json .Mounts}}", ...ids]);
      for (const line of lines.trim().split("\n")) {
        for (const mount of JSON.parse(line) ?? []) if (mount.Type === "bind" && mount.Source) paths.push(mount.Source);
      }
    }
  }
  return paths;
}

async function backedUp(root: string): Promise<boolean> {
  const git = (...args: string[]) => output(["git", "-C", root, ...args]);
  if (!lstatSync(join(root, ".git")).isDirectory()) return false;
  if (await git("status", "--porcelain", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none")) return false;
  if ((await git("ls-files", "-vz", "--stage")).split("\0").some((line) => line && !/^H (100644|100755|120000) /.test(line))) return false;
  if (!(await git("for-each-ref", "--format=%(refname)", "refs/remotes")).trim()) return false;
  if (await git("rev-list", "-1", "HEAD", "--all", "--not", "--remotes")) return false;
  return !["worktrees", "rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "index.lock"].some((name) => existsSync(join(root, ".git", name)));
}

export async function protectStorage(path: string, checkout = false): Promise<void> {
  if (!existsSync(path)) return;
  const real = realpathSync(path);
  if (mountedUnder(real, await mounts())) throw new Error(`Storage is mounted: ${path}`);
  const found = await output(["/usr/bin/find", real, "-xdev", "(", "-name", ".git", "-print0", "-prune", ")", "-o", "(", "-name", "HEAD", "-type", "f", "-print0", ")"]);
  for (const entry of found.split("\0")) {
    if (!entry || (checkout && entry === join(real, ".git"))) continue;
    const root = dirname(entry);
    if (basename(entry) === "HEAD" ? existsSync(join(root, "objects")) : !(await backedUp(root)))
      throw new Error(`Storage holds a repository without a verified backup: ${root}`);
  }
}
