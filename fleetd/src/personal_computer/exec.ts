// Command execution, detached-descendant termination, and file access on the person's own computer.
// Runs in the person's real `$HOME` with their login shell `PATH` and tools, masks known secrets in output,
// and marks every spawned command (`FLEETD_PC_RUN_ID`, and an open mark file) so Stop kills both the process group AND
// any detached / `setsid` / double-forked descendants. Pure Node APIs only.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Masker } from "../node/mask.ts";
import {
  PC_FETCH_CHUNK_BYTES,
  PC_FETCH_FILE_BYTES,
  PC_OUTPUT_BYTES,
  PC_READ_FILE_BYTES,
  PC_WRITE_FILE_BYTES,
} from "../shared/personal_computer.ts";

/** Environment variable stamped on every command run so Stop and command cleanup can kill even detached descendants. */
export const PC_RUN_ENV_KEY = "FLEETD_PC_RUN_ID";
/** Environment variable stamped on every command started by a client instance so Stop/quit can sweep all of them. */
export const PC_CLIENT_ENV_KEY = "FLEETD_PC_CLIENT_ID";

/** Resolves `~`, `~/...`, relative paths (against `homeDir`), or absolute paths on this computer without stripping whitespace from filenames. */
export function resolveHomePath(rawPath: string, homeDir = homedir()): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return join(homeDir, rawPath.slice(2));
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(homeDir, rawPath);
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Chooses the person's real login shell so commands inherit their login `PATH` and installed tools. */
export function selectLoginShell(): { shell: string; argsFor: (command: string) => string[] } {
  const candidates = [
    process.env.SHELL,
    ...(process.platform === "darwin" ? ["/bin/zsh", "/bin/bash", "/bin/sh"] : ["/bin/bash", "/bin/zsh", "/bin/sh"]),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  const shell = candidates.find(isExecutable) ?? "/bin/sh";
  const base = basename(shell);
  const argsFor = (command: string): string[] => {
    if (base === "zsh" || base === "bash" || base === "fish" || base === "ksh") {
      return ["-l", "-c", command];
    }
    return ["-l", "-c", command];
  };
  return { shell, argsFor };
}

// Every command also holds a small file open as fd 3, which what it starts inherits. The environment alone isn't
// enough: macOS hides it for Apple's own programs (`sleep`, `perl`, `zsh`), and a program can clear it (`env -i`).
// Only a holder that can write to it counts: that one inherited it, while a file scanner opens it to read.
const MARK_PREFIX = "fleetd-pc-";
const markPart = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 32);

/** The mark files of the commands with this run or client id, or of all. */
function markFiles(id: string): string[] {
  const part = id === "" ? "" : markPart(id);
  try {
    const dir = realpathSync(tmpdir());
    return readdirSync(dir)
      .filter((name) => name.startsWith(MARK_PREFIX) && name.includes(part))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** Added to the name of a mark whose command has ended (`dropMarks`). */
const ENDED = "-ended";

/**
 * Drops the marks of commands that have ended. On a Mac the mark of one that left something `unclear` stays: without
 * it that would look like the only other command's, and that one's Stop would end it. `dropOldMarks` drops it later.
 */
function dropMarks(files: string[], unclear = false): void {
  for (const file of files) {
    try {
      if (!unclear) rmSync(file, { force: true });
      else if (!file.endsWith(ENDED)) renameSync(file, file + ENDED);
    } catch {
      // A file left behind is no reason to lose the command's result.
    }
  }
}

/** A command's stdout and stderr, which find what still holds them: Python closes fd 3 for what it starts, but not these. */
type Outputs = {
  /** Linux: what the shell's fd 1 and 2 point to (`socket:[…]`). */
  links: string[];
  /** macOS: our own ends' fds, asked for each time, as a closed one's number is used again. */
  fds: () => number[];
};

/** A command's name: its mark file's, and on Linux its scope's. */
const runName = (runId: string, clientId = "") => `${MARK_PREFIX}${markPart(clientId)}-${markPart(runId)}`;

// On Linux the shell waits for a line before it starts, so `outputsOf` sees its fd 1 and 2 before the command can move
// them. If the app ends first, the command never runs. It then has the person's systemd put it in a scope of its own,
// which nothing it starts can leave by itself: that finds even what cut every other tie, and the mark file says so. Where
// there is no such systemd the command runs without. bash where there is one: dash drops exported functions.
const IN_SCOPE = "scope";
/** The scopes a process was seen in: the command can write to its mark file too. */
const scopesSeen = new Set<string>();
function waitThenRun(name: string, shell: string, args: string[]): [string, string[]] {
  const bash = ["/bin/bash", "/usr/bin/bash"].find(isExecutable);
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  const script = `read -r _ || exit
if [ -S "$1/bus" ] && DBUS_SESSION_BUS_ADDRESS="unix:path=$1/bus" busctl --user --timeout=2 call org.freedesktop.systemd1 \
  /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit "ssa(sv)a(sa(sv))" "${name}.scope" fail \
  2 PIDs au 1 $$ CollectMode s inactive-or-failed 0 >/dev/null 2>&1 </dev/null 3>&-
then
  n=0
  until grep -q "${name}" /proc/$$/cgroup || [ $n = 500 ]; do n=$((n + 1)); sleep 0.002; done
  [ $n = 500 ] || printf ${IN_SCOPE} >&3
fi
shift
exec "$0" "$@" </dev/null`;
  const rest = ["-c", script, shell, runtimeDir, ...args];
  return bash ? [bash, ["--posix", ...rest]] : ["/bin/sh", rest];
}

function outputsOf(child: ReturnType<typeof spawn>): Outputs {
  const links: string[] = [];
  if (process.platform === "linux") {
    for (const fd of [1, 2]) {
      try {
        const link = readlinkSync(`/proc/${child.pid}/fd/${fd}`);
        // Only a socket: a file may be one that others hold too.
        if (link.startsWith("socket:[")) links.push(link);
      } catch {
        // The shell has already ended.
      }
    }
  }
  const fds = () =>
    [child.stdout, child.stderr].flatMap((stream) => {
      const fd = (stream as { _handle?: { fd?: number } | null } | null)?._handle?.fd;
      return fd !== undefined && fd >= 0 ? [fd] : [];
    });
  return { links, fds };
}

/** Whether this Linux process holds one of these outputs, or one of these mark files open for writing. */
function holdsOnLinux(pid: number, marks: string[], links: string[]): boolean {
  if (marks.length === 0 && links.length === 0) return false;
  // Every fd: a shell can move what it was given to another one (`exec 9>&1 >/dev/null`).
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const link = readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (links.includes(link)) return true;
      if (!marks.includes(link)) continue;
      const flags = /^flags:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8"))?.[1];
      if ((parseInt(flags ?? "0", 8) & (fsConstants.O_WRONLY | fsConstants.O_RDWR)) !== 0) return true;
    } catch {
      // Not open, or the process has ended.
    }
  }
  return false;
}

/** The same on macOS, for every process at once. An output is a socket pair: our end names the other end's address. */
function holdersOnMac(marks: string[], ownFds: number[]): number[] {
  if (marks.length === 0 && ownFds.length === 0) return [];
  const args = ["-F", "pfadn", ...(ownFds.length > 0 ? ["-U"] : []), ...(marks.length > 0 ? ["--", ...marks] : [])];
  const { stdout } = spawnSync("/usr/sbin/lsof", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 3000 });
  const open: Record<string, string>[] = [];
  let pid = "";
  for (const line of (stdout ?? "").split("\n")) {
    if (line[0] === "p") pid = line.slice(1);
    else if (line[0] === "f") open.push({ p: pid, f: line.slice(1) });
    else if (line !== "") open.at(-1)![line[0]!] = line.slice(1);
  }
  const outputs = open.filter((o) => Number(o.p) === process.pid && ownFds.includes(Number(o.f))).map((o) => o.n?.replace(/^->/, ""));
  return open
    .filter((o) => (o.d !== undefined && outputs.includes(o.d)) || (marks.includes(o.n ?? "") && /[wu]/.test(o.a ?? "")))
    .map((o) => Number(o.p));
}

/** What macOS knows of a process, from `macProcesses.node` in the app (build/macProcesses.c). */
export type MacProcess = {
  pid: number;
  ppid: number;
  /** Given at the fork, never again to another, and only ever growing. */
  id: number;
  version: number;
  /** The `version` of what started it, kept when that one ends. */
  startedBy: number;
  /** The app macOS holds responsible for it, whatever it has cut. */
  app: number;
  path: string;
};

const CRASH_REPORTER = "Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler";

function macProcesses(): MacProcess[] {
  try {
    const { resourcesPath = "" } = process as { resourcesPath?: string };
    const all = (createRequire(import.meta.url)(join(resourcesPath, "macProcesses.node")) as { list(): MacProcess[] }).list();
    // The app's own crash reporter cuts its ties too, as any Chromium's does. It ends with what it watches.
    const crashReporter = join(realpathSync(resourcesPath), "..", CRASH_REPORTER);
    return all.filter((p) => p.path !== crashReporter);
  } catch {
    return [];
  }
}

const newestId = (all: MacProcess[]) => all.reduce((newest, p) => Math.max(newest, p.id), 0);

/**
 * On a Mac: what the commands that began at `began` started and that has lost its parent, in the app `self` is in.
 * `others` is when the app's other commands began. One that is newer than another command too may be that one's,
 * so it is only `unclear`. Undefined when macOS doesn't tell: an old one, or a copy of the app started from a terminal.
 */
export function macOrphans(
  all: MacProcess[],
  began: number,
  others: number[],
  self: { pid: number; ppid: number } = process,
): { pids: number[]; unclear: boolean } | undefined {
  const app = all.find((p) => p.pid === self.pid)?.app;
  const launchd = all.find((p) => p.pid === 1);
  if (began <= 0 || !launchd?.version || app === undefined || (app !== self.pid && app !== self.ppid)) return undefined;
  // What launchd started, macOS's own services for the app among them, is no command's.
  const orphans = all.filter((p) => p.app === app && p.pid !== app && p.ppid === 1 && p.id > began && p.startedBy !== launchd.version);
  const mine = orphans.filter((p) => p.startedBy !== 0 && others.every((id) => id > p.id));
  return { pids: mine.map((p) => p.pid), unclear: mine.length < orphans.length };
}

/** What a mark file holds: on a Mac when its command began, on Linux `IN_SCOPE` once it is in one. */
function readMark(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
const beganAt = (file: string) => Number(readMark(file));

/** On a Mac: drops the marks `dropMarks` kept, once nothing is left that could be of their commands. */
function dropOldMarks(all: MacProcess[]): void {
  dropMarks(
    markFiles("").filter((file) => {
      const left = file.endsWith(ENDED) ? macOrphans(all, beganAt(file), []) : undefined;
      return left?.pids.length === 0 && !left.unclear;
    }),
  );
}

/** `macOrphans` of the commands with these mark files. */
function orphansOnMac(marks: string[]): ReturnType<typeof macOrphans> {
  if (marks.length === 0) return undefined;
  const others = markFiles("").filter((file) => !marks.includes(file));
  return macOrphans(macProcesses(), Math.min(...marks.map(beganAt)), others.map(beganAt));
}

type Found = {
  pids: number[];
  /** Whether it also sees what cut every tie: on Linux by the command's scope, on a Mac by what macOS knows. */
  sawAll: boolean;
  /** Whether something is there that may be this command's or another's. */
  unclear: boolean;
};

/**
 * Finds every live PID carrying `<key>=<value>` in its environment, or holding its mark file or `outputs` (even processes
 * that called `setsid()` or double-forked).
 */
function findTaggedPids(key: string, value: string, outputs?: Outputs): Found {
  const needle = `${key}=${value}`;
  const found = new Set<number>();
  const self = process.pid;
  const parent = process.ppid;
  const add = (pid: number) => {
    if (pid !== self && pid !== parent && pid > 1) found.add(pid);
  };
  const childrenOf = new Map<number, number[]>();
  const isChild = (pid: number, ppid: number) => childrenOf.set(ppid, [...(childrenOf.get(ppid) ?? []), pid]);
  // What the found ones started themselves: node closes fd 3 for its children. The set grows while it is walked.
  const withChildren = (sawAll: boolean, unclear = false): Found => {
    for (const pid of found) childrenOf.get(pid)?.forEach(add);
    return { pids: [...found], sawAll, unclear };
  };

  const marks = markFiles(value);
  if (process.platform === "linux") {
    const part = markPart(value);
    let entries: string[] = [];
    try {
      entries = readdirSync("/proc");
    } catch {
      return withChildren(false);
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === self || pid === parent || pid <= 1) continue;
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const [state, ppid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        isChild(pid, Number(ppid));
        if (state === "Z") continue;
        const scope = readFileSync(`/proc/${pid}/cgroup`, "utf8").split(`/${MARK_PREFIX}`)[1];
        if (scope?.includes(part)) {
          add(pid);
          scopesSeen.add(MARK_PREFIX + scope.split(".scope")[0]);
          continue;
        }
        // Not readable for another user's.
        const envRaw = readFileSync(`/proc/${pid}/environ`, "utf8");
        if (envRaw.split("\0").includes(needle) || holdsOnLinux(pid, marks, outputs?.links ?? [])) add(pid);
      } catch {
        // Process exited or owned by another user.
      }
    }
    return withChildren(marks.length > 0 && marks.every((file) => readMark(file) === IN_SCOPE && scopesSeen.has(basename(file))));
  }

  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ps", ["eww", "-ax", "-o", "pid=,ppid=,command="], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 3000,
      });
      for (const line of out.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        const ppid = Number(match[2]);
        isChild(pid, ppid);
        if (!line.includes(needle)) continue;
        // Verify token boundary around `<key>=<value>`.
        const idx = line.indexOf(needle);
        const before = idx > 0 ? line[idx - 1] : " ";
        const after = idx + needle.length < line.length ? line[idx + needle.length] : " ";
        if ((before === " " || before === "\t") && (after === " " || after === "\t" || after === "\r" || after === "\n")) {
          add(pid);
        }
      }
    } catch {
      // Ignore ps failure; process-group kill still runs.
    }
    holdersOnMac(marks, outputs?.fds() ?? []).forEach(add);
    const orphans = orphansOnMac(marks);
    orphans?.pids.forEach(add);
    return withChildren(orphans !== undefined, orphans?.unclear);
  }

  return withChildren(false);
}

/** Finds every live PID carrying `FLEETD_PC_RUN_ID=<runId>` (even processes that called `setsid()` or double-forked). */
export function findRunPids(runId: string): number[] {
  return findTaggedPids(PC_RUN_ENV_KEY, runId).pids;
}

/** Finds every live PID carrying `FLEETD_PC_CLIENT_ID=<clientId>`. */
export function findClientPids(clientId: string): number[] {
  return findTaggedPids(PC_CLIENT_ENV_KEY, clientId).pids;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen !== -1 && stat[closeParen + 2] === "Z") return false;
    } catch {
      return false;
    }
  }
  return true;
}

function sendSignalSafe(target: number, sig: NodeJS.Signals): void {
  try {
    process.kill(target, sig);
  } catch {
    // Already dead or inaccessible.
  }
}

const delay = (ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));

/** How a kill went. */
export type Ended = {
  /** Whether there was anything to end. */
  found: boolean;
  /** Whether all of it is gone for certain, what had cut every tie included. */
  sure: boolean;
  /** Whether something is left that may be this command's or another's. */
  unclear?: boolean;
};

/** Sends SIGTERM to what `find` finds, and to the group of `rootPid`; waits briefly, then SIGKILLs survivors. */
async function endAll(find: () => Found, rootPid?: number): Promise<Ended> {
  let targets: number[] = [];
  let found = false;
  let sawAll = false;
  let unclear = false;
  const look = (): number[] => {
    const now = find();
    found ||= now.pids.length > 0;
    sawAll ||= now.sawAll;
    unclear = now.unclear;
    return now.pids;
  };
  const signalPass = (sig: NodeJS.Signals): number[] => {
    // Those found before stay targets: one whose parent has ended since may not be found again.
    const pids = new Set<number>([...targets.filter(isPidAlive), ...look()]);
    if (rootPid !== undefined && rootPid > 1) {
      sendSignalSafe(-rootPid, sig);
      pids.add(rootPid);
    }
    for (const pid of pids) {
      sendSignalSafe(pid, sig);
    }
    return [...pids];
  };

  const anyAlive = (): boolean => {
    if (targets.some(isPidAlive)) return true;
    try {
      // The command's own group, whatever its members hold.
      if (rootPid !== undefined && rootPid > 1 && process.kill(-rootPid, 0)) return true;
    } catch {
      // The group is empty.
    }
    return false;
  };
  const gone = (): Ended => ({ found, sure: sawAll && !unclear, unclear });

  targets = signalPass("SIGTERM");
  // Nothing but the ended shell itself: nothing is left that could have started more.
  if (targets.every((pid) => pid === rootPid) && !anyAlive()) return gone();
  const deadline = Date.now() + 250;
  while (Date.now() < deadline) {
    if (!anyAlive() && look().length === 0) return gone();
    await delay(25);
  }

  // Second scan catches grandchildren spawned while SIGTERM was being delivered.
  targets = signalPass("SIGKILL");
  const killDeadline = Date.now() + 600;
  while (Date.now() < killDeadline) {
    if (!anyAlive() && look().length === 0) return gone();
    await delay(20);
  }
  // Such as one that became another user's.
  return { found, sure: false, unclear };
}

/**
 * Terminates a running command AND every process it started, including detached / `setsid` / double-forked
 * descendants carrying `FLEETD_PC_RUN_ID=<runId>`.
 */
export function killRunTree(rootPid: number | undefined, runId: string, outputs?: Outputs): Promise<Ended> {
  return endAll(() => findTaggedPids(PC_RUN_ENV_KEY, runId, outputs), rootPid);
}

/**
 * Terminates any remaining live processes carrying `FLEETD_PC_CLIENT_ID=<clientId>`.
 * Used by switch-off, app quit and after a crashed helper to sweep anything left behind with this client's tag.
 */
export async function killClientRuns(clientId: string): Promise<Ended> {
  const ended = await endAll(() => findTaggedPids(PC_CLIENT_ENV_KEY, clientId));
  // A crashed helper's would make later commands look like they ran beside its own.
  dropMarks(markFiles(clientId), ended.unclear);
  return ended;
}

export type RunPersonalCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  stoppedByPerson?: boolean;
  error?: string;
};

export type RunningPersonalCommand = {
  promise: Promise<RunPersonalCommandResult>;
  stop: (byPerson?: boolean) => Promise<Ended>;
};

/** Runs one command in the person's login shell and real `$HOME` with output caps, secret masking, and clean Stop. */
export function runPersonalCommand(opts: {
  runId: string;
  clientId?: string;
  command: string;
  cwd?: string;
  timeoutSec: number;
  homeDir?: string;
}): RunningPersonalCommand {
  const homeDir = opts.homeDir ?? homedir();
  const cwd = opts.cwd ? resolveHomePath(opts.cwd, homeDir) : homeDir;
  try {
    const st = statSync(cwd);
    if (!st.isDirectory()) {
      return {
        promise: Promise.resolve({
          stdout: "",
          stderr: "",
          exitCode: null,
          timedOut: false,
          truncated: false,
          error: `Working directory is not a folder: ${cwd}`,
        }),
        stop: async () => ({ found: false, sure: true }),
      };
    }
  } catch (err) {
    return {
      promise: Promise.resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        truncated: false,
        error: `Cannot open working directory ${cwd}: ${(err as Error).message}`,
      }),
      stop: async () => ({ found: false, sure: true }),
    };
  }

  const { shell, argsFor } = selectLoginShell();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    [PC_RUN_ENV_KEY]: opts.runId,
    ...(opts.clientId !== undefined ? { [PC_CLIENT_ENV_KEY]: opts.clientId } : {}),
  };

  // Without a mark file (a full disk, a temp folder it can't use) the command still runs, found by its environment alone.
  const name = runName(opts.runId, opts.clientId);
  const markFile = join(tmpdir(), name);
  let mark: number | undefined;
  try {
    mark = openSync(markFile, "wx", 0o600);
    // On a Mac it says when the command began, for `macOrphans`.
    if (process.platform === "darwin") {
      const all = macProcesses();
      writeSync(mark, String(newestId(all)));
      dropOldMarks(all);
    }
  } catch {}
  const dropMark = (unclear?: boolean) => dropMarks(mark === undefined ? [] : [markFile], unclear);

  let child: ReturnType<typeof spawn> | undefined;
  let outputs: Outputs | undefined;
  let stoppedByPerson = false;
  let stoppedByLead = false;
  let timedOut = false;
  let truncated = false;
  let finished = false;
  let stopPromise: Promise<Ended> | undefined;

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;

  const appendCapped = (chunks: Buffer[], current: number, chunk: Buffer): number => {
    if (current >= PC_OUTPUT_BYTES) {
      truncated = true;
      return current;
    }
    const remaining = PC_OUTPUT_BYTES - current;
    if (chunk.length > remaining) {
      chunks.push(chunk.subarray(0, remaining));
      truncated = true;
      return PC_OUTPUT_BYTES;
    }
    chunks.push(chunk);
    return current + chunk.length;
  };

  const stop = (byPerson = true): Promise<Ended> => {
    if (byPerson) stoppedByPerson = true;
    else stoppedByLead = true;
    if (!stopPromise) stopPromise = killRunTree(child?.pid, opts.runId, outputs);
    return stopPromise;
  };

  const promise = new Promise<RunPersonalCommandResult>((resolveResult) => {
    try {
      const waits = process.platform === "linux";
      const [file, args] = waits ? waitThenRun(name, shell, argsFor(opts.command)) : [shell, argsFor(opts.command)];
      child = spawn(file, args, {
        cwd,
        env,
        detached: true,
        stdio: [waits ? "pipe" : "ignore", "pipe", "pipe", mark ?? "ignore"],
      });
      outputs = outputsOf(child);
      // It may have been ended already.
      child.stdin?.on("error", () => {});
      child.stdin?.end("\n");
    } catch (err) {
      finished = true;
      dropMark();
      resolveResult({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        truncated: false,
        error: `Failed to start shell ${shell}: ${(err as Error).message}`,
      });
      return;
    } finally {
      if (mark !== undefined) closeSync(mark);
    }

    const timer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      void killRunTree(child?.pid, opts.runId, outputs);
    }, Math.max(1, opts.timeoutSec) * 1000);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stoppedByPerson) return;
      stdoutBytes = appendCapped(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stoppedByPerson) return;
      stderrBytes = appendCapped(stderrChunks, stderrBytes, chunk);
    });

    const finalize = (exitCode: number | null, error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      // Always end anything left behind carrying this run's mark when the command finishes
      // (a long command that should outlive its call uses the `background: true` option).
      const waitKill = stopPromise ?? killRunTree(child?.pid, opts.runId);
      void waitKill.catch(() => undefined).then((ended) => {
        dropMark(ended?.unclear);
        if (stoppedByPerson) {
          resolveResult({
            stdout: "",
            stderr: "",
            exitCode: null,
            timedOut: false,
            truncated: false,
            stoppedByPerson: true,
          });
          return;
        }
        const masker = new Masker();
        const rawOut = Buffer.concat(stdoutChunks).toString("utf8");
        const rawErr = Buffer.concat(stderrChunks).toString("utf8");
        resolveResult({
          stdout: stoppedByLead ? "" : masker.text(rawOut),
          stderr: stoppedByLead ? "" : masker.text(rawErr),
          exitCode: stoppedByLead ? null : exitCode,
          timedOut: stoppedByLead ? false : timedOut,
          truncated: stoppedByLead ? false : truncated,
          ...(error !== undefined && !stoppedByLead ? { error } : {}),
        });
      });
    };

    child.on("error", (err) => {
      finalize(null, err.message);
    });
    child.on("close", (code) => {
      finalize(code);
    });
  });

  return { promise, stop };
}

function utf8LeadBytes(lead: number): number {
  if ((lead & 0x80) === 0) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
}

/**
 * Returns the largest prefix length of `buf` that ends on a complete UTF-8 character boundary.
 * Returns `0` when the only character in `buf` starts at byte 0 and needs more bytes than `buf.length`.
 */
function completeUtf8PrefixLength(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let i = buf.length - 1;
  while (i >= 0 && buf.length - i <= 4 && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  if (i < 0) return buf.length;
  const expected = utf8LeadBytes(buf[i]!);
  const have = buf.length - i;
  return have < expected ? i : buf.length;
}

function isLikelyBinary(buf: Buffer, allowLeadingContinuation = false): boolean {
  if (buf.includes(0)) return true;
  if (buf.length === 0) return false;
  let start = 0;
  if (allowLeadingContinuation) {
    while (start < buf.length && start < 3 && (buf[start]! & 0xc0) === 0x80) {
      start++;
    }
  }
  if (start >= buf.length) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(start));
    return false;
  } catch {
    return true;
  }
}

const NON_REGULAR_OPEN_CODES = new Set(["EISDIR", "ENXIO", "EOPNOTSUPP"]);

function openRegularForRead(
  resolved: string,
  verb: "read" | "open",
): { fd: number; totalBytes: number } | { error: string } {
  try {
    const st = statSync(resolved);
    if (!st.isFile()) return { error: `Not a regular file: ${resolved}` };
  } catch (err) {
    return { error: `Cannot ${verb} ${resolved}: ${(err as Error).message}` };
  }
  let fd: number | undefined;
  try {
    fd = openSync(resolved, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      try {
        closeSync(fd);
      } catch {}
      return { error: `Not a regular file: ${resolved}` };
    }
    return { fd, totalBytes: fst.size };
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && NON_REGULAR_OPEN_CODES.has(code)) {
      return { error: `Not a regular file: ${resolved}` };
    }
    return { error: `Cannot ${verb} ${resolved}: ${(err as Error).message}` };
  }
}

export type ReadPersonalFileResult = {
  content?: string;
  bytesRead?: number;
  totalBytes?: number;
  truncated?: boolean;
  nextOffset?: number;
  binary?: boolean;
  error?: string;
};

/** Reads UTF-8 text from a file on this computer, capping at `PC_READ_FILE_BYTES` and masking known secrets. */
export function readPersonalFile(opts: {
  path: string;
  offset?: number;
  limit?: number;
  homeDir?: string;
}): ReadPersonalFileResult {
  const resolved = resolveHomePath(opts.path, opts.homeDir);
  const opened = openRegularForRead(resolved, "read");
  if ("error" in opened) return { error: opened.error };
  const { fd, totalBytes } = opened;

  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const maxBytes = Math.max(1, Math.min(Math.floor(opts.limit ?? PC_READ_FILE_BYTES), PC_READ_FILE_BYTES));

  let bytesRead = 0;
  let slice: Buffer = Buffer.alloc(0);
  try {
    if (offset >= totalBytes) {
      return { content: "", bytesRead: 0, totalBytes, truncated: false };
    }
    const toRead = Math.min(maxBytes, totalBytes - offset);
    const buf = Buffer.allocUnsafe(toRead);
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, offset + bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
    slice = buf.subarray(0, bytesRead);

    // Never split a multi-byte UTF-8 character across chunk boundaries: back up to the last complete character
    // so this chunk decodes cleanly without U+FFFD and the next chunk starts on a valid lead byte. If `limit`
    // is smaller than the single UTF-8 character at `offset` (1-3 bytes), read the remaining 1-3 bytes so that
    // whole character is returned cleanly instead of breaking or losing bytes.
    if (offset + bytesRead < totalBytes) {
      const completeLen = completeUtf8PrefixLength(slice);
      if (completeLen > 0 && completeLen < slice.length) {
        slice = slice.subarray(0, completeLen);
        bytesRead = completeLen;
      } else if (completeLen === 0 && slice.length > 0) {
        const needed = utf8LeadBytes(slice[0]!);
        if (needed > bytesRead && offset + needed <= totalBytes) {
          const fullChar = Buffer.allocUnsafe(needed);
          slice.copy(fullChar, 0);
          let extraRead = bytesRead;
          while (extraRead < needed) {
            const n = readSync(fd, fullChar, extraRead, needed - extraRead, offset + extraRead);
            if (n === 0) break;
            extraRead += n;
          }
          slice = fullChar.subarray(0, extraRead);
          bytesRead = extraRead;
        }
      }
    }
  } catch (err) {
    return { error: `Cannot read ${resolved}: ${(err as Error).message}` };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }

  if (isLikelyBinary(slice, offset > 0)) {
    return {
      binary: true,
      totalBytes,
      error: `File appears to be binary (${totalBytes} bytes). Use action "fetch_file" to bring it to the workspace instead.`,
    };
  }

  const truncated = offset + bytesRead < totalBytes;
  const content = new Masker().text(slice.toString("utf8"));
  return {
    content,
    bytesRead,
    totalBytes,
    truncated,
    ...(truncated ? { nextOffset: offset + bytesRead } : {}),
  };
}

export type WritePersonalFileResult = {
  path?: string;
  bytesWritten?: number;
  error?: string;
};

/** Writes or appends UTF-8 text to a file on this computer, creating parent folders as needed. */
export function writePersonalFile(opts: {
  path: string;
  content: string;
  append?: boolean;
  homeDir?: string;
}): WritePersonalFileResult {
  const data = Buffer.from(opts.content, "utf8");
  const bytes = data.length;
  if (bytes > PC_WRITE_FILE_BYTES) {
    return { error: `Content exceeds the ${PC_WRITE_FILE_BYTES}-byte limit for write_file.` };
  }
  const resolved = resolveHomePath(opts.path, opts.homeDir);
  try {
    const st = statSync(resolved);
    if (!st.isFile()) return { error: `Not a regular file: ${resolved}` };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { error: `Cannot write ${resolved}: ${(err as Error).message}` };
    }
  }
  let fd: number | undefined;
  try {
    mkdirSync(dirname(resolved), { recursive: true });
    // Open non-blocking without O_TRUNC first, then re-verify with fstatSync so a FIFO/socket/device
    // swapped in after statSync can never block the helper thread or get truncated/written.
    const flags =
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NONBLOCK | (opts.append ? fsConstants.O_APPEND : 0);
    fd = openSync(resolved, flags, 0o666);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      return { error: `Not a regular file: ${resolved}` };
    }
    if (!opts.append) {
      ftruncateSync(fd, 0);
    }
    let written = 0;
    while (written < data.length) {
      const n = writeSync(fd, data, written, data.length - written);
      if (n === 0) break;
      written += n;
    }
    return { path: resolved, bytesWritten: bytes };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && NON_REGULAR_OPEN_CODES.has(code)) {
      return { error: `Not a regular file: ${resolved}` };
    }
    return { error: `Cannot write ${resolved}: ${(err as Error).message}` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function sha256Fd(fd: number): string {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(64 * 1024);
  let pos = 0;
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, pos);
    if (n === 0) break;
    hash.update(buf.subarray(0, n));
    pos += n;
  }
  return hash.digest("hex");
}

export type FetchPersonalFileChunkResult = {
  name?: string;
  bytes?: number;
  offset?: number;
  dataB64?: string;
  sha256?: string;
  error?: string;
};

/** Reads one binary chunk (up to `PC_FETCH_CHUNK_BYTES`) of a file (up to `PC_FETCH_FILE_BYTES`) to bring into the workspace. */
export function fetchPersonalFileChunk(opts: {
  path: string;
  offset: number;
  length: number;
  homeDir?: string;
}): FetchPersonalFileChunkResult {
  const resolved = resolveHomePath(opts.path, opts.homeDir);
  const opened = openRegularForRead(resolved, "open");
  if ("error" in opened) return { error: opened.error };
  const { fd, totalBytes } = opened;

  try {
    if (totalBytes > PC_FETCH_FILE_BYTES) {
      return {
        error: `File is ${totalBytes} bytes, larger than the ${PC_FETCH_FILE_BYTES}-byte limit for fetch_file.`,
      };
    }
    const offset = Math.max(0, Math.floor(opts.offset));
    const length = Math.max(1, Math.min(Math.floor(opts.length), PC_FETCH_CHUNK_BYTES));
    const toRead = offset >= totalBytes ? 0 : Math.min(length, totalBytes - offset);
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, offset + bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
    const sha256 = offset === 0 ? sha256Fd(fd) : undefined;
    return {
      name: basename(resolved),
      bytes: totalBytes,
      offset,
      dataB64: buf.subarray(0, bytesRead).toString("base64"),
      ...(sha256 !== undefined ? { sha256 } : {}),
    };
  } catch (err) {
    return { error: `Cannot read ${resolved}: ${(err as Error).message}` };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}
