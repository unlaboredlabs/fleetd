// Ports crates/fleetd/src/node/runner/scope.rs's tests: the systemd-run command, the node's unit from its cgroup, the
// recheck, and a session that starts in its scope, or without one when systemd-run doesn't start it.
import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { runNodeAction } from "../../src/node/actions/index.ts";
import { PROTOCOL } from "../../src/node/runner/host.ts";
import { noteFile, parentSlice, watchMemory, words } from "../../src/node/runner/host/memory.ts";
import {
  AGENTS_SLICE,
  AGENTS_SLICE_ENV,
  agentsSlice,
  type Build,
  command,
  configureSlice,
  countCpuList,
  hostScope,
  machineCores,
  memoryCap,
  type Scope,
  sliceCgroupPath,
  sliceCpuQuota,
  slicePropertyTries,
  spawnScoped,
} from "../../src/node/runner/scope.ts";
import { tempHome } from "../helpers.ts";

const home = tempHome();
afterAll(home.done);

// They watch the child through /proc, as only Linux, where scopes exist, needs to.
const linux = process.platform === "linux";

/**
 * A stand-in `systemd-run` running `body`, and the "host" it starts: this bun, a binary of its own (a distro's
 * coreutils may be one multicall binary that won't run under another name), sleeping its first argument's ms.
 */
function fakes(name: string, body: string): { scope: Scope; host: string; marker: string } {
  const dir = join(home.dir, name);
  require("node:fs").mkdirSync(dir, { recursive: true });
  const program = join(dir, "systemd-run");
  writeFileSync(program, `#!/bin/sh\n${body}\n`);
  chmodSync(program, 0o755);
  return { scope: { program, oomContinue: true, env: { MARKER: join(dir, "scoped") } }, host: process.execPath, marker: join(dir, "scoped") };
}

const sleeps = (ms: number) => ["-e", `await Bun.sleep(${ms})`];

const build: Build = (program, argv, scope) => spawn(program, argv, { stdio: "ignore", env: { PATH: process.env.PATH ?? "", ...scope?.env } });

const ended = (child: ReturnType<Build>) => new Promise<number | null>((r) => (child.exitCode !== null ? r(child.exitCode) : child.once("exit", (c) => r(c))));

/**
 * A host that isn't this bun: a child forked but not yet exec'd still shows bun as its exe, so with bun as the host a
 * busy machine reads a systemd-run that never ran it as handed over. `true` exits 0 whatever its arguments.
 */
const other = ["/usr/bin/true", "/bin/true"].find((p) => existsSync(p)) ?? "/bin/true";

test.skipIf(!linux)("a scope that fails never fails the session", async () => {
  // The user manager went away.
  let f = { ...fakes("bus", "echo 'Failed to connect to bus' >&2; exit 1"), host: other };
  let started = await spawnScoped(f.scope, f.host, sleeps(0), "s1", build);
  // Its exit status when the exit event came before /proc showed it gone; under load /proc can be first.
  expect(["systemd-run exit status: 1", "systemd-run exited"]).toContain(started.failed!);
  expect(await ended(started.child)).toBe(0);
  // Hung on the bus: killed at the timeout.
  f = { ...fakes("hung", "while :; do sleep 0.05; done"), host: other };
  started = await spawnScoped(f.scope, f.host, sleeps(0), "s1", build, 200);
  expect(started.failed).toContain("had not started the session");
  expect(await ended(started.child)).toBe(0);
  // Gone from disk.
  f = { ...fakes("gone", "exit 0"), host: other };
  started = await spawnScoped({ ...f.scope, program: "/nonexistent/systemd-run" }, f.host, sleeps(0), "s1", build);
  expect(started.failed?.startsWith("systemd-run could not be run")).toBe(true);
  expect(await ended(started.child)).toBe(0);
});

test("a hold asked with unhosted holds nothing where hosts outlive the node, and every agent where they don't", async () => {
  const hooks = (scoped: boolean) => ({ hold: () => 3, unhostedMidStep: () => 1, scoped: async () => scoped });
  expect(await runNodeAction({ id: "h1", action: "hold", unhosted: true }, hooks(true))).toEqual({
    id: "h1",
    ok: true,
    message: "hosted agents carry on; 1 not hosted mid-step",
    steps: 1,
    hosted: PROTOCOL,
  });
  // Without scopes, or asked by an older hub: every agent is held, and no hosted.
  for (const [unhosted, scoped] of [
    [true, false],
    [false, true],
  ] as const) {
    expect(await runNodeAction({ id: "h2", action: "hold", ...(unhosted ? { unhosted } : {}) }, hooks(scoped))).toEqual({
      id: "h2",
      ok: true,
      message: "holding; 3 mid-step",
      steps: 3,
    });
  }
});

test("shared agents slice reserves CPUs and memory, falls back cleanly on older systemd, and stays on host scopes", async () => {
  expect(agentsSlice({})).toBe(AGENTS_SLICE);
  expect(agentsSlice({ [AGENTS_SLICE_ENV]: "" })).toBeUndefined();
  expect(agentsSlice({ [AGENTS_SLICE_ENV]: "custom.slice" })).toBe("custom.slice");

  expect(sliceCgroupPath(AGENTS_SLICE)).toEqual(["fleetd.slice", "fleetd-agents.slice"]);
  expect(sliceCgroupPath("fleetd-a-b.slice")).toEqual(["fleetd.slice", "fleetd-a.slice", "fleetd-a-b.slice"]);
  expect(sliceCgroupPath("plain.slice")).toEqual(["plain.slice"]);

  expect(countCpuList("0-31\n")).toBe(32);
  expect(countCpuList("0-3,8,10-11")).toBe(7);
  expect(countCpuList("5-2")).toBeUndefined();
  expect(countCpuList("nope")).toBeUndefined();
  // Real machine CPU count (never clamped by a caller's cgroup CPUQuota, unlike availableParallelism under Bun).
  expect(machineCores()).toBe(cpus().length);

  expect(sliceCpuQuota(32)).toBe(28);
  expect(sliceCpuQuota(16)).toBe(14);
  expect(sliceCpuQuota(8)).toBe(7);
  expect(sliceCpuQuota(2)).toBe(1);
  expect(sliceCpuQuota(1)).toBeUndefined();

  const cap = memoryCap(64 * 1024 ** 3, 8 * 1024 ** 3);
  expect(cap).toEqual({ max: 48 * 1024 ** 3, swapMax: 4 * 1024 ** 3 });

  const tries = slicePropertyTries(cap, 28);
  expect(tries[0]).toEqual([
    `MemoryMax=${cap.max}`,
    `MemorySwapMax=${cap.swapMax}`,
    "CPUQuota=2800%",
    "CPUQuotaPeriodSec=10ms",
    "CPUWeight=50",
  ]);
  expect(tries[1]).toEqual([`MemoryMax=${cap.max}`, `MemorySwapMax=${cap.swapMax}`, "CPUQuota=2800%", "CPUWeight=50"]);
  expect(tries[2]).toEqual([`MemoryMax=${cap.max}`, `MemorySwapMax=${cap.swapMax}`]);
  expect(tries[3]).toEqual([`MemoryMax=${cap.max}`]);
  expect(slicePropertyTries(cap, undefined)[0]).toEqual([`MemoryMax=${cap.max}`, `MemorySwapMax=${cap.swapMax}`, "CPUWeight=50"]);

  // Fake systemctl: rejects CPUQuotaPeriodSec, accepts the next try without it.
  const dir = join(home.dir, "slice-cfg");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "calls.log");
  const fakeCtl = join(dir, "systemctl");
  writeFileSync(
    fakeCtl,
    `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  *CPUQuotaPeriodSec*) exit 1 ;;
esac
exit 0
`,
  );
  chmodSync(fakeCtl, 0o755);
  const applied = await configureSlice(fakeCtl, AGENTS_SLICE, cap, 28, {});
  expect(applied).toEqual(tries[1]);
  const calls = readFileSync(log, "utf8").trim().split("\n");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toStartWith(`--user set-property --runtime ${AGENTS_SLICE} `);
  expect(calls[1]).toBe(`--user set-property --runtime ${AGENTS_SLICE} ${tries[1]!.join(" ")}`);

  // Failing systemctl returns undefined instead of throwing.
  const failCtl = join(dir, "systemctl-fail");
  writeFileSync(failCtl, "#!/bin/sh\nexit 1\n");
  chmodSync(failCtl, 0o755);
  expect(await configureSlice(failCtl, AGENTS_SLICE, cap, 28, {})).toBeUndefined();

  // Both agent scopes and host scopes keep --slice=fleetd-agents.slice; hostScope drops PartOf/Before.
  const base: Scope = {
    program: "/usr/bin/systemd-run",
    nodeUnit: "fleetd-node.service",
    oomContinue: true,
    memory: cap,
    slice: AGENTS_SLICE,
    sliceProps: applied,
    env: {},
  };
  const [, withNode] = command("/bin/true", [], base, "s1");
  expect(withNode).toContain(`--slice=${AGENTS_SLICE}`);
  expect(withNode).toContain("--property=PartOf=fleetd-node.service");
  const [, hosted] = command("/bin/true", [], hostScope(base), "s1");
  expect(hosted).toContain(`--slice=${AGENTS_SLICE}`);
  expect(hosted).not.toContain("--property=PartOf=fleetd-node.service");
});

test("watchMemory reports shared slice OOM kills when the enclosing slice hits its cap", async () => {
  const dir = join(home.dir, "slice-oom");
  const sliceDir = join(dir, AGENTS_SLICE);
  const scopeDir = join(sliceDir, "run-p1.scope");
  mkdirSync(scopeDir, { recursive: true });
  const cap = 48 * 1024 ** 3;
  writeFileSync(join(sliceDir, "memory.max"), `${cap}\n`);
  // Slice is past 25% of its cap, while the individual scope is small (< 25%).
  writeFileSync(join(sliceDir, "memory.current"), `${20 * 1024 ** 3}\n`);
  writeFileSync(join(scopeDir, "memory.max"), `${cap}\n`);
  writeFileSync(join(scopeDir, "memory.current"), `${2 * 1024 ** 3}\n`);
  writeFileSync(join(scopeDir, "memory.events"), "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n");
  writeFileSync(join(scopeDir, "cgroup.procs"), "");

  expect(parentSlice(scopeDir)).toEqual({ dir: sliceDir, max: cap });

  const file = noteFile(join(dir, "host"));
  const stop = watchMemory(file, scopeDir, 20);
  try {
    // Parent slice triggered OOM: oom_kill increments on the scope while the scope's own oom stays 0.
    writeFileSync(join(scopeDir, "memory.events"), "low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\n");
    for (const end = Date.now() + 2_000; !existsSync(file) && Date.now() < end; ) await Bun.sleep(20);
    expect(existsSync(file)).toBe(true);
    const noted = JSON.parse(readFileSync(file, "utf8")) as string;
    expect(noted).toContain("agents on this machine went past their shared memory cap of 48.0 GB");
  } finally {
    stop();
  }

  // Distinct wording for per-session vs shared slice kills.
  expect(words(undefined, cap, "2026-12-11T13:51:00.000Z", 64 * 1024 ** 3, false)).toContain("this session went past its memory cap");
  expect(words(undefined, cap, "2026-12-11T13:51:00.000Z", 64 * 1024 ** 3, true)).toContain("agents on this machine went past their shared memory cap");
});
