import { GROK_SETTINGS } from "../../../shared/settings_path.ts";
import { effortsOf } from "../../../shared/efforts.ts";
import type { Masker } from "../../mask.ts";
import type { AcpSpec } from "../antigravity_spec.ts";
import { DEFAULT_ENDPOINT, ENDPOINT_ENV, KEY_ENV } from "../grok_spec.ts";
import { tagUserAgent } from "../usage_tags.ts";
import type { Relay } from "./gemini_relay.ts";
import { sanitized } from "./openai_relay.ts";

export function grokModelCatalog(text: string): string {
  const catalog = JSON.parse(text);
  if (!Array.isArray(catalog?.data)) return text;
  for (const model of catalog.data) {
    if (typeof model?.id !== "string" || model.supports_reasoning_effort === false || model.reasoning_efforts != null) continue;
    const levels = effortsOf(`xai/${model.id}`);
    if (levels.length) model.reasoning_efforts = levels;
  }
  return JSON.stringify(catalog);
}

export function grokRelay(
  spec: AcpSpec,
  env: Record<string, string | undefined>,
  masker?: Masker,
  tags?: string,
  current?: () => { value: string; endpoint: string } | undefined,
): Relay {
  const endpoint = (env[ENDPOINT_ENV] || DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const hosted = current ? undefined : env[KEY_ENV];
  const token = `xai-${crypto.randomUUID()}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      const { pathname, search } = new URL(request.url);
      const inference = pathname === "/v1/responses" && request.method === "POST";
      if (!inference && !(request.method === "GET" && ["/v1/models", "/v1/api-key"].includes(pathname))) return new Response(null, { status: 404 });
      const headers = new Headers({ accept: request.headers.get("accept") ?? "application/json", "content-type": "application/json" });
      const agent = request.headers.get("user-agent");
      if (agent) headers.set("user-agent", agent);
      tagUserAgent(headers, tags);
      let body: string | undefined;
      if (inference) {
        const parsed = await request.json().catch(() => undefined) as Record<string, unknown> | undefined;
        if (!parsed || parsed.model !== spec.model) return new Response("Unexpected Grok Build model", { status: 400 });
        body = JSON.stringify(masker ? masker.jsonValue(parsed) : parsed);
      }
      try {
        const saved = current?.();
        const key = saved?.endpoint === endpoint ? saved.value : hosted;
        if (!key) return new Response(`Reconnect Grok Build in ${GROK_SETTINGS}.`, { status: 401 });
        headers.set("authorization", `Bearer ${key}`);
        const response = await fetch(`${endpoint}${pathname.slice(3)}${search}`, { method: request.method, headers, body, redirect: "error", signal: request.signal });
        const back = new Headers(response.headers);
        back.delete("content-encoding");
        back.delete("content-length");
        const redact = (text: string) => text.replaceAll(key, "[secret]");
        const bodyOut = pathname === "/v1/models" && response.ok && response.body
          ? redact(grokModelCatalog(await response.text()))
          : sanitized(response.body, redact);
        return new Response(bodyOut, { status: response.status, headers: back });
      } catch {
        return new Response("Grok Build did not answer.", { status: 502 });
      }
    },
  });
  const url = `http://127.0.0.1:${server.port}/v1`;
  env[KEY_ENV] = token;
  env[ENDPOINT_ENV] = url;
  env.GROK_MODELS_BASE_URL = url;
  return { url, stop: () => void server.stop(true) };
}
