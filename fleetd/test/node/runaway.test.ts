// A command that runs away in one session (it keeps starting itself, as a `git clone` did on 2026-12-25) ends whole, its
// agent hears why and carries on, and another session isn't touched. At a memory cap only what the kernel kills ends, and
// the agent hears that too (src/node/runner/host/memory.ts, ../scope.ts).
// The runaway is a small copy: a perl script that starts itself up to `DEPTH` deep.
// Real sessions run in scopes with small limits, skipped where no user systemd manager answers (most CI runners);
// there the same watch runs on a stand-in for the cgroup's files, with real processes.
import { afterAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { quotaArgs } from "../../src/node/heavy_slots.ts";
import { HostLink, launch, marker, readRegistration, shutdown, startOf } from "../../src/node/runner/host.ts";
import { commandsOf, killed, killedWords, noteFile, oomKills, tasksWords, watchMemory } from "../../src/node/runner/host/memory.ts";
import { type Proc, statOf, table } from "../../src/node/runner/procs.ts";
import { AGENTS_SLICE_ENV, current, memoryCap, type Scope, sessionCap, tasksMax } from "../../src/node/runner/scope.ts";
import { tempHome, waitFor } from "../helpers.ts";

setDefaultTimeout(60_000);
const GB = 1024 ** 3;
const MB = 1024 ** 2;
const home = tempHome();
// A slice of this test's own, never the machine's `fleetd-agents.slice`.
const slice = `fleetdrunaway${process.pid}.slice`;
process.env[AGENTS_SLICE_ENV] = slice;
const run = (argv: string[]) => Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
const linux = process.platform === "linux";
const scope = linux && Bun.which("systemctl") !== null ? await current() : undefined;
const links: HostLink[] = [];
const units: string[] = [];

afterAll(async () => {
  for (const link of links) {
    link.send(shutdown());
    while (await link.next()) link.applied++;
  }
  if (scope) {
    for (const unit of [...units, slice]) run(["systemctl", "--user", "stop", unit]);
    run(["systemctl", "--user", "revert", slice]);
  }
  home.done();
});

const until = (what: string, fn: () => boolean, ms = 30_000) => waitFor(fn, ms, what, 20);

/** The most copies the runaway makes of itself, whatever holds it back. */
const DEPTH = 150;
const runaway = join(home.dir, "runaway.pl");
writeFileSync(
  runaway,
  `my ($depth) = @ARGV; select(undef, undef, undef, 0.05);
while (1) { system($^X, $0, $depth + 1) if $depth < ${DEPTH}; select(undef, undef, undef, 0.1); }`,
);
/** A dev server, a browser or a pool at work: a parent that holds `shared` MB, which its six workers share with it, and
 * each worker `own` MB more, and 6 MB that come and go every 0.7 s. It makes the file `ready` once they all do. */
const busy = join(home.dir, "busy.pl");
writeFileSync(
  busy,
  `my ($shared, $own, $ready) = @ARGV; sub mb { my $x = ""; vec($x, $_[0] * 1048576, 8) = 1; \\$x } my $all = mb($shared);
for my $n (1 .. 6) { next if fork; my $x = mb($own); open my $f, ">", "$ready.$n"; close $f;
  while (1) { my $y = mb(6); select(undef, undef, undef, 0.35); undef $y; select(undef, undef, undef, 0.35); } }
select(undef, undef, undef, 0.1) until 6 == grep { -e "$ready.$_" } 1 .. 6; sleep 6; open my $f, ">", $ready; close $f; sleep 1000;`,
);
/** One process that grows by 10 MB each 0.1 s, to 1.5 GB at most. */
const grows = join(home.dir, "grows.pl");
writeFileSync(grows, `my @x; for my $n (1 .. 150) { push @x, chr(65 + $n % 26) x (10 * 1048576); select(undef, undef, undef, 0.1); }`);
/** How long the `n`th sleep of this run sleeps, which no other run on this machine does. */
const nap = (n: number) => `9${process.pid}0${n}`;
/** The processes whose command line names `what`, without the shells told to run it. */
const running = (what: string) =>
  table().filter((p) => {
    try {
      const command = readFileSync(`/proc/${p.pid}/cmdline`, "utf8").replaceAll("\0", " ");
      return !p.zombie && command.includes(what) && !command.includes(" -c ");
    } catch {
      return false;
    }
  });

describe.skipIf(!scope)("in real scopes", () => {
  /** A session whose agent is a shell that runs `commands` one by one as agents' tools do, each in a session of its own
   * with its output in a pipe, then notes that it carried on. `beside` runs all the while. */
  async function session(name: string, commands: string | string[], limits: Partial<Scope>, beside?: { command: string; ready: string }) {
    const dir = join(home.dir, name);
    const [out, on] = [join(home.dir, `${name}.out`), join(home.dir, `${name}.on`)];
    const link = await launch({
      fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")],
      dir,
      sessionId: `devbox-${process.pid}-${name}`,
      cwd: home.dir,
      scope: { ...scope!, ...limits },
      env: { PATH: process.env.PATH ?? "", FLEETD_RUNNER_SESSION: marker(name) },
      program: "/bin/sh",
      args: ["-c", `${beside ? `setsid -w sh -c '${beside.command}' >/dev/null 2>&1 & until [ -e ${beside.ready} ]; do sleep 0.1; done;` : ""}
        for c in ${[commands].flat().map((c) => `'${c}'`).join(" ")}; do setsid -w sh -c "$c" 2>&1 | cat >> ${out}; done; echo on > ${on}; exec cat >/dev/null`],
    });
    links.push(link);
    const { hostPid, pid, scope: path } = readRegistration(dir)!;
    units.push(path!.split("/").at(-1)!);
    const alive = () => startOf(hostPid) !== undefined && startOf(pid) !== undefined;
    const events = (name: string) => readFileSync(`/sys/fs/cgroup${path!.replace("/sys/fs/cgroup", "")}/${name}.events`, "utf8");
    return { refused: () => events("pids"), kills: () => oomKills(events("memory")), out: () => (existsSync(out) ? readFileSync(out, "utf8") : ""), carriesOn: () => existsSync(on) && alive(), alive, noted: () => existsSync(noteFile(dir)), note: () => readFileSync(noteFile(dir), "utf8") };
  }
  const allAgents = (max: number) => expect(run(["systemctl", "--user", "set-property", "--runtime", slice, `MemoryMax=${max}`, "MemorySwapMax=0"]).exitCode).toBe(0);
  const roomy = { max: 2 * GB, swapMax: 0 };

  test("a command that keeps starting itself ends at the session's most processes; its agent hears why and carries on", async () => {
    const other = await session("bystander", `exec sleep ${nap(1)}`, { memory: roomy, tasks: 120 });
    await until("the other session's command", () => running(nap(1)).length > 0);
    const own = await session("copies", `perl ${runaway} 0; true`, { memory: roomy, tasks: 120 });
    await until("the agent to carry on", own.carriesOn);
    expect(running(runaway)).toEqual([]);
    expect(own.out()).toContain("and everything it had started");
    expect(own.out()).toContain("it went past the 120 processes and threads one agent may run at once");
    await until("the note", own.noted);
    expect(own.note()).toContain("If a command kept starting processes, find out why");
    // The kernel refused nothing: a host or a claude that is refused a thread aborts.
    expect(own.refused()).toBe("max 0\n");
    expect(other.alive()).toBe(true);
    expect(running(nap(1)).length).toBeGreaterThan(0);
  });

  // With a pool or a dev server at work beside it, the kernel often kills some of those too while the one that grew still
  // lets go of its memory. fleetd adds nothing to that: what is gone is what the kernel counts as killed.
  test("agents' shared memory runs out beside another session's pool: only what the kernel killed is gone, and its agent hears it", async () => {
    allAgents(1000 * MB);
    const ready = join(home.dir, "pool.ready");
    const pool = await session("pool", `exec env MALLOC_MMAP_THRESHOLD_=131072 perl ${busy} 200 1 ${ready}`, { memory: roomy, tasks: 500 });
    await until("the pool", () => existsSync(ready));
    const own = await session("grows", `perl ${grows}; echo grew $?`, { memory: roomy, tasks: 500 });
    await until("the agent to carry on", own.carriesOn);
    expect(own.out()).toContain("grew 137");
    await until("the note", own.noted);
    expect(own.note()).toMatch(/the kernel killed .*`perl \S+grows\.pl` \(pid \d+, 0\.\d GB\).*: agents on this machine went past their shared memory cap of 1\.0 GB/);
    await until("what the kernel killed to be all that is gone", () => 7 - running(ready).length + 1 === pool.kills() + own.kills());
    expect(pool.alive()).toBe(true);
    if (pool.kills()) await until("the pool's note", pool.noted);
    expect(pool.noted()).toBe(pool.kills() > 0);
    expect(own.note()).not.toContain("fleetd ended");
  });

  test("a session's own memory runs out beside its dev server, which holds the most in all: only what the kernel killed is gone", async () => {
    allAgents(2 * GB);
    const ready = join(home.dir, "dev.ready");
    const own = await session("dev", `perl ${grows}; echo grew $?`, { memory: { max: 800 * MB, swapMax: 0 }, tasks: 500 }, { command: `exec env MALLOC_MMAP_THRESHOLD_=131072 perl ${busy} 1 75 ${ready}`, ready });
    await until("the agent to carry on", own.carriesOn);
    expect(own.out()).toContain("grew 137");
    await until("the note", own.noted);
    expect(own.note()).toMatch(/the kernel killed .*`perl \S+grows\.pl` \(pid \d+, 0\.\d GB\).*: this session went past its memory cap of 0\.8 GB/);
    await until("what the kernel killed to be all that is gone", () => 7 - running(ready).length + 1 === own.kills());
    expect(own.note()).not.toContain("fleetd ended");
  });
});

describe.skipIf(!linux)("on a stand-in for the cgroup", () => {
  test("a hosted command killed for memory is explained even without a cgroup cap", () => {
    const cgroup = join(home.dir, "guest");
    mkdirSync(cgroup);
    writeFileSync(join(cgroup, "memory.max"), "max\n");
    const events = join(cgroup, "memory.events");
    writeFileSync(events, "oom 0\noom_kill 2\n");
    const told: string[] = [];
    const file = join(cgroup, "note");
    const stop = watchMemory(file, { cgroup, hosted: true, tell: (text) => told.push(text) });
    writeFileSync(events, "oom 0\noom_kill 3\n");
    stop();
    expect(told).toEqual(["fleetd: A command was stopped because this computer ran out of memory."]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toBe(told[0]);
  });

  /** An agent (`cat`) and two of its commands, each in a session of its own, in a dir that says what a cgroup would. */
  async function stand(limits: Record<string, string>) {
    const cgroup = join(home.dir, `cgroup-${Math.random().toString(36).slice(2)}`);
    mkdirSync(cgroup);
    const agent = Bun.spawn(["setsid", "cat"], { stdin: "pipe", stdout: "ignore" });
    const output = join(cgroup, "output");
    const start = (n: number, sleep: string) => Bun.spawn(["setsid", "sh", "-c", `for i in $(seq ${n}); do sleep ${sleep} & done; wait; sleep 30`], { stdout: "ignore", stderr: Bun.file(output) });
    const [large, small] = [start(8, nap(3)), start(1, nap(4))];
    await until("the commands", () => running(`sleep ${nap(3)}`).length === 8 && running(`sleep ${nap(4)}`).length === 1 && statOf(agent.pid)?.sid === agent.pid);
    const all = [agent.pid, large.pid, small.pid, ...running(`sleep 9${process.pid}0`).map((p) => p.pid)];
    const say = (files: Record<string, string>) => Object.entries(files).forEach(([name, text]) => writeFileSync(join(cgroup, name), text));
    say({ "cgroup.procs": all.join("\n"), "memory.events": "oom 0\noom_kill 0\n", "pids.events": "max 0\n", ...limits });
    const file = join(cgroup, "note");
    const told: string[] = [];
    const stop = watchMemory(file, { cgroup, tick: 10, agent: () => agent.pid, tell: (text) => told.push(text) });
    return { cgroup, say, file, output, told, large, small, agent, done: async () => {
      stop();
      for (const p of [agent, large, small]) p.kill("SIGKILL");
      for (const p of running(`sleep 9${process.pid}0`)) process.kill(p.pid, "SIGKILL");
    } };
  }

  test("the command that holds more than half of the processes ends whole, with the reason in its output; the rest runs on", async () => {
    const s = await stand({ "pids.max": "32" });
    try {
      s.say({ "pids.current": "16\n" });
      expect(await s.large.exited).not.toBe(0);
      await until("all it started to end", () => running(`sleep ${nap(3)}`).length === 0);
      const said = readFileSync(s.output, "utf8").trim();
      expect(said).toContain("(9 processes, 9 with their threads)");
      expect(said).toContain("it went past the 16 processes and threads");
      expect(JSON.parse(readFileSync(s.file, "utf8"))).toBe(said);
      // Its output went to a file, which the agent may not read: it is told as well.
      expect(s.told).toEqual([said]);
      expect([s.agent.exitCode, s.small.exitCode, running(`sleep ${nap(4)}`).length]).toEqual([null, null, 1]);
    } finally {
      await s.done();
    }
  });

  test("no command holds more than half, as one that ran away has ended by itself: nothing ends, and the agent hears it once", async () => {
    const s = await stand({ "pids.max": "36" });
    try {
      s.say({ "pids.current": "20\n" });
      await until("the words", () => s.told.length > 0);
      for (let n = 1; n < 6; n++, await Bun.sleep(10)) s.say({ "pids.events": `max ${n}\n` });
      expect(s.told[0]).toContain("this session went past the 18 processes and threads one agent may run at once on this machine. No command held more than half of them, so fleetd ended nothing;");
      expect(s.told.length).toBe(1);
      expect([s.large.exitCode, s.small.exitCode, running(`sleep ${nap(3)}`).length]).toEqual([null, null, 8]);
    } finally {
      await s.done();
    }
  });

  test("the kernel's kill at a memory cap: nothing else ends, and the agent hears what was killed", async () => {
    const s = await stand({ "memory.max": `${100 * MB}`, "memory.current": `${99 * MB}` });
    // The kill happens while collecting the next sample. Only the previous one still has its victim.
    const victim = running(`sleep ${nap(4)}`)[0]!.pid;
    const read = fs.readFileSync;
    let samples = 0;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
      if (args[0] === join(s.cgroup, "cgroup.procs") && ++samples === 2) {
        process.kill(victim, "SIGKILL");
        s.say({ "memory.events": "oom 1\noom_kill 1\n" });
        return read(args[0], "utf8").split("\n").filter((pid) => Number(pid) !== victim).join("\n");
      }
      return read(...args);
    }) as typeof read);
    try {
      await until("the words", () => s.told.length > 0);
      expect(s.told[0]).toContain(`UTC the kernel killed \`sleep ${nap(4)}\` (pid `);
      expect(s.told[0]).toContain("this session went past its memory cap of 0.1 GB");
      expect([s.large.exitCode, running(`sleep ${nap(3)}`).length]).toEqual([null, 8]);
    } finally {
      spy.mockRestore();
      await s.done();
    }
  });
});

describe("the limits", () => {
  test("a session gets half the machine, room for one build on a small one, and never more than all agents may", () => {
    for (const [memory, max] of [[59, 29.5], [128, 64], [16, 12], [8, 4]] as const) expect(sessionCap(memory * GB, 0).max).toBe(max * GB);
    for (const memory of [4, 8, 16, 24, 59, 512]) expect(sessionCap(memory * GB, 8 * GB).max).toBeLessThanOrEqual(memoryCap(memory * GB, 8 * GB).max);
    expect([4, 32, 64].map(tasksMax)).toEqual([4096, 4096, 8192]);
    expect(quotaArgs({ cpus: 4, tasks: 4096, shortPeriod: true })).toContain("--property=TasksMax=8192");
  });

  test("a command is all that began in its session, also what its shell left behind, and never the agent's own", () => {
    const p = (pid: number, ppid: number, pgid: number, sid: number): Proc => ({ pid, ppid, pgid, sid, zombie: false });
    // 10 the host, 20 the agent, 21 its tool server; 30 a shell, 31 its child, 32 a daemon under it; 33 left by 30's
    // session; 40 a command in a group of its own only.
    const procs = [p(20, 10, 20, 20), p(21, 20, 20, 20), p(30, 20, 30, 30), p(31, 30, 31, 30), p(32, 31, 32, 32), p(33, 10, 31, 30), p(40, 20, 40, 20)];
    const found = [...commandsOf(procs, new Set([10, 20]))].map(([key, all]) => [key, all.map((q) => q.pid)]);
    expect(found).toEqual([[30, [30, 31, 32, 33]], [40, [40]]]);
  });

  test("the words name what ended, the limit and what to do", () => {
    const at = "2026-12-25T06:33:24Z";
    expect(killedWords([{ pid: 7, command: "bun test", bytes: 29 * GB, adj: 500 }], 1, 29.5 * GB, false, at, 59 * GB)).toBe(
      "fleetd: at 06:33:24 UTC the kernel killed `bun test` (pid 7, 29.0 GB): this session went past its memory cap of 29.5 GB (of this machine's 59.0 GB, which it shares with the system, fleetd and other agents). Only that process was killed; the rest of the session runs on. Run it again with less memory (fewer workers or a smaller input), or find what grew.",
    );
    // A second kill while the first still lets go of its memory: both are named, and not a third that only ended.
    const gone = [[1, 1], [2, 400], [3, 30]].map(([pid, mb]) => ({ pid: pid!, command: `p${pid}`, bytes: mb! * MB, adj: 500 }));
    expect(killedWords(killed(gone, () => false, GB, 2), 2, GB, false, at)).toMatch(/killed 2 processes of this session, `p2` \(pid 2, 0\.4 GB\), `p3` \(pid 3, 0\.0 GB\): .*Only those were killed;/);
    expect(tasksWords({ command: "git clone", processes: 1250, tasks: 4000 }, 4096, at)).toBe(
      "fleetd: at 06:33:24 UTC fleetd ended `git clone` and everything it had started (1,250 processes, 4,000 with their threads): it went past the 4,096 processes and threads one agent may run at once on this machine. Nothing else was ended; the rest of the session runs on. If a command kept starting processes, find out why before you run it again, or do it another way.",
    );
  });
});
