// Host-side monitor (`mcp__fleetd__monitor`): arms a background command over FLEETD_MONITOR_SOCK and wakes an ACP
// agent (Antigravity) with a new turn when it prints a line or exits, with no timers or sleeps.
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { followJob } from "../../src/cli/mac_tool.ts";
import { HostMonitors } from "../../src/node/runner/host/monitor.ts";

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
});
