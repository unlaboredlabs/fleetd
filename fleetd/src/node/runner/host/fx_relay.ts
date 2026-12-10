// fx on the workspace's OpenAI key never holds the key. fx reads a provider's key from its own environment only
// (settings.json `auth: {"type": "bearer", "env": …}`), and every shell command it runs inherits that environment: its
// `clean` profile and a shell of the model's choosing too, so no startup file can unset it. So the session host keeps
// the key (`FLEETD_FX_API_KEY`, as the node and fleetd's computers give it, ../fx_spec.ts `spawnEnv`) out of fx's
// environment and serves fx a relay on 127.0.0.1 instead: fx's settings name the relay, with no auth of their own, and
// the relay adds the key to each request on its way to the endpoint the settings named. The relay answers only under
// a path of its own, random each start, so another program on the machine can't reach the key through it.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AcpSpec } from "./acp.ts";
import type { Masker } from "../../mask.ts";
import { AUTH_ENV, HOME_ENV, SETTINGS_FILE } from "../fx_spec.ts";

export type KeyRelay = { url: string; stop: () => void };

/** A relay on 127.0.0.1 to the endpoint at `target` (`https://api.openai.com/v1`), each request with `key` as its
 * bearer and optional `masker` applied to outbound request bodies. Its url ends in the relay's own path, under which it answers alone. */
export function startKeyRelay(target: string, key: string, masker?: Masker): KeyRelay {
  const base = target.replace(/\/+$/, "");
  const secret = Buffer.from(randomBytes(24).toString("hex"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A streamed answer may say nothing for minutes while the model thinks.
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const at = url.pathname.indexOf("/", 1);
      const given = Buffer.from(url.pathname.slice(1, at < 0 ? undefined : at));
      if (given.length !== secret.length || !timingSafeEqual(given, secret)) return new Response("not found", { status: 404 });
      const path = at < 0 ? "" : url.pathname.slice(at);
      const headers = new Headers(request.headers);
      headers.delete("host");
      // Plain bytes back, so what fx reads is what the endpoint said, its length and encoding as the relay sends it.
      headers.delete("accept-encoding");
      headers.set("authorization", `Bearer ${key}`);
      let body: RequestInit["body"] = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
      if (body && masker && !masker.empty) {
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
        answer = await fetch(`${base}${path}${url.search}`, { method: request.method, headers, body, redirect: "manual", signal: request.signal });
      } catch (error) {
        return Response.json({ error: { code: 502, message: `fleetd's relay to ${base} got no answer: ${(error as Error).message}` } }, { status: 502 });
      }
      const back = new Headers(answer.headers);
      back.delete("content-encoding");
      back.delete("content-length");
      return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: back });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/${secret.toString()}`, stop: () => void server.stop(true) };
}

/**
 * For fx: the workspace key taken out of `env` (fx's environment to be), always. When fx's settings (`FX_HOME`'s
 * settings.json) read it from there, their `openai` provider is rewritten to a relay that adds it, and the relay is
 * returned; with no such settings, undefined, and fx runs without the key rather than with it in its commands' reach.
 */
export function fxKeyRelay(spec: AcpSpec | undefined, env: Record<string, string | undefined>, masker?: Masker): KeyRelay | undefined {
  if (spec?.agent !== "fx") return undefined;
  const key = env[AUTH_ENV];
  delete env[AUTH_ENV];
  const home = env[HOME_ENV];
  if (!key || !home) return undefined;
  const file = join(home, SETTINGS_FILE);
  let settings: { providers?: { openai?: { base_url?: unknown; auth?: unknown } } };
  try {
    settings = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const openai = settings?.providers?.openai;
  if (typeof openai?.base_url !== "string" || (openai.auth as { env?: unknown } | undefined)?.env !== AUTH_ENV) return undefined;
  const relay = startKeyRelay(openai.base_url, key, masker);
  openai.base_url = relay.url;
  openai.auth = { type: "none" };
  try {
    // fx takes its home only when no one else can write to it: the file stays its owner's alone.
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(settings), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    relay.stop();
    throw error;
  }
  return relay;
}
