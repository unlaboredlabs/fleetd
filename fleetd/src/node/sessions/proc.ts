// What sessions of a node that went away left running: a recorded claude
// with its tool children, and the browsers and servers of sessions' scratch dirs. A process is known by pid plus
// start time, so a pid the kernel has since reused is never signalled.
import { join, sep } from "node:path";
import { leadSocketPath } from "../lead/index.ts";
import { SESSION_MARKER } from "../runner/claude.ts";
import { argsAndEnv, dedupe, descendants, gone, markerSession, signal, statOf, table, unkept, type Proc } from "../runner/procs.ts";
import { sessionCgroups } from "../runner/scope.ts";

/** After SIGTERM, how long a leftover gets to go before SIGKILL. */
const ORPHAN_GRACE_MS = 2_000;
/** After SIGKILL, how long to wait for the swept processes to be gone. */
const KILL_WAIT_MS = 2_000;

/** Where a process of a screen or a session lives under the node's home: the sessions' scratch dirs (an agent's own
 * headless Chrome keeps its profile there) and the browser pool's profiles. */
export const orphanRoots = (home: string): [string, string] => [join(home, "tmp"), join(home, "browser", "profiles")];

const under = (dir: string, roots: string[]) => roots.some((root) => dir.startsWith(`${root}${sep}`) && dir.length > root.length + 1);

function browserProfile(args: string[], roots: string[]): boolean {
  let profile: string | undefined;
  for (let i = 0; i < args.length && profile === undefined; i++) {
    if (args[i]!.startsWith("--user-data-dir=")) profile = args[i]!.slice("--user-data-dir=".length);
    else if (args[i] === "--user-data-dir") profile = args[i + 1];
  }
  return profile !== undefined && under(profile, roots);
}

function sessionOf(env: string[]): string | undefined {
  const prefix = `${SESSION_MARKER}=`;
  const marker = env.find((v) => v.startsWith(prefix));
  return marker && markerSession(marker.slice(prefix.length));
}

/** Stops what sessions and screens of a node that went away left running, with everything they started: as the node
 * starts, before any session of its own runs, no live session owns them (the Oct 26 headless Chrome, its profile
 * under a session's scratch dir, ran on for days). SIGTERM first, SIGKILL to those still there after the grace. Never
 * a process of a session the node re-adopted (`adopted`): one under its host, or one carrying its marker. Both are read
 * from the same look at the process table the orphans come from: re-adopted sessions run on while the node starts, and
 * a process one started after an earlier look (a test's CLI, a box's bootstrap, on Nov 22) was taken for an orphan and
 * got SIGTERM. `known`: which of the sessions some process names are this node's. How many it found. Linux only: elsewhere a process's environment can't be read here. */
export async function killOrphans(
  home: string,
  { hosts, sessions: adopted, known: knownOf }: { hosts: number[]; sessions: Set<string>; known: (sessions: string[]) => Promise<Set<string>> },
  graceMs = ORPHAN_GRACE_MS,
): Promise<number> {
  if (process.platform !== "linux") return 0;
  const roots = orphanRoots(home);
  const socket = `${NODE_SOCK}${leadSocketPath(home)}`;
  const known = await knownOf([...new Set(table().flatMap((p) => (p.zombie ? [] : (sessionOf(argsAndEnv(p.pid)[1]) ?? []))))]);
  const allowed = sessionCgroups(new Set([...known].filter((session) => !adopted.has(session))));
  const procs = table();
  const live = new Set(hosts.flatMap((host) => [host, ...descendants(procs, host).map((p) => p.pid)]));
  const spared = (p: Proc, session: string | undefined) => p.pid === process.pid || live.has(p.pid) || (session !== undefined && adopted.has(session));
  // A dev server a share link keeps outlives its node too (../runner/kept.ts).
  const found = unkept(
    procs.filter((p) => {
      if (p.zombie) return false;
      const [args, env] = argsAndEnv(p.pid);
      const session = sessionOf(env);
      if (spared(p, session)) return false;
      const node = env.find((v) => v.startsWith(NODE_SOCK));
      const local = node === undefined ? env.some((v) => v.startsWith(`TMPDIR=${roots[0]}${sep}`)) : node === socket;
      const marked = local && session !== undefined && known.has(session);
      return (marked || browserProfile(args, roots)) && allowed(p);
    }),
  );
  const count = found.length;
  const tree = dedupe([...found, ...found.flatMap((p) => descendants(procs, p.pid))]);
  const all = unkept(tree.filter((p) => allowed(p) && !spared(p, sessionOf(argsAndEnv(p.pid)[1]))));
  if (!all.length) return 0;
  signal(all, "SIGTERM", allowed);
  if (!(await gone(all, graceMs))) signal(all, "SIGKILL", allowed);
  return count;
}

/** The variable each spawn's environment names its node by: the node's socket (sessions/index.ts sets it). */
const NODE_SOCK = "FLEETD_NODE_SOCK=";

/** The live processes whose marker names `session`, spawned by the node at `nodeSock`. A session id is only its hub's:
 * another node on the machine (a second hub's, a test's) may run a session of the same id, whose processes are never
 * this node's to stop. One with no node named (a spawn from before nodes named themselves) counts as this node's. */
function spawnedFor(procs: Proc[], session: string, nodeSock: string): Proc[] {
  return procs.filter((p) => {
    if (p.pid === process.pid || p.zombie) return false;
    const env = argsAndEnv(p.pid)[1];
    const node = env.find((v) => v.startsWith(NODE_SOCK));
    return sessionOf(env) === session && (node === undefined || node === `${NODE_SOCK}${nodeSock}`);
  });
}

/** What session `session` left: claude's descendants while claude (`root`) is still the recorded process, and every
 * process carrying a marker of any of the session's spawns by the node at `nodeSock`, which also finds tool children
 * orphaned when claude died. */
function sweep(root: number | undefined, session: string, nodeSock: string): Proc[] {
  const procs = table();
  return unkept(dedupe([...(root ? descendants(procs, root) : []), ...spawnedFor(procs, session, nodeSock).filter((p) => p.pid !== root)]));
}

/** Stops what session `session` left running when the node at `nodeSock` went away: SIGTERM to claude and the members
 * of its process group in the session's cgroups, SIGKILL after `graceMs`, then SIGKILL to every swept process. The
 * sweep comes before each signal, because once claude is gone its children can no longer be found by ppid. claude
 * itself is signalled only while `pid` still has the recorded start time. */
export async function killRecorded(pid: number, started: string, session: string, nodeSock: string, graceMs: number): Promise<void> {
  if (process.platform !== "linux") return;
  const allowed = sessionCgroups(new Set([session]));
  const recorded = pid > 1 ? statOf(pid) : undefined;
  const root = recorded && !recorded.zombie && String(recorded.start) === started && allowed(recorded) ? recorded : undefined;
  let swept = sweep(root?.pid, session, nodeSock).filter(allowed);
  if (root === undefined && !swept.length) return;
  console.warn(`${new Date().toISOString()} WARN stopping claude processes left from before the node restarted {"pid":${pid},"sessionId":"${session}","leftover":${swept.length}}`);
  if (root !== undefined) {
    signal([root, ...swept.filter((p) => p.pgid === root.pid)], "SIGTERM", allowed);
    const exited = await gone([root], graceMs);
    swept = dedupe([...swept, ...sweep(exited ? undefined : root.pid, session, nodeSock).filter(allowed)]);
    if (!exited) signal([root], "SIGKILL", allowed);
  }
  signal(swept, "SIGKILL", allowed);
  await gone(swept, KILL_WAIT_MS);
}
