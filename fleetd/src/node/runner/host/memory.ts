// What happens when a session meets a limit of its scope (../scope.ts): its memory cap (`sessionCap`), all agents'
// shared one (`memoryCap`), or its most processes and threads (`tasksMax`). The kernel holds the limit: at a memory cap
// it kills one process, and at the most tasks it refuses new ones. That alone doesn't end a command that keeps starting
// processes (a `git clone` that started itself over and over lost eight neighbours their processes and ran on), so the
// host (`watchMemory`), which reads its scope's `memory.events` and `pids.events` every second, then ends the command
// that met the limit with everything it started, and nothing else: the agent's program, its tool servers and its other
// commands run on. Where the kernel's kill already made room (one large process, a spike), it ends nothing. The agent
// hears it in the command's own output; claude also with its next tool result, once, from the note the host leaves
// beside its dir (`noteFile`, `memoryHook`), and another tool's agent by a message where the output couldn't be written
// or is a file (`tell`).
//
// A command is what the agent's program, or the host (a Monitor), started in a process session or group of its own
// (`commandsOf`): every tool starts its shell commands so.
//
// The kernel picks by memory held plus the OOM score, and in a cgroup shared by all agents that was the largest process
// of anyone. While the memory in use is a quarter of a cap or more, the host sets the scores of its session's commands so
// that a process of one that is growing counts about as much as that whole command (`scoreFor`): the kernel then takes
// from the growing command that holds the most, however small its processes. An idle command's processes count only for
// themselves. Most users can't read which process the kernel killed in its log, so the host names it itself: it notes
// each process as it sets the scores, and the one killed is the one gone since that the kernel would pick first (most
// memory, plus its OOM score's share of the cap).
//
// macOS has no cgroups: nothing there caps a session's memory or processes, and this does nothing.
import { closeSync, constants, type FSWatcher, fstatSync, openSync, readFileSync, readlinkSync, renameSync, watch, writeFileSync, writeSync } from "node:fs";
import { totalmem } from "node:os";
import { basename, dirname } from "node:path";
import { AGENT } from "../../oom.ts";
import { nowIso } from "../../util.ts";
import { type Proc, same, signal, statOf, unkept } from "../procs.ts";
import { swapTotal } from "../scope.ts";

/** Where the host in `dir` leaves the note: beside the dir, which the session's next host starts afresh. */
export const noteFile = (dir: string) => `${dir}.memory`;

const TICK_MS = 1_000;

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

/** One of the scope's processes as last seen. `bytes`: what the kernel counts for it; `own`: without the files (a
 * program's code) it shares with others, which a sum over a command would count again for each. */
export type Seen = { pid: number; command: string; bytes: number; own: number; adj: number; tasks: number };

const kbOf = (status: string, field: string) => Number(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m").exec(status)?.[1] ?? 0) * 1024;

function seen(pid: number): Seen | undefined {
  const status = read(`/proc/${pid}/status`);
  if (!status) return undefined;
  const argv = (read(`/proc/${pid}/cmdline`) ?? "").split("\0").filter((a) => a !== "");
  const name = /^Name:\s+(.*)$/m.exec(status)?.[1] ?? "?";
  const command = argv.length ? argv.join(" ") : name;
  const tasks = Number(/^Threads:\s+(\d+)$/m.exec(status)?.[1] ?? 1);
  return { pid, command, bytes: kbOf(status, "VmRSS") + kbOf(status, "VmSwap"), own: kbOf(status, "RssAnon") + kbOf(status, "VmSwap"), adj: Number(read(`/proc/${pid}/oom_score_adj`)?.trim() ?? 0), tasks };
}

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

/** The OOM score of a process that holds `bytes`, of a command that holds `whole` in all, at a cap of `room`: `AGENT`,
 * and points (each a thousandth of `room`) for nine tenths of what the command's other processes hold. The kernel adds
 * the process's own size, so each counts about as much as the whole command, and the largest most: never the shell
 * before the one process that grew. */
export const scoreFor = (bytes: number, whole: number, room: number) => Math.min(1000, AGENT + Math.round((1000 * othersOf(bytes, whole)) / room));
const othersOf = (bytes: number, whole: number) => 0.9 * Math.max(0, whole - bytes);

/** Of the processes seen before a kill and gone after it, the one the kernel picks first in a cgroup with `room`. */
export function killed(before: Seen[], alive: (pid: number) => boolean, room: number): Seen | undefined {
  const badness = (s: Seen) => s.bytes + (s.adj * room) / 1000;
  return before.filter((s) => !alive(s.pid)).sort((a, b) => badness(b) - badness(a))[0];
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

/** The limit a session met. `shared`: all agents' memory cap, not its own. */
export type Limit = { memory: number; shared: boolean } | { tasks: number };

/** A command as it was when it was ended: what started it, and what it had. */
export type Ended = { command: string; processes: number; tasks: number; bytes: number };

const GREW = "Something in it kept starting processes: find out what before you run it again, or do it another way.";

/** The words the agent reads: what ended (the command, or only the process the kernel killed), why, and that fleetd
 * stopped nothing else. */
export function words(limit: Limit, ended: Ended | undefined, victim: Seen | undefined, at: string, machine = totalmem()): string {
  const why =
    "tasks" in limit
      ? `it went past the ${count(limit.tasks)} processes and threads one agent may run at once on this machine`
      : limit.shared
        ? `agents on this machine went past their shared memory cap of ${gb(limit.memory)} (this machine's ${gb(machine)} less what it keeps for the system and fleetd), and this session was among those that held the most`
        : `this session went past its memory cap of ${gb(limit.memory)} (of this machine's ${gb(machine)}, which it shares with the system, fleetd and other agents)`;
  if ("tasks" in limit && !ended)
    return `fleetd: at ${at.slice(11, 19)} UTC a command of this session wanted more than the ${count(limit.tasks)} processes and threads one agent may run at once on this machine, was refused them and has gone since. fleetd ended nothing. ${GREW}`;
  const killedOne = victim ? `the kernel killed \`${cut(victim.command)}\` (pid ${victim.pid}, ${gb(victim.bytes)})` : "the kernel killed a process of this session";
  const what = ended
    ? `fleetd ended \`${cut(ended.command)}\` and everything it had started (${count(ended.processes)} ${ended.processes === 1 ? "process" : "processes"}, ${count(ended.tasks)} with their threads, ${gb(ended.bytes)})${victim ? `, after ${killedOne}` : ""}`
    : killedOne;
  const next =
    "tasks" in limit || (ended?.processes ?? 0) >= 100
      ? GREW
      : "Run it again with less memory (fewer workers or a smaller input), or find what grew.";
  return `fleetd: at ${at.slice(11, 19)} UTC ${what}: ${why}. fleetd stopped ${ended ? "nothing else" : "nothing"}; the rest of the session runs on. ${next}`;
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
  tick?: number;
  /** The watcher isn't in the cgroup, which holds one command (a heavy run's scope, heavy_slots.ts): it reads each
   * memory kill as it happens too (inotify on `memory.events`, which the kernel marks changed at each), not at the next
   * tick: a run whose killed step was its last ends at once, and its scope with it. Never from inside: at the kill the
   * cgroup is still full, and a host that wakes there to read /proc and write its note was often killed as well. */
  outside?: boolean;
  /** The agent's program, whose own processes are never ended. Unknown, no command is. */
  agent?: () => number | undefined;
  /** Hands the words to an agent that doesn't read the note, where the command's output couldn't take them or is a file. */
  tell?: (words: string) => void;
};

/** Watches a session's cgroup for its limits, ends the command that meets one, and notes it in `file`. Nothing where the
 * cgroup has no limit (no scope, macOS). Returns a stop, which reads the cgroup once more. */
export function watchMemory(file: string, { cgroup = ownCgroup(), tick = TICK_MS, outside = false, agent, tell }: Watch = {}): () => void {
  if (!cgroup) return () => {};
  const limitOf = (name: string) => {
    const n = Number(read(`${cgroup}/${name}`)?.trim() || NaN);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const ownMax = limitOf("memory.max");
  const parent = parentSlice(cgroup);
  const max = ownMax ?? parent?.max;
  const tasksMax = limitOf("pids.max");
  if (max === undefined && tasksMax === undefined) return () => {};
  const initEvents = read(`${cgroup}/memory.events`);
  let kills = oomKills(initEvents);
  let scopeOoms = ooms(initEvents);
  let refused = refusals(read(`${cgroup}/pids.events`));
  let before: Seen[] = [];
  /** Which command each process of `before` belonged to. */
  let commandAt = new Map<number, number>();
  /** What each command held when it last grew, and at how many looks since it hasn't. */
  let growth = new Map<number, { own: number; still: number }>();
  /** The command whose processes the kernel takes first, as of the last look. */
  let first: number | undefined;
  let scored = false;
  let ending = false;

  /** The groups that are the agent's own; undefined while its program isn't known. */
  const own = (): Set<number> | undefined => {
    if (outside) return new Set();
    const program = agent?.();
    const [theirs, mine] = [program === undefined ? undefined : statOf(program), statOf(process.pid)];
    return theirs && mine ? new Set([theirs.pgid, theirs.sid ?? theirs.pgid, mine.pgid, mine.sid ?? mine.pgid]) : undefined;
  };
  const commands = (groups: ReadonlySet<number>): Map<number, Proc[]> => {
    const procs = unkept(procsOf(cgroup));
    return outside ? new Map(procs.length ? [[0, procs]] : []) : commandsOf(procs, groups);
  };

  /** Ends the command `key`, or with none ends nothing, and says so. */
  const met = (limit: Limit, now: Map<number, Proc[]>, key?: number, victim?: Seen) => {
    const command = key === undefined ? undefined : now.get(key);
    let text: string;
    let said = false;
    if (command) {
      const [all, top] = [command.flatMap((p) => seen(p.pid) ?? []), topOf(command)!];
      const held = (them: Seen[]) => them.reduce((n, s) => n + s.bytes, 0);
      // By now the kernel may have taken some of it.
      const bytes = Math.max(held(all), "tasks" in limit ? 0 : held(before.filter((s) => commandAt.get(s.pid) === key)));
      const ended = { command: all.find((s) => s.pid === top.pid)?.command ?? "?", processes: command.length, tasks: all.reduce((n, s) => n + s.tasks, 0), bytes };
      text = words(limit, ended, victim, nowIso());
      if (!outside) said = sayTo(top, text);
      ending = true;
      void end(cgroup, command, own()!).finally(() => {
        // What the command met while it was being ended is told.
        recount();
        ending = false;
      });
    } else text = words(limit, undefined, victim, nowIso());
    try {
      note(file, text);
    } catch (error) {
      process.stderr.write(`${nowIso()} WARN a limit met was not noted: ${(error as Error).message}\n`);
    }
    if (!said) tell?.(text);
    if (!outside) process.stderr.write(`${nowIso()} WARN a session met a limit ${JSON.stringify({ ...limit, ended: command?.length ?? 0, victim: victim?.pid })}\n`);
  };

  const recount = () => {
    const events = read(`${cgroup}/memory.events`);
    [kills, scopeOoms, refused] = [oomKills(events), ooms(events), refusals(read(`${cgroup}/pids.events`))];
  };

  const check = () => {
    // What a command loses while it is being ended is part of that.
    if (ending) return;
    const [hadKills, hadOoms, hadRefused] = [kills, scopeOoms, refused];
    recount();
    if (kills === hadKills && refused === hadRefused) return;
    const groups = own();
    const now = groups ? commands(groups) : new Map<number, Proc[]>();
    if (kills > hadKills && max !== undefined) {
      const shared = (scopeOoms === hadOoms || ownMax === undefined) && parent !== undefined;
      const cap = shared ? parent.max : max;
      const dir = shared ? parent.dir : cgroup;
      const victim = killed(before, (pid) => !exited(pid), roomOf(dir, cap));
      // One of many small processes makes no room: the command they are of ends. It does so only where the kernel took
      // from the command it would, as the one gone may have ended by itself; where it didn't, the next kill tells.
      const full = victim !== undefined && isFull(heldBy(dir) - (seen(victim.pid)?.bytes ?? 0), cap);
      met({ memory: cap, shared }, now, full && commandAt.get(victim.pid) === first ? first : undefined, victim);
    } else if (refused > hadRefused && tasksMax !== undefined) {
      // Many a command ends by itself once it is refused (that clone did): what still runs then isn't the one.
      const gone = (limitOf("pids.current") ?? 0) * 2 < tasksMax;
      const tasks = (procs: Proc[]) => procs.reduce((n, p) => n + (seen(p.pid)?.tasks ?? 0), 0);
      const [most] = gone ? [] : [...now].map(([key, procs]) => [key, tasks(procs)] as const).sort((a, b) => b[1] - a[1]);
      met({ tasks: tasksMax }, now, most?.[0]);
    }
  };

  /** Notes each process, and which command it is of, and sets the scores of the commands' processes. */
  const look = (near: boolean) => {
    if (!near && !scored) {
      before = [];
      return;
    }
    before = pids(cgroup).flatMap((pid) => seen(pid) ?? []);
    commandAt = new Map();
    first = undefined;
    const groups = own();
    if (!groups) return;
    for (const [key, procs] of commands(groups)) for (const p of procs) commandAt.set(p.pid, key);
    const by = Map.groupBy(before.filter((s) => commandAt.has(s.pid)), (s) => commandAt.get(s.pid)!);
    // The cap that fills first: the kernel counts a score's points as thousandths of the one it kills for.
    const caps = [...(ownMax === undefined ? [] : [{ dir: cgroup, max: ownMax }]), ...(parent ? [parent] : [])].map((c) => ({ ...c, held: heldBy(c.dir) }));
    const cap = caps.sort((a, b) => b.held / b.max - a.held / a.max)[0]!;
    const [room, full] = [roomOf(cap.dir, cap.max), isFull(cap.held, cap.max)];
    const grown: typeof growth = new Map();
    let most = 0;
    for (const [key, all] of by) {
      const whole = all.reduce((n, s) => n + s.own, 0);
      const had = growth.get(key) ?? { own: 0, still: 0 };
      // Nothing grows once the cap is full, so there a command stays what it was.
      const now = whole - had.own >= GROWS_BY ? { own: whole, still: 0 } : { own: Math.min(had.own, whole), still: had.still + (full ? 0 : 1) };
      grown.set(key, now);
      const grows = near && now.still < IDLE_LOOKS;
      const counts = Math.max(...all.map((s) => s.bytes + (grows ? othersOf(s.bytes, whole) : 0)));
      if (counts > most) [most, first] = [counts, key];
      for (const s of all) {
        const score = grows ? scoreFor(s.bytes, whole, room) : AGENT;
        // A process below AGENT set its own score (Chrome's, for its pages): it keeps it.
        if (s.adj < AGENT || Math.abs(s.adj - score) < (near ? SCORE_STEP : 1)) continue;
        try {
          writeFileSync(`/proc/${s.pid}/oom_score_adj`, String(score));
          s.adj = score;
        } catch {}
      }
    }
    growth = near ? grown : new Map();
    scored = near;
  };
  const timer = setInterval(() => {
    check();
    if (ending || max === undefined) return;
    const current = Number(read(`${cgroup}/memory.current`)?.trim() ?? 0);
    const parentCurrent = parent ? Number(read(`${parent.dir}/memory.current`)?.trim() ?? 0) : 0;
    look((ownMax !== undefined && current * 4 >= ownMax) || (parent !== undefined && parentCurrent * 4 >= parent.max));
  }, tick);
  timer.unref();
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
    changed?.close();
    check();
  };
}

/** A score is set again once it is this far off: a point is a thousandth of the cap. */
const SCORE_STEP = 10;
/** A command grows while it holds this much more than when it last did, and is idle after this many looks without. */
const GROWS_BY = 4 * 1024 ** 2;
const IDLE_LOOKS = 3;

/** Whether a cap is full, or so near that what the kernel took made no room. */
const isFull = (held: number, max: number) => held >= max * 0.9;

/** What the kernel weighs a score against in a cgroup capped at `max`: that, and the swap it may use. */
function roomOf(cgroup: string, max: number): number {
  const swap = Number(read(`${cgroup}/memory.swap.max`)?.trim() || 0);
  return max + Math.min(Number.isNaN(swap) ? Infinity : swap, swapTotal());
}

/** The bytes the cgroup holds that the kernel can't simply take back: page cache aside. */
function heldBy(cgroup: string): number {
  const stat = read(`${cgroup}/memory.stat`) ?? "";
  const cache = ["inactive_file", "active_file"].reduce((n, k) => n + Number(new RegExp(`^${k} (\\d+)$`, "m").exec(stat)?.[1] ?? 0), 0);
  return Math.max(0, Number(read(`${cgroup}/memory.current`)?.trim() ?? 0) - cache);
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
