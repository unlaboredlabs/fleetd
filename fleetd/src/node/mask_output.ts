// Masks saved secrets in shell tool output before it reaches the harness or model provider.
// - Claude Code: PreToolUse hook (`fleetd mask-hook`) rewrites Bash commands to pipe stdout+stderr through
//   `fleetd mask-output`, and denies Read/Grep/Glob on session env.sh / order-env / project-env files.
// - Antigravity: `mask-shell.sh` wraps `/bin/bash` and pipes output through `fleetd mask-output`.
// - ACP relays (`gemini_relay.ts`, `fx_relay.ts`): `loadSessionMasker` masks outbound model request bodies.
import { existsSync, readFileSync, writeSync } from "node:fs";
import { Masker } from "./mask.ts";
import { PACE_COMMAND } from "./monitor_pace.ts";
import { orderVarsForSpawn, projectEntries } from "./secrets/env.ts";

export const MASK_HOOK_COMMAND = "mask-hook";
export const MASK_OUTPUT_COMMAND = "mask-output";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Parses `export NAME='...'` entries marked `# fleetd:secret` (or all entries in sourced order scripts) from a
 * session's `env.sh`, for hosted boxes where `project-env/*.json` and `box.key` are absent. Never masks plain project
 * variables or `HOME`/`TMPDIR`. */
export function parseEnvScriptSecrets(file: string, allSecrets = false, seen = new Set<string>()): [string, string][] {
  if (!file || seen.has(file) || !existsSync(file)) return [];
  seen.add(file);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: [string, string][] = [];
  let i = 0;
  while (i < text.length) {
    const lineEnd = text.indexOf("\n", i);
    if (text.startsWith("export ", i)) {
      const eq = text.indexOf("='", i + 7);
      if (eq > i + 7 && (lineEnd < 0 || eq < lineEnd)) {
        const name = text.slice(i + 7, eq);
        let j = eq + 2;
        let val = "";
        while (j < text.length) {
          if (text.startsWith("'\\''", j)) {
            val += "'";
            j += 4;
          } else if (text[j] === "'") {
            j += 1;
            break;
          } else {
            val += text[j];
            j += 1;
          }
        }
        const nextNl = text.indexOf("\n", j);
        const trailer = (nextNl < 0 ? text.slice(j) : text.slice(j, nextNl)).trim();
        if ((allSecrets || trailer === "# fleetd:secret") && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && val) out.push([name, val]);
        i = nextNl < 0 ? text.length : nextNl + 1;
        continue;
      }
    }
    const line = lineEnd < 0 ? text.slice(i) : text.slice(i, lineEnd);
    const sourced = /\.\s+'((?:[^']|'\\'')+)'/.exec(line);
    if (sourced) {
      const target = sourced[1]!.replaceAll("'\\''", "'");
      out.push(...parseEnvScriptSecrets(target, true, seen));
    }
    i = lineEnd < 0 ? text.length : lineEnd + 1;
  }
  return out;
}

/** Loads a session's saved secrets (project secrets + order vars) from disk into a Masker. On hosted boxes where
 * `project-env/*.json` and `box.key` are not mirrored, falls back to parsing `envFile` (`CLAUDE_ENV_FILE`). */
export function loadSessionMasker(nodeHome: string, projectId: string, orderId?: string, envFile = process.env.CLAUDE_ENV_FILE): Masker {
  const secrets: [string, string][] = projectEntries(nodeHome, projectId)
    .filter((e) => e.secret)
    .map((e) => [e.name, e.value]);
  if (orderId) secrets.push(...orderVarsForSpawn(nodeHome, projectId, orderId).vars);
  if (secrets.length === 0 && envFile) secrets.push(...parseEnvScriptSecrets(envFile));
  return new Masker(secrets);
}

/** The PreToolUse hook command for Claude Code. */
export const maskHookCommand = (fleetd: string[], nodeHome: string, projectId: string, orderId?: string) => {
  const exe = fleetd.map(quote).join(" ");
  const args = [quote(nodeHome), quote(projectId), quote(orderId ?? "")].join(" ");
  return `exec ${exe} ${MASK_HOOK_COMMAND} ${args} -- ${exe}`;
};

/** `command` with stdout+stderr routed through a FIFO to `fleetd mask-output`, so it works identically in both bash
 * and zsh, preserves `cd` and exit status, and returns immediately when background jobs (`&`) are started. */
export const maskedCommand = (command: string, fleetd: string[], nodeHome: string, projectId: string, orderId?: string) => {
  const exe = fleetd.map(quote).join(" ");
  const args = [quote(nodeHome), quote(projectId), quote(orderId ?? "")].join(" ");
  return `_fleetd_f=$(mktemp -u "\${TMPDIR:-/tmp}/fm.XXXXXX"); mkfifo -m 600 "$_fleetd_f" 2>/dev/null; ${exe} ${MASK_OUTPUT_COMMAND} ${args} < "$_fleetd_f" & _fleetd_mp=$!; exec 3>"$_fleetd_f"; rm -f "$_fleetd_f"; {\n${command}\n} >&3 2>&3 3>&-; _fleetd_rc=$?; exec 3>&-; [ "$(jobs -p 2>/dev/null | wc -l)" -le 1 ] && wait $_fleetd_mp 2>/dev/null; (exit $_fleetd_rc)`;
};

/** `command` for a Monitor, piped through both `fleetd mask-output` and `fleetd monitor-pace` in one pipeline so
 * masking and pacing never collide on `updatedInput`. */
export const maskedMonitorCommand = (command: string, fleetd: string[], nodeHome: string, projectId: string, orderId?: string) => {
  const exe = fleetd.map(quote).join(" ");
  const args = [quote(nodeHome), quote(projectId), quote(orderId ?? "")].join(" ");
  return `set -o pipefail 2>/dev/null\n{\n${command}\n} 2>&1 | ${exe} ${MASK_OUTPUT_COMMAND} ${args} | ${exe} ${PACE_COMMAND}`;
};

/** Shell wrapper script for Antigravity (`SHELL`) that pipes `/bin/bash "$@"` through `fleetd mask-output`. */
export const maskShellScript = (fleetd: string[], nodeHome: string, projectId: string, orderId?: string) => {
  const exe = fleetd.map(quote).join(" ");
  const args = [quote(nodeHome), quote(projectId), quote(orderId ?? "")].join(" ");
  return `#!/bin/sh\nset -o pipefail 2>/dev/null\n/bin/bash "$@" 2>&1 | ${exe} ${MASK_OUTPUT_COMMAND} ${args}\n`;
};

const isSecretEnvPath = (p: string, nodeHome: string): boolean => {
  const norm = p.replace(/\\/g, "/");
  const base = nodeHome.replace(/\\/g, "/").replace(/\/+$/, "");
  if (norm === `${base}/project-env` || norm.startsWith(`${base}/project-env/`)) return true;
  if (norm === `${base}/order-env` || norm.startsWith(`${base}/order-env/`)) return true;
  if (/\/sessions\/[^/]+\/env\.sh$/.test(norm) && norm.startsWith(`${base}/sessions/`)) return true;
  return false;
};

/** The PreToolUse hook answer: denies Read/Grep/Glob on secret env files and wraps Bash commands with `mask-output`. */
export function maskHookAnswer(input: string, nodeHome: string, projectId: string, orderId: string, fleetd: string[]): string | undefined {
  let event: unknown;
  try {
    event = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (event === null || typeof event !== "object") return undefined;
  const { tool_name: tool, tool_input: toolInput } = event as { tool_name?: unknown; tool_input?: unknown };
  if (toolInput === null || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  const rec = toolInput as Record<string, unknown>;
  if (tool === "Read" || tool === "Grep" || tool === "Glob") {
    const target = typeof rec.file_path === "string" ? rec.file_path : typeof rec.path === "string" ? rec.path : "";
    if (target && isSecretEnvPath(target, nodeHome)) {
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "env.sh holds the session's secret variables",
        },
      });
    }
    return undefined;
  }
  if (tool !== "Bash" && tool !== "Monitor") return undefined;
  const command = rec.command;
  if (typeof command !== "string" || !command.trim() || command.includes(` ${MASK_OUTPUT_COMMAND} `)) return undefined;
  const wrapped =
    tool === "Monitor"
      ? maskedMonitorCommand(command, fleetd, nodeHome, projectId, orderId || undefined)
      : maskedCommand(command, fleetd, nodeHome, projectId, orderId || undefined);
  const updatedInput = { ...rec, command: wrapped };
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } });
}

/** `fleetd mask-hook <nodeHome> <projectId> <orderId> -- <fleetd...>`. */
export async function runMaskHook(rest: string[]): Promise<number> {
  try {
    const sep = rest.indexOf("--");
    if (sep < 2) return 0;
    const [nodeHome, projectId, orderId = ""] = rest.slice(0, sep);
    const fleetd = rest.slice(sep + 1);
    if (!nodeHome || !projectId || fleetd.length === 0) return 0;
    const answer = maskHookAnswer(await Bun.stdin.text(), nodeHome, projectId, orderId, fleetd);
    if (answer !== undefined) process.stdout.write(`${answer}\n`);
  } catch {}
  return 0;
}

/** `fleetd mask-output <nodeHome> <projectId> [orderId]`: streams stdin to stdout with secrets masked. */
export async function runMaskOutput(rest: string[]): Promise<number> {
  const [nodeHome, projectId, orderId] = rest;
  const masker = nodeHome && projectId ? loadSessionMasker(nodeHome, projectId, orderId || undefined) : new Masker();
  const decoder = new TextDecoder();
  let buffered = "";
  const write = (s: string) => {
    if (!s) return;
    try {
      writeSync(1, s);
    } catch {}
  };
  for await (const chunk of Bun.stdin.stream()) {
    buffered += decoder.decode(chunk, { stream: true });
    const keep = masker.held(buffered);
    const out = buffered.slice(0, buffered.length - keep);
    buffered = buffered.slice(buffered.length - keep);
    if (out) write(masker.text(out));
  }
  buffered += decoder.decode();
  if (buffered) write(masker.text(buffered));
  return 0;
}
