// A local HTTP relay for Claude Code sessions that masks saved secrets in outbound API request bodies
// (`ANTHROPIC_BASE_URL`) before forwarding to the real Anthropic endpoint (or configured gateway/OAuth endpoint),
// streaming responses back untouched.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RequestMasker } from "../../mask_output.ts";
import { tagUserAgent } from "../usage_tags.ts";
import type { WriterRecord } from "./writer_record.ts";

export type ClaudeRelay = { url: string; stop: () => void };

const DEFAULT_ANTHROPIC_ENDPOINT = "https://api.anthropic.com";

/** Starts a relay on 127.0.0.1 forwarding to `target`, masking outbound JSON request bodies with `masker`. */
export function startClaudeRelay(target: string, source?: RequestMasker, tags?: string, record?: WriterRecord): ClaudeRelay {
  const base = target.replace(/\/+$/, "");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      tagUserAgent(headers, tags);
      headers.delete("host");
      headers.delete("accept-encoding");
      let body: RequestInit["body"] = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
      const masker = typeof source === "function" ? source() : source;
      const writer = url.pathname.endsWith("/messages") ? record : undefined;
      if (body && (writer || (masker && !masker.empty))) {
        const text = await request.text();
        let masked = text;
        try {
          const parsed = JSON.parse(text);
          const compact = writer ? await writer.request(parsed, "messages") : parsed;
          const next = masker && !masker.empty ? masker.jsonValue(compact) : compact;
          if (next !== parsed) masked = JSON.stringify(next);
        } catch {
          masked = masker?.text(text) ?? text;
        }
        if (masked !== text) headers.delete("content-length");
        body = masked;
      }
      let answer: Response;
      try {
        answer = await fetch(`${base}${url.pathname}${url.search}`, { method: request.method, headers, body, redirect: "manual", signal: request.signal });
      } catch (error) {
        return Response.json({ error: { type: "api_error", message: `fleetd's relay to ${base} got no answer: ${(error as Error).message}` } }, { status: 502 });
      }
      const back = new Headers(answer.headers);
      back.delete("content-encoding");
      back.delete("content-length");
      return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: back });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}

function readSettingsBaseUrl(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { env?: Record<string, unknown> };
    const url = parsed?.env?.ANTHROPIC_BASE_URL;
    return typeof url === "string" && url.trim() ? url.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Points both `env.ANTHROPIC_BASE_URL` and the session's `--settings` overlay `env.ANTHROPIC_BASE_URL` at a local
 * masking relay, forwarding to the upstream URL from the overlay, process env, `~/.claude/settings.json`, or default. */
export function claudeRelay(env: Record<string, string | undefined>, masker?: RequestMasker, args: string[] = [], tags?: string, record?: WriterRecord): ClaudeRelay | undefined {
  if (!record && !tags && (!masker || (typeof masker !== "function" && masker.empty))) return undefined;
  const settingsIdx = args.indexOf("--settings");
  const overlayFile = settingsIdx >= 0 ? args[settingsIdx + 1] : undefined;
  const overlayUrl = overlayFile ? readSettingsBaseUrl(overlayFile) : undefined;
  const userSettingsFile = join(env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude"), "settings.json");
  const userUrl = readSettingsBaseUrl(userSettingsFile);
  const target = overlayUrl || env.ANTHROPIC_BASE_URL || userUrl || DEFAULT_ANTHROPIC_ENDPOINT;
  const relay = startClaudeRelay(target, masker, tags, record);
  env.ANTHROPIC_BASE_URL = relay.url;
  if (overlayFile && existsSync(overlayFile)) {
    try {
      const overlay = JSON.parse(readFileSync(overlayFile, "utf8")) as Record<string, unknown>;
      const overlayEnv = (overlay.env && typeof overlay.env === "object" && !Array.isArray(overlay.env) ? overlay.env : {}) as Record<string, unknown>;
      overlayEnv.ANTHROPIC_BASE_URL = relay.url;
      overlay.env = overlayEnv;
      const tmp = `${overlayFile}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(overlay)}\n`, { mode: 0o600 });
      renameSync(tmp, overlayFile);
    } catch (error) {
      if (tags) {
        relay.stop();
        throw error;
      }
    }
  }
  return relay;
}
