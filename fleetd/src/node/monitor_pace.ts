// A Monitor's lines wake its agent at most once a minute. claude turns each stdout line of a Monitor's command into a
// notice that starts a turn of its own, re-reading the agent's whole context: a Monitor that greps a running check's
// live log woke a writer six times in a few minutes, each turn to say "still running". claude delivers those notices
// inside the session, so fleetd paces them where it can: every session's PreToolUse hook (`fleetd monitor-hook`,
// settingsOverlay) rewrites a Monitor's command to pipe its stdout through `fleetd monitor-pace`, which lets the first
// lines out at once, holds the next ones to one batch a minute, and lets what it holds out the moment the command
// exits, so a Monitor that prints its end still wakes its agent at once.
import { writeSync } from "node:fs";

/** Lines arriving this close together after a quiet spell go out as one wake. */
export const SETTLE_MS = 3_000;
/** After one batch goes out, the next waits at least this long. */
export const GAP_MS = 60_000;
/** The most lines one batch carries: the newest, behind a line saying how many older ones were left out. */
export const HELD_MAX = 200;

/** The subcommands: the hook and the pacer it pipes a Monitor's stdout through. */
export const HOOK_COMMAND = "monitor-hook";
export const PACE_COMMAND = "monitor-pace";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** The PreToolUse hook that paces a session's Monitors; it hands the pacer's command line (`fleetd`) on as its arguments. */
export const hookCommand = (fleetd: string[]) => {
  const exe = fleetd.map(quote).join(" ");
  return `exec ${exe} ${HOOK_COMMAND} ${exe}`;
};

/** `command` with its stdout piped through the pacer; its exit status stays its own where the shell has pipefail (bash,
 * zsh, dash 0.5.11+). The newline before `}` ends a trailing comment or heredoc. */
export const paced = (command: string, fleetd: string[]) =>
  `set -o pipefail 2>/dev/null\n{\n${command}\n} | ${fleetd.map(quote).join(" ")} ${PACE_COMMAND}`;

/** The hook's answer for a PreToolUse event (`input`, as claude sends it): the Monitor's input with its command paced,
 * or undefined to leave the call as it is (another tool, a WebSocket Monitor, one paced already, input not understood). */
export function hookAnswer(input: string, fleetd: string[]): string | undefined {
  let event: unknown;
  try {
    event = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (event === null || typeof event !== "object") return undefined;
  const { tool_name: tool, tool_input: toolInput } = event as { tool_name?: unknown; tool_input?: unknown };
  if (tool !== "Monitor" || toolInput === null || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  const command = (toolInput as { command?: unknown }).command;
  if (typeof command !== "string" || !command.trim() || command.includes(` ${PACE_COMMAND}`)) return undefined;
  const updatedInput = { ...(toolInput as Record<string, unknown>), command: paced(command, fleetd) };
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } });
}

/** `fleetd monitor-hook`: prints the hook's answer, if any. Never fails the call: the Monitor runs unpaced instead. */
export async function runHook(fleetd: string[]): Promise<number> {
  try {
    const answer = hookAnswer(await Bun.stdin.text(), fleetd);
    if (answer !== undefined) process.stdout.write(`${answer}\n`);
  } catch {}
  return 0;
}

/** What the pacer runs on: a clock, timers and where batches go. Tests drive their own. */
export type PaceDeps = {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  emit: (text: string) => void;
};

/** The pacer: lines in, batches out. The first batch goes SETTLE_MS after its first line, each next one no sooner than
 * GAP_MS after the one before; `end` lets out what it holds at once. */
export class Pacer {
  #held: string[] = [];
  #left = 0;
  #next = 0;
  #timer: unknown;
  #partial = "";
  constructor(private readonly deps: PaceDeps) {}

  /** A chunk of the command's stdout. */
  write(chunk: string): void {
    const parts = (this.#partial + chunk).split("\n");
    this.#partial = parts.pop() ?? "";
    for (const line of parts) this.#line(line);
  }

  /** The command's stdout closed: what is held goes now. */
  end(): void {
    if (this.#partial) this.#line(this.#partial);
    this.#partial = "";
    this.#release();
  }

  #line(line: string): void {
    this.#held.push(line);
    if (this.#held.length > HELD_MAX) {
      this.#held.shift();
      this.#left++;
    }
    if (this.#timer !== undefined) return;
    const now = this.deps.now();
    this.#timer = this.deps.setTimer(() => {
      this.#timer = undefined;
      this.#release();
    }, Math.max(SETTLE_MS, this.#next - now));
  }

  #release(): void {
    if (this.#timer !== undefined) this.deps.clearTimer(this.#timer);
    this.#timer = undefined;
    if (this.#held.length === 0) return;
    const lines = this.#left ? [`(fleetd: ${this.#left} earlier lines left out)`, ...this.#held] : this.#held;
    this.#held = [];
    this.#left = 0;
    this.#next = this.deps.now() + GAP_MS;
    this.deps.emit(`${lines.join("\n")}\n`);
  }
}

/** `fleetd monitor-pace`: paces stdin to stdout until stdin closes. */
export async function runPace(): Promise<number> {
  const pacer = new Pacer({
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    // One write per batch, so claude queues its lines together and they reach the agent in one turn.
    emit: (text) => {
      try {
        writeSync(1, text);
      } catch {}
    },
  });
  const decoder = new TextDecoder();
  try {
    for await (const chunk of Bun.stdin.stream()) pacer.write(decoder.decode(chunk, { stream: true }));
  } catch {}
  pacer.write(decoder.decode());
  pacer.end();
  return 0;
}
