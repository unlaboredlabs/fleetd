import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { exec, type Exec, homeDir } from "./util.ts";
import { checkOutputs } from "./worktree/outputs.ts";

async function output(argv: string[]): Promise<string> {
  const result = await exec(argv, 30_000);
  if (result.error) throw new Error(`Could not verify storage with ${argv[0]}`);
  return result.stdout;
}

export function mountedUnder(path: string, mounts: string[]): boolean {
  return mounts.some((mount) => mount === path || mount.startsWith(`${path}/`));
}

export function runningContainers(listing: Exec): string[] | undefined {
  if (!listing.error) return listing.stdout.trim().split(/\s+/).filter(Boolean);
  if (/permission denied|cannot connect to the docker daemon|connect: (connection refused|no such file or directory)/i.test(listing.error)) return;
  throw new Error("Could not verify storage with docker");
}

export async function dockerBinds(db?: Database, available = !!Bun.which("docker") && (existsSync("/var/run/docker.sock") || existsSync(join(homeDir(), ".docker/run/docker.sock")))): Promise<string[]> {
  const ids = available ? runningContainers(await exec(["docker", "ps", "--quiet", "--no-trunc"], 30_000)) : undefined;
  if (!ids) return db?.query<{ path: string }, []>("SELECT path FROM storage_binds").all().map(({ path }) => path) ?? [];
  const paths = new Set<string>();
  if (ids.length) {
    const lines = await output(["docker", "inspect", "--format", "{{json .Mounts}}", ...ids]);
    const rows = lines.trim().split("\n");
    if (rows.length !== ids.length) throw new Error("Incomplete Docker mount inventory");
    for (const line of rows) {
      for (const mount of JSON.parse(line) ?? []) if (mount.Type === "bind" && mount.Source) paths.add(mount.Source);
    }
  }
  if (db) db.transaction(() => {
    db.run("DELETE FROM storage_binds");
    for (const path of paths) db.run("INSERT INTO storage_binds VALUES (?)", [path]);
  })();
  return [...paths];
}

async function mounts(db?: Database): Promise<string[]> {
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
  return paths.concat(await dockerBinds(db));
}

async function backedUp(root: string): Promise<boolean> {
  const git = (...args: string[]) => output(["git", "-C", root, ...args]);
  if (!lstatSync(join(root, ".git")).isDirectory()) return false;
  if (await git("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")) return false;
  if ((await git("ls-files", "-vz", "--stage")).split("\0").some((line) => line && !/^H (100644|100755|120000) /.test(line))) return false;
  if (!(await git("for-each-ref", "--format=%(refname)", "refs/remotes")).trim()) return false;
  if (await git("rev-list", "-1", "HEAD", "--all", "--not", "--remotes")) return false;
  return !["worktrees", "rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "index.lock"].some((name) => existsSync(join(root, ".git", name)));
}

export async function protectStorage(path: string, checkout = false, db?: Database): Promise<void> {
  if (!existsSync(path)) return;
  const real = realpathSync(path);
  if (mountedUnder(real, await mounts(db))) throw new Error(`Storage is mounted: ${path}`);
  const found = await output(["/usr/bin/find", real, "-xdev", "(", "-name", ".git", "-print0", "-prune", ")", "-o", "(", "-name", "HEAD", "-type", "f", "-print0", ")"]);
  for (const entry of found.split("\0")) {
    if (!entry || (checkout && entry === join(real, ".git"))) continue;
    const root = dirname(entry);
    if (basename(entry) === "HEAD" ? existsSync(join(root, "objects")) : !(await backedUp(root)) || (await checkOutputs(root, path)).held)
      throw new Error(`Storage holds a repository without a verified backup: ${root}`);
  }
}
