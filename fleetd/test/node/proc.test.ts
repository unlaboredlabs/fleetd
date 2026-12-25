// What sessions leave running (sessions/proc.rs and runner/host.rs `end_left`'s own cases): a starting node stops
// what a dead node's sessions left under its home, and a recorded claude with its tool children; a task's end stops
// what its hosts recorded its tree left behind. Nothing else, a person's look at a file there included.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { killTree, marker } from "../../src/node/runner/host.ts";
import { HostMonitors } from "../../src/node/runner/host/monitor.ts";
import { statOf } from "../../src/node/runner/procs.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { killOrphans, killRecorded } from "../../src/node/sessions/proc.ts";
import { tempHome } from "../helpers.ts";
import { sessionConfig } from "./session-kit.ts";

setDefaultTimeout(30_000);
const linux = process.platform === "linux";
/** The socket of the node a restart's sweep runs in, which each of its spawns names. */
const SOCK = "/n/node/lead.sock";

/** `sh` running `before`, with `args` and `env`, waiting on a `sleep` it started; once the sleep runs, both pids. */
async function leftover(env: Record<string, string>, before: string, args: string[] = [], detached = false) {
  const child = Bun.spawn(["sh", "-c", `${before} sleep 30 & echo $!; wait`, "leftover", ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    stdout: "pipe",
    // A process group of its own, as claude's is.
    ...(detached ? { detached: true } : {}),
  });
  const reader = child.stdout.getReader();
  let out = "";
  while (!out.includes("\n")) out += new TextDecoder().decode((await reader.read()).value);
  const sleep = Number(out.trim());
  const until = Date.now() + 10_000;
  while (Bun.spawnSync(["cat", `/proc/${sleep}/comm`]).stdout.toString().trim() !== "sleep") {
    if (Date.now() > until) throw new Error("the sleep never started");
    await Bun.sleep(10);
  }
  return { child, sleep };
}

const alive = (pid: number) => {
  const p = statOf(pid);
  return p !== undefined && !p.zombie;
};
const goneSoon = async (pids: number[]) => {
  const until = Date.now() + 5_000;
  while (pids.some(alive) && Date.now() < until) await Bun.sleep(20);
  return pids.filter(alive);
};

function cleanup(...trees: Awaited<ReturnType<typeof leftover>>[]) {
  for (const { child, sleep } of trees) {
    child.kill("SIGKILL");
    if (alive(sleep)) process.kill(sleep, "SIGKILL");
  }
}

describe.if(linux)("on Linux", () => {
  test("a restart reaps a session's leftovers, not a separate process that inherited only its TMPDIR", async () => {
    const home = tempHome();
    const session = `gone-${process.pid}`;
    const TMPDIR = join(home.dir, "tmp", "scratch");
    const other = await leftover({ TMPDIR }, "", [], true);
    const unknown = await leftover({ TMPDIR, FLEETD_RUNNER_SESSION: marker("unknown") }, "");
    const ours = await leftover({ TMPDIR, FLEETD_RUNNER_SESSION: marker(session) }, "setsid", [], true);
    try {
      const killed = await killOrphans(home.dir, { hosts: [], sessions: new Set(), known: async () => new Set([session]) });
      expect(await goneSoon([ours.child.pid, ours.sleep])).toEqual([]);
      expect([other.child.pid, other.sleep, unknown.child.pid, unknown.sleep].every(alive)).toBe(true);
      expect(killed).toBe(2);
    } finally {
      cleanup(other, unknown, ours);
      home.done();
    }
  });

  test("a machine its workspace removed ends what its idle sessions left running", async () => {
    const home = tempHome();
    const session = `idle-${process.pid}`;
    const service = await SessionService.start(sessionConfig(home.dir));
    service.store.commit({ summary: { sessionId: session, projectId: "p1" }, local: { cwd: home.dir } } as never, [], false);
    const ours = await leftover({ TMPDIR: join(home.dir, "node", "tmp", "scratch"), FLEETD_RUNNER_SESSION: marker(session) }, "setsid", [], true);
    try {
      await service.store.flushed();
      service.store.unload(() => false, Infinity);
      await service.leave();
      expect(await goneSoon([ours.child.pid, ours.sleep])).toEqual([]);
    } finally {
      cleanup(ours);
      home.done();
    }
  });

  const scoped = linux && Bun.which("systemctl") && Bun.which("systemd-run") && Bun.spawnSync(["systemd-run", "--user", "--scope", "--quiet", "true"]).success;
  test.skipIf(!scoped)("stopping an active Monitor leaves a separate scope in its process group alive", async () => {
    const home = tempHome();
    const ready = Promise.withResolvers<string>();
    const { PATH, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
    const monitors = new HostMonitors({
      cwd: home.dir, marker: marker(`monitor-${process.pid}`), onWake: ready.resolve,
      env: { PATH, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, TMPDIR: home.dir },
    });
    const command = `systemd-run --user --scope --quiet --collect sh -c 'read pid comm state parent rest </proc/self/stat; echo "$pid $parent"; exec sleep 30' & wait`;
    let dummy = 0;
    try {
      expect(monitors.arm({ command }).ok).toBe(true);
      const wake = await ready.promise;
      expect(wake).toMatch(/output:\n\d+ \d+$/);
      const line = wake.split("\n")[1]!;
      const [child, parent] = line.split(" ").map(Number);
      expect(child).toBeGreaterThan(1);
      dummy = child!;
      expect(statOf(dummy)?.pgid).toBe(parent!);
      monitors.stop();
      expect(await goneSoon([parent!])).toEqual([]);
      expect(alive(dummy)).toBe(true);
    } finally {
      monitors.stop();
      if (dummy > 1 && alive(dummy)) process.kill(dummy, "SIGKILL");
      home.done();
    }
  });

  test.skipIf(!scoped)("a restart spares a separate user scope even under a marked process in the same process group", async () => {
    const home = tempHome();
    const session = `scoped-${process.pid}`;
    const env = {
      TMPDIR: join(home.dir, "tmp", "scratch"),
      FLEETD_RUNNER_SESSION: marker(session),
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR!,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS!,
    };
    const scope = "systemd-run --user --scope --quiet --collect";
    const other = await leftover(env, scope, [], true);
    const ours = await leftover(env, `${scope} --description='fleetd agent ${session}'`, [], true);
    const build = await leftover(env, `${scope} --description='fleetd heavy run'`, [], true);
    try {
      expect(statOf(other.sleep)?.pgid).toBe(other.child.pid);
      await killOrphans(home.dir, { hosts: [], sessions: new Set(), known: async () => new Set([session]) });
      expect(await goneSoon([other.child.pid, ours.child.pid, ours.sleep, build.child.pid, build.sleep])).toEqual([]);
      expect(alive(other.sleep)).toBe(true);
      await killRecorded(other.child.pid, "0", session, SOCK, 100);
      killTree({ protocol: 1, pid: other.child.pid, hostPid: 0, marker: env.FLEETD_RUNNER_SESSION });
      expect(alive(other.sleep)).toBe(true);
    } finally {
      cleanup(other, ours, build);
      home.done();
    }
  });

  /** On Nov 22 a node's start took a CLI a test had just started (66 ms old) and a box's bootstrap for orphans, and
   * SIGTERM'd them: the node had read what each re-adopted session ran as it re-adopted it, before the sweep looked. */
  test("a re-adopted session's processes are spared as the sweep finds them: one started after its re-adoption, and one of its marker", async () => {
    const home = tempHome();
    const scratch = join(home.dir, "tmp", "0a1b");
    mkdirSync(scratch, { recursive: true });
    // A session host re-adopted with nothing under it yet, which starts a process before the sweep runs.
    const host = Bun.spawn(["sh", "-c", "read go; sleep 30 & echo $!; wait"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: scratch },
      stdin: "pipe",
      stdout: "pipe",
    });
    const reader = host.stdout.getReader();
    host.stdin.write("go\n");
    host.stdin.flush();
    let out = "";
    while (!out.includes("\n")) out += new TextDecoder().decode((await reader.read()).value);
    const late = Number(out.trim());
    // A process of a re-adopted session outside its host's tree (a double fork's), and one of a session gone.
    const marked = await leftover({ TMPDIR: scratch, FLEETD_RUNNER_SESSION: marker("s-adopted") }, "");
    const gone = await leftover({ TMPDIR: scratch, FLEETD_RUNNER_SESSION: marker("s-gone") }, "");
    try {
      expect(await killOrphans(home.dir, { hosts: [host.pid], sessions: new Set(["s-adopted"]), known: async () => new Set(["s-adopted", "s-gone"]) })).toBe(2);
      await gone.child.exited;
      expect(gone.child.signalCode).toBe("SIGTERM");
      for (const p of [host.pid, late, marked.child.pid, marked.sleep]) expect(alive(p)).toBe(true);
    } finally {
      host.kill("SIGKILL");
      for (const p of [late, marked.sleep, gone.sleep]) {
        try {
          process.kill(p, "SIGKILL");
        } catch {}
      }
      marked.child.kill("SIGKILL");
      home.done();
    }
  });

  test("a restart kills the recorded claude and its tool children only", async () => {
    const session = `restart-${process.pid}`;
    const claude = await leftover({ FLEETD_RUNNER_SESSION: marker(session), FLEETD_NODE_SOCK: SOCK }, "setsid", [], true);
    const bystander = await leftover({ FLEETD_RUNNER_SESSION: marker("another"), FLEETD_NODE_SOCK: SOCK }, "setsid", [], true);
    try {
      await killRecorded(claude.child.pid, String(statOf(claude.child.pid)!.start), session, SOCK, 5_000);
      await claude.child.exited;
      expect(await goneSoon([claude.sleep])).toEqual([]);
      expect(alive(bystander.sleep)).toBe(true);
    } finally {
      bystander.child.kill("SIGKILL");
      process.kill(bystander.sleep, "SIGKILL");
    }
  });

  /** On Nov 22 two runs of a test side by side each had a session `a-lost`: one node's restart stopped the other's
   * host, whose Monitor then read as lost with its claude. */
  test("a restart leaves a session of the same id that another node on the machine spawned", async () => {
    const session = `same-${process.pid}`;
    const died = await leftover({ FLEETD_RUNNER_SESSION: marker(session), FLEETD_NODE_SOCK: SOCK }, "setsid", [], true);
    const start = String(statOf(died.child.pid)!.start);
    died.child.kill("SIGKILL");
    await died.child.exited;
    const others = await leftover({ FLEETD_RUNNER_SESSION: marker(session), FLEETD_NODE_SOCK: "/elsewhere/node/lead.sock" }, "setsid", [], true);
    try {
      await killRecorded(died.child.pid, start, session, SOCK, 5_000);
      expect(await goneSoon([died.sleep])).toEqual([]);
      expect(alive(others.child.pid)).toBe(true);
      expect(alive(others.sleep)).toBe(true);
    } finally {
      others.child.kill("SIGKILL");
      process.kill(others.sleep, "SIGKILL");
    }
  });

  test("a restart finds tool children orphaned by a claude that already died, one from before nodes named themselves too", async () => {
    const session = `died-${process.pid}`;
    const claude = await leftover({ FLEETD_RUNNER_SESSION: marker(session) }, "setsid", [], true);
    const start = String(statOf(claude.child.pid)!.start);
    claude.child.kill("SIGKILL");
    await claude.child.exited;
    expect(alive(claude.sleep)).toBe(true);
    await killRecorded(claude.child.pid, start, session, SOCK, 5_000);
    expect(await goneSoon([claude.sleep])).toEqual([]);
  });
});
