// The bench's processes on the shared devbox: everything it starts is noted here, so a replay that ends, or the bench
// stopped, leaves nothing running behind. A replay's sandbox is a mount namespace of its own: every process in it is
// the replay's, the ones that left their parent too (a session's host), and none is anyone else's. So is every process
// working in a replay's dir: what the bench runs there outside the sandbox (a repo's check, whose tests can start
// processes that leave its tree) works nowhere else.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { descendants, stillRuns } from "../harness.ts";

/** Hubs, nodes and the bench's own long runs going now, by PID. */
const LIVE = new Set<number>();
/** The mount namespaces of the sandboxes going now. */
const SANDBOXES = new Set<string>();
/** The replays' dirs in use now. */
const DIRS = new Set<string>();

export const track = (pid: number | undefined) => {
  if (pid !== undefined) LIVE.add(pid);
};
export const untrack = (pid: number | undefined) => {
  if (pid !== undefined) LIVE.delete(pid);
};
export const trackSandbox = (ns: string) => SANDBOXES.add(ns);
export const untrackSandbox = (ns: string) => SANDBOXES.delete(ns);
export const trackDir = (dir: string) => DIRS.add(dir);
export const untrackDir = (dir: string) => DIRS.delete(dir);

/** A process's mount namespace (`mnt:[…]`), or undefined once it's gone. */
export const mountNamespace = (pid: number | "self"): string | undefined => {
  try {
    return fs.readlinkSync(`/proc/${pid}/ns/mnt`);
  } catch {
    return undefined;
  }
};
const OWN = mountNamespace("self");

/** Every process in the mount namespace `ns`; none for the bench's own (an unsandboxed replay's). */
export const inNamespace = (ns: string): Array<number> => (ns === OWN ? [] : pids().filter((pid) => mountNamespace(pid) === ns));

const pids = () =>
  fs
    .readdirSync("/proc")
    .filter((d) => /^\d+$/u.test(d))
    .map(Number);

/** Every process working in `dir` or under it, the dir deleted since too; never the bench itself. */
export const inDir = (dir: string): Array<number> =>
  pids().filter((pid) => {
    if (pid === process.pid) return false;
    let cwd: string;
    try {
      cwd = fs.readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/u, "");
    } catch {
      return false;
    }
    return cwd === dir || cwd.startsWith(`${dir}/`);
  });

const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Gone meanwhile.
  }
};

/** Kills `roots` with all they started, every process in `namespaces` and every one working in `dirs`. */
export const killAll = (roots: Iterable<number>, namespaces: Iterable<string> = [], dirs: Iterable<string> = []) => {
  const own = [...roots];
  const tree = own.flatMap((pid) => descendants(pid));
  for (const pid of own) kill(pid);
  for (const p of tree.filter(stillRuns)) kill(p.pid);
  for (const ns of namespaces) for (const pid of inNamespace(ns)) kill(pid);
  for (const dir of dirs) for (const pid of inDir(dir)) kill(pid);
};

/** Stops every replay's hub, node and sandbox, and the bench's own runs, now. */
export const stopAll = () => {
  killAll(LIVE, SANDBOXES, DIRS);
  LIVE.clear();
  SANDBOXES.clear();
  DIRS.clear();
};

/**
 * Runs `command` in `sh` without holding up the bench (its other replays wait on their hubs meanwhile), its output
 * appended to `log`: its exit code, or null when it ran past `timeoutMs` (it is killed then, with all it started).
 */
export const sh = (command: string, opts: { readonly cwd: string; readonly env: Record<string, string>; readonly log: string; readonly timeoutMs: number }): Promise<number | null> =>
  new Promise((resolve) => {
    const out = fs.openSync(opts.log, "a");
    const child = spawn("sh", ["-c", command], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", out, out] });
    fs.closeSync(out);
    track(child.pid);
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      if (child.pid !== undefined) killAll([child.pid]);
    }, opts.timeoutMs);
    const end = (code: number | null) => {
      clearTimeout(timer);
      untrack(child.pid);
      resolve(late ? null : code);
    };
    child.once("exit", (code) => end(code));
    child.once("error", () => end(null));
  });
