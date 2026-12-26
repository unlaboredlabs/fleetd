// An agent survives its node's restart: the node, a systemd user service as fleetd-node is (KillMode=mixed), starts a
// session's host with its own launch, in a transient scope of its own (src/node/runner/scope.ts); `systemctl --user
// restart` of the node leaves the host running, and the node that comes up re-adopts it. Without the scope the
// restart kills the host, as it did before scopes. Skipped where no user systemd manager answers (most CI runners).
import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostLink, launch, marker, readRegistration, shutdown, startOf } from "../../src/node/runner/host.ts";
import { spareGroups, statOf } from "../../src/node/runner/procs.ts";
import { AGENTS_SLICE_ENV, current, killHostScope, machineCores, scopePath, sliceCpuQuota } from "../../src/node/runner/scope.ts";
import { alive, tempHome, waitFor } from "../helpers.ts";

setDefaultTimeout(120_000);
const home = tempHome();
const units: string[] = [];
const hosts: number[] = [];
/** The scoped hosts' own transient scopes, read at launch. */
const hostScopes: string[] = [];
/** Unique temporary slice for this test so it never writes the live machine's `fleetd-agents.slice`. */
const testSlice = `fleetdtest${process.pid}.slice`;

const run = (argv: string[]) => Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
const scopes = process.platform === "linux" && Bun.which("systemctl") !== null && (await current()) !== undefined;

test.skipIf(!scopes)("a service without a working scope refuses an approved command before starting it", () => {
  const service = run([
    "systemd-run", "--user", "--pipe", "--wait", "--collect", "--quiet", "--property=KillMode=mixed",
    `--working-directory=${join(import.meta.dir, "../..")}`, `--setenv=HOME=${home.dir}`, `--setenv=PATH=${home.dir}`,
    `--setenv=TMPDIR=${home.dir}`, `--setenv=FLEETD_HOME=${home.dir}`, process.execPath, "-e", `
      import { GatedRuns } from "./src/node/gated/index.ts";
      const home = process.env.HOME;
      const frame = { id: "run", requestId: "Q1", argv: ["/usr/bin/touch", "started"], cwd: home, timeoutSec: 10 };
      const result = await new GatedRuns(home, "lab").run(frame, "hub", { home, machineId: "lab", roots: [home] });
      console.log(result.error);
    `,
  ]);
  expect(service.exitCode).toBe(0);
  expect(service.stdout.toString()).toContain("systemd scope");
  expect(existsSync(join(home.dir, "started"))).toBe(false);
});

afterAll(() => {
  // Only what this test started: its hosts by pid, its node units by name.
  for (const pid of hosts) {
    // Never 0 or less: kill(0) signals this whole process group, the test runner with it.
    if (!(pid > 0)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  // Run inside an agent's session, the signals above don't reach a host systemd started (its signal fence,
  // src/node/runner/host/fence.ts): stopping the host's own scope does.
  for (const unit of [...hostScopes, ...units]) run(["systemctl", "--user", "stop", unit]);
  run(["systemctl", "--user", "set-property", "--runtime", testSlice, "CPUQuota=", "CPUQuotaPeriodSec=", "CPUWeight=", "MemoryMax=", "MemorySwapMax="]);
  run(["systemctl", "--user", "stop", testSlice]);
  run(["systemctl", "--user", "revert", testSlice]);
  home.done();
});

/** Whether pid exists: EPERM is one this process may not signal, as a session's fence refuses a process outside it. */
const until = (what: string, fn: () => boolean, ms = 30_000) => waitFor(fn, ms, what, 50);

/** The session host: the fake one (fake-host.ts) as a binary of its own. */
function hostBinary(): string {
  const out = join(home.dir, "fleetd-session-host");
  if (!existsSync(out)) {
    const built = run([process.execPath, "build", "--compile", join(import.meta.dir, "fake-host.ts"), "--outfile", out]);
    if (built.exitCode !== 0) throw new Error(`couldn't build the fake host: ${built.stderr.toString()}`);
  }
  return out;
}

/** Starts the node part (scope-node.ts) as a user service; resolves with its unit and dir once it started its host. */
async function node(mode: "scoped" | "unscoped") {
  const dir = join(home.dir, mode);
  mkdirSync(dir, { recursive: true });
  const unit = `fleetd-scope-test-${process.pid}-${mode}.service`;
  units.push(unit);
  const env = [
    ...["PATH", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].flatMap((k) => (process.env[k] ? [`--setenv=${k}=${process.env[k]}`] : [])),
    `--setenv=${AGENTS_SLICE_ENV}=${testSlice}`,
  ];
  const started = run([
    "systemd-run",
    "--user",
    `--unit=${unit}`,
    "--property=KillMode=mixed",
    "--quiet",
    ...env,
    process.execPath,
    join(import.meta.dir, "scope-node.ts"),
    dir,
    mode,
    hostBinary(),
  ]);
  if (started.exitCode !== 0) throw new Error(`systemd-run: ${started.stderr.toString()}`);
  await until(`${mode} host launched`, () => existsSync(join(dir, "launched")));
  const pid = Number(readFileSync(join(dir, "launched"), "utf8"));
  hosts.push(pid);
  return { unit, dir, pid };
}

const cgroup = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, "utf8");

for (const ending of ["killed", "stopped", "detached", "detached-killed"]) {
  test.skipIf(!scopes)(`a ${ending} session host leaves no unmarked child in its scope on exit`, async () => {
    const sessionId = `devbox-${process.pid}-${ending}`;
    const dir = join(home.dir, sessionId);
    const tool = `read pid rest </proc/self/stat; echo "$pid" > ${sessionId}.pid; exec /bin/sleep 60`;
    const options = {
      fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")],
      dir,
      sessionId,
      cwd: home.dir,
      scope: await current(),
      env: { PATH: process.env.PATH ?? "", FLEETD_RUNNER_SESSION: marker(sessionId) },
      program: "/bin/sh",
      args: ["-c", `(setsid env -i /bin/sh -c '${tool}' </dev/null >/dev/null 2>&1 &); exec cat >/dev/null`],
    };
    let link: HostLink | undefined;
    if (ending.startsWith("detached")) {
      const launcher = Bun.spawnSync([process.execPath, join(import.meta.dir, "scope-node.ts"), dir, "detach"], { stdin: Buffer.from(JSON.stringify(options)) });
      expect(launcher.success).toBe(true);
    } else link = await launch(options);
    const { hostPid: host, pid, scope } = readRegistration(dir)!;
    const group = cgroup(host);
    const unit = /\/(run-[^/]+\.scope)\n/.exec(group)?.[1];
    expect(group).not.toBe(cgroup(process.pid));
    expect(scope).toBeDefined();
    expect(unit).toBeDefined();
    hostScopes.push(unit!);
    const file = join(home.dir, `${sessionId}.pid`);
    await until("the detached child", () => existsSync(file) && Number(readFileSync(file, "utf8")) > 1, 5_000);
    const child = Number(readFileSync(file, "utf8"));
    expect(cgroup(child)).toBe(group);
    const other = Bun.spawn(["systemd-run", "--user", "--scope", "--quiet", "--collect", `--description=fleetd agent ${sessionId}`, "sleep", "60"]);
    try {
      await until("another scope for the same session", () => cgroup(other.pid) !== cgroup(process.pid));
      if (!link) process.kill(host, ending === "detached" ? "SIGTERM" : "SIGKILL");
      else {
        if (ending === "killed") {
          await link.detach();
          link = await HostLink.connect(dir);
          expect(startOf(child)).toBeDefined();
          process.kill(host, "SIGKILL");
        } else link.send(shutdown());
        while (await link.next()) link.applied++;
      }
      await until("the host to exit", () => startOf(host) === undefined);
      await until("the scope to empty", () => !existsSync(`/sys/fs/cgroup${scope}`), 5_000);
      expect(startOf(child)).toBeUndefined();
      expect(startOf(pid)).toBeUndefined();
      expect(startOf(other.pid)).toBeDefined();
    } finally {
      other.kill();
      await other.exited;
    }
  });
}

test.skipIf(!scopes)("scope cleanup catches a fork while resolving spared groups and leaves the shared group alive", async () => {
  const session = `devbox-fork-${process.pid}`;
  const fork = join(home.dir, "fork");
  const pidFile = join(home.dir, "pid");
  expect(run(["mkfifo", fork, pidFile]).success).toBe(true);
  const worker = Bun.spawn([
    "systemd-run", "--user", "--scope", "--quiet", "--collect", `--description=fleetd agent ${session}`, "sh", "-c",
    `setsid sh -c 'read pid rest </proc/self/stat; echo "$pid" > kept; exec sleep 60' &
     read go < fork
     setsid env -i /bin/sh -c 'read pid rest </proc/self/stat; echo "$pid" > pid; exec /bin/sleep 60' & wait`,
  ], { cwd: home.dir });
  const ready = join(home.dir, "kept");
  await until("the shared group", () => existsSync(ready) && Number(readFileSync(ready, "utf8")) > 1);
  const group = scopePath(worker.pid);
  expect(group).toBeDefined();
  expect(group).not.toBe(scopePath(process.pid));
  hostScopes.push(group!.split("/").at(-1)!);
  const kept = Number(readFileSync(ready, "utf8"));
  expect(statOf(kept)?.pgid).toBe(kept);
  let late = 0;
  spareGroups(() => {
    if (!late) {
      writeFileSync(fork, "go\n");
      late = Number(readFileSync(pidFile, "utf8"));
    }
    return new Set([kept]);
  });
  try {
    // Another session's scope is left alone; and `systemctl` is never waited for, which held the node's one thread up.
    const asked = spyOn(Bun, "spawnSync");
    killHostScope(group, `${session}-other`);
    expect(startOf(worker.pid)).toBeDefined();
    killHostScope(group, session);
    const waited = asked.mock.calls.length;
    asked.mockRestore();
    expect(waited).toBe(0);
    expect(late).toBeGreaterThan(1);
    await until("the worker and its late child to exit", () => startOf(worker.pid) === undefined && startOf(late) === undefined, 5_000);
    expect(startOf(kept)).toBeDefined();
  } finally {
    spareGroups(() => new Set());
  }
});

test.skipIf(!scopes)("an agent's host in its own scope survives its node's restart, and the next node re-adopts it", async () => {
  const n = await node("scoped");
  expect(alive(n.pid)).toBe(true);
  // Its own transient scope inside the test's isolated slice, outside the node's unit.
  const cg = cgroup(n.pid);
  const scope = /\/(run-[^/]+\.scope)\n/.exec(cg)?.[1];
  expect(scope).toBeDefined();
  hostScopes.push(scope!);
  expect(cg).not.toContain(n.unit);
  expect(cg).toContain(`/${testSlice}/`);
  // Sized from the machine's real CPU count, never clamped by a caller's cgroup CPUQuota.
  const wantCpus = sliceCpuQuota(machineCores());
  if (wantCpus !== undefined) {
    const quota = run(["systemctl", "--user", "show", testSlice, "-p", "CPUQuotaPerSecUSec", "--value"]).stdout.toString().trim();
    expect(quota).toBe(`${wantCpus}s`);
  }
  const restarted = run(["systemctl", "--user", "restart", n.unit]);
  expect(restarted.exitCode).toBe(0);
  await until("the next node re-adopted it", () => existsSync(join(n.dir, "adopted")));
  expect(Number(readFileSync(join(n.dir, "adopted"), "utf8"))).toBe(n.pid);
  expect(alive(n.pid)).toBe(true);
});
