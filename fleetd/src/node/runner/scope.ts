// Each session's host in a transient systemd scope of its own, on Linux when
// the user's systemd manager answers. Without one a host shares the node's cgroup, and the node unit's stop
// (KillMode=mixed) kills it, and its agent, with the node: an update or a restart cut every agent off mid-step. In a
// scope of its own a host outlives the node, and the next node re-adopts it. One build the kernel kills for memory
// also lands in that one scope, which has `OOMPolicy=continue`, rather than failing the node's whole unit.
//
// All agents together have a memory cap (`memoryCap`): the machine's memory less a reserve for the system, the hub and
// the node, and its swap the same way. The reserve is a quarter of the machine, at least 4 GB and at most half: on the
// devbox the hub (2 GB at most since Nov 10), the node (4.8 GB) and the system (3.9 GB) together peak near 11 GB with
// some 30 agents, and what a node needs grows with the agents its machine fits, while a 16 GB laptop must still fit one
// build (10.6 GB, a build slot's size). On 2026-11-21 one agent's `bun` grew to 58 GB of the devbox's 59 GB before the
// kernel killed it.
//
// Each session's scope has limits of its own below that, so one that runs away meets them before the others feel it:
// its memory (`sessionCap`, half the machine) and its processes and threads (`tasksMax`). Until 2026-12-25 a session's
// memory cap was the shared one and its tasks had no limit: a `git clone` that started itself over and over reached
// 1,250 processes and 37 GB in two minutes, the shared cap was full, and there the kernel killed the largest process of
// any agent, eight times over, never one of the small gits. What an ordinary session needs, on the devbox: of 9,996
// scopes in the week before, half peaked under 0.6 GB, 99% under 7.2 GB and 99.9% under 24 GB, page cache included,
// which the cap takes back first; the most tasks of 30 live sessions were 753. The clone took all agents together from
// some 2,000 tasks to 10,506, so it now ends, whole, at some 18 GB. At its memory cap the kernel kills the session's
// largest process. Either way the agent is told why (./host/memory.ts).
//
// Per-session caps alone still let many agents together exhaust the machine: on 2026-12-11 concurrent mobile builds
// (several sessions peaking at 8-20 GB each, Gradle/Ninja spawning 120+ clang++ processes) plus 4-6 unscoped Android
// emulators in the node's own cgroup (23 GB peak) drove the devbox to 58.6/59 GB RAM, 8/8 GB swap and load 295, stalling
// the node, cloudflared and tailscaled for ~5 minutes with no single scope crossing 44.6 GB. Every agent scope, heavy
// run (../heavy_slots.ts), held browser and local Android emulator now runs in one shared user slice (`AGENTS_SLICE`)
// configured with the same aggregate memory and swap caps plus a CPU quota (`sliceCpuQuota`) that leaves 1/8 of the
// cores for the system, the hub and the node.
//
// `systemd-run --scope` moves itself into the new scope and then execs the command, so the host keeps the pid and the
// session the node gave it. A scope never fails a session: when systemd-run doesn't start the host, the session starts
// again without one (`spawnScoped`), scopes stay off until the next check (`RECHECK_MS`), and the node says so once.
// Without a user manager (macOS, a container, a node started by hand outside a login session) sessions start in the
// node's own cgroup.
import { type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, totalmem } from "node:os";
import { basename, delimiter, join } from "node:path";
import { nowIso } from "../util.ts";
import { signal, statOf, unkept } from "./procs.ts";

/** Shared systemd user slice that holds every agent scope, heavy run, held browser and local emulator under one cap. */
export const AGENTS_SLICE = "fleetd-agents.slice";
/** Env override for the shared slice name: empty string disables slice configuration (used by tests so they never
 * rewrite the live machine's `fleetd-agents.slice`). */
export const AGENTS_SLICE_ENV = "FLEETD_AGENTS_SLICE";
/** Lower scheduling weight than the default 100 of `fleetd-node.service` and system services. */
export const SLICE_CPU_WEIGHT = 50;
/** Short quota period so throttled threads wait milliseconds, not 100 ms (heavy_slots.ts `PERIOD`). */
export const SLICE_QUOTA_PERIOD = "10ms";

/** Which shared slice name this process uses: `AGENTS_SLICE` by default, `undefined` when `FLEETD_AGENTS_SLICE=""`. */
export function agentsSlice(env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env[AGENTS_SLICE_ENV];
  if (raw === undefined) return AGENTS_SLICE;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Relative cgroup path segments systemd creates for a slice name: `fleetd-agents.slice` nests at
 * `fleetd.slice/fleetd-agents.slice`. */
export function sliceCgroupPath(slice: string): string[] {
  const stem = slice.endsWith(".slice") ? slice.slice(0, -".slice".length) : slice;
  const parts = stem.split("-").filter(Boolean);
  return parts.map((_, i) => `${parts.slice(0, i + 1).join("-")}.slice`);
}

/** Count of CPUs in a Linux CPU list (`0-31`, `0-3,8,10-11`), or undefined if unparseable. */
export function countCpuList(text: string): number | undefined {
  let count = 0;
  for (const part of text.trim().split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) return undefined;
    const lo = Number(m[1]);
    const hi = m[2] === undefined ? lo : Number(m[2]);
    if (hi < lo) return undefined;
    count += hi - lo + 1;
  }
  return count > 0 ? count : undefined;
}

/** This machine's real CPU count, never clamped by the caller's own cgroup `CPUQuota`: under Bun `os.availableParallelism()`
 * follows the caller's `cpu.max`, so a probe inside a 4-CPU heavy slot would see 4 instead of 32 and throttle the whole
 * machine's slice. Reads the root cgroup's cpuset or online CPUs first, then `os.cpus().length`. */
export function machineCores(): number {
  if (process.platform === "linux") {
    for (const path of ["/sys/fs/cgroup/cpuset.cpus.effective", "/sys/devices/system/cpu/online"]) {
      try {
        const n = countCpuList(readFileSync(path, "utf8"));
        if (n !== undefined) return n;
      } catch {}
    }
  }
  return cpus().length || availableParallelism();
}

/** systemd-run reaches the user manager through these, and a session's environment starts empty. */
const BUS_VARS = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const;
/** How long a probe may take before the node counts scopes as unavailable. */
const PROBE_TIMEOUT_MS = 5_000;
/** How long systemd-run may take to set up a session's scope and exec the host before the session starts without one. */
export const START_TIMEOUT_MS = 5_000;
/** While scopes are off, how often the node checks again whether they work. */
export const RECHECK_MS = 10 * 60_000;

/** How to start a session in a scope of its own on this machine. */
export type Scope = {
  /** `systemd-run`, as found on the node's PATH. */
  program: string;
  /**
   * The node's own unit when it runs as one (`fleetd-node.service`). A scope `PartOf=` it stops with the node; a
   * session host's scope (`hostScope`) is not, so it outlives the node.
   */
  nodeUnit?: string;
  /** `OOMPolicy=continue` on the scope; an older systemd that can't set it on a scope still gets a scope. */
  oomContinue: boolean;
  /** The session's memory cap (`sessionCap`), in bytes; a systemd that can't set it still gets a scope. */
  memory?: Cap;
  /** The processes and threads the session may have at once (`tasksMax`). */
  tasks?: number;
  /** Shared user slice (`AGENTS_SLICE`) that caps every agent workload together; absent where slice properties aren't supported. */
  slice?: string;
  /** The properties applied to `slice`, for the startup log. */
  sliceProps?: string[];
  /** The node's `BUS_VARS`, added to the session's environment. */
  env: Record<string, string>;
};

/** A session's memory cap: `MemoryMax=` and `MemorySwapMax=`, in bytes. */
export type Cap = { max: number; swapMax: number };

/** The least the reserve keeps for the rest of the machine. */
export const MIN_RESERVE = 4 * 1024 ** 3;

/** What a session leaves of `total` bytes for the rest of the machine: a quarter, at least `MIN_RESERVE`, at most half. */
export const reserve = (total: number) => Math.min(Math.max(total / 4, MIN_RESERVE), total / 2);

/** The cap of all agents together on a machine with `memory` bytes of memory and `swap` of swap: each less its reserve. */
export const memoryCap = (memory: number, swap: number): Cap => ({ max: Math.floor(memory - reserve(memory)), swapMax: Math.floor(swap - reserve(swap)) });

/** What one session may always hold where the machine has it: one build at its largest (10.6 GB) and the agent itself. */
export const MIN_SESSION = 12 * 1024 ** 3;

/** The cap of each session of such a machine: half its memory, at least `MIN_SESSION`, never above all agents' own. */
export function sessionCap(memory: number, swap: number): Cap {
  const all = memoryCap(memory, swap);
  return { max: Math.min(all.max, Math.max(MIN_SESSION, Math.floor(memory / 2))), swapMax: all.swapMax };
}

/** The processes and threads a session, or a heavy run beside it, may have at once on `cores` CPUs: 128
 * for each, as programs start threads by the CPU, and at least 4,096. */
export const tasksMax = (cores: number) => Math.max(4096, cores * 128);

/** The kernel's own limit (`TasksMax=`) is this many times `tasksMax`: room in which the command that went past that is
 * ended (./host/memory.ts) before the kernel refuses anything. A Bun program (the session's host, claude) that is refused
 * a thread aborts, and with it the session: in 4 of 6 trials where the two limits were one. */
export const TASKS_ROOM = 2;

/** The CPUs every agent workload in `AGENTS_SLICE` may use together, of `cores`: leaves `Math.ceil(cores / 8)` for the
 * system, the hub and the node (as `heavy_slots.ts` `reservedCpus` and `load/index.ts` `agentsFit` leave them).
 * Undefined on a 1-CPU machine, where no CPU can be held back. */
export function sliceCpuQuota(cores: number): number | undefined {
  const reserved = Math.ceil(cores / 8);
  return cores > reserved ? cores - reserved : undefined;
}

/** Property lists tried in order on `AGENTS_SLICE` via `systemctl --user set-property --runtime`: strictest first, down
 * to memory-only for older systemd managers that refuse CPU quota or swap properties on a user slice. */
export function slicePropertyTries(cap: Cap, cpus: number | undefined): string[][] {
  const mem = [`MemoryMax=${cap.max}`, `MemorySwapMax=${cap.swapMax}`];
  const tries: string[][] = [];
  if (cpus !== undefined) {
    tries.push([...mem, `CPUQuota=${cpus * 100}%`, `CPUQuotaPeriodSec=${SLICE_QUOTA_PERIOD}`, `CPUWeight=${SLICE_CPU_WEIGHT}`]);
    tries.push([...mem, `CPUQuota=${cpus * 100}%`, `CPUWeight=${SLICE_CPU_WEIGHT}`]);
  } else {
    tries.push([...mem, `CPUWeight=${SLICE_CPU_WEIGHT}`]);
  }
  tries.push(mem, [`MemoryMax=${cap.max}`]);
  return tries;
}

/** Configures `slice` at runtime with the most complete cap from `slicePropertyTries` that `systemctl --user` accepts.
 * Returns the properties applied, or undefined if none succeeded. */
export async function configureSlice(
  systemctl: string,
  slice: string,
  cap: Cap,
  cpus: number | undefined,
  env: Record<string, string>,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<string[] | undefined> {
  const fullEnv = { ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}), ...env };
  for (const props of slicePropertyTries(cap, cpus)) {
    try {
      const proc = Bun.spawn([systemctl, "--user", "set-property", "--runtime", slice, ...props], {
        env: fullEnv,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
      const code = await proc.exited;
      clearTimeout(timer);
      if (code === 0 && proc.signalCode === null) return props;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** This machine's swap, in bytes, from `/proc/meminfo`; 0 where it can't be read. */
export function swapTotal(meminfo = readMeminfo()): number {
  const kb = /^SwapTotal:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  return kb === undefined ? 0 : Number(kb) * 1024;
}

const readMeminfo = () => {
  try {
    return readFileSync("/proc/meminfo", "utf8");
  } catch {
    return "";
  }
};

/** A session host's scope: not `PartOf=` the node's unit, so stopping or restarting the node leaves the session running. */
export const hostScope = (scope: Scope): Scope => ({
  program: scope.program,
  oomContinue: scope.oomContinue,
  ...(scope.memory ? { memory: scope.memory } : {}),
  ...(scope.tasks !== undefined ? { tasks: scope.tasks } : {}),
  ...(scope.slice !== undefined ? { slice: scope.slice } : {}),
  ...(scope.sliceProps !== undefined ? { sliceProps: scope.sliceProps } : {}),
  env: scope.env,
});

/** `systemd-run`'s own arguments, up to and including the `--` before the command. */
function scopeArgs(scope: Scope, sessionId: string): string[] {
  const args = ["--user", "--scope", "--collect", "--quiet", `--description=fleetd agent ${sessionId}`];
  if (scope.slice !== undefined) args.push(`--slice=${scope.slice}`);
  if (scope.oomContinue) args.push("--property=OOMPolicy=continue");
  if (scope.memory) args.push(`--property=MemoryMax=${scope.memory.max}`, `--property=MemorySwapMax=${scope.memory.swapMax}`);
  if (scope.tasks !== undefined) args.push(`--property=TasksMax=${scope.tasks * TASKS_ROOM}`);
  if (scope.nodeUnit !== undefined) args.push(`--property=PartOf=${scope.nodeUnit}`, `--property=Before=${scope.nodeUnit}`);
  args.push("--");
  return args;
}

/** The program and argv that start `binary args…` for a session: as is, or through `systemd-run` in a scope of its own. */
export function command(binary: string, args: string[], scope: Scope | undefined, sessionId: string): [string, string[]] {
  if (!scope) return [binary, args];
  return [scope.program, [...scopeArgs(scope, sessionId), binary, ...args]];
}

/** Makes the child for a program, its argv and the scope used (its `env` goes into the child's environment). */
export type Build = (program: string, argv: string[], scope: Scope | undefined) => ChildProcess;

/**
 * Starts a session's process with the child `build` makes: through `scope` when there is one, and again without it when
 * systemd-run didn't start `binary` (it couldn't be run, exited, or hadn't exec'd within `timeoutMs`). Returns the
 * child and, after such a fallback, why the scope failed.
 */
export async function spawnScoped(
  scope: Scope | undefined,
  binary: string,
  args: string[],
  sessionId: string,
  build: Build,
  timeoutMs = START_TIMEOUT_MS,
): Promise<{ child: ChildProcess; failed?: string }> {
  let failed: string | undefined;
  if (scope) {
    const [program, argv] = command(binary, args, scope, sessionId);
    if (!existsSync(program)) failed = `systemd-run could not be run: ${program} is gone`;
    else {
      const spawner = readComm("thread-self");
      const child = build(program, argv, scope);
      const why = await execOf(child, binary, spawner, timeoutMs);
      if (why === undefined) return { child };
      child.kill("SIGKILL");
      failed = why;
    }
  }
  const [program, argv] = command(binary, args, undefined, sessionId);
  return { child: build(program, argv, undefined), ...(failed !== undefined ? { failed } : {}) };
}

const readComm = (pid: number | string) => {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8");
  } catch {
    return "";
  }
};

/**
 * Waits until `child`, systemd-run started from a thread named `spawner`, has set up its scope and exec'd `binary`:
 * undefined then, else why not. systemd-run moves itself into the new scope and only then execs, so a child in a scope
 * the node isn't in is handed over; so is one whose `/proc/<pid>/exe` is `binary` already, and a zombie (no exe left)
 * whose last `comm` is binary's, so a command that ran and exited at once still counts as started.
 */
async function execOf(child: ChildProcess, binary: string, spawner: string, timeoutMs: number): Promise<string | undefined> {
  let error: string | undefined;
  let status: string | undefined;
  child.once("error", (e) => (error = e.message));
  child.once("exit", (code, signal) => (status = signal ? `signal: ${signal}` : `exit status: ${code}`));
  // Bun's spawn reports a program it couldn't run on the next tick, with no pid.
  await Bun.sleep(0);
  const pid = child.pid;
  if (error !== undefined || pid === undefined) return `systemd-run could not be run: ${error ?? "no pid"}`;
  let target = binary;
  try {
    target = realpathSync(binary);
  } catch {}
  const own = readCgroup("self");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // Whether it exited, then what it runs: a zombie's name is final, but one read first may predate an exec right
    // before the exit.
    const gone = exited(pid);
    if (inScope(readCgroup(pid), own) || handedOver(readExe(pid), readComm(pid), target, spawner)) return undefined;
    if (gone || status !== undefined) return status !== undefined ? `systemd-run ${status}` : "systemd-run exited";
    if (Date.now() >= deadline) return `systemd-run had not started the session after ${timeoutMs / 1000} s`;
    await Bun.sleep(2);
  }
}

const readCmdline = (pid: number | string) => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "latin1");
  } catch {
    return "";
  }
};

/**
 * Waits until a `Bun.spawn` child started through `scope` has moved into a new scope or exec'd past `scope.program`:
 * undefined when handed over (or when `scope` itself still works, meaning `binary` ran and exited on its own), else
 * the reason `systemd-run` failed. Never treats a signal kill (e.g. cgroup OOM SIGKILL) or an exit of `binary` itself
 * as a scope failure.
 */
export async function scopedHandover(
  child: { pid: number; exitCode: number | null; signalCode: string | number | null },
  scope: Scope,
  binary: string,
  timeoutMs = START_TIMEOUT_MS,
): Promise<string | undefined> {
  const pid = child.pid;
  let target = binary;
  try {
    target = realpathSync(binary);
  } catch {}
  let scopeExe = scope.program;
  try {
    scopeExe = realpathSync(scope.program);
  } catch {}
  let ownExe = "";
  try {
    ownExe = realpathSync(process.execPath);
  } catch {}
  const scopeComm = basename(scope.program).slice(0, 15);
  const spawner = readComm("thread-self").trimEnd();
  const own = readCgroup("self");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const gone = exited(pid) || child.exitCode !== null || child.signalCode !== null;
    const cg = readCgroup(pid);
    const exe = readExe(pid);
    const comm = readComm(pid).trimEnd();
    if (inScope(cg, own) || handedOver(exe, comm, target, spawner)) return undefined;
    // A fake systemd-run script in tests stays in the same cgroup, and a #! script target (or one that execs another
    // binary like sleep) has a different exe than `target`: once the process has moved past our spawner, agentSpawn's
    // shell wrapper and scope.program itself, systemd-run has handed over.
    if (exe !== "" && exe !== ownExe && exe !== scopeExe && comm !== spawner && comm !== scopeComm) {
      const cmdline = readCmdline(pid);
      if (!cmdline.includes(scope.program) && !cmdline.includes("oom_score_adj")) return undefined;
    }
    if (gone) {
      // Killed by a signal (e.g. SIGKILL from cgroup OOM) or `scope` still starts `true`: systemd-run worked and the
      // target itself failed, so never disable scopes or retry unscoped.
      if (child.signalCode !== null || (await starts(scope))) return undefined;
      return child.exitCode !== null ? `systemd-run exit status: ${child.exitCode}` : "systemd-run exited";
    }
    if (Date.now() >= deadline) return `systemd-run had not started the session after ${timeoutMs / 1000} s`;
    await Bun.sleep(2);
  }
}

/** Whether process `pid` has exited, from `/proc/<pid>/stat`, without reaping it. One that's gone counts. */
function exited(pid: number): boolean {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return true;
  }
  // `pid (comm) state …`, and comm may hold a `)`.
  const state = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[0];
  return state === "Z" || state === "X";
}

const readCgroup = (pid: number | string) => {
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch {
    return "";
  }
};

/** Whether the cgroup at `path` is the scope of one of `sessions`, or a heavy run's: what systemd wrote of it when it
 * was made, in a file it keeps in memory. Asking `systemctl` held the node's one thread up while the disk was busy. */
function fleetdScope(path: string, sessions: ReadonlySet<string>, includeHeavy = true): boolean {
  const uid = process.getuid!();
  if (!path.includes(`/user@${uid}.service/`)) return false;
  let unit: string;
  try {
    unit = readFileSync(join(process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`, "systemd/transient", basename(path)), "utf8");
  } catch {
    return false;
  }
  const about = /^Description=fleetd (?:agent (.+)|heavy run)$/m.exec(unit);
  return about !== null && (about[1] === undefined ? includeHeavy : sessions.has(about[1]));
}

export const scopePath = (pid: number) => /^0::(\/.*\/run-[^/]+\.scope)$/m.exec(readCgroup(pid))?.[1];

export function killHostScope(path: string | undefined, session: string): void {
  if (path && path !== scopePath(process.pid)) drainScope(path, session);
}

export function drainOwnHostScope(session: string): void {
  const path = scopePath(process.pid);
  if (path) drainScope(path, session);
}

function drainScope(path: string, session: string): void {
  if (process.platform !== "linux" || !/\/run-[^/]+\.scope$/.test(path)) return;
  const dir = `/sys/fs/cgroup${path}`;
  if (!existsSync(dir) || !fleetdScope(path, new Set([session]), false)) return;
  const signalled = new Map<number, number | undefined>();
  for (;;) {
    let members: number[];
    try {
      members = readFileSync(`${dir}/cgroup.procs`, "utf8").split("\n").map(Number).filter((pid) => pid > 1);
    } catch {
      return;
    }
    const found = unkept(members.filter((pid) => pid !== process.pid).flatMap((pid) => statOf(pid) ?? []));
    if (!found.length) return;
    if (found.length === members.length) {
      try {
        writeFileSync(`${dir}/cgroup.kill`, "1");
        return;
      } catch {}
    }
    const fresh = found.filter(({ pid, start }) => !signalled.has(pid) || signalled.get(pid) !== start);
    if (!fresh.length) return;
    signal(fresh, "SIGKILL", (proc) => scopePath(proc.pid) === path);
    for (const proc of fresh) signalled.set(proc.pid, proc.start);
  }
}

export function sessionCgroups(sessions: ReadonlySet<string>) {
  if (process.platform !== "linux") return () => true;
  const own = readCgroup("self");
  const ours = new Map<string, boolean>();
  return ({ pid }: { pid: number }) => {
    const group = readCgroup(pid);
    if (!group || !own) return false;
    if (group === own) return true;
    const path = /^0::(\/.+\.scope)$/m.exec(group)?.[1];
    if (!path) return false;
    if (!ours.has(path)) ours.set(path, fleetdScope(path, sessions));
    return ours.get(path)!;
  };
}

/** Whether a process whose cgroup file reads `cgroup` sits in a scope that the node, reading `own`, isn't in. */
export function inScope(cgroup: string, own: string): boolean {
  const path = (c: string) => c.split("\n").find((l) => l.startsWith("0::"))?.slice(3) ?? "";
  const mine = path(cgroup);
  return mine.endsWith(".scope") && mine !== path(own);
}

const readExe = (pid: number) => {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return "";
  }
};

/**
 * Whether a child whose `/proc` reads `exe` and `comm` has exec'd `target` (a real path): its exe is it, or, once its
 * exe is gone (a zombie), its name is target's (the kernel keeps 15 bytes) and not `spawner`'s, which a child reads as
 * right after a spawn. Before the exec it runs the agent wrapper's shell (oom.ts) or systemd-run.
 */
export function handedOver(exe: string, comm: string, target: string, spawner: string): boolean {
  if (exe !== "") return exe === target;
  const c = comm.trimEnd();
  return c !== "" && c === basename(target).slice(0, 15) && c !== spawner.trimEnd();
}

/**
 * The unit the node runs as in its user manager, from `/proc/self/cgroup`'s cgroup v2 line, e.g.
 * `0::/user.slice/user-1000.slice/user@1000.service/app.slice/fleetd-node.service`. Undefined outside a user manager's
 * service: a system unit can't be named from a `--user` scope.
 */
export function ownUnit(cgroup = readCgroup("self")): string | undefined {
  const path = cgroup
    .split("\n")
    .find((l) => l.startsWith("0::"))
    ?.slice(3);
  if (path === undefined) return undefined;
  const parts = path.split("/");
  const manager = parts.findIndex((p) => p.startsWith("user@") && p.endsWith(".service"));
  if (manager < 0) return undefined;
  const last = parts.at(-1);
  return parts.length - 1 > manager && last?.endsWith(".service") ? last : undefined;
}

/** Whether scopes work here, as of when the node last checked. */
export type Probed = { scope?: Scope; at: number; checking: boolean };

/** Scopes are off and were last checked `RECHECK_MS` ago or more: check again. */
export const due = (p: Probed, now: number) => p.scope === undefined && !p.checking && now - p.at >= RECHECK_MS;

let probed: Probed | undefined;
let first: Promise<Scope | undefined> | undefined;

/**
 * This machine's way to scope sessions: `systemd-run --user --scope` must actually start a command. The first call
 * probes (the node starts one at its start). While scopes are off, a call `RECHECK_MS` after the last check starts a
 * new one in the background.
 */
export async function current(): Promise<Scope | undefined> {
  if (!probed) {
    first ??= probe().then((scope) => {
      log(undefined, scope, "");
      probed = { ...(scope ? { scope } : {}), at: Date.now(), checking: false };
      return scope;
    });
    return first;
  }
  if (due(probed, Date.now())) {
    probed.checking = true;
    void probe().then((scope) => settle(scope, ""));
    return undefined;
  }
  return probed.scope;
}

/** systemd-run didn't start a session (`why`): sessions start without a scope until the next check. */
export function failed(why: string): void {
  settle(undefined, why);
}

function settle(scope: Scope | undefined, why: string): void {
  log(probed?.scope, scope, why);
  probed = { ...(scope ? { scope } : {}), at: Date.now(), checking: false };
}

/** Says so when scopes come or go, once each time. */
function log(before: Scope | undefined, now: Scope | undefined, why: string): void {
  if (!before && now) {
    console.log(
      `${nowIso()} INFO each session runs in a systemd scope of its own {"nodeUnit":${JSON.stringify(now.nodeUnit ?? null)},"slice":${JSON.stringify(now.slice ?? null)},"sliceProps":${JSON.stringify(now.sliceProps ?? null)},"oomContinue":${now.oomContinue},"memoryMax":${now.memory?.max ?? null},"memorySwapMax":${now.memory?.swapMax ?? null},"tasksMax":${now.tasks ?? null}}`,
    );
  } else if (before && !now) {
    console.warn(`${nowIso()} WARN sessions start without a systemd scope until the next check in ${RECHECK_MS / 60_000} min: ${why}`);
  }
}

const findOnPath = (name: string) =>
  (process.env.PATH ?? "")
    .split(delimiter)
    .filter((d) => d !== "")
    .map((d) => join(d, name))
    .find((bin) => existsSync(bin));

async function probe(): Promise<Scope | undefined> {
  if (process.platform !== "linux") return undefined;
  const program = findOnPath("systemd-run");
  if (!program) return undefined;
  const env: Record<string, string> = {};
  for (const k of BUS_VARS) if (process.env[k] !== undefined) env[k] = process.env[k] as string;
  const nodeUnit = ownUnit();
  // An older systemd may refuse a property on a scope or slice: the most it takes wins, and a bare scope still keeps
  // the node alive.
  const cap = memoryCap(totalmem(), swapTotal());
  const own = sessionCap(totalmem(), swapTotal());
  const cores = machineCores();
  const targetSlice = agentsSlice();
  const systemctl = targetSlice ? findOnPath("systemctl") : undefined;
  const sliceProps =
    targetSlice && systemctl ? await configureSlice(systemctl, targetSlice, cap, sliceCpuQuota(cores), env) : undefined;
  const slices: (string | undefined)[] = targetSlice && sliceProps ? [targetSlice, undefined] : [undefined];
  const tries: Scope[] = [];
  for (const slice of slices)
    for (const memory of [own, undefined])
      for (const oomContinue of [true, false]) {
        const props: Scope = {
          program,
          oomContinue,
          ...(memory ? { memory } : {}),
          tasks: tasksMax(cores),
          ...(slice !== undefined ? { slice, ...(sliceProps ? { sliceProps } : {}) } : {}),
          env,
        };
        if (nodeUnit !== undefined) tries.push({ ...props, nodeUnit });
        tries.push(props);
      }
  for (const scope of tries) if (await starts(scope)) return scope;
  return undefined;
}

/** Whether `systemd-run` starts `true` in a scope as `scope` would start a session, within `PROBE_TIMEOUT_MS`. */
async function starts(scope: Scope): Promise<boolean> {
  const [program, args] = command("true", [], scope, "probe");
  try {
    const proc = Bun.spawn([program, ...args], {
      env: { ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}), ...scope.env },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const timer = setTimeout(() => proc.kill("SIGKILL"), PROBE_TIMEOUT_MS);
    const code = await proc.exited;
    clearTimeout(timer);
    return code === 0 && proc.signalCode === null;
  } catch {
    return false;
  }
}
