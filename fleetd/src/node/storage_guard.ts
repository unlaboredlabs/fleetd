import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { exec, homeDir } from "./util.ts";
import { checkOutputs } from "./worktree/outputs.ts";

async function output(argv: string[]): Promise<string> {
  const result = await exec(argv, 30_000);
  if (result.error) throw new Error(`Could not verify storage with ${argv[0]}`);
  return result.stdout;
}

export function mountedUnder(path: string, mounts: string[]): boolean {
  return mounts.some((mount) => mount === path || mount.startsWith(`${path}/`));
}

async function dockerRuntimeAbsent(): Promise<boolean> {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  if (process.platform === "linux" && /\bhidepid=(?!0\b|off\b)/.test(readFileSync("/proc/self/mountinfo", "utf8"))) return false;
  const snapshot = await exec(["ps", "-A", "-ww", "-o", "pid=,ppid=,comm="], 10_000);
  if (snapshot.error) return false;
  const seen = new Map<number, { parent: number; name: string }>();
  for (const row of snapshot.stdout.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row);
    if (!match) return false;
    seen.set(Number(match[1]), { parent: Number(match[2]), name: basename(match[3]!.trim()) });
  }
  for (const { parent, name } of seen.values()) {
    if (process.platform === "linux" && (name === "com.docker.back" || name === "com.docker.backend")) return false;
    if (process.platform === "darwin") {
      if (/^com\.docker\.(backend|vmm|virtualization|driver)(\.|$)/i.test(name)) return false;
    } else if (/^(containerd-shim(-.*)?|runc)$/.test(name)) {
      const owner = seen.get(parent);
      if (!owner || parent === 1 || owner.name === "containerd" || owner.name === "dockerd") return false;
    }
  }
  return seen.has(1) && seen.has(process.pid);
}

async function dockerBinds(): Promise<string[]> {
  if (!Bun.which("docker") && !existsSync("/var/run/docker.sock") && !existsSync(join(homeDir(), ".docker/run/docker.sock"))) return [];
  const listing = await exec(["docker", "ps", "--quiet", "--no-trunc"], 30_000);
  if (listing.error) {
    if (!await dockerRuntimeAbsent()) throw new Error("Could not verify storage with docker");
    console.info("Storage skipped the unavailable Docker API: no container shims or Docker VM running");
    return [];
  }
  const ids = listing.stdout.trim().split(/\s+/).filter(Boolean);
  const paths = new Set<string>();
  if (ids.length) {
    const lines = await output(["docker", "inspect", "--format", "{{json .Mounts}}", ...ids]);
    const rows = lines.trim().split("\n");
    if (rows.length !== ids.length) throw new Error("Incomplete Docker mount inventory");
    for (const line of rows) {
      for (const mount of JSON.parse(line) ?? []) if (mount.Type === "bind" && mount.Source) paths.add(mount.Source);
    }
  }
  return [...paths];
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
  return paths.concat(await dockerBinds());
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

async function keepGitData(git: string, scratch: string, siblings: Set<string>): Promise<boolean> {
  const directories = new Set([git]);
  for (const directory of directories) {
    const redirects = await output([
      "/usr/bin/find", directory, "-xdev", "(", "-type", "l", "-o", "-name", "alternates", "-o", "-name", "commondir", "-o", "-name", "gitdir", ")", "-print0",
    ]);
    if (redirects.includes("\ufffd")) return false;
    for (const entry of redirects.split("\0")) {
      if (!entry) continue;
      if (["alternates", "commondir", "gitdir"].includes(basename(entry))) return false;
      const target = await realpath(entry);
      const link = await readlink(entry);
      if (target.includes("\ufffd") || !target.startsWith(`${scratch}/`)) return false;
      if (link !== target && link !== relative(dirname(entry), target)) return false;
      siblings.delete(relative(scratch, target).split(sep)[0]!);
      if (!target.startsWith(`${git}/`) && (await lstat(target)).isDirectory()) directories.add(target);
    }
  }
  return true;
}

export async function protectStorage(path: string, checkout = false, releaseSibling?: (child: string) => Promise<void>): Promise<string[]> {
  if (!existsSync(path)) return [];
  const real = realpathSync(path);
  if (mountedUnder(real, await mounts())) throw new Error(`Storage is mounted: ${path}`);
  const paths: string[] = [];
  const siblings = new Set(releaseSibling ? await readdir(real) : []);
  let blocked: Error | undefined;
  const found = await output(["/usr/bin/find", real, "-xdev", "(", "-name", ".git", "-print0", "-prune", ")", "-o", "(", "-name", "HEAD", "-type", "f", "-print0", ")"]);
  if (found.includes("\ufffd")) throw new Error(`Could not verify repository paths in ${path}`);
  const entries = found.split("\0");
  for (const entry of entries) {
    if (!entry || (checkout && entry === join(real, ".git"))) continue;
    const root = dirname(entry);
    if (basename(entry) === "HEAD" && !existsSync(join(root, "objects"))) continue;
    const outputs = basename(entry) === ".git" && await backedUp(root) ? await checkOutputs(root, path) : undefined;
    if (!outputs || outputs.held) {
      blocked ??= new Error(`Storage holds a repository without a verified backup: ${root}`);
      if (!releaseSibling || root === real || basename(entry) !== ".git" || !lstatSync(entry).isDirectory()) throw blocked;
      siblings.delete(relative(real, root).split(sep)[0]!);
      continue;
    }
    for (const file of outputs.paths) paths.push(join(path, relative(real, file)));
  }
  if (blocked) {
    for (const entry of entries) {
      if (!siblings.size) break;
      if (basename(entry) !== ".git" || siblings.has(relative(real, entry).split(sep)[0]!)) continue;
      if (!await keepGitData(entry, real, siblings)) throw blocked;
    }
    for (const name of siblings) await releaseSibling!(join(path, name));
    throw blocked;
  }
  return paths;
}
