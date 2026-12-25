// A command that runs away in one session (it keeps starting itself, as a `git clone` did on 2026-12-25) ends whole, its
// agent hears why and carries on, and another session isn't touched (src/node/runner/host/memory.ts, ../scope.ts).
// The runaway is a small copy: a perl script that starts itself up to `DEPTH` deep, holding a little memory each.
// Real sessions run in scopes with small limits, skipped where no user systemd manager answers (most CI runners);
// there the same watch runs on a stand-in for the cgroup's files, with real processes.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { quotaArgs } from "../../src/node/heavy_slots.ts";
import { HostLink, launch, marker, readRegistration, shutdown, startOf } from "../../src/node/runner/host.ts";
import { commandsOf, noteFile, scoreFor, watchMemory, words } from "../../src/node/runner/host/memory.ts";
import { type Proc, statOf, table } from "../../src/node/runner/procs.ts";
import { AGENTS_SLICE_ENV, current, memoryCap, type Scope, sessionCap, tasksMax } from "../../src/node/runner/scope.ts";
import { tempHome } from "../helpers.ts";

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

async function until(what: string, fn: () => boolean, ms = 30_000) {
  for (const end = Date.now() + ms; !fn(); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

/** The most copies the runaway makes of itself, whatever holds it back. */
const DEPTH = 150;
const runaway = join(home.dir, "runaway.pl");
writeFileSync(
  runaway,
  `my ($depth, $mb) = @ARGV; my $x = "x" x ($mb * 1048576); select(undef, undef, undef, 0.05);
while (1) { system($^X, $0, $depth + 1, $mb) if $depth < ${DEPTH}; select(undef, undef, undef, 0.1); }`,
);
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
  /** A session whose agent is a shell that runs `command` as agents' tools do, in a session of its own with its output
   * in a pipe, then notes that it carried on. */
  async function session(name: string, command: string, limits: Partial<Scope>) {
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
      args: ["-c", `setsid -w sh -c '${command}' 2>&1 | cat > ${out}; echo on > ${on}; exec cat >/dev/null`],
    });
    links.push(link);
    const { hostPid, pid, scope: path } = readRegistration(dir)!;
    units.push(path!.split("/").at(-1)!);
    const alive = () => startOf(hostPid) !== undefined && startOf(pid) !== undefined;
    return { out: () => (existsSync(out) ? readFileSync(out, "utf8") : ""), carriesOn: () => existsSync(on) && alive(), alive, note: () => readFileSync(noteFile(dir), "utf8") };
  }
  const roomy = { max: 2 * GB, swapMax: 0 };

  test("a command that keeps starting itself ends at the session's most processes; its agent hears why and carries on", async () => {
    const other = await session("bystander", `exec sleep ${nap(1)}`, { memory: roomy, tasks: 120 });
    await until("the other session's command", () => running(nap(1)).length > 0);
    const own = await session("copies", `perl ${runaway} 0 0; true`, { memory: roomy, tasks: 120 });
    await until("the agent to carry on", own.carriesOn);
    expect(running(runaway)).toEqual([]);
    expect(own.out()).toContain("and everything it had started");
    expect(own.out()).toContain("it went past the 120 processes and threads one agent may run at once");
    expect(own.note()).toContain("Something in it kept starting processes");
    expect(other.alive()).toBe(true);
    expect(running(nap(1)).length).toBeGreaterThan(0);
  });

  test("agents' shared memory runs out: the command that took it ends, not the largest process of another session", async () => {
    // The other session's one process is by far the largest of all, as the emulator and the agents were.
    const other = await session("large", `exec perl -e "\\$x = q(x) x ${150 * MB}; sleep ${nap(2)}"`, { memory: roomy, tasks: 500 });
    await until("the other session's memory", () => running(nap(2)).some((p) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p.pid}/status`, "utf8"))?.[1]) > 150 * 1024));
    expect(run(["systemctl", "--user", "set-property", "--runtime", slice, `MemoryMax=${1600 * MB}`, "MemorySwapMax=0"]).exitCode).toBe(0);
    const own = await session("memory", `perl ${runaway} 0 10; true`, { memory: roomy, tasks: 500 });
    await until("the agent to carry on", own.carriesOn);
    expect(running(runaway)).toEqual([]);
    expect(own.out()).toContain("agents on this machine went past their shared memory cap of 1.6 GB");
    expect(other.alive()).toBe(true);
    expect(running(nap(2)).length).toBeGreaterThan(0);
  });
});

describe.skipIf(!linux)("on a stand-in for the cgroup", () => {
  /** An agent (`cat`) and two of its commands, each in a session of its own, in a dir that says what a cgroup would. */
  async function stand(limits: Record<string, string>) {
    const cgroup = join(home.dir, `cgroup-${Math.random().toString(36).slice(2)}`);
    mkdirSync(cgroup);
    const agent = Bun.spawn(["setsid", "cat"], { stdin: "pipe", stdout: "ignore" });
    const output = join(cgroup, "output");
    const start = (n: number, sleep: string) => Bun.spawn(["setsid", "sh", "-c", `for i in $(seq ${n}); do sleep ${sleep} & done; wait`], { stdout: "ignore", stderr: Bun.file(output) });
    const [large, small] = [start(8, nap(3)), start(1, nap(4))];
    await until("the commands", () => running(`sleep ${nap(3)}`).length === 8 && running(`sleep ${nap(4)}`).length === 1 && statOf(agent.pid)?.sid === agent.pid);
    const all = [agent.pid, large.pid, small.pid, ...running(`sleep 9${process.pid}0`).map((p) => p.pid)];
    const say = (files: Record<string, string>) => Object.entries(files).forEach(([name, text]) => writeFileSync(join(cgroup, name), text));
    say({ "cgroup.procs": all.join("\n"), "memory.events": "oom 0\noom_kill 0\n", "pids.events": "max 0\n", ...limits });
    const file = join(cgroup, "note");
    const told: string[] = [];
    const stop = watchMemory(file, { cgroup, tick: 10, agent: () => agent.pid, tell: (text) => told.push(text) });
    return { say, file, output, told, large, small, agent, done: async () => {
      stop();
      for (const p of [agent, large, small]) p.kill("SIGKILL");
      for (const p of running(`sleep 9${process.pid}0`)) process.kill(p.pid, "SIGKILL");
    } };
  }

  test("the command with the most processes ends whole, with the reason in its output; the rest runs on", async () => {
    const s = await stand({ "pids.max": "100", "pids.current": "100" });
    try {
      s.say({ "pids.events": "max 3\n" });
      expect(await s.large.exited).not.toBe(0);
      await until("all it started to end", () => running(`sleep ${nap(3)}`).length === 0);
      const said = readFileSync(s.output, "utf8").trim();
      expect(said).toContain("(9 processes, 9 with their threads,");
      expect(said).toContain("it went past the 100 processes and threads");
      expect(JSON.parse(readFileSync(s.file, "utf8"))).toBe(said);
      // Its output went to a file, which the agent may not read: it is told as well.
      expect(s.told).toEqual([said]);
      expect([s.agent.exitCode, s.small.exitCode, running(`sleep ${nap(4)}`).length]).toEqual([null, null, 1]);
    } finally {
      await s.done();
    }
  });

  test("a command that ended by itself once it was refused more: nothing else ends, and the agent hears why", async () => {
    const s = await stand({ "pids.max": "100", "pids.current": "11" });
    try {
      s.say({ "pids.events": "max 3\n" });
      await until("the words", () => s.told.length > 0);
      expect(s.told[0]).toContain("wanted more than the 100 processes and threads one agent may run at once on this machine, was refused them and has gone since. fleetd ended nothing.");
      expect([s.large.exitCode, s.small.exitCode, running(`sleep ${nap(3)}`).length]).toEqual([null, null, 8]);
    } finally {
      await s.done();
    }
  });
});

describe("the limits", () => {
  test("a session gets half the machine, room for one build on a small one, and never more than all agents may", () => {
    for (const [memory, max] of [[59, 29.5], [128, 64], [16, 12], [8, 4]] as const) expect(sessionCap(memory * GB, 0).max).toBe(max * GB);
    for (const memory of [4, 8, 16, 24, 59, 512]) expect(sessionCap(memory * GB, 8 * GB).max).toBeLessThanOrEqual(memoryCap(memory * GB, 8 * GB).max);
    expect([4, 32, 64].map(tasksMax)).toEqual([4096, 4096, 8192]);
    expect(quotaArgs({ cpus: 4, tasks: 4096, shortPeriod: true })).toContain("--property=TasksMax=4096");
  });

  test("the more a session holds, the sooner the kernel takes from its commands", () => {
    expect([0, 11, 22, 44, 60].map((held) => scoreFor(held * GB, 44 * GB))).toEqual([500, 688, 875, 1000, 1000]);
  });

  test("a command is all that began in its session, also what its shell left behind, and never the agent's own", () => {
    const p = (pid: number, ppid: number, pgid: number, sid: number): Proc => ({ pid, ppid, pgid, sid, zombie: false });
    // 10 the host, 20 the agent, 21 its tool server; 30 a shell, 31 its child, 32 a daemon under it; 33 left by 30's
    // session; 40 a command in a group of its own only.
    const procs = [p(20, 10, 20, 20), p(21, 20, 20, 20), p(30, 20, 30, 30), p(31, 30, 31, 30), p(32, 31, 32, 32), p(33, 10, 31, 30), p(40, 20, 40, 20)];
    const found = [...commandsOf(procs, new Set([10, 20]))].map(([key, all]) => [key, all.map((q) => q.pid)]);
    expect(found).toEqual([[30, [30, 31, 32, 33]], [40, [40]]]);
  });

  test("the words name the command, the limit and what to do", () => {
    const ended = { command: "bun test", processes: 9, tasks: 80, bytes: 29 * GB };
    expect(words({ memory: 29.5 * GB, shared: false }, ended, undefined, "2026-12-25T06:33:24Z", 59 * GB)).toBe(
      "fleetd: at 06:33:24 UTC fleetd ended `bun test` and everything it had started (9 processes, 80 with their threads, 29.0 GB): this session went past its memory cap of 29.5 GB (of this machine's 59.0 GB, which it shares with the system, fleetd and other agents). Nothing else was stopped; the session and its other commands run on. Run it again with less memory (fewer workers or a smaller input), or find what grew.",
    );
  });
});
