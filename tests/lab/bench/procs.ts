// The bench's processes on the shared devbox: everything it starts is noted here, so a replay that ends, or the bench
// stopped, leaves nothing running behind. A replay's sandbox is a mount namespace of its own: every process in it is
// the replay's, the ones that left their parent too (a session's host), and none is anyone else's.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { descendants, stillRuns } from "../harness.ts";

/** Hubs, nodes and the bench's own long runs going now, by PID. */
const LIVE = new Set<number>();
/** The mount namespaces of the sandboxes going now. */
const SANDBOXES = new Set<string>();

export const track = (pid: number | undefined) => {
  if (pid !== undefined) LIVE.add(pid);
};
export const untrack = (pid: number | undefined) => {
  if (pid !== undefined) LIVE.delete(pid);
};
export const trackSandbox = (ns: string) => SANDBOXES.add(ns);
export const untrackSandbox = (ns: string) => SANDBOXES.delete(ns);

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
export const inNamespace = (ns: string): Array<number> =>
  ns === OWN
    ? []
    : fs
        .readdirSync("/proc")
        .filter((d) => /^\d+$/u.test(d))
        .map(Number)
        .filter((pid) => mountNamespace(pid) === ns);

const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Gone meanwhile.
  }
};

/** Kills `roots` with all they started, and every process in `namespaces`. */
export const killAll = (roots: Iterable<number>, namespaces: Iterable<string> = []) => {
  const pids = [...roots];
  const tree = pids.flatMap((pid) => descendants(pid));
  for (const pid of pids) kill(pid);
  for (const p of tree.filter(stillRuns)) kill(p.pid);
  for (const ns of namespaces) for (const pid of inNamespace(ns)) kill(pid);
};

/** Stops every replay's hub, node and sandbox, and the bench's own runs, now. */
export const stopAll = () => {
  killAll(LIVE, SANDBOXES);
  LIVE.clear();
  SANDBOXES.clear();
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
