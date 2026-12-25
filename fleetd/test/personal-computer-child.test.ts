// Real OS subprocess tests for the computer-side child runtime (`fleetd/src/personal_computer/child.ts`):
// 1. Parent `kill -9` (SIGKILL) kills the child AND its running command (zero orphans).
// 2. Stop kills BOTH the command shell AND a detached (`setsid` / double-forked) descendant process,
//    and tells the lead the person stopped it (not that it failed).
// 3. Offline switch-off kills running work immediately without waiting for network and records a pending revoke.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { personalComputerLinkArea, wirePersonalComputers } from "../src/hub/personal_computers/index.ts";
import { register as registerPersonalComputers } from "../src/hub/personal_computers/tools.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { PersonalComputerClient } from "../src/personal_computer/client.ts";
import { killClientRuns, macOrphans, type MacProcess, runPersonalCommand } from "../src/personal_computer/exec.ts";
import { generatePersonalComputerKey, readPendingRevokes } from "../src/personal_computer/key.ts";
import { PC_REFUSE } from "../src/shared/personal_computer.ts";
import type { PcAppToChild } from "../src/shared/personal_computer_link.ts";
import type { PersonRef, ProjectRef } from "../src/shared/contracts.ts";
import { caller, testHub } from "./hub-helpers.ts";
import { answering } from "./lead-input.ts";

const CHILD_SCRIPT = join(import.meta.dir, "../src/personal_computer/child.ts");
const BOT: ProjectRef = { machineId: "devbox", projectId: "shop" };
const THREAD = { machineId: BOT.machineId, threadId: "th-lead" };
const ALICE: PersonRef = { personId: "p_alice123", name: "Alice" };

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 6000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function setupHub() {
  const th = testHub(Date.now());
  const { hub } = th;
  const tools = new Registry();
  const root = mkdtempSync(join(tmpdir(), "fleetd-pc-child-test-"));
  registerPersonalComputers(tools);
  wirePersonalComputers(hub);

  hub.db.conn
    .query("INSERT OR REPLACE INTO people (person_id, name, role, created_ms) VALUES (?1, ?2, 'owner', 1)")
    .run(ALICE.personId, ALICE.name);

  store(hub).projectsUpsertMany(BOT.machineId, [
    {
      ...BOT,
      title: "Shop Bot",
      workspaceRoot: join(root, "workspace-shop"),
      lastActivityAt: new Date(hub.clock.now()).toISOString(),
      threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
    } as never,
  ]);
  new LeadRecords(hub.db).leadPut({
    projectRef: BOT,
    threadId: THREAD.threadId,
    sessionGeneration: 1,
    startedAt: new Date(hub.clock.now()).toISOString(),
  });
  const aliceMsg = chat(hub).add(BOT, { author: "human", person: ALICE, text: "Run on my machine", delivery: "turn" }).message;
  answering(hub, BOT, aliceMsg);

  const server = serve(hub, tools, 0);
  const hubUrl = `http://127.0.0.1:${server.port}`;

  cleanups.push(async () => {
    hub.shutdown.abort();
    await stop(server);
    th.done();
    rmSync(root, { recursive: true, force: true });
  });

  const callTool = async <T,>(
    c: ReturnType<typeof caller>,
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> => {
    const out = await tools.call(hub, c, name, args);
    if ("error" in out) throw new Error(`Tool ${name} failed: ${JSON.stringify(out.error)}`);
    return out.output as T;
  };

  const enableComputer = async (name: string) => {
    const keys = generatePersonalComputerKey();
    const res = await callTool<{ computer: { computerId: string; name: string } }>(
      caller("operate", true, ALICE),
      "personal_computer_enable",
      {
        name,
        platform: process.platform === "darwin" ? "macos" : "linux",
        pubKey: keys.pubKey,
      },
    );
    const dataDir = join(root, `data-${res.computer.computerId}`);
    mkdirSync(dataDir, { recursive: true });
    return { ...res.computer, ...keys, dataDir };
  };

  const callAsLead = async (
    args: Record<string, unknown>,
  ): Promise<{ id: string; result?: Record<string, unknown>; error?: { code: string; message: string } }> =>
    (await leadCalls(hub).answer(BOT.machineId, {
      id: crypto.randomUUID(),
      cwd: join(root, "workspace-shop"),
      threadId: THREAD.threadId,
      call: { op: "personal_computer", ...args } as LeadCall,
    })) as { id: string; result?: Record<string, unknown>; error?: { code: string; message: string } };

  return { hub, tools, callTool, server, root, hubUrl, enableComputer, callAsLead };
}

describe("personal computer child process lifecycle", () => {
  test("parent kill -9 (SIGKILL) terminates the child AND its active command with zero orphans", async () => {
    const rig = setupHub();
    const { hub, root, hubUrl, enableComputer, callAsLead } = rig;
    const comp = await enableComputer("Alice Kill9 Box");
    const childPidFile = join(root, "child.pid");
    const sleeperPidFile = join(root, "sleeper.pid");

    // Spawn a real intermediate "desktop app" parent process that forks our child and holds its stdin open.
    const parentScript = `
      import { writeFileSync } from "node:fs";
      const child = Bun.spawn([process.execPath, "run", ${JSON.stringify(CHILD_SCRIPT)}], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });
      writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
      const startMsg = ${JSON.stringify({
        t: "start",
        config: {
          hubUrl,
          computerId: comp.computerId,
          name: comp.name,
          platform: process.platform === "darwin" ? "macos" : "linux",
          dataDir: comp.dataDir,
          privateKeyB64: comp.privateKeyB64,
          pubKey: comp.pubKey,
          parentPid: 0,
        },
      })};
      startMsg.config.parentPid = process.pid;
      child.stdin.write(JSON.stringify(startMsg) + "\\n");
      child.stdin.flush();
      setInterval(() => {}, 10_000);
    `;
    const parent = Bun.spawn([process.execPath, "-e", parentScript], {
      stdout: "ignore",
      stderr: "inherit",
    });
    cleanups.push(() => {
      try {
        process.kill(parent.pid, "SIGKILL");
      } catch {}
    });

    await waitFor(() => existsSync(childPidFile) && personalComputerLinkArea(hub).isOnline(comp.computerId), 8000, "child online");
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    expect(isAlive(childPid)).toBe(true);

    // Start a long-running command that records its own PID.
    const runPromise = callAsLead({
      action: "run",
      command: `sleep 60 & echo $! > ${JSON.stringify(sleeperPidFile)}; wait`,
      timeoutSec: 60,
    });
    await waitFor(() => existsSync(sleeperPidFile) && readFileSync(sleeperPidFile, "utf8").trim().length > 0, 5000, "sleeper pid");
    const sleeperPid = Number(readFileSync(sleeperPidFile, "utf8").trim());
    expect(isAlive(sleeperPid)).toBe(true);

    // Hard-kill (`kill -9`) the parent app process!
    process.kill(parent.pid, "SIGKILL");
    await parent.exited;

    // Both the child process AND the running command must exit promptly with zero orphans.
    await waitFor(() => !isAlive(childPid) && !isAlive(sleeperPid), 6000, "child and sleeper dead after parent SIGKILL");
    expect(isAlive(childPid)).toBe(false);
    expect(isAlive(sleeperPid)).toBe(false);

    // Clean up any leftover pending promise from hub disconnect.
    await runPromise;
  }, 15_000);

  test("Stop kills both the command and a detached (setsid/double-forked) descendant, reports stoppedByPerson, and tells the app when it can't be sure", async () => {
    const rig = setupHub();
    const { hub, callTool, root, hubUrl, enableComputer, callAsLead } = rig;
    const comp = await enableComputer("Alice Detach Box");
    const detachedPidFile = join(root, "detached.pid");

    const child = Bun.spawn([process.execPath, "run", CHILD_SCRIPT], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      // No systemd that keeps the command together (and no app on a Mac), so what cut every tie could be missed.
      env: { ...process.env, XDG_RUNTIME_DIR: "/nonexistent" },
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });

    const startMsg: PcAppToChild = {
      t: "start",
      config: {
        hubUrl,
        computerId: comp.computerId,
        name: comp.name,
        platform: process.platform === "darwin" ? "macos" : "linux",
        dataDir: comp.dataDir,
        privateKeyB64: comp.privateKeyB64,
        pubKey: comp.pubKey,
        parentPid: process.pid,
      },
    };
    child.stdin.write(`${JSON.stringify(startMsg)}\n`);
    await child.stdin.flush();

    await waitFor(() => personalComputerLinkArea(hub).isOnline(comp.computerId), 8000, "child online");

    // Launch a command that spawns a completely detached (`detached: true` -> own session/pgid) descendant sleeper.
    const spawnDetachedCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs"; ` +
        `const p = spawn("sleep", ["60"], { detached: true, stdio: "ignore" }); p.unref(); ` +
        `writeFileSync(${JSON.stringify(detachedPidFile)}, String(p.pid)); ` +
        `setInterval(() => {}, 1000);`,
    )}`;

    const runPromise = callAsLead({ action: "run", command: spawnDetachedCmd, timeoutSec: 60 });
    await waitFor(() => existsSync(detachedPidFile) && readFileSync(detachedPidFile, "utf8").trim().length > 0, 6000, "detached pid");
    const detachedPid = Number(readFileSync(detachedPidFile, "utf8").trim());
    expect(isAlive(detachedPid)).toBe(true);

    // Person clicks Stop!
    const stopRes = await callTool<{ ok: boolean; stopped: boolean }>(
      caller("operate", true, ALICE),
      "personal_computer_stop",
      { computerId: comp.computerId },
    );
    expect(stopRes).toEqual({ ok: true, stopped: true });

    // Detached descendant MUST be dead.
    await waitFor(() => !isAlive(detachedPid), 5000, "detached descendant dead");
    expect(isAlive(detachedPid)).toBe(false);

    // Lead is told the person stopped it — NOT that it failed!
    const runResult = await runPromise;
    expect(runResult.error).toBeUndefined();
    expect(runResult.result).toMatchObject({
      stoppedByPerson: true,
      notice: PC_REFUSE.stoppedByPerson,
    });

    const shutdownMsg: PcAppToChild = { t: "shutdown", revoke: false };
    child.stdin.write(`${JSON.stringify(shutdownMsg)}\n`);
    await child.stdin.flush();
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toContain('{"t":"may_remain","botTitle":"Shop Bot"}\n');
  }, 15_000);

  test("offline switch-off kills running work immediately and records pending revoke", async () => {
    const rig = setupHub();
    const { hub, server, root, hubUrl, enableComputer, callAsLead } = rig;
    const comp = await enableComputer("Alice Offline Box");
    const sleeperPidFile = join(root, "offline-sleeper.pid");

    const child = Bun.spawn([process.execPath, "run", CHILD_SCRIPT], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });

    const startMsg: PcAppToChild = {
      t: "start",
      config: {
        hubUrl,
        computerId: comp.computerId,
        name: comp.name,
        platform: process.platform === "darwin" ? "macos" : "linux",
        dataDir: comp.dataDir,
        privateKeyB64: comp.privateKeyB64,
        pubKey: comp.pubKey,
        parentPid: process.pid,
      },
    };
    child.stdin.write(`${JSON.stringify(startMsg)}\n`);
    await child.stdin.flush();
    await waitFor(() => personalComputerLinkArea(hub).isOnline(comp.computerId), 8000, "child online");

    // Start a long-running command.
    const runPromise = callAsLead({
      action: "run",
      command: `sleep 60 & echo $! > ${JSON.stringify(sleeperPidFile)}; wait`,
      timeoutSec: 60,
    });
    await waitFor(() => existsSync(sleeperPidFile) && readFileSync(sleeperPidFile, "utf8").trim().length > 0, 5000, "offline sleeper pid");
    const sleeperPid = Number(readFileSync(sleeperPidFile, "utf8").trim());
    expect(isAlive(sleeperPid)).toBe(true);

    // Go offline (stop the hub server completely) while the command is running.
    await stop(server);
    await Bun.sleep(150);

    // Turn the switch off while offline (`shutdown { revoke: true }`).
    const offMsg: PcAppToChild = { t: "shutdown", revoke: true };
    child.stdin.write(`${JSON.stringify(offMsg)}\n`);
    await child.stdin.flush();

    expect(await child.exited).toBe(0);
    await waitFor(() => !isAlive(sleeperPid), 4000, "sleeper dead after offline off");
    expect(isAlive(sleeperPid)).toBe(false);
    expect(readPendingRevokes(comp.dataDir)).toContain(comp.computerId);
    expect(existsSync(join(comp.dataDir, "activity.jsonl"))).toBe(false);

    await runPromise;
  }, 15_000);

  test("writing to a named pipe (FIFO) fails immediately without freezing Stop or shutdown", async () => {
    const rig = setupHub();
    const { hub, root, hubUrl, enableComputer, callAsLead } = rig;
    const comp = await enableComputer("Alice FIFO Box");
    const sleeperPidFile = join(root, "fifo-sleeper.pid");
    const fifoPath = join(root, "unopened.pipe");
    expect(Bun.spawnSync(["mkfifo", fifoPath]).exitCode).toBe(0);

    const child = Bun.spawn([process.execPath, "run", CHILD_SCRIPT], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });

    const startMsg: PcAppToChild = {
      t: "start",
      config: {
        hubUrl,
        computerId: comp.computerId,
        name: comp.name,
        platform: process.platform === "darwin" ? "macos" : "linux",
        dataDir: comp.dataDir,
        privateKeyB64: comp.privateKeyB64,
        pubKey: comp.pubKey,
        parentPid: process.pid,
      },
    };
    child.stdin.write(`${JSON.stringify(startMsg)}\n`);
    await child.stdin.flush();
    await waitFor(() => personalComputerLinkArea(hub).isOnline(comp.computerId), 8000, "child online");

    const runPromise = callAsLead({
      action: "run",
      command: `sleep 60 & echo $! > ${JSON.stringify(sleeperPidFile)}; wait`,
      timeoutSec: 60,
    });
    await waitFor(() => existsSync(sleeperPidFile) && readFileSync(sleeperPidFile, "utf8").trim().length > 0, 5000, "sleeper pid");
    const sleeperPid = Number(readFileSync(sleeperPidFile, "utf8").trim());
    expect(isAlive(sleeperPid)).toBe(true);

    // Attempt to write to an unopened FIFO while the command runs: must fail immediately, never block the helper.
    const writeRes = await callAsLead({ action: "write_file", path: fifoPath, content: "block me" });
    expect(writeRes.error?.message).toContain("Not a regular file");

    // Local Stop over IPC still kills the running command promptly and clean shutdown exits 0.
    const stopMsg: PcAppToChild = { t: "stop_work" };
    child.stdin.write(`${JSON.stringify(stopMsg)}\n`);
    await child.stdin.flush();

    await waitFor(() => !isAlive(sleeperPid), 5000, "sleeper dead after stop_work");
    const runRes = await runPromise;
    expect(runRes.error).toBeUndefined();
    expect(runRes.result).toMatchObject({ stoppedByPerson: true, notice: PC_REFUSE.stoppedByPerson });

    const shutdownMsg: PcAppToChild = { t: "shutdown", revoke: false };
    child.stdin.write(`${JSON.stringify(shutdownMsg)}\n`);
    await child.stdin.flush();
    expect(await child.exited).toBe(0);
  }, 15_000);
});

describe("a process that carries no mark in its environment", () => {
  // macOS hides the environment of Apple's own programs, so every `sleep` there looks like this one.
  /** Runs a command in which one Perl starts another: `parent` is what the first does then, `perl` and `then` the second. */
  function escape({ parent = "exit", perl = "setsid", then = "exec q(/bin/sleep), 60", redirect = "" } = {}) {
    const root = mkdtempSync(join(tmpdir(), "fleetd-pc-escape-"));
    const pidFile = join(root, "pid");
    const script = `use POSIX; fork and ${parent}; ${perl}; open F, q(>${pidFile}); print F $$; close F; ${then}`;
    const runId = crypto.randomUUID();
    const clientId = crypto.randomUUID();
    const run = runPersonalCommand({
      runId,
      clientId,
      command: `env -i /usr/bin/perl -e '${script}' ${redirect}; sleep 60`,
      timeoutSec: 60,
      homeDir: root,
    });
    const pid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0);
    cleanups.push(async () => {
      if (isAlive(pid())) process.kill(pid(), "SIGKILL");
      await run.stop();
      rmSync(root, { recursive: true, force: true });
    });
    return { run, runId, clientId, pid };
  }

  // A process that has ended but isn't reaped yet still answers a signal, so ask ps for its state.
  const runs = (pid: number) => pid > 1 && /^[^Z]/.test(Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim());

  async function stopEnds({ run, pid }: ReturnType<typeof escape>) {
    await waitFor(() => runs(pid()), 6000, "the escaped process");
    await run.stop();
    expect(await run.promise).toMatchObject({ stoppedByPerson: true });
    await waitFor(() => !runs(pid()), 1000, "the escaped process to end");
  }

  test("Stop ends one that left the command's group", () => stopEnds(escape()), 15_000);

  // On a Mac these two need the fds Node gives its own ends of the output; Bun, which runs these tests, doesn't tell them.
  test.skipIf(process.platform === "darwin")(
    "Stop ends one that holds only the command's output",
    () => stopEnds(escape({ redirect: "3>&-" })),
    15_000,
  );

  test.skipIf(process.platform === "darwin")("Stop ends one that moved the command's output to another fd", () => {
    return stopEnds(escape({ perl: "setsid; POSIX::dup2(1, 9); POSIX::close($_) for 1..3", then: "sleep 1 while 1" }));
  }, 15_000);

  test("Stop ends one that lets go of everything when asked to end", () => {
    return stopEnds(escape({ perl: "setsid; $SIG{TERM} = sub { POSIX::close($_) for 1..3 }", then: "sleep 1 while 1" }));
  }, 15_000);

  test("Stop ends one that stayed in the command's group, holds nothing and ignores being asked", () => {
    return stopEnds(escape({ perl: "$SIG{TERM} = q(IGNORE); POSIX::close($_) for 1..3" }));
  }, 15_000);

  test("Stop ends one known only by its parent, which ends first", () => {
    return stopEnds(escape({ parent: "do { sleep 60; exit }", perl: "setsid; $SIG{TERM} = q(IGNORE); POSIX::close($_) for 1..3" }));
  }, 15_000);

  test("the sweep after a crashed helper ends it", async () => {
    const { clientId, pid } = escape();
    await waitFor(() => runs(pid()), 6000, "the escaped process");
    expect(await killClientRuns(clientId)).toMatchObject({ found: true });
    await waitFor(() => !runs(pid()), 1000, "the escaped process to end");
  }, 15_000);

  test("Stop leaves another program alone that only reads the command's mark file", async () => {
    const escaped = escape();
    await waitFor(() => runs(escaped.pid()), 6000, "the escaped process");
    const part = createHash("sha256").update(escaped.runId).digest("hex").slice(0, 32);
    const mark = readdirSync(tmpdir()).find((name) => name.startsWith("fleetd-pc-") && name.endsWith(part))!;
    const fd = openSync(join(tmpdir(), mark), "r");
    const reader = spawn("/bin/sleep", ["60"], { detached: true, stdio: ["ignore", "ignore", "ignore", fd] });
    closeSync(fd);
    cleanups.push(() => void reader.kill("SIGKILL"));
    await stopEnds(escaped);
    expect(runs(reader.pid!)).toBe(true);
  }, 15_000);

  /** Runs `start` as on a Linux without a systemd user session. */
  async function withoutSystemd<T>(start: () => T | Promise<T>): Promise<T> {
    const before = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = "/nonexistent";
    try {
      const started = await start();
      // A client's command starts a moment after it was accepted.
      await Bun.sleep(0);
      return started;
    } finally {
      if (before === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = before;
    }
  }

  // Tells what this run of the tests leaves alive from another checkout's.
  const hiddenTag = crypto.randomUUID();

  /** A helper's client without a workspace. `start` runs a command as the workspace asks for it. */
  function testClient() {
    const root = mkdtempSync(join(tmpdir(), "fleetd-pc-client-"));
    const warned: string[] = [];
    const { privateKeyB64, pubKey } = generatePersonalComputerKey();
    const client = new PersonalComputerClient(
      { hubUrl: "http://127.0.0.1:1", computerId: "pc", name: "devbox", platform: "linux", dataDir: root, privateKeyB64, pubKey, parentPid: process.pid },
      { homeDir: root, onMayRemain: (bot) => warned.push(bot) },
    );
    const inside = client as unknown as { handleFrame(frame: object): void; send(frame: object): boolean };
    const results = new Map<string, { exitCode: number | null; stdout: string }>();
    inside.send = (frame) => {
      const result = frame as { t: string; runId: string; exitCode: number | null; stdout: string };
      if (result.t === "pc_run_result") results.set(result.runId, result);
      return true;
    };
    const start = (botTitle: string, command: string): string => {
      const runId = crypto.randomUUID();
      inside.handleFrame({ t: "pc_run", id: runId, runId, botTitle, command, timeoutSec: 60 });
      return runId;
    };
    cleanups.push(async () => {
      await client.shutdown();
      // What a test left alive on purpose.
      Bun.spawnSync(["pkill", "-KILL", "-f", `^/usr/bin/perl -e use POSIX; fork or setsid; sleep 60 # ${hiddenTag}`]);
      rmSync(root, { recursive: true, force: true });
    });
    return { client, root, warned, results, start };
  }

  test("a command that starts while the lead's Stop still ends others goes on", async () => {
    const { client, root, results, start } = testClient();
    start("Alpha", "trap '' TERM; touch ready; while :; do sleep 1; done");
    await waitFor(() => existsSync(join(root, "ready")), 6000, "the command");
    const stopped = client.stopWork(undefined, false);
    // Nothing tells the later one from the others but that it is the same helper's.
    const later = await withoutSystemd(async () => {
      const run = start("Beta", "echo began; exec env -u FLEETD_PC_RUN_ID sleep 1 3>&-");
      await client.stopWork(start("Gamma", "touch never"), false);
      await stopped;
      return run;
    });
    await waitFor(() => results.has(later), 6000, "the later command");
    expect(results.get(later)).toMatchObject({ exitCode: 0, stdout: "began\n" });
    expect(existsSync(join(root, "never"))).toBe(false);
  }, 15_000);

  test("the person hears at once of what can't be ended, not when it is over, and once", async () => {
    const { client, root, results, warned, start } = testClient();
    const run = start("Alpha", "touch ready; exec sleep 60");
    await waitFor(() => existsSync(join(root, "ready")), 6000, "the command");
    const { kill } = process;
    const denied = spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal === 0) return kill.call(process, pid, 0);
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    cleanups.push(() => denied.mockRestore());
    const stopping = [client.stopWork(run, true), client.stopWork(run, true)];
    await waitFor(() => warned.length > 0, 3000, "the warning");
    await Bun.sleep(100);
    expect(warned).toEqual(["Alpha"]);
    expect(results.has(run)).toBe(false);
    denied.mockRestore();
    await client.stopWork(undefined, true);
    await Promise.all(stopping);
  }, 15_000);

  describe("that cut every tie", () => {
    const cutLoose = () => escape({ perl: "setsid; POSIX::close($_) for 0..9" });
    // The person's own systemd keeps each command together. Without one there is no such test.
    const systemd = existsSync(`${process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`}/bus`);

    test.skipIf(process.platform !== "linux" || !systemd)("Stop ends it, for certain", async () => {
      const { run, pid } = cutLoose();
      await waitFor(() => runs(pid()), 6000, "the escaped process");
      expect(await run.stop()).toMatchObject({ found: true, sure: true });
      expect(runs(pid())).toBe(false);
    }, 15_000);

    test.skipIf(process.platform !== "linux" || !systemd)("the sweep after a crashed helper ends it, for certain", async () => {
      const { clientId, pid } = cutLoose();
      await waitFor(() => runs(pid()), 6000, "the escaped process");
      expect(await killClientRuns(clientId)).toMatchObject({ found: true, sure: true });
      expect(runs(pid())).toBe(false);
    }, 15_000);

    test("Stop isn't certain where nothing keeps a command together", async () => {
      const { run, pid } = await withoutSystemd(cutLoose);
      await waitFor(() => runs(pid()), 6000, "the escaped process");
      expect(await run.stop()).toMatchObject({ found: true, sure: false });
    }, 15_000);

    // The command itself holds nothing either, so there is nothing to find but its group.
    const hidden = `exec env -i /usr/bin/perl -e 'use POSIX; fork or setsid; sleep 60 # ${hiddenTag}' </dev/null >/dev/null 2>&1 3>&-`;

    test("nor where it finds nothing at all", async () => {
      const { client, warned, start } = testClient();
      await withoutSystemd(() => start("Alpha", hidden));
      await Bun.sleep(300);
      await client.stopWork(undefined, true);
      expect(warned).toEqual(["Alpha"]);
    }, 15_000);

    test("nor where the command itself writes that it is kept together", async () => {
      const { client, warned, start } = testClient();
      await withoutSystemd(() => start("Alpha", `printf scope >&3; ${hidden}`));
      await Bun.sleep(300);
      await client.stopWork(undefined, true);
      expect(warned).toEqual(["Alpha"]);
    }, 15_000);

    test.skipIf(process.platform !== "linux" || !systemd)("nor of one command beside another that is kept together", async () => {
      const { client, warned, start } = testClient();
      start("Alpha", "exec sleep 60");
      await Bun.sleep(0);
      await withoutSystemd(() => start("Beta", hidden));
      await Bun.sleep(300);
      await client.stopWork(undefined, true);
      expect(warned).toEqual(["Beta"]);
    }, 15_000);
  });

  describe("on a Mac, found by what macOS knows", () => {
    const self = { pid: 20, ppid: 10 };
    const row = (pid: number, ppid: number, startedBy: number, app = 10) => ({ pid, ppid, id: pid, version: 1000 + pid, startedBy, app, path: "" });
    // The app is 10 and its helper 20. One command's shell is 30, another's 50.
    const rows = [row(1, 0, 0, 1), row(10, 1, 1001), row(15, 1, 1010), row(20, 10, 1010), row(30, 20, 1020), row(50, 20, 1020)];
    const orphan = row(40, 1, 1035);

    test("it is the command's that began before it", () => {
      expect(macOrphans([...rows, orphan], 29, [49], self)).toEqual({ pids: [40], unclear: false });
      expect(macOrphans([...rows, orphan], 49, [], self)).toEqual({ pids: [], unclear: false });
    });

    test("one that may be another command's is left alone, and said to be unclear", () => {
      expect(macOrphans([...rows, row(60, 1, 1055)], 49, [29], self)).toEqual({ pids: [], unclear: true });
      expect(macOrphans([...rows, row(60, 1, 0)], 49, [], self)).toEqual({ pids: [], unclear: true });
    });

    test("what macOS started for the app, or what is another app's, is no command's", () => {
      expect(macOrphans([...rows, row(60, 1, 1001), row(61, 1, 1035, 61)], 29, [], self)).toEqual({ pids: [], unclear: false });
    });

    test("it tells nothing when the app isn't the one held responsible, or the start isn't known", () => {
      expect(macOrphans([...rows.map((p) => ({ ...p, app: 5 })), orphan], 29, [], self)).toBeUndefined();
      expect(macOrphans([...rows, orphan], 0, [], self)).toBeUndefined();
      expect(macOrphans([], 29, [], self)).toBeUndefined();
      // An older macOS gives no versions.
      expect(macOrphans([...rows, orphan].map((p) => ({ ...p, version: 0, startedBy: 0 })), 29, [], self)).toBeUndefined();
    });
  });

  /** Makes this look like the app on a Mac: its folder of resources, and the made-up `rows` its addon lists. */
  function onMac(): { root: string; rows: MacProcess[]; row: (id: number, pid: number, ppid: number, startedBy: number, path?: string) => MacProcess } {
    const root = join(mkdtempSync(join(tmpdir(), "fleetd-pc-mac-")), "Resources");
    const row = (id: number, pid: number, ppid: number, startedBy: number, path = ""): MacProcess => ({ pid, ppid, id, version: 1000 + id, startedBy, app: process.pid, path });
    const rows = [row(1, 1, 0, 0), row(20, process.pid, 1, 1001)];
    mkdirSync(join(root, "macProcesses.node"), { recursive: true });
    writeFileSync(join(root, "macProcesses.node", "index.js"), "module.exports = { list: () => globalThis.macRows };");
    const app = { platform: Object.getOwnPropertyDescriptor(process, "platform")!, tmp: process.env.TMPDIR };
    // So that Linux's ps takes a Mac's options.
    process.env.PS_PERSONALITY = "bsd";
    Object.assign(globalThis, { macRows: rows });
    Object.defineProperty(process, "platform", { ...app.platform, value: "darwin" });
    Object.assign(process, { resourcesPath: root });
    process.env.TMPDIR = root;
    cleanups.push(() => {
      Object.defineProperty(process, "platform", app.platform);
      if (app.tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = app.tmp;
      delete process.env.PS_PERSONALITY;
      rmSync(dirname(root), { recursive: true, force: true });
    });
    return { root, rows, row };
  }

  /** A program that no command here started, for a made-up row. */
  function sleeper(): number {
    const child = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
    cleanups.push(() => void child.kill("SIGKILL"));
    return child.pid!;
  }

  test.skipIf(process.platform !== "linux")("on a Mac, Stop spares the app's own crash reporter, but not a command's program with that name", async () => {
    const { root, rows, row } = onMac();
    const run = runPersonalCommand({ runId: crypto.randomUUID(), command: "sleep 60", timeoutSec: 60, homeDir: root });
    const [own, commands] = [sleeper(), sleeper()];
    rows.push(row(40, own, 1, 1035, join(dirname(root), "Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler")));
    rows.push(row(41, commands, 1, 1036, "/tmp/chrome_crashpad_handler"));
    await run.stop();
    expect([runs(own), runs(commands)]).toEqual([true, false]);
  }, 15_000);

  test.skipIf(process.platform !== "linux")("on a Mac, Stop leaves alone what an ended command beside it may have left", async () => {
    const { root, rows, row } = onMac();
    const left = sleeper();
    const start = (clientId: string, command: string) => runPersonalCommand({ runId: crypto.randomUUID(), clientId, command, timeoutSec: 60, homeDir: root });
    const marks = () => readdirSync(root).filter((name) => name.startsWith("fleetd-pc-")).length;

    const first = start("one", "sleep 60");
    rows.push(row(30, 1_000_030, process.pid, 1020));
    const second = start("two", "until [ -e go ]; do sleep 0.05; done");
    rows.push(row(60, left, 1, 1055));
    writeFileSync(join(root, "go"), "");
    await second.promise;
    // Nor does turning the second one's workspace off change whose it may be.
    expect(await killClientRuns("two")).toMatchObject({ sure: false, unclear: true });
    expect(await first.stop()).toMatchObject({ sure: false, unclear: true });
    await first.promise;
    expect(runs(left)).toBe(true);
    // Once it is gone, what was kept of the two is dropped, and a later Stop is certain.
    rows.pop();
    const third = start("one", "sleep 60");
    expect(marks()).toBe(1);
    expect(await third.stop()).toMatchObject({ sure: true });
  }, 15_000);

  test.skipIf(process.platform !== "linux")("on a Mac, Stop of the only command left ends what may be an ended one's before it, and warns of nothing", async () => {
    const { client, root, results, warned, start } = testClient();
    const { rows, row } = onMac();
    const left = sleeper();
    const first = start("Alpha", "until [ -e go ]; do sleep 0.05; done");
    await Bun.sleep(100);
    rows.push(row(30, 1_000_030, process.pid, 1020));
    const second = start("Beta", "touch ready; exec sleep 60");
    await waitFor(() => existsSync(join(root, "ready")), 6000, "the second command");
    rows.push(row(60, left, 1, 1055));
    writeFileSync(join(root, "go"), "");
    await waitFor(() => results.has(first), 6000, "the first command to end");
    expect(runs(left)).toBe(true);
    const stopping = client.stopWork(second, true);
    await waitFor(() => !runs(left), 1000, "what was left to end");
    rows.pop();
    await stopping;
    expect(warned).toEqual([]);
  }, 15_000);

  /** Starts a command whose shell gets half a second before the run looks at its output, as on a busy computer. */
  const runOnBusyComputer = (command: string, homeDir: string, timeoutSec = 60) => {
    const realSpawn = childProcess.spawn;
    const slowSpawn = spyOn(childProcess, "spawn").mockImplementation(((...args: Parameters<typeof realSpawn>) => {
      const child = realSpawn(...args);
      Bun.sleepSync(500);
      return child;
    }) as typeof realSpawn);
    try {
      return runPersonalCommand({ runId: crypto.randomUUID(), command, timeoutSec, homeDir });
    } finally {
      slowSpawn.mockRestore();
    }
  };

  test.skipIf(process.platform !== "linux")("Stop leaves another program alone that writes to the same log", async () => {
    const root = mkdtempSync(join(tmpdir(), "fleetd-pc-log-"));
    const log = openSync(join(root, "log"), "a");
    const other = spawn("/bin/sleep", ["60"], { detached: true, stdio: ["ignore", log, log] });
    closeSync(log);
    cleanups.push(() => {
      other.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    });
    const run = runOnBusyComputer("exec >>log 2>&1; touch ready; exec sleep 60", root);
    await waitFor(() => existsSync(join(root, "ready")), 6000, "the command");
    await run.stop();
    expect(await run.promise).toMatchObject({ stoppedByPerson: true });
    expect(runs(other.pid!)).toBe(true);
  }, 15_000);

  test.skipIf(process.platform !== "linux").each(["Stop", "the time limit"])(
    "%s ends one that keeps an output the shell moved at once",
    async (by) => {
      const root = mkdtempSync(join(tmpdir(), "fleetd-pc-moved-"));
      const pid = () => (existsSync(join(root, "pid")) ? Number(readFileSync(join(root, "pid"), "utf8")) : 0);
      cleanups.push(() => {
        if (runs(pid())) process.kill(pid(), "SIGKILL");
        rmSync(root, { recursive: true, force: true });
      });
      const command = "exec 9>&1 >/dev/null 2>&1; (env -i setsid /bin/sleep 60 3>&- & echo $! >pid); exec sleep 60";
      const run = runOnBusyComputer(command, root, by === "Stop" ? 60 : 2);
      await waitFor(() => runs(pid()), 6000, "the detached process");
      if (by === "Stop") await run.stop();
      expect(await run.promise).toMatchObject(by === "Stop" ? { stoppedByPerson: true } : { timedOut: true });
      expect(runs(pid())).toBe(false);
    },
    15_000,
  );

  test("a command gives its result when the temp folder can't be used", async () => {
    const root = mkdtempSync(join(tmpdir(), "fleetd-pc-no-temp-"));
    const before = process.env.TMPDIR;
    cleanups.push(() => {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(join(root, "file"), "");
    process.env.TMPDIR = join(root, "file");
    const run = runPersonalCommand({ runId: crypto.randomUUID(), command: "printf ok", timeoutSec: 5, homeDir: root });
    expect(await run.promise).toMatchObject({ stdout: "ok", exitCode: 0 });
  }, 15_000);
});
