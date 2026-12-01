// A Monitor's lines wake its agent at most once a minute: the session's hook pipes a Monitor's stdout through
// `fleetd monitor-pace`, which batches lines and lets what it holds out the moment the command exits.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { GAP_MS, HELD_MAX, hookAnswer, hookCommand, paced, Pacer, SETTLE_MS } from "../../src/node/monitor_pace.ts";
import { settingsOverlay } from "../../src/node/sessions/index.ts";

const SRC = join(import.meta.dir, "../../src/main.ts");
const FLEETD = [process.execPath, SRC];

/** A pacer on a clock the test moves. */
function rig() {
  let now = 1_000_000;
  let timer: { at: number; fn: () => void } | undefined;
  const out: { at: number; lines: string[] }[] = [];
  const pacer = new Pacer({
    now: () => now,
    setTimer: (fn, ms) => (timer = { at: now + ms, fn }),
    clearTimer: () => (timer = undefined),
    emit: (text) => out.push({ at: now, lines: text.replace(/\n$/, "").split("\n") }),
  });
  /** Moves the clock to `ms` after the start, firing the timer on the way. */
  const at = (ms: number) => {
    const to = 1_000_000 + ms;
    while (timer && timer.at <= to) {
      const t = timer;
      timer = undefined;
      now = t.at;
      t.fn();
    }
    now = to;
  };
  const wakes = () => out.map((o) => [o.at - 1_000_000, o.lines]);
  return { pacer, at, wakes };
}

test("a test run's log lines, one every 20 s, wake the agent once a minute, not once each", () => {
  const { pacer, at, wakes } = rig();
  // T6694's Monitor: each "expected failure" line of a running check woke a full turn.
  for (let i = 0; i < 7; i++) {
    at(i * 20_000);
    pacer.write(`expected failure ${i}\n`);
  }
  at(180_000);
  expect(wakes()).toEqual([
    [SETTLE_MS, ["expected failure 0"]],
    [SETTLE_MS + GAP_MS, ["expected failure 1", "expected failure 2", "expected failure 3"]],
    [SETTLE_MS + 2 * GAP_MS, ["expected failure 4", "expected failure 5", "expected failure 6"]],
  ]);
  // The command's end lets out what is held at once, its last line with it.
  at(180_500);
  pacer.write("expected failure 7\nexpected failure 8\ndone exit=0");
  pacer.end();
  expect(wakes().at(-1)).toEqual([180_500, ["expected failure 7", "expected failure 8", "done exit=0"]]);
});

test("a one-line Monitor wakes the agent the moment its command exits", () => {
  const { pacer, at, wakes } = rig();
  at(25 * 60_000);
  pacer.write("done exit=1\n");
  pacer.end();
  expect(wakes()).toEqual([[25 * 60_000, ["done exit=1"]]]);
  // Nothing more goes out after it.
  at(30 * 60_000);
  expect(wakes()).toHaveLength(1);
});

test("a burst goes out as one wake, its oldest lines left out past the cap, and a quiet spell lets the next line out soon", () => {
  const { pacer, at, wakes } = rig();
  pacer.write(Array.from({ length: HELD_MAX + 5 }, (_, i) => `line ${i}`).join("\n") + "\n");
  at(SETTLE_MS);
  const lines = (wakes()[0]?.[1] ?? []) as string[];
  expect(lines).toHaveLength(HELD_MAX + 1);
  expect(lines[0]).toBe("(fleetd: 5 earlier lines left out)");
  expect(lines.at(-1)).toBe(`line ${HELD_MAX + 4}`);
  // Long after, a new line waits only the settle, not a whole minute.
  at(10 * 60_000);
  pacer.write("later\n");
  at(10 * 60_000 + SETTLE_MS);
  expect(wakes().at(-1)).toEqual([10 * 60_000 + SETTLE_MS, ["later"]]);
  // A line split across chunks is one line.
  at(20 * 60_000);
  pacer.write("hal");
  pacer.write("f\n");
  pacer.end();
  expect(wakes().at(-1)).toEqual([20 * 60_000, ["half"]]);
});

test("the hook paces a Monitor's command and leaves every other call alone", () => {
  const input = { description: "check", command: "bun test 2>&1 | grep --line-buffered FAIL", timeout_ms: 600_000, persistent: false };
  const answer = JSON.parse(hookAnswer(JSON.stringify({ tool_name: "Monitor", tool_input: input, tool_use_id: "toolu_1" }), ["/opt/it's/fleetd"])!);
  expect(answer).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { ...input, command: `set -o pipefail 2>/dev/null\n{\n${input.command}\n} | '/opt/it'\\''s/fleetd' monitor-pace` },
    },
  });
  // Paced already, a WebSocket Monitor, another tool, or input it can't read: the call goes as it is.
  const again = { tool_name: "Monitor", tool_input: { ...input, command: answer.hookSpecificOutput.updatedInput.command } };
  for (const event of [again, { tool_name: "Monitor", tool_input: { description: "ws", url: "wss://x" } }, { tool_name: "Bash", tool_input: { command: "ls" } }]) {
    expect(hookAnswer(JSON.stringify(event), ["fleetd"])).toBeUndefined();
  }
  expect(hookAnswer("not json", ["fleetd"])).toBeUndefined();
  expect(hookCommand(["/opt/fleetd"])).toBe("exec '/opt/fleetd' monitor-hook '/opt/fleetd'");
});

test("every session's settings carry the Monitor hook beside the hold hook", () => {
  const overlay = JSON.parse(settingsOverlay({}, {}, "m", [], false, false, "hold", undefined, {}, hookCommand(["/opt/fleetd"])));
  expect(overlay.hooks.PreToolUse).toEqual([
    { matcher: "*", hooks: [{ type: "command", command: "hold", timeout: 6 * 3600 }] },
    { matcher: "Monitor", hooks: [{ type: "command", command: "exec '/opt/fleetd' monitor-hook '/opt/fleetd'", timeout: 30 }] },
  ]);
});

test("the hook's command and a paced Monitor run for real: the lines all come at the exit, and so does its exit code", async () => {
  const hook = Bun.spawnSync(["sh", "-c", hookCommand(FLEETD)], {
    stdin: new Blob([JSON.stringify({ tool_name: "Monitor", tool_input: { description: "d", command: "echo one; echo two # a comment\nexit 3" } })]),
  });
  expect(hook.exitCode).toBe(0);
  const command = JSON.parse(hook.stdout.toString()).hookSpecificOutput.updatedInput.command;
  expect(command).toBe(paced("echo one; echo two # a comment\nexit 3", FLEETD));
  for (const shell of ["sh", "bash"]) {
    const started = Date.now();
    const run = Bun.spawnSync([shell, "-c", command]);
    expect(run.stdout.toString()).toBe("one\ntwo\n");
    expect(run.exitCode).toBe(3);
    // Out at the exit, not after the settle.
    expect(Date.now() - started).toBeLessThan(SETTLE_MS);
  }
});
