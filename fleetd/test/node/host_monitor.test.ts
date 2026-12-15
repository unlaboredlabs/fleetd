// Host-side monitor (`mcp__fleetd__monitor`): arms a background command over FLEETD_MONITOR_SOCK and wakes an ACP
// agent (Antigravity) with a new turn when it prints a line or exits, with no timers or sleeps.
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { handle, type LeadDeps } from "../../src/cli/agent_mcp/index.ts";
import { followJob } from "../../src/cli/mac_tool.ts";
import * as agy from "../../src/node/runner/antigravity_spec.ts";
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
  test("mac logs follows only the session's job through the host and wakes once with status and tail", async () => {
    const dir = tempDir();
    const commands: string[] = [];
    const requests: Record<string, unknown>[] = [];
    const wakes: string[] = [];
    const ended = Promise.withResolvers<void>();
    const monitors = new HostMonitors({
      env: {}, marker: "test-monitor", cwd: dir, dir,
      onWake: (text) => wakes.push(text), onAllEnded: ended.resolve,
      spawn: ((_: string, args: string[]) => {
        commands.push(args[1]!);
        return fakeChild();
      }) as never,
      macLogs: (job, output) => followJob(job, true, async (step) => {
        requests.push(step);
        const done = step.offset !== 0;
        const data = Buffer.from(done ? "last line\n" : `first line\n${"a".repeat(5000)}`);
        return { ok: { step: "logs", dataB64: data.toString("base64"), offset: data.length, done, exitCode: 23 } };
      }, undefined, output),
    });
    cleanups.push(() => monitors.stop());
    expect(monitors.arm({ command: "mac logs 11 -f", description: "simulator build" }).ok).toBe(true);
    expect(commands).toEqual([]);
    await ended.promise;
    expect(requests).toEqual([{ step: "logs", job: 11, offset: 0 }, { step: "logs", job: 11, offset: 5011 }]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain("exited (code 23)");
    expect(wakes[0]).toContain("last line");
    expect(wakes[0]).not.toContain("first line");
    expect(monitors.hasActive()).toBe(false);
    for (const command of ["mac logs 11 -f; mac kill 11", "mac run echo hi", "mac logs 11 -f | tail"]) monitors.arm({ command });
    expect(commands).toHaveLength(3);
    expect(requests).toHaveLength(2);
  });

  test("timing out a Mac log monitor stops following without signalling the job or waking twice", async () => {
    const dir = tempDir();
    const wakes: string[] = [];
    const stopped = Promise.withResolvers<void>();
    const monitors = new HostMonitors({
      env: {}, marker: "test-monitor", cwd: dir, dir, onWake: (text) => wakes.push(text),
      macLogs: async (job, output) => {
        output.signal.addEventListener("abort", () => stopped.resolve());
        await stopped.promise;
        return job;
      },
    });
    cleanups.push(() => monitors.stop());
    monitors.arm({ command: "mac logs 4 --follow", timeout_ms: 1 });
    await stopped.promise;
    expect(monitors.hasActive()).toBe(false);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain("timed out");
  });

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

  test("monitor commands strip FLEETD_CODEX_API_KEY on codex sessions and never receive workspace creds in initial environ", async () => {
    const dir = tempDir();
    // 1. codex-style session (no CLAUDE_ENV_FILE/BASH_ENV): bot vars stay, workspace FLEETD_CODEX_API_KEY is stripped.
    const codexWakes: string[] = [];
    let codexDone!: () => void;
    const codexEnded = new Promise<void>((r) => (codexDone = r));
    const codexMonitors = new HostMonitors({
      env: { PATH: process.env.PATH, FLEETD_CODEX_API_KEY: "ws-codex-secret", OPENAI_API_KEY: "bot-openai-key" },
      marker: "test-marker-codex",
      cwd: dir,
      dir,
      onWake: (text) => codexWakes.push(text),
      onAllEnded: () => codexDone(),
    });
    cleanups.push(() => codexMonitors.stop());
    expect(
      codexMonitors.arm({
        command: 'printf "codex=%s|bot=%s\\n" "${FLEETD_CODEX_API_KEY:-}" "${OPENAI_API_KEY:-}"',
        description: "codex check",
      }).ok,
    ).toBe(true);
    await codexEnded;
    expect(codexWakes.some((w) => w.includes("codex=|bot=bot-openai-key"))).toBe(true);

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

  test("Antigravity arms a monitor through its ACP-configured agent-mcp and wakes for a second turn", async () => {
    const dir = tempDir();
    const specFile = join(dir, "acp.json");
    const agentScript = join(dir, "fake_acp.ts");
    const fleetd = {
      type: "stdio",
      command: process.execPath,
      args: [join(import.meta.dir, "../../src/main.ts"), "agent-mcp", "--role", "worker"],
      env: { FLEETD_NODE_SOCK: join(dir, "unused.sock"), FLEETD_THREAD_ID: "devbox" },
    };
    const base = {
      cwd: dir,
      addDirs: [],
      stateFile: join(dir, "state.json"),
      mcpConfig: JSON.stringify({ mcpServers: { fleetd, other: { type: "stdio", command: "other" } } }),
      effort: "low" as const,
      approval: false,
      deny: [],
      allow: [],
      ask: [],
    };
    const spec = agy.spec({ ...base, model: "gemini-2.5-pro", auth: { kind: "signin" } });
    writeFileSync(specFile, JSON.stringify(spec));

    // Start the worker's real MCP server with only the environment in the ACP request, not the
    // agent's own environment (which already has the socket). Echo the tool's answer, then the wake prompt.
    writeFileSync(
      agentScript,
      `
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";

const rl = createInterface({ input: process.stdin });
const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");
const update = (update: unknown) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-1", update } });
let turns = 0;
let servers;

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    servers = msg.params.mcpServers;
    out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-1", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    turns++;
    let text = msg.params.prompt[0].text;
    if (turns === 1) {
      const server = servers.find(s => s.name === "fleetd");
      const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
      const input = { command: "echo job done", description: "bg job" };
      update({ sessionUpdate: "tool_call", toolCallId: "wait", name: "mcp_fleetd_monitor", rawInput: input, status: "in_progress" });
      const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "monitor", arguments: input } };
      const reply = execFileSync(server.command, server.args, { env, input: JSON.stringify(call) + "\\n", encoding: "utf8" });
      const { result } = JSON.parse(reply);
      update({ sessionUpdate: "tool_call_update", toolCallId: "wait", status: result.isError ? "failed" : "completed" });
      text = result.content[0].text;
      if (env.FLEETD_THREAD_ID !== "devbox") text = "lost the thread id";
      if (servers.some(s => s.name !== "fleetd" && s.env.some(e => e.name === "FLEETD_MONITOR_SOCK"))) text = "shared socket with gateway";
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const events: RunnerEvent[] = [];
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<void>();
    const allEnded = Promise.withResolvers<void>();

    const prevAcp = process.env[ACP_ENV];
    process.env[ACP_ENV] = specFile;
    cleanups.push(() => {
      if (prevAcp === undefined) delete process.env[ACP_ENV];
      else process.env[ACP_ENV] = prevAcp;
    });

    const session = await startSession(process.execPath, ["run", agentScript], "sess-acp-mon", marker("acp-mon"), (ev) => {
      events.push(ev);
      if (typeof ev !== "object") return;
      if ("AssistantText" in ev) first.resolve(ev.AssistantText.text);
      if ("RunEnded" in ev && ev.RunEnded.run_id.startsWith("sess-acp-mon-monitor-")) second.resolve();
      if ("WatchEnded" in ev && ev.WatchEnded.tool_use_id === "*") allEnded.resolve();
    });
    cleanups.push(() => session.close());

    session.command({ Send: { run_id: "r1", text: "please wait for bg job", mode: "plain" } });
    expect(await first.promise).toContain('Monitor armed: "bg job"');
    await Promise.all([second.promise, allEnded.promise]);
    expect(events.filter((e) => typeof e === "object" && "AssistantText" in e && e.AssistantText.text.includes("job done"))).toHaveLength(1);

    // The node records the watch on the completed tool call. Even a command that exits before that reply
    // must close the watch after it, or a restart will tell the agent it lost an already delivered wake.
    const armed = events.findIndex(
      (e) => typeof e === "object" && "Item" in e && e.Item.status === "completed" && e.Item.kind.type === "tool" && e.Item.kind.toolName === "mcp__fleetd__monitor",
    );
    const closed = events.findLastIndex((e) => typeof e === "object" && "WatchEnded" in e && ["*", "wait"].includes(e.WatchEnded.tool_use_id));
    expect(armed).toBeGreaterThanOrEqual(0);
    expect(closed).toBeGreaterThan(armed);
  });
});
