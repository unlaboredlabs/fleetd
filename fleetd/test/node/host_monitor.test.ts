// Host-side monitor (`mcp__fleetd__monitor`): arms a background command over FLEETD_MONITOR_SOCK and wakes an ACP
// agent (Antigravity / fx.sh) with a new turn when it prints a line or exits, with no timers or sleeps.
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { handle, type LeadDeps } from "../../src/cli/agent_mcp/index.ts";
import { marker } from "../../src/node/runner/host.ts";
import { HostMonitors } from "../../src/node/runner/host/monitor.ts";
import { ACP_ENV, startSession } from "../../src/node/runner/host/session.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";

const dirs: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "fleetd-host-mon-"));
  dirs.push(d);
  return d;
}

/** A child process the test drives: its `exit`, its output and its `close`, in the order a test needs. */
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    /** Writes `last` to stdout, closes both pipes, then emits `close` as Node does once they have. */
    async finish(last: string) {
      const closed = Promise.all([once(child.stdout, "close"), once(child.stderr, "close")]);
      child.stdout.end(last);
      child.stderr.end();
      child.stdout.resume();
      child.stderr.resume();
      await closed;
      child.emit("close", 0, null);
    },
  });
  return child;
}

describe("host monitor", () => {
  test("agent-mcp monitor arms a command on HostMonitors and wakes on output and exit", async () => {
    const dir = tempDir();
    const wakes: string[] = [];
    let ended = false;
    let resolveEnded!: () => void;
    const allEnded = new Promise<void>((r) => (resolveEnded = r));

    const monitors = new HostMonitors({
      env: process.env,
      marker: "test-marker-1",
      cwd: dir,
      dir,
      onWake: (text) => wakes.push(text),
      onAllEnded: () => {
        ended = true;
        resolveEnded();
      },
    });
    cleanups.push(() => monitors.stop());

    const deps: LeadDeps = {
      pwd: dir,
      sock: "/unused.sock",
      thread: "s1",
      cwd: dir,
      monitorSock: monitors.sockPath,
      send: async () => {
        throw new Error("monitor must not go to the hub");
      },
    };

    const res = await handle(
      "worker",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "monitor", arguments: { command: 'printf "build ok\\n"', description: "check build" } },
      },
      deps,
    );
    expect(res?.result).toBeDefined();
    const content = (res!.result as { content: { text: string }[]; isError?: boolean });
    expect(content.isError).toBe(false);
    expect(content.content[0]!.text).toContain('Monitor armed: "check build"');

    await allEnded;
    expect(ended).toBe(true);
    expect(wakes.some((w) => w.includes('Monitor "check build"') && w.includes("build ok"))).toBe(true);
  });

  test("silent exit still wakes the agent so it is never stranded", async () => {
    const dir = tempDir();
    const wakes: string[] = [];
    let resolveWake!: () => void;
    const woke = new Promise<void>((r) => (resolveWake = r));

    const monitors = new HostMonitors({
      env: process.env,
      marker: "test-marker-2",
      cwd: dir,
      dir,
      onWake: (text) => {
        wakes.push(text);
        resolveWake();
      },
    });
    cleanups.push(() => monitors.stop());

    const armed = monitors.arm({ command: "true", description: "silent job" });
    expect(armed.ok).toBe(true);
    await woke;
    expect(wakes[0]).toContain('Monitor "silent job" exited (code 0)');
  });

  test("a command that exits before its last line is read wakes with that line", async () => {
    // Node may fire a child's `exit` before its stdout's last `data`: the pre-push check's monitor prints its
    // result line (`check.sh: pushable …`) as it exits, and the writer must be woken with it.
    const dir = tempDir();
    const wakes: string[] = [];
    const child = fakeChild();
    const monitors = new HostMonitors({ env: process.env, marker: "test-marker-late", cwd: dir, dir, onWake: (t) => wakes.push(t), spawn: () => child as never });
    cleanups.push(() => monitors.stop());

    expect(monitors.arm({ command: "scripts/check.sh --wait", description: "pre-push check" }).ok).toBe(true);
    child.emit("exit", 0, null);
    await child.finish("check.sh: pushable abc123\n");
    expect(wakes).toEqual(['Monitor "pre-push check" output:\ncheck.sh: pushable abc123']);
  });

  test("a command that exits leaving a background process on its output still wakes", async () => {
    // `server & exit`: the server keeps the output pipe open, so no `close` comes; the exit still wakes the agent.
    const dir = tempDir();
    const wakes: string[] = [];
    let resolveWake!: () => void;
    const woke = new Promise<void>((r) => (resolveWake = r));
    const child = fakeChild();
    const monitors = new HostMonitors({
      env: process.env,
      marker: "test-marker-held",
      cwd: dir,
      dir,
      stdioGraceMs: 0,
      onWake: (t) => {
        wakes.push(t);
        resolveWake();
      },
      spawn: () => child as never,
    });
    cleanups.push(() => monitors.stop());

    expect(monitors.arm({ command: "server >/dev/null &", description: "start server" }).ok).toBe(true);
    child.emit("exit", 0, null);
    await woke;
    expect(wakes).toEqual(['Monitor "start server" exited (code 0).']);
  });

  test("monitor commands source CLAUDE_ENV_FILE so bot variables reach them without workspace creds", async () => {
    const dir = tempDir();
    const envFile = join(dir, "env.sh");
    writeFileSync(envFile, `[ "\${BASH_ENV:-}" != '${envFile}' ] || unset BASH_ENV\nunset ANTHROPIC_API_KEY\nexport ANTHROPIC_API_KEY='bot-mon-key'\n`);
    const wakes: string[] = [];
    let resolveEnded!: () => void;
    const allEnded = new Promise<void>((r) => (resolveEnded = r));

    const monitors = new HostMonitors({
      env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "ws-key", CLAUDE_ENV_FILE: envFile },
      marker: "test-marker-env",
      cwd: dir,
      dir,
      onWake: (text) => wakes.push(text),
      onAllEnded: () => resolveEnded(),
    });
    cleanups.push(() => monitors.stop());

    expect(monitors.arm({ command: '[ "$ANTHROPIC_API_KEY" = "bot-mon-key" ] && echo MATCH', description: "env check" }).ok).toBe(true);
    await allEnded;
    expect(wakes.some((w) => w.includes("MATCH"))).toBe(true);
  });

  test("monitor commands strip FLEETD_FX_API_KEY on fx sessions and never receive workspace creds in initial environ", async () => {
    const dir = tempDir();
    // 1. fx-style session (no CLAUDE_ENV_FILE/BASH_ENV): bot vars stay, workspace FLEETD_FX_API_KEY is stripped.
    const fxWakes: string[] = [];
    let fxDone!: () => void;
    const fxEnded = new Promise<void>((r) => (fxDone = r));
    const fxMonitors = new HostMonitors({
      env: { PATH: process.env.PATH, FLEETD_FX_API_KEY: "ws-fx-secret", OPENAI_API_KEY: "bot-openai-key" },
      marker: "test-marker-fx",
      cwd: dir,
      dir,
      onWake: (text) => fxWakes.push(text),
      onAllEnded: () => fxDone(),
    });
    cleanups.push(() => fxMonitors.stop());
    expect(
      fxMonitors.arm({
        command: 'printf "fx=%s|bot=%s\\n" "${FLEETD_FX_API_KEY:-}" "${OPENAI_API_KEY:-}"',
        description: "fx check",
      }).ok,
    ).toBe(true);
    await fxEnded;
    expect(fxWakes.some((w) => w.includes("fx=|bot=bot-openai-key"))).toBe(true);

    // 2. Claude/Antigravity session with env.sh: workspace creds are removed before bash starts (even from /proc/$$/environ).
    const envFile = join(dir, "env.sh");
    writeFileSync(envFile, `[ "\${BASH_ENV:-}" != '${envFile}' ] || unset BASH_ENV\nunset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN\nexport ANTHROPIC_API_KEY='bot-key'\n`);
    const claudeWakes: string[] = [];
    let claudeDone!: () => void;
    const claudeEnded = new Promise<void>((r) => (claudeDone = r));
    const claudeMonitors = new HostMonitors({
      env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "ws-key-secret", CLAUDE_CODE_OAUTH_TOKEN: "ws-oauth-secret", CLAUDE_ENV_FILE: envFile },
      marker: "test-marker-proc",
      cwd: dir,
      dir: tempDir(),
      onWake: (text) => claudeWakes.push(text),
      onAllEnded: () => claudeDone(),
    });
    cleanups.push(() => claudeMonitors.stop());
    expect(
      claudeMonitors.arm({
        command: 'if tr "\\0" "\\n" < /proc/$$/environ | grep -qE "ws-key-secret|ws-oauth-secret"; then echo LEAKED; else echo "CLEAN:$ANTHROPIC_API_KEY"; fi',
        description: "proc env check",
      }).ok,
    ).toBe(true);
    await claudeEnded;
    expect(claudeWakes.some((w) => w.includes("CLEAN:bot-key"))).toBe(true);
    expect(claudeWakes.some((w) => w.includes("LEAKED"))).toBe(false);
  });

  test("an ACP session woken by its host monitor starts a second turn automatically", async () => {
    const dir = tempDir();
    const specFile = join(dir, "acp.json");
    const stateFile = join(dir, "state.json");
    const agentScript = join(dir, "fake_acp.ts");

    writeFileSync(
      specFile,
      JSON.stringify({
        agent: "antigravity",
        cwd: dir,
        addDirs: [],
        mcpServers: [],
        model: "gemini-2.5-pro",
        effort: "low",
        approval: false,
        deny: [],
        allow: [],
        ask: [],
        stateFile,
      }),
    );

    // Fake ACP agent: on turn 1 arms a monitor over FLEETD_MONITOR_SOCK and ends turn 1;
    // on turn 2 (the monitor wake) echoes the prompt text back as assistant text and ends turn 2.
    writeFileSync(
      agentScript,
      `
import { createInterface } from "node:readline";
import { sendMonitorRequest } from ${JSON.stringify(join(import.meta.dir, "../../src/node/runner/host/monitor.ts"))};

const rl = createInterface({ input: process.stdin });
const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");
let turns = 0;

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-1", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    turns++;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (turns === 1) {
      const sock = process.env.FLEETD_MONITOR_SOCK!;
      await sendMonitorRequest(sock, { command: 'printf "job done\\n"', description: "bg job" });
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "armed monitor" } } } });
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else {
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "woke: " + text } } } });
      out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`,
    );

    const events: RunnerEvent[] = [];
    let resolveTurn2!: () => void;
    const turn2Done = new Promise<void>((r) => (resolveTurn2 = r));
    let resolveWatchEnded!: () => void;
    const watchEndedDone = new Promise<void>((r) => (resolveWatchEnded = r));
    let endedRuns = 0;

    const prevAcp = process.env[ACP_ENV];
    process.env[ACP_ENV] = specFile;
    cleanups.push(() => {
      if (prevAcp === undefined) delete process.env[ACP_ENV];
      else process.env[ACP_ENV] = prevAcp;
    });

    const session = await startSession(process.execPath, ["run", agentScript], "sess-acp-mon", marker("acp-mon"), (ev) => {
      events.push(ev);
      if (typeof ev === "object" && "RunEnded" in ev) {
        endedRuns++;
        if (endedRuns >= 2) resolveTurn2();
      }
      if (typeof ev === "object" && "WatchEnded" in ev && ev.WatchEnded.tool_use_id === "*") {
        resolveWatchEnded();
      }
    });
    cleanups.push(() => session.close());

    session.command({ Send: { run_id: "r1", text: "please wait for bg job", mode: "plain" } });
    await Promise.all([turn2Done, watchEndedDone]);

    const monitorRun = events.find((e) => typeof e === "object" && "RunStarted" in e && e.RunStarted.run_id.startsWith("sess-acp-mon-monitor-"));
    expect(monitorRun).toBeDefined();
    const wokeText = events.find((e) => typeof e === "object" && "AssistantText" in e && e.AssistantText.text.includes("job done"));
    expect(wokeText).toBeDefined();
    const watchEnded = events.find((e) => typeof e === "object" && "WatchEnded" in e && e.WatchEnded.tool_use_id === "*");
    expect(watchEnded).toBeDefined();
  });
});
