import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { ARGS_MAX, darwinEnvOf, peerSession } from "./lead/peer.ts";
import type { Registration } from "./runner/host_link.ts";
import { toolDaemon } from "./runner/host/reaper.ts";
import { argsAndEnv, descendants, gone, statOf, table, type Proc } from "./runner/procs.ts";
import { exec, homeDir } from "./util.ts";
import { checkOutputs } from "./worktree/outputs.ts";
import { fetched } from "./worktree/remade.ts";

async function darwinUsers(paths: string[], checkout: string | undefined, uses: (value: string) => boolean, attached: (proc: Proc, env: string[]) => boolean): Promise<Proc[]> {
  const buf = new Uint8Array(ARGS_MAX);
  const procs = table();
  if (!procs.length) throw new Error("Could not check running processes");
  const roots = paths.filter(path => existsSync(path)).map(path => realpathSync(path));
  const worktree = checkout && existsSync(checkout) ? realpathSync(checkout) : undefined;
  const files = await output(["/usr/sbin/lsof", "-nP", "-u", String(process.getuid!()), "-Ffn0"]);
  const inside = new Set<number>();
  let pid = 0;
  for (const match of files.matchAll(/(?:^|\0\n)(?:p(\d+)|f(cwd|\d+)\0n([^\0]+))/g)) {
    if (match[1]) {
      pid = Number(match[1]);
      continue;
    }
    const file = match[3]!;
    if (roots.some(path => file === path || file.startsWith(`${path}/`)) ||
        (match[2] === "cwd" && worktree && (file === worktree || file.startsWith(`${worktree}/`)))) inside.add(pid);
  }
  return procs.filter(proc => {
    if (proc.pid <= 1 || proc.pid === process.pid || proc.zombie) return false;
    const env = darwinEnvOf(proc.pid, buf) ?? [];
    return (inside.has(proc.pid) || env.some(uses)) && !attached(proc, env);
  });
}

/** `users` but the helpers that never end by finishing, which nothing waits for: a tool's daemon with all it runs, and
 * Codex's own code-mode program. */
function working(users: Proc[], host?: Registration): Proc[] {
  const daemons = users.filter(proc => toolDaemon(proc.pid));
  const procs = daemons.length ? table() : [];
  const helpers = new Set(daemons.flatMap(proc => [proc, ...descendants(procs, proc.pid)]).map(proc => proc.pid));
  return users.filter(proc => !helpers.has(proc.pid) &&
    !(host && proc.ppid === host.pid && basename(argsAndEnv(proc.pid)[0][0] ?? "") === "codex-code-mode-host"));
}

/** Whether a program uses the scratch or home at `paths`, but the agent's own `host`. With `ended`, given once the agent
 * has ended for good, its helpers don't count (`working`): they end with it. */
export async function scratchBusy(paths: string[], drainMs = 0, checkout?: string, host?: Registration, ended = false): Promise<boolean> {
  if (!paths.length || (process.platform !== "linux" && process.platform !== "darwin")) return false;
  // TMP too: a browser's TMPDIR may be a short link to the folder TMP names (browser/short_tmp.ts).
  const vars = paths.flatMap(path => [`HOME=${path}`, `TMPDIR=${path}`, `TMP=${path}`]);
  const uses = (value: string) => /^(HOME|TMPDIR|TMP)=/.test(value) && vars.some(root => value === root || value.startsWith(`${root}/`));
  const attached = (proc: Proc, env: string[]) => {
    if (!host) return false;
    if (proc.pid === host.hostPid || proc.pid === host.pid) return true;
    const stdio = env.includes("FLEETD_STDIO_MCP=1") || env.includes("FLEETD_CODEX_MCP=1");
    if (!stdio && (proc.pgid !== host.pid || env.some(value => value.startsWith("HOME=") && uses(value)))) return false;
    return peerSession(proc.pid, new Map([[host.pid, host.marker]])).kind === "session";
  };
  if (process.platform === "darwin") {
    const users = await darwinUsers(paths, checkout, uses, attached);
    return users.length > 0 && (!drainMs || !(await gone(users, drainMs)) || await scratchBusy(paths, 0, checkout, host));
  }
  let users: Proc[] = [];
  const pids = (await readdir("/proc")).map(Number).filter(pid => pid > 1 && pid !== process.pid);
  for (let offset = 0; offset < pids.length; offset += 32) {
    await Promise.all(pids.slice(offset, offset + 32).map(async pid => {
      const env = await readFile(`/proc/${pid}/environ`, "utf8").catch(() => undefined);
      const values = env?.split("\0");
      if (!values?.some(uses)) return;
      const proc = statOf(pid);
      if (proc && !proc.zombie && !attached(proc, values)) users.push(proc);
    }));
    if (users.length && !drainMs && !ended) return true;
  }
  if (ended) users = working(users, host);
  return users.length > 0 && (!(await gone(users, drainMs)) || await scratchBusy(paths, 0, checkout, host, ended));
}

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
    const inspected = await exec(["docker", "inspect", "--format", "{{json .Mounts}}", ...ids], 30_000);
    // A container gone since the listing mounts nothing any more; any other failure may hide one that does.
    const why = inspected.error?.split("\n").slice(1).filter((line) => line.trim()) ?? [];
    const gone = new Set(why.map((line) => /^error(?: response from daemon)?: no such (?:object|container): (\S+)\s*$/i.exec(line)?.[1]));
    if (inspected.error && (!gone.size || [...gone].some((id) => !id || !ids.includes(id)))) throw new Error("Could not verify storage with docker");
    const rows = inspected.stdout.split("\n").filter((line) => line.trim());
    if (rows.length + gone.size !== ids.length) throw new Error("Incomplete Docker mount inventory");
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
  if (lstatSync(join(root, ".git/objects/info/alternates"), { throwIfNoEntry: false })) return false;
  if (await git("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")) return false;
  if ((await git("ls-files", "-vz", "--stage")).split("\0").some((line) => line && !/^H (100644|100755|120000) /.test(line))) return false;
  if (!(await git("for-each-ref", "--format=%(refname)", "refs/remotes")).trim()) return false;
  if (await git("rev-list", "-1", "HEAD", "--all", "--not", "--remotes")) return false;
  return !["worktrees", "rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "index.lock"].some((name) => existsSync(join(root, ".git", name)));
}

export async function protectStorage(path: string, checkout = false): Promise<string[]> {
  if (!existsSync(path)) return [];
  const real = realpathSync(path);
  if (mountedUnder(real, await mounts())) throw new Error(`Storage is mounted: ${path}`);
  const paths: string[] = [];
  const found = await output(["/usr/bin/find", real, "-xdev", "(", "-name", ".git", "-print0", "-prune", ")", "-o", "(", "-name", "HEAD", "-type", "f", "-print0", ")"]);
  if (found.includes("\ufffd")) throw new Error(`Could not verify repository paths in ${path}`);
  for (const entry of found.split("\0")) {
    if (!entry || (checkout && entry === join(real, ".git"))) continue;
    const root = dirname(entry);
    if (basename(entry) === "HEAD" && !existsSync(join(root, "objects"))) continue;
    if (basename(entry) === ".git" && await fetched(root)) continue;
    const outputs = basename(entry) === ".git" && await backedUp(root) ? await checkOutputs(root, path) : undefined;
    if (!outputs || outputs.held) throw new Error(`Storage holds a repository without a verified backup: ${root}`);
    for (const file of outputs.paths) paths.push(join(path, relative(real, file)));
  }
  return paths;
}
