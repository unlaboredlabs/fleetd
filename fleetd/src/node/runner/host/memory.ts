// What happens when a session meets a limit of its scope (../scope.ts): its memory cap (`sessionCap`), all agents'
// shared one (`memoryCap`), or its most processes and threads (`tasksMax`). The host (`watchMemory`) reads its scope's
// `memory.events` every second and counts its tasks five times a second, and the agent hears what ended and why: claude
// with its next tool result, once, from the note the host leaves beside its dir (`noteFile`, `memoryHook`), another
// tool's agent by a message (`tell`).
//
// At a memory cap the kernel kills the process that holds the most there, and fleetd nothing: the scope stays
// (`OOMPolicy=continue`), so the agent and the rest of its session run on. Which command filled the cap can't be told
// from sizes: a dev server or a browser goes up and down as well, and what forked processes share counts for each. Where
// all a command's processes are smaller than the host or the agent's program, those are the largest, and the session ends.
//
// At the most tasks the host ends the command that holds more than half of them, with everything it started, and nothing
// else (a `git clone` that started itself over and over); where no command does, it ends none. The command's own output
// says why too. The kernel's own limit is `TASKS_ROOM` times that, as it only refuses new tasks, which ends no runaway but
// can end the session: a Bun program (the host, claude) that is refused a thread aborts.
// A command is what the agent's program, or the host (a Monitor), started in a process session or group of its own
// (`commandsOf`): every tool starts its shell commands so.
//
// The kernel logs which process it killed, but most users can't read that log, so the host names it itself: while
// the scope holds a quarter of its cap or more it notes each of its processes each second, and the one killed is the one gone
// since that the kernel would pick first (most memory, plus its OOM score's share of the cap).
//
// macOS has no cgroups: nothing there caps a session's memory or processes, and this does nothing.
import { closeSync, constants, type FSWatcher, fstatSync, openSync, readFileSync, readlinkSync, renameSync, watch, writeFileSync, writeSync } from "node:fs";
import { totalmem } from "node:os";
import { basename, dirname } from "node:path";
import { nowIso } from "../../util.ts";
import { type Proc, same, signal, statOf, unkept } from "../procs.ts";
import { TASKS_ROOM } from "../scope.ts";

/** Where the host in `dir` leaves the note: beside the dir, which the session's next host starts afresh. */
export const noteFile = (dir: string) => `${dir}.memory`;

const TICK_MS = 1_000;
/** How often the tasks are counted in each tick: some 2,400 processes started in a second in a trial, and a look a second
 * was too late for the room above the most. */
const COUNTS = 5;

/** This process's cgroup v2 dir, undefined outside one (macOS, cgroup v1). */
export function ownCgroup(text = read("/proc/self/cgroup")): string | undefined {
  const path = text
    ?.split("\n")
    .find((l) => l.startsWith("0::"))
    ?.slice(3);
  return path ? `/sys/fs/cgroup${path === "/" ? "" : path}` : undefined;
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** `oom_kill` in a cgroup's `memory.events`. */
export const oomKills = (events: string | undefined) => Number(/^oom_kill (\d+)$/m.exec(events ?? "")?.[1] ?? 0);

/** `oom` in a cgroup's `memory.events`: increments when this cgroup's own cap hit, not an enclosing slice's. */
export const ooms = (events: string | undefined) => Number(/^oom (\d+)$/m.exec(events ?? "")?.[1] ?? 0);

/** The enclosing slice's cgroup dir and cap when `cgroup` sits under a capped `.slice` (e.g. `fleetd-agents.slice`). */
export function parentSlice(cgroup: string): { dir: string; max: number } | undefined {
  const dir = dirname(cgroup);
  if (!dir || dir === cgroup || !basename(dir).endsWith(".slice")) return undefined;
  const max = Number(read(`${dir}/memory.max`)?.trim());
  return Number.isFinite(max) && max > 0 ? { dir, max } : undefined;
}

/** How often a limit on processes and threads refused a new one, from a cgroup's `pids.events`. */
export const refusals = (events: string | undefined) => Number(/^max (\d+)$/m.exec(events ?? "")?.[1] ?? 0);

/** One of the scope's processes as last seen. */
export type Seen = { pid: number; command: string; bytes: number; adj: number };

function seen(pid: number): Seen | undefined {
  const status = read(`/proc/${pid}/status`);
  if (!status) return undefined;
  const kb = (field: string) => Number(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m").exec(status)?.[1] ?? 0);
  const argv = (read(`/proc/${pid}/cmdline`) ?? "").split("\0").filter((a) => a !== "");
  const name = /^Name:\s+(.*)$/m.exec(status)?.[1] ?? "?";
  const command = argv.length ? argv.join(" ") : name;
  return { pid, command, bytes: (kb("VmRSS") + kb("VmSwap")) * 1024, adj: Number(read(`/proc/${pid}/oom_score_adj`)?.trim() ?? 0) };
}

/** The threads of `procs`, which a limit on tasks counts: one for a process that starts none. */
const tasksOf = (procs: Proc[]) => procs.reduce((n, p) => n + Number(/^Threads:\s+(\d+)$/m.exec(read(`/proc/${p.pid}/status`) ?? "")?.[1] ?? 0), 0);

/** The processes of `procs` by the command they belong to, without the agent's own: those in a group of `own` (the
 * host's and its agent program's). A command is what one of those started in a session or group of its own, with all
 * that started below; its key is the first one's session, or its group where it kept the agent's session. What a
 * command left behind when its shell ended keeps that session, so it still counts to it. */
export function commandsOf(procs: Proc[], own: ReadonlySet<number>): Map<number, Proc[]> {
  const by = new Map(procs.map((p) => [p.pid, p]));
  const commands = new Map<number, Proc[]>();
  for (const p of procs) {
    if (own.has(p.pgid)) continue;
    let top = p;
    for (let up = by.get(p.ppid); up && !own.has(up.pgid) && up !== p; up = by.get(up.ppid)) top = up;
    const key = top.sid === undefined || own.has(top.sid) ? top.pgid : top.sid;
    commands.set(key, [...(commands.get(key) ?? []), p]);
  }
  return commands;
}

/** Of the processes seen before `kills` kills and gone after them, those the kernel picks first in a cgroup capped at `max`. */
export function killed(before: Seen[], alive: (pid: number) => boolean, max: number, kills: number): Seen[] {
  const badness = (s: Seen) => s.bytes + (s.adj * max) / 1000;
  return before.filter((s) => !alive(s.pid)).sort((a, b) => badness(b) - badness(a)).slice(0, kills);
}

/** SIGKILL's bit in /proc/<pid>/status's pending masks, and the kernel's PF_EXITING in /proc/<pid>/stat's flags. */
const SIGKILL_BIT = 1n << 8n;
const PF_EXITING = 0x4;

/** Whether `pid` is gone, a zombie or on its way out (a SIGKILL pending, or exiting): one the kernel killed counts from
 * the kill, before it has finished exiting and before its parent reaps it, so a kill read as it happens names it. */
function exited(pid: number): boolean {
  const stat = read(`/proc/${pid}/stat`);
  if (stat === undefined) return true;
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
  if (fields[0] === "Z" || fields[0] === "X" || (Number(fields[6]) & PF_EXITING) !== 0) return true;
  const status = read(`/proc/${pid}/status`) ?? "";
  return ["ShdPnd", "SigPnd"].some((k) => (BigInt(`0x${new RegExp(`^${k}:\\s+([0-9a-f]+)$`, "m").exec(status)?.[1] ?? "0"}`) & SIGKILL_BIT) !== 0n);
}

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const MAX_COMMAND = 160;

const cut = (command: string) => (command.length > MAX_COMMAND ? `${command.slice(0, MAX_COMMAND)}…` : command);
const count = (n: number) => n.toLocaleString("en-US");

/** The words the agent reads at a memory cap: what the kernel killed (`kills` processes, often a second while the first
 * still lets go of its memory), why, and that nothing else was. `shared`: at all agents' cap, not the session's own. */
export function killedWords(victims: Seen[], kills: number, max: number, shared: boolean, at: string, machine = totalmem()): string {
  const named = victims.slice(0, 5).map((v) => `\`${cut(v.command)}\` (pid ${v.pid}, ${gb(v.bytes)})`).join(", ");
  const what = kills === 1 ? named || "a process of this session" : `${count(kills)} processes of this session${named && `, ${named}`}`;
  const why = shared
    ? `agents on this machine went past their shared memory cap of ${gb(max)} (this machine's ${gb(machine)} less what it keeps for the system and fleetd)`
    : `this session went past its memory cap of ${gb(max)} (of this machine's ${gb(machine)}, which it shares with the system, fleetd and other agents)`;
  return (
    `fleetd: at ${at.slice(11, 19)} UTC the kernel killed ${what}: ${why}. Only ${kills === 1 ? "that process was" : "those were"} killed; the rest of the session runs on. ` +
    `Run it again with less memory (fewer workers or a smaller input), or find what grew.`
  );
}

/** The words the agent reads at the most tasks: the command that ended, or that none did. */
export function tasksWords(ended: { command: string; processes: number; tasks: number } | undefined, max: number, at: string): string {
  const limit = `the ${count(max)} processes and threads one agent may run at once on this machine`;
  const what = ended
    ? `fleetd ended \`${cut(ended.command)}\` and everything it had started (${count(ended.processes)} ${ended.processes === 1 ? "process" : "processes"}, ${count(ended.tasks)} with their threads): it went past ${limit}. Nothing else was ended; the rest of the session runs on.`
    : `this session went past ${limit}. No command held more than half of them, so fleetd ended nothing; at ${TASKS_ROOM} times as many no new ones start.`;
  return `fleetd: at ${at.slice(11, 19)} UTC ${what} If a command kept starting processes, find out why before you run it again, or do it another way.`;
}

/** The process a command began with: its session's or group's first, or the first whose parent isn't of the command. */
function topOf(procs: Proc[]): Proc | undefined {
  const pids = new Set(procs.map((p) => p.pid));
  const roots = procs.filter((p) => !pids.has(p.ppid));
  return roots.find((p) => p.pid === p.sid) ?? roots.find((p) => p.pid === p.pgid) ?? roots[0] ?? procs[0];
}

/** Writes `text` where the command of `top` writes its errors, without waiting. Whether its agent reads it there: not
 * in a file it may have sent them to, and not where that can't be opened (a socket, one already gone) or is full. */
function sayTo(top: Proc, text: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(`/proc/${top.pid}/fd/2`, constants.O_WRONLY | constants.O_APPEND | constants.O_NONBLOCK | constants.O_NOCTTY);
    if (readlinkSync(`/proc/self/fd/${fd}`) === "/dev/null") return false;
    return writeSync(fd, `\n${text}\n`) > 0 && !fstatSync(fd).isFile();
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Ends `command`, processes of `cgroup`, with everything it has started or starts meanwhile: each is stopped as it is
 * found, so nothing new comes, and all are killed once a look finds no more. Never a process of a group in `own`. */
async function end(cgroup: string, command: Proc[], own: ReadonlySet<number>): Promise<void> {
  const found = new Map<number, Proc>();
  const groups = new Set<number>();
  const add = (procs: Proc[]) => {
    signal(procs, "SIGSTOP", () => true);
    for (const p of procs) {
      found.set(p.pid, p);
      for (const id of [p.pgid, p.sid]) if (id !== undefined && !own.has(id)) groups.add(id);
    }
  };
  const more = () => unkept(procsOf(cgroup).filter((p) => !own.has(p.pgid) && !found.has(p.pid) && (found.has(p.ppid) || groups.has(p.pgid) || groups.has(p.sid ?? 0))));
  add(command);
  for (const until = Date.now() + 10_000; Date.now() < until; await Bun.sleep(50)) {
    for (let next = more(); next.length && Date.now() < until; next = more()) add(next);
    const left = [...found.values()].filter(same);
    if (!left.length) return;
    signal(left, "SIGKILL", () => true);
  }
}

/** Adds `line` to the note in `file`, which holds the unread lines as one JSON string. */
function note(file: string, line: string): void {
  let text = line;
  try {
    text = `${JSON.parse(readFileSync(file, "utf8")) as string}\n${line}`;
  } catch {}
  writeFileSync(`${file}.tmp`, JSON.stringify(text));
  renameSync(`${file}.tmp`, file);
}

export type Watch = {
  /** The cgroup to watch: this process's own unless given. */
  cgroup?: string;
  /** A hosted session has the computer to itself and may have no cgroup memory cap. */
  hosted?: boolean;
  tick?: number;
  /** The watcher isn't in the cgroup, which holds one command (a heavy run's scope, heavy_slots.ts): it reads each
   * memory kill as it happens too (inotify on `memory.events`, which the kernel marks changed at each), not at the next
   * tick: a run whose killed step was its last ends at once, and its scope with it. Never from inside: at the kill the
   * cgroup is still full, and a host that wakes there to read /proc and write its note was often killed as well. */
  outside?: boolean;
  /** The agent's program, whose own processes are never ended. Unknown, nothing is. */
  agent?: () => number | undefined;
  /** Hands the words to an agent that doesn't read the note, where the command's output couldn't take them or is a file. */
  tell?: (words: string) => void;
};

/** Watches a session's cgroup for its limits and memory kills, and notes in `file` what each ended.
 * Returns a stop, which reads the cgroup once more. */
export function watchMemory(file: string, { cgroup = ownCgroup(), hosted, tick = TICK_MS, outside = false, agent, tell }: Watch = {}): () => void {
  if (!cgroup) return () => {};
  const limitOf = (name: string) => {
    const n = Number(read(`${cgroup}/${name}`)?.trim() || NaN);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const ownMax = limitOf("memory.max");
  const parent = parentSlice(cgroup);
  const max = ownMax ?? parent?.max;
  const wall = limitOf("pids.max");
  const tasksMax = wall && Math.floor(wall / TASKS_ROOM);
  if (!hosted && max === undefined && tasksMax === undefined) return () => {};
  const initEvents = read(`${cgroup}/memory.events`);
  let kills = oomKills(initEvents);
  let scopeOoms = ooms(initEvents);
  let refused = refusals(read(`${cgroup}/pids.events`));
  let before: Seen[] = [];
  let ending = false;
  /** Whether the last look saw too many tasks too: a session that stays past the limit hears it once. */
  let still = false;

  const say = (text: string, said = false) => {
    try {
      note(file, text);
    } catch (error) {
      process.stderr.write(`${nowIso()} WARN a limit met was not noted: ${(error as Error).message}\n`);
    }
    if (!said) tell?.(text);
  };

  /** The groups that are the agent's own; undefined while its program isn't known. */
  const own = (): Set<number> | undefined => {
    if (outside) return new Set();
    const program = agent?.();
    const [theirs, mine] = [program === undefined ? undefined : statOf(program), statOf(process.pid)];
    return theirs && mine ? new Set([theirs.pgid, theirs.sid ?? theirs.pgid, mine.pgid, mine.sid ?? mine.pgid]) : undefined;
  };

  /** Ends the command that holds more than half of the `max` tasks, and says so, or that none does. */
  const crowded = (max: number) => {
    const groups = own();
    const procs = groups ? unkept(procsOf(cgroup)) : [];
    const commands = outside ? [procs] : [...commandsOf(procs, groups ?? new Set()).values()];
    const command = commands.find((c) => tasksOf(c) * 2 > max);
    if (!command && still) return;
    let text = tasksWords(undefined, max, nowIso());
    let said = false;
    if (command) {
      const top = topOf(command)!;
      text = tasksWords({ command: seen(top.pid)?.command ?? "?", processes: command.length, tasks: tasksOf(command) }, max, nowIso());
      if (!outside) said = sayTo(top, text);
      ending = true;
      void end(cgroup, command, groups!).finally(() => (ending = false));
    }
    say(text, said);
    if (!outside) process.stderr.write(`${nowIso()} WARN a session met its most tasks {"max":${max},"ended":${command?.length ?? 0}}\n`);
  };

  const check = () => {
    const events = read(`${cgroup}/memory.events`);
    const [hadKills, hadOoms] = [kills, scopeOoms];
    [kills, scopeOoms] = [oomKills(events), ooms(events)];
    if (kills <= hadKills) return;
    if (max === undefined) {
      if (hosted) say("fleetd: A command was stopped because this computer ran out of memory.");
    } else {
      const shared = (scopeOoms === hadOoms || ownMax === undefined) && parent !== undefined;
      const cap = shared ? parent.max : max;
      const victims = killed(before, (pid) => !exited(pid), cap, kills - hadKills);
      say(killedWords(victims, kills - hadKills, cap, shared, nowIso()));
      process.stderr.write(`${nowIso()} WARN the ${shared ? "agents' shared" : "session's"} memory cap killed ${victims.length ? `pid ${victims.map((v) => v.pid).join(", ")}` : "a process"} {"cap":${cap}}\n`);
    }
  };

  const crowd = () => {
    if (tasksMax === undefined) return;
    const had = refused;
    refused = refusals(read(`${cgroup}/pids.events`));
    // Refused too: one that outran a look to the kernel's limit and ended there by itself.
    const over = refused > had || Number(read(`${cgroup}/pids.current`) ?? 0) >= tasksMax;
    if (over && !ending) crowded(tasksMax);
    still = over;
  };
  const timer = setInterval(() => {
    const current = Number(read(`${cgroup}/memory.current`)?.trim() ?? 0);
    const parentCurrent = parent ? Number(read(`${parent.dir}/memory.current`)?.trim() ?? 0) : 0;
    const near = (ownMax !== undefined && current * 4 >= ownMax) || (parent !== undefined && parentCurrent * 4 >= parent.max);
    const next = near ? pids(cgroup).flatMap((pid) => seen(pid) ?? []) : [];
    // A kill during the scan can already be missing from next. Check before discarding its last sample.
    check();
    before = next;
  }, tick);
  timer.unref();
  const counter = setInterval(crowd, tick / COUNTS);
  counter.unref();
  let changed: FSWatcher | undefined;
  if (outside) {
    try {
      changed = watch(`${cgroup}/memory.events`, check);
      changed.on("error", () => changed?.close());
      changed.unref?.();
    } catch {}
  }
  return () => {
    clearInterval(timer);
    clearInterval(counter);
    changed?.close();
    check();
    crowd();
  };
}

const pids = (cgroup: string) =>
  (read(`${cgroup}/cgroup.procs`) ?? "")
    .split("\n")
    .map(Number)
    .filter((pid) => pid > 0 && pid !== process.pid);

const procsOf = (cgroup: string) => pids(cgroup).flatMap((pid) => statOf(pid) ?? []).filter((p) => !p.zombie);

/** The PostToolUse (or PostToolUseFailure, `event`) hook that hands claude the note in `file` once, as context beside
 * the tool's result: free while there is none. */
export const memoryHook = (file: string, event: "PostToolUse" | "PostToolUseFailure") => {
  const f = `'${file.replaceAll("'", "'\\''")}'`;
  return `test -e ${f} || exit 0; t=${f}.$$; mv -f ${f} "$t" 2>/dev/null || exit 0; printf '{"hookSpecificOutput":{"hookEventName":"${event}","additionalContext":%s}}' "$(cat "$t")"; rm -f "$t"`;
};
