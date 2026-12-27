// What an ended agent left running on the agents' Mac: a browser or a server that detached from its job, or whose job
// an older node forgot. Whose a program is, is told by what started it, never by its name: each job is given its agent's
// folder in its environment, and what it starts inherits that, wherever it goes. macOS hides the environment of its own
// commands; such a one is told by its process group, while that is still a job's of the agent. It counts as left behind
// only when launchd holds it (whatever started it is gone) and it works in the agent's folder, in `/` or in a temporary
// folder: on purpose, one working in a person's own folder stays, since they may be using it on and off. Any other (a
// person's editor or server in the agent's folder, another agent's job, the Simulator app) is left alone.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { errnoName, exec, scrubbedEnv } from "../util.ts";

export type Program = {
  pid: number;
  parent: number;
  group: number;
  started: string;
  cwd?: string;
  file?: string;
  /** The folder of the agent whose job it came from. */
  agent?: string;
  /** Opened as an app, through macOS (`open -a Simulator`): its window may be anyone's by now. */
  app?: boolean;
  /** Started within this second: what is told of its pid may be an older program's, so it is never ended yet. */
  fresh?: true;
  /** The ports it listens on, and its open connections, each `<its port>><the other end's>`, and ` away` when that end
   * is on another computer. */
  listens?: number[];
  talks?: string[];
};

const LSOF = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
/** In every job's environment: its agent's folder (host.ts `jobEnv`). */
const AGENT_DIR = "FLEETD_MAC_DIR=";

const loadSysctl = () => dlopen("/usr/lib/libSystem.B.dylib", {
  sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
}).symbols.sysctl;
let sysctl: ReturnType<typeof loadSysctl> | undefined;

/** Program `pid`'s environment, each variable ending in a NUL; empty when the system doesn't show it. */
function environment(pid: number): string {
  if (process.platform !== "darwin") {
    try {
      return readFileSync(`/proc/${pid}/environ`, "latin1");
    } catch {
      return "";
    }
  }
  sysctl ??= loadSysctl();
  const [CTL_KERN, KERN_PROCARGS2] = [1, 49];
  const size = new BigUint64Array([1n << 20n]);
  const bytes = Buffer.alloc(Number(size[0]));
  if (sysctl(ptr(new Int32Array([CTL_KERN, KERN_PROCARGS2, pid])), 3, ptr(bytes), ptr(size), null, 0) !== 0) return "";
  // The number of arguments, the program's path, NULs, the arguments, then the environment.
  const text = bytes.toString("latin1", 4, Number(size[0]));
  let at = text.indexOf("\0");
  while (text[at] === "\0") at++;
  for (let args = bytes.readInt32LE(0); args > 0 && at > 0; args--) at = text.indexOf("\0", at) + 1;
  return at > 0 ? text.slice(at) : "";
}

/** What program `pid`'s environment says of its start: the agent's folder, a real path (the folder itself may be gone). */
function origin(pid: number): Pick<Program, "agent" | "app"> {
  const env = environment(pid).split("\0");
  const line = env.find((variable) => variable.startsWith(AGENT_DIR));
  if (!line) return {};
  const dir = Buffer.from(line.slice(AGENT_DIR.length), "latin1").toString("utf8");
  try {
    return { agent: join(realpathSync(dirname(dir)), basename(dir)), app: env.some((variable) => variable.startsWith("XPC_SERVICE_NAME=application.")) };
  } catch {
    return {};
  }
}

/** This user's programs, each with its working folder, its program file, its agent and its connections. */
export async function programs(): Promise<Program[]> {
  // Whole seconds, as ps gives them. A program started since the files were listed may have a listed one's pid.
  const listedAt = Math.floor(Date.now() / 1000) * 1000;
  const env = { ...scrubbedEnv(), LC_ALL: "C" };
  const files = await exec([LSOF, "-w", "-nP", "-d", "cwd,txt", "-iTCP", "-sTCP:LISTEN,ESTABLISHED", "-Fpfn0"], 30_000, { env });
  type Seen = Omit<Program, "pid" | "parent" | "group" | "started">;
  const at = new Map<number, Seen>();
  const own = new Set(Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((each) => each.address)));
  // The two ends of a connection within this computer may have different addresses of its.
  const here = (address: string) => address.startsWith("127.") || own.has(address.replace(/^\[|\]$/g, ""));
  let of: Seen = {};
  for (const line of files.stdout.split("\n")) {
    const pid = /^p(\d+)\0/.exec(line);
    if (pid) at.set(Number(pid[1]), (of = { ...origin(Number(pid[1])), listens: [], talks: [] }));
    // Linux marks a folder that was removed since.
    const [, fd, name] = /^f([^\0]*)\0n([^\0]*?)(?: \(deleted\))?\0/.exec(line) ?? [];
    // The first text file is the program itself, the others the libraries it loaded.
    if (fd === "cwd" && name!.startsWith("/")) of.cwd = name;
    else if (fd === "txt" && name!.startsWith("/")) of.file ??= name;
    // `*:8081`, or `127.0.0.1:8081->127.0.0.1:50312`.
    const [, host, port, far, peer] = (/^\d+$/.test(fd ?? "") && /^(\S*?):(\d+)(?:->(\S*):(\d+))?$/.exec(name!)) || [];
    if (peer) of.talks!.push(`${port}>${peer}${host === far || here(far!) ? "" : " away"}`);
    else if (port) of.listens!.push(Number(port));
  }
  // lsof ends with 1 whenever there was anything it couldn't look at.
  if (!at.get(process.pid)?.cwd) throw new Error(files.error ?? "lsof listed no programs");
  const rows = await exec(["/bin/ps", "-A", "-o", "pid=,ppid=,pgid=,uid=,lstart="], 15_000, { env });
  if (rows.error) throw new Error(rows.error);
  return rows.stdout.split("\n").flatMap((line) => {
    const [, pid, parent, group, uid, started] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
    if (!started || Number(uid) !== process.getuid!() || Number(pid) === process.pid) return [];
    const fresh = Date.parse(started) < listedAt ? {} : { fresh: true as const };
    return [{ pid: Number(pid), parent: Number(parent), group: Number(group), started, ...at.get(Number(pid)), ...fresh }];
  });
}

/** Whether `program` runs in folder `dir`, a real path, there still or not. */
const runsIn = (dir: string) => (program: Program) =>
  [program.cwd, program.file].some((path) => path !== undefined && (path === dir || path.startsWith(dir + sep)));

/** Whether `program` works in no one's folder: `/`, or the system's or the user's temporary one. */
function adrift({ cwd }: Program): boolean {
  if (!cwd || cwd === "/") return cwd === "/";
  return ["/tmp", "/var/tmp", tmpdir()].some((temp) => existsSync(temp) && `${cwd}/`.startsWith(realpathSync(temp) + sep));
}

/** The folders under `root` that programs run in or came from, by name. */
export function foldersOf(all: Program[], root: string): Set<string> {
  const paths = all.flatMap((p) => [p.cwd, p.file, p.agent]).filter((path) => path?.startsWith(root + sep));
  return new Set(paths.map((path) => path!.slice(root.length + 1).split(sep)[0]!));
}

/** The programs agent `name`, whose folder is in `root`, left running, and those that may be someone else's: nothing
 * shows that a job of the agent started them, a program still runs that holds them, they work in another's folder,
 * or they were opened as an app from outside the agent's.
 * `jobs`: the process groups of other agents' jobs still running, and `own` those of the agent's. `ofJob`: whether a
 * program is in the process group of a job the agent had. */
export function leftBy(all: Program[], root: string, name: string, jobs: Set<number>, ofJob: (p: Program) => boolean = () => false, own = new Set<number>()): { ours: Program[]; unsure: Program[] } {
  all = all.filter((p) => !p.fresh);
  const dir = join(root, name);
  const inside = runsIn(dir);
  const from = (p: Program) => (p.agent === undefined ? ofJob(p) : p.agent === dir);
  const left = (p: Program) => p.parent === 1 && !jobs.has(p.group) && from(p) && (inside(p) || (adrift(p) && !p.app)) && [...foldersOf([p], root)].every((folder) => folder === name);
  const ours = new Set(all.filter((p) => own.has(p.group) || left(p)));
  // A Set goes on to what is added while it is walked: the programs these started, and theirs.
  for (const parent of ours) for (const p of all) if (p.parent === parent.pid && !jobs.has(p.group)) ours.add(p);
  return { ours: [...ours], unsure: all.filter((p) => !ours.has(p) && (inside(p) || p.agent === dir)) };
}

/** Those of `these` that something else is connected to: at a port they listen on, or at one they no longer do while the
 * other end is on this computer, listed or not. Being connected to another's server doesn't count: that one loses
 * nothing. */
export function inUse(all: Program[], these: Program[]): Program[] {
  const others = all.filter((p) => !these.includes(p));
  const [own, outside] = [these, others].map((list) => ({ talks: new Set(list.flatMap((p) => p.talks ?? [])), listens: new Set(list.flatMap((p) => p.listens ?? [])) })) as [Ends, Ends];
  return these.filter((p) => (p.talks ?? []).some((talk) => {
    const [port, peer, away] = talk.split(/[> ]/) as [string, string, string?];
    if (!away && own.talks.has(`${peer}>${port}`)) return false;
    return own.listens.has(Number(port)) || (!away && !outside.listens.has(Number(peer)));
  }));
}
type Ends = { talks: Set<string>; listens: Set<number> };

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
