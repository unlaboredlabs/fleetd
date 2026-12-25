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
import { commandsOf, killed, noteFile, scoreFor, type Seen, watchMemory, words } from "../../src/node/runner/host/memory.ts";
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
    // The other session's one process is by far the largest of all, as the emulator and the agents were, and holds
    // about half of what the runaway comes to.
    expect(run(["systemctl", "--user", "set-property", "--runtime", slice, `MemoryMax=${1600 * MB}`, "MemorySwapMax=0"]).exitCode).toBe(0);
    const other = await session("large", `exec perl -e "read STDIN, \\$x, ${520 * MB}; sleep ${nap(2)}" < /dev/zero`, { memory: roomy, tasks: 500 });
    await until("the other session's memory", () => running(nap(2)).some((p) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p.pid}/status`, "utf8"))?.[1]) > 520 * 1024));
    const own = await session("memory", `perl ${runaway} 0 10; true`, { memory: roomy, tasks: 500 });
    await until("the agent to carry on", own.carriesOn);
    expect(running(runaway)).toEqual([]);
    expect(own.note()).toContain("agents on this machine went past their shared memory cap of 1.6 GB");
    expect(other.alive()).toBe(true);
    expect(running(nap(2)).length).toBeGreaterThan(0);
  });

  test("a session's own memory runs out: its idle command, which holds the most, runs on whatever took the rest", async () => {
    const ready = join(home.dir, "ready");
    // As a dev server: a parent and six more of 75 MB each, idle long enough to be seen so.
    const dev = `exec perl -e "for (1..6) { if (!fork) { read STDIN, \\$x, ${75 * MB}; sleep ${nap(5)} } } sleep 5; open F, q(>), q(${ready}); close F; sleep ${nap(5)}" < /dev/zero`;
    const spike = `perl -e "read STDIN, \\$x, ${900 * MB}" < /dev/zero; echo spike $?`;
    const grows = `perl -e "while (1) { read STDIN, \\$x, ${20 * MB}, length \\$x; select undef, undef, undef, 0.1 }" < /dev/zero; echo grew $?`;
    const own = await session("dev", [spike, grows, `perl ${runaway} 0 10; true`], { memory: { max: 800 * MB, swapMax: 0 }, tasks: 500 }, { command: dev, ready });
    await until("the agent to carry on", own.carriesOn);
    // The kernel's kill of one large process makes room: only that one ends, whether it was seen before or not.
    expect(own.out()).toContain("spike 137");
    expect(own.out()).toContain("grew 137");
    expect(own.note()).toMatch(/the kernel killed `perl -e while[^`]*` \(pid \d+, 0\.\d GB\): this session went past its memory cap of 0\.8 GB.*fleetd stopped nothing;/);
    // One of many small ones doesn't: all of the runaway ends.
    expect(running(runaway)).toEqual([]);
    expect(own.note()).toMatch(/fleetd ended `[^`]*runaway\.pl \d+ 10[^`]*` and everything it had started .*, after the kernel killed `\S*perl \S+runaway\.pl/);
    expect(running(nap(5)).length).toBe(7);
  });
});

describe.skipIf(!linux)("on a stand-in for the cgroup", () => {
  /** An agent (`cat`) and two of its commands, each in a session of its own, in a dir that says what a cgroup would. */
  async function stand(limits: Record<string, string>) {
    const cgroup = join(home.dir, `cgroup-${Math.random().toString(36).slice(2)}`);
    mkdirSync(cgroup);
    const agent = Bun.spawn(["setsid", "cat"], { stdin: "pipe", stdout: "ignore" });
    const output = join(cgroup, "output");
    // At the agents' OOM score, as all a session starts; the large one's shell holds some memory.
    const start = (n: number, sleep: string, bytes: number) => Bun.spawn(["setsid", "sh", "-c", `echo 500 > /proc/self/oom_score_adj; x=$(head -c ${bytes} /dev/zero | tr "\\0" x); for i in $(seq ${n}); do sleep ${sleep} & done; wait`], { stdout: "ignore", stderr: Bun.file(output) });
    const [large, small] = [start(8, nap(3), 16 * MB), start(1, nap(4), 1)];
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

  const full = { "memory.max": `${100 * MB}`, "memory.current": `${99 * MB}` };
  const score = (pid: number) => Number(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8"));
  /** Kills a process of the command that sleeps `sleep` once the watch has seen it, as the kernel would. */
  async function kill(s: Awaited<ReturnType<typeof stand>>, sleep: string, now: Record<string, string>) {
    await until("a look", () => score(running(`sleep ${nap(3)}`)[0]!.pid) > 600);
    process.kill(running(`sleep ${sleep}`)[0]!.pid, "SIGKILL");
    s.say({ "memory.events": "oom 1\noom_kill 1\n", ...now });
    await until("the words", () => s.told.length > 0);
  }

  test("the kernel's kill made room: nothing else ends, and the agent hears what was killed", async () => {
    const s = await stand(full);
    try {
      await kill(s, nap(4), { "memory.current": `${40 * MB}` });
      expect(s.told[0]).toContain(`UTC the kernel killed \`sleep ${nap(4)}\` (pid `);
      expect(s.told[0]).toContain("fleetd stopped nothing; the rest of the session runs on.");
      // Nor does anything where the one killed was never seen, though memory is still full.
      s.say({ "memory.events": "oom 2\noom_kill 2\n", ...full });
      await until("the words", () => s.told.length > 1);
      expect(s.told[1]).toContain("UTC the kernel killed a process of this session: this session went past its memory cap of 0.1 GB");
      expect([s.large.exitCode, running(`sleep ${nap(3)}`).length]).toEqual([null, 8]);
    } finally {
      await s.done();
    }
  });

  test("the kernel's kill of one of many made none: their command ends whole, and the other runs on", async () => {
    const s = await stand(full);
    try {
      await kill(s, nap(3), {});
      expect(await s.large.exited).not.toBe(0);
      await until("all it started to end", () => running(`sleep ${nap(3)}`).length === 0);
      expect(s.told[0]).toContain(`, after the kernel killed \`sleep ${nap(3)}\` (pid `);
      expect([s.small.exitCode, running(`sleep ${nap(4)}`).length]).toEqual([null, 1]);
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

  test("each process of a command counts about as much as the whole command, once, and its largest the most", () => {
    expect([[13, 13], [1, 12], [0, 22], [0, 40]].map(([bytes, whole]) => scoreFor(bytes! * GB, whole! * GB, 44 * GB))).toEqual([500, 725, 950, 1000]);
    // The one the kernel takes: of a runaway of 30 MB each that holds 15 GB, not another's one process of 13 GB.
    const one = (pid: number, bytes: number, whole: number): Seen => ({ pid, command: "", bytes, own: bytes, tasks: 1, adj: scoreFor(bytes, whole, 44 * GB) });
    const first = (...all: Seen[]) => killed(all, () => false, 44 * GB)?.pid;
    expect(first(one(1, 13 * GB, 13 * GB), one(2, 30 * MB, 15 * GB))).toBe(2);
    // Of a compiler of 5 GB and the shell that ran it, the compiler.
    expect(first(one(1, MB, 5 * GB), one(2, 5 * GB, 5 * GB))).toBe(2);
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
      "fleetd: at 06:33:24 UTC fleetd ended `bun test` and everything it had started (9 processes, 80 with their threads, 29.0 GB): this session went past its memory cap of 29.5 GB (of this machine's 59.0 GB, which it shares with the system, fleetd and other agents). fleetd stopped nothing else; the rest of the session runs on. Run it again with less memory (fewer workers or a smaller input), or find what grew.",
    );
  });
});
