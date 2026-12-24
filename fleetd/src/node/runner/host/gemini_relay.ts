// agy on a Gemini key asks the key's endpoint for a model by agy's own id (`gemini-4-neon`), with the thinking level
// in the request. An endpoint a workspace saved with its key (a proxy in front of Antigravity sign-ins) may serve each
// level as a model of its own (`gemini-4-neon-high`) and not the bare id, and refuses every call with 400 "unknown
// provider for model gemini-4-neon". So before agy starts on such an endpoint, the host asks it which models it serves
// (one model list); when it lacks agy's model but serves one of its levels, agy talks to a relay on 127.0.0.1 that
// renames the model in each request's path to the one served and passes everything else through as it is. Google's own
// endpoint, and one that serves agy's ids or doesn't list its models, get agy's requests as before.
import type { AcpSpec } from "./acp.ts";
import type { Masker } from "../../mask.ts";
import { ENDPOINT_ENV, KEY_ENV } from "../antigravity_spec.ts";
import { tagUserAgent } from "../usage_tags.ts";

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** Thinking levels, lowest first, as agy's `thought_level` and such an endpoint's model suffixes name them. */
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** How long the endpoint has to list its models before agy starts without the relay: well inside the node's wait for a
 * host (host.ts `START_TIMEOUT_MS`), or an endpoint that hangs fails the launch. */
export const LIST_MS = 5_000;
/** The most pages of models read: a proxy lists a few dozen, Google a few hundred. */
const PAGES = 10;

/**
 * The model the endpoint serves for agy's `model` at thinking level `effort`: undefined when it serves `model` itself or
 * none of its levels. The level itself, else the nearest below it, else the nearest above.
 */
export function servedModel(model: string, effort: string, served: ReadonlySet<string>): string | undefined {
  if (served.has(model)) return undefined;
  const at = LEVELS.indexOf(effort);
  const order = at < 0 ? [...LEVELS].reverse() : [...LEVELS.slice(0, at + 1).reverse(), ...LEVELS.slice(at + 1)];
  return order.map((level) => `${model}-${level}`).find((id) => served.has(id));
}

/** The models the Gemini endpoint at `base` serves `key`, by id (`gemini-4-neon-high`); undefined when it didn't list them. */
export async function listModels(base: string, key: string, fetcher: Fetcher = fetch): Promise<Set<string> | undefined> {
  const out = new Set<string>();
  const signal = AbortSignal.timeout(LIST_MS);
  let page: string | undefined;
  try {
    for (let i = 0; i < PAGES; i++) {
      const url = `${base.replace(/\/+$/, "")}/v1beta/models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`;
      const response = await fetcher(url, { headers: { "x-goog-api-key": key }, signal });
      if (!response.ok) return undefined;
      const body = (await response.json()) as { models?: { name?: unknown }[]; nextPageToken?: unknown };
      for (const m of body.models ?? []) if (typeof m?.name === "string") out.add(m.name.replace(/^models\//, ""));
      page = typeof body.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : undefined;
      if (!page) break;
    }
  } catch {
    return undefined;
  }
  return out;
}

export type Relay = { url: string; stop: () => void };

/** A relay on 127.0.0.1 to the endpoint at `target`, each request's `/models/<id>` renamed by `rename`, with optional
 * `masker` applied to outbound request bodies. */
export function startRelay(target: string, rename: (model: string) => string, masker?: Masker, tags?: string): Relay {
  const base = target.replace(/\/+$/, "");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A streamed answer may say nothing for minutes while the model thinks.
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/(\/models\/)([^/:]+)/, (_, at: string, model: string) => at + encodeURIComponent(rename(decodeURIComponent(model))));
      const headers = new Headers(request.headers);
      tagUserAgent(headers, tags);
      headers.delete("host");
      // Plain bytes back, so what agy reads is what the endpoint said, its length and encoding as the relay sends it.
      headers.delete("accept-encoding");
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
  return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}

/**
 * For agy on a Gemini key with an endpoint of its own (`env`'s GOOGLE_GEMINI_BASE_URL): when that endpoint doesn't serve
 * the spec's model but serves one of its levels, a relay renaming it, with `env` pointed at it. Undefined otherwise, `env`
 * as it was.
 */
const DEFAULT_GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com";

export async function geminiRelay(spec: AcpSpec, env: Record<string, string | undefined>, fetcher?: Fetcher, masker?: Masker, tags?: string): Promise<Relay | undefined> {
  const customEndpoint = env[ENDPOINT_ENV];
  const key = env[KEY_ENV];
  if (spec.authMethod !== "gemini-api-key" || !key || !spec.model) return undefined;
  const endpoint = customEndpoint || (masker && !masker.empty ? DEFAULT_GEMINI_ENDPOINT : undefined);
  if (!endpoint) return undefined;
  const served = customEndpoint ? await listModels(customEndpoint, key, fetcher) : undefined;
  const alias = served && servedModel(spec.model, spec.effort, served);
  if (spec.exactReview && alias && alias !== `${spec.model}-${spec.effort}`) {
    throw new Error(`This endpoint cannot run ${spec.model} at the assigned review effort (${spec.effort}).`);
  }
  const rename = served && alias ? (model: string) =>
    spec.exactReview ? (model === spec.model ? alias : model) : servedModel(model, spec.effort, served) ?? model : undefined;
  if (!tags && !rename && (!masker || masker.empty)) return undefined;
  const relay = startRelay(endpoint, rename ?? ((model) => model), masker, tags);
  env[ENDPOINT_ENV] = relay.url;
  return relay;
}
