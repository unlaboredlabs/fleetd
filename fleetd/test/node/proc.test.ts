// What sessions leave running (sessions/proc.rs and runner/host.rs `end_left`'s own cases): a starting node stops
// what a dead node's sessions left under its home, and a recorded claude with its tool children; a task's end stops
// what its hosts recorded its tree left behind. Nothing else, a person's look at a file there included.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { marker } from "../../src/node/runner/host.ts";
import { statOf } from "../../src/node/runner/procs.ts";
import { killOrphans, killRecorded } from "../../src/node/sessions/proc.ts";
import { tempHome } from "../helpers.ts";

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

describe.if(linux)("on Linux", () => {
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
      expect(await killOrphans(home.dir, { hosts: [host.pid], sessions: new Set(["s-adopted"]) })).toBe(2);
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
