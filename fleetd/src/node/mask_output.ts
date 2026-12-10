// Masks saved secrets in shell tool output before it reaches the harness or model provider.
// - Claude Code: PreToolUse hook (`fleetd mask-hook`) rewrites Bash commands to pipe stdout+stderr through
//   `fleetd mask-output`, and denies Read/Grep/Glob on session env.sh / order-env / project-env files.
// - Antigravity: `mask-shell.sh` wraps `/bin/bash` and pipes output through `fleetd mask-output`.
// - ACP relays (`gemini_relay.ts`, `fx_relay.ts`): `loadSessionMasker` masks outbound model request bodies.
import { writeSync } from "node:fs";
import { Masker } from "./mask.ts";
import { orderVarsForSpawn, projectEntries } from "./secrets/env.ts";

export const MASK_HOOK_COMMAND = "mask-hook";
export const MASK_OUTPUT_COMMAND = "mask-output";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Loads a session's saved secrets (project secrets + order vars) from disk into a Masker. */
export function loadSessionMasker(nodeHome: string, projectId: string, orderId?: string): Masker {
  const secrets: [string, string][] = projectEntries(nodeHome, projectId)
    .filter((e) => e.secret)
    .map((e) => [e.name, e.value]);
  if (orderId) secrets.push(...orderVarsForSpawn(nodeHome, projectId, orderId).vars);
  return new Masker(secrets);
}

/** The PreToolUse hook command for Claude Code. */
export const maskHookCommand = (fleetd: string[], nodeHome: string, projectId: string, orderId?: string) => {
  const exe = fleetd.map(quote).join(" ");
  const args = [quote(nodeHome), quote(projectId), quote(orderId ?? "")].join(" ");
  return `exec ${exe} ${MASK_HOOK_COMMAND} ${args} -- ${exe}`;
};

/** `command` with stdout+stderr redirected to `fleetd mask-output` via process substitution, so `cd` and shell state
 * carry between Bash calls and exit status is preserved. */
export const maskedCommand = (command: string, fleetd: string[], nodeHome: string, projectId: string, orderId?: string) => {
  const exe = fleetd.map(quote).join(" ");
  const args = [quote(nodeHome), quote(projectId), quote(orderId ?? "")].join(" ");
  return `{\n${command}\n} > >(${exe} ${MASK_OUTPUT_COMMAND} ${args}) 2>&1; _fleetd_rc=$?; wait; (exit $_fleetd_rc)`;
};

/** `command` for a Monitor, piped through `fleetd mask-output` so lines stream out as they arrive. */
export const maskedMonitorCommand = (command: string, fleetd: string[], nodeHome: string, projectId: string, orderId?: string) => {
  const exe = fleetd.map(quote).join(" ");
  const args = [quote(nodeHome), quote(projectId), quote(orderId ?? "")].join(" ");
  return `set -o pipefail 2>/dev/null\n{\n${command}\n} 2>&1 | ${exe} ${MASK_OUTPUT_COMMAND} ${args}`;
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
