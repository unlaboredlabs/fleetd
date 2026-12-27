// What an ended agent left running on the agents' Mac: a browser or a server that detached from its job, or whose job
// an older node forgot. A program is told by where it runs, never by its name: its working folder, or the program file
// itself, is in the agent's folder. It counts as the agent's only when launchd holds it (whatever started it is gone)
// or when it came from one that does. Any other (a person's editor or terminal looking into the folder, another agent's
// job) is left alone.
import { join, sep } from "node:path";
import { errnoName, exec, scrubbedEnv } from "../util.ts";

export type Program = { pid: number; parent: number; group: number; started: string; cwd?: string; file?: string };

const LSOF = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";

/** This user's programs, each with its working folder and its program file. */
export async function programs(): Promise<Program[]> {
  // Whole seconds, as ps gives them. A program started since the files were listed may have a listed one's pid.
  const listedAt = Math.floor(Date.now() / 1000) * 1000;
  const env = { ...scrubbedEnv(), LC_ALL: "C" };
  const files = await exec([LSOF, "-w", "-nP", "-a", "-u", String(process.getuid!()), "-d", "cwd,txt", "-Fpfn0"], 30_000, { env });
  const rows = await exec(["/bin/ps", "-A", "-o", "pid=,ppid=,pgid=,uid=,lstart="], 15_000, { env });
  if (rows.error) throw new Error(rows.error);
  const at = new Map<number, { cwd?: string; file?: string }>();
  let of: { cwd?: string; file?: string } = {};
  for (const line of files.stdout.split("\n")) {
    const pid = /^p(\d+)\0/.exec(line);
    if (pid) at.set(Number(pid[1]), (of = {}));
    const file = /^f(cwd|txt)\0n(\/[^\0]*)\0/.exec(line);
    // The first text file is the program itself, the others the libraries it loaded.
    if (file?.[1] === "cwd") of.cwd = file[2];
    else if (file) of.file ??= file[2];
  }
  return rows.stdout.split("\n").flatMap((line) => {
    const [, pid, parent, group, uid, started] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
    if (!started || Number(uid) !== process.getuid!() || Number(pid) === process.pid || !(Date.parse(started) < listedAt)) return [];
    return [{ pid: Number(pid), parent: Number(parent), group: Number(group), started, ...at.get(Number(pid)) }];
  });
}

/** Whether `program` runs in folder `dir`, a real path, there still or not. */
const runsIn = (dir: string) => (program: Program) =>
  [program.cwd, program.file].some((path) => path !== undefined && (path === dir || path.startsWith(dir + sep)));

/** The folders under `root` that programs run in, by name. */
export function foldersOf(all: Program[], root: string): Set<string> {
  const paths = all.flatMap((p) => [p.cwd, p.file]).filter((path) => path?.startsWith(root + sep));
  return new Set(paths.map((path) => path!.slice(root.length + 1).split(sep)[0]!));
}

/** The programs that ran on after agent `name`, whose folder is in `root`, and those in its folder that may be someone
 * else's: held by a program that still runs elsewhere, or with one foot in another agent's folder. `jobs`: the process
 * groups of jobs still running, whose programs are their own agents'. */
export function leftBy(all: Program[], root: string, name: string, jobs: Set<number>): { ours: Program[]; unsure: Program[] } {
  const inside = all.filter(runsIn(join(root, name)));
  const ours = new Set(inside.filter((p) => p.parent === 1 && !jobs.has(p.group) && foldersOf([p], root).size === 1));
  // A Set goes on to what is added while it is walked: the programs these started, and theirs.
  for (const parent of ours) for (const p of all) if (p.parent === parent.pid && !jobs.has(p.group)) ours.add(p);
  return { ours: [...ours], unsure: inside.filter((p) => !ours.has(p)) };
}

function signal(pid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, sig);
    return true;
  } catch (e) {
    if (errnoName(e) === "ESRCH") return false;
    throw e;
  }
}

/** Ends `these`: SIGTERM, then SIGKILL to those still there after `grace`. Whether all are gone. */
export async function endPrograms(these: Program[], list: () => Promise<Program[]>, grace: number): Promise<boolean> {
  const gone = async (within: number) => {
    for (const end = Date.now() + within; Date.now() < end; await Bun.sleep(100)) if (!these.some((p) => signal(p.pid, 0))) return true;
    return false;
  };
  for (const p of these) signal(p.pid, "SIGTERM");
  if (await gone(grace)) return true;
  // Their pids may be others' by now.
  const same = (await list()).filter((p) => these.some((t) => t.pid === p.pid && t.started === p.started));
  for (const p of same) signal(p.pid, "SIGKILL");
  these = same;
  return gone(3_000);
}
