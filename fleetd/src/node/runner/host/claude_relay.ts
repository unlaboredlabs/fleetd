// A local HTTP relay for Claude Code sessions that masks saved secrets in outbound API request bodies
// (`ANTHROPIC_BASE_URL`) before forwarding to the real Anthropic endpoint (or configured gateway/OAuth endpoint),
// streaming responses back untouched.
import type { Masker } from "../../mask.ts";

export type ClaudeRelay = { url: string; stop: () => void };

const DEFAULT_ANTHROPIC_ENDPOINT = "https://api.anthropic.com";

/** Starts a relay on 127.0.0.1 forwarding to `target`, masking outbound JSON request bodies with `masker`. */
export function startClaudeRelay(target: string, masker: Masker): ClaudeRelay {
  const base = target.replace(/\/+$/, "");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.delete("host");
      headers.delete("accept-encoding");
      let body: RequestInit["body"] = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
      if (body && !masker.empty) {
        const text = await request.text();
        let masked = text;
        try {
          const parsed = JSON.parse(text);
          const next = masker.jsonValue(parsed);
          if (next !== parsed) masked = JSON.stringify(next);
        } catch {
          masked = masker.text(text);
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

/** Points `env.ANTHROPIC_BASE_URL` at a local masking relay when `masker` is non-empty. */
export function claudeRelay(env: Record<string, string | undefined>, masker?: Masker): ClaudeRelay | undefined {
  if (!masker || masker.empty) return undefined;
  const target = env.ANTHROPIC_BASE_URL || DEFAULT_ANTHROPIC_ENDPOINT;
  const relay = startClaudeRelay(target, masker);
  env.ANTHROPIC_BASE_URL = relay.url;
  return relay;
}
