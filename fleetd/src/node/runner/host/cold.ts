// What a session's host needs to compact a cold wake first (./mapper.ts `ColdCompact`): its prompt cache's life, from
// the variable fleetd starts claude with, and on a resume the last model call its transcript holds, since a resumed
// claude's mapper has seen none (the idle reap closes a claude after 10 minutes, past an agent's 5-minute cache).
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { COLD_COMPACT_ENV, QUIET_COMPACT_ENV } from "../claude/compact.ts";
import { claudeSessionFile } from "../../sessions/state.ts";
import type { ColdCompact, ModelCall } from "./mapper.ts";

/** How much of a transcript's end is read for its last model call. */
const TAIL_BYTES = 512 * 1024;

/** `5m`, `1h`, `300s` in ms; undefined for anything else. */
export function ttlMs(value: string | undefined): number | undefined {
  const m = /^\s*(\d+)\s*([smh])\s*$/.exec(value ?? "");
  if (!m) return undefined;
  return Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"];
}

/** When a send compacts first: only for a role fleetd marks for it (agents and leads, never a person's own thread), and
 * with the cache's life known. */
export function coldOf(env: Record<string, string | undefined>): ColdCompact | undefined {
  const min = Number(env[COLD_COMPACT_ENV] ?? "");
  const ttl = ttlMs(env.CLAUDE_CODE_PROMPT_CACHE_TTL);
  const quiet = Number(env[QUIET_COMPACT_ENV] ?? "");
  if (ttl === undefined || !Number.isInteger(min) || min <= 0) return undefined;
  return { ttlMs: ttl, minTokens: min, ...(Number.isInteger(quiet) && quiet > 0 ? { quietTokens: quiet } : {}) };
}

/** The last model call in a transcript's lines: its time and context, or a compaction after it (a small context). */
export function lastCallIn(text: string): ModelCall | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"assistant"') && !line.includes("compact_boundary")) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const ms = Date.parse(j?.timestamp ?? "");
    if (!Number.isFinite(ms)) continue;
    if (j.type === "system" && j.subtype === "compact_boundary") return { ms, context: 0 };
    const u = j.message?.usage;
    if (j.type !== "assistant" || j.isSidechain || !u || j.message?.model === "<synthetic>") continue;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    return { ms, context: n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens) };
  }
  return undefined;
}

/** A resumed session's last model call, from the end of its transcript; undefined when it can't be read. */
export function lastCallOf(env: Record<string, string | undefined>, cwd: string, sessionId: string): ModelCall | undefined {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {}
  const configDir = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude");
  const file = claudeSessionFile(configDir, real, sessionId);
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    fd = openSync(file, "r");
    readSync(fd, buf, 0, length, size - length);
    return lastCallIn(buf.toString("utf8"));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The mapper's cold-wake settings for a claude started with `args` and `env` in `cwd`. */
export function coldStart(env: Record<string, string | undefined>, args: string[], cwd: string): [ColdCompact | undefined, ModelCall | undefined] {
  const cold = coldOf(env);
  if (!cold) return [undefined, undefined];
  const at = args.indexOf("--resume");
  const resumed = at >= 0 ? args[at + 1] : undefined;
  return [cold, resumed ? lastCallOf(env, cwd, resumed) : undefined];
}
