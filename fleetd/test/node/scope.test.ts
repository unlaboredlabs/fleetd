// Ports crates/fleetd/src/node/runner/scope.rs's tests: the systemd-run command, the node's unit from its cgroup, the
// recheck, and a session that starts in its scope, or without one when systemd-run doesn't start it.
import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runNodeAction } from "../../src/node/actions/index.ts";
import { PROTOCOL } from "../../src/node/runner/host.ts";
import { type Build, type Scope, spawnScoped } from "../../src/node/runner/scope.ts";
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
