// The Test of a connection (Settings › AI & models): asks the address for its model list, then sends one tiny request
// with a listed (or typed) model to each kind's path; what answers is what the endpoint speaks. Pure over the `ask`
// it is given, which does the network: the node's (`node/actions/connections.ts`) and fleetd cloud's guarded one
// (`fleetd/shared/connection_probe`). Nothing here resolves a name, follows a redirect or knows any company, and no
// sentence it returns holds the key.
import { type ConnectionProbe, keyGiven, keyProblem, type KeyHeader, KIND_PATH, KINDS, keyHeaders, type ListedModel, type ProbeFailure, CONTEXT_MIN, validEndpointModelId } from "./connections.ts";
import type { AiConnectionPrice, Effort } from "./contracts.ts";
import { endpointProblem, tlsMismatch } from "./model_endpoint.ts";

type Kind = (typeof KINDS)[number];

export type Asked = { status: number; text: string };
/** One request, a redirect answered as it is. Throws when nothing answered (a `TimeoutError` past `timeoutMs`), and an
 * `AddressRefused` when the address may not be called. */
export type Ask = (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; timeoutMs: number }) => Promise<Asked>;

/** An address the caller's guard refuses; its message is the sentence shown. */
export class AddressRefused extends Error {}

/** Why `address` can't be an endpoint's, as one sentence; undefined when it is fine. `connectionAddress` first. */
export function addressProblem(address: string): string | undefined {
  const problem = endpointProblem(address);
  if (problem !== undefined) return `The address ${problem}`;
  const url = new URL(address);
  if (url.username !== "" || url.password !== "") return "The address can't hold a user name or password: the key has its own field";
  if (url.search !== "" || url.hash !== "" || /[?#]/u.test(address)) return "The address can't have a ? or #: use the part before it";
  return undefined;
}

/** `typed` as it is kept: no spaces around it, no slash at its end. */
export const connectionAddress = (typed: string): string => typed.trim().replace(/\/+$/u, "");

/** Every header a call of `kind` carries. */
export const callHeaders = (kind: Kind, key: string | undefined, header: KeyHeader): Record<string, string> => ({
  "content-type": "application/json",
  ...(kind === "messages" ? { "anthropic-version": "2023-06-01" } : {}),
  ...keyHeaders(key, header),
});

const LIST_MS = 15_000;
const TRY_MS = 60_000;
/** A whole test, so its caller's own wait never ends first. */
export const PROBE_MS = 100_000;
/** Listed models tried until one answers: a list may name some the key or the endpoint doesn't serve. */
const TRIES = 3;

const SAY = "Reply with OK.";
const BODY: Record<Kind, (model: string) => object> = {
  chat: (model) => ({ model, messages: [{ role: "user", content: SAY }], max_tokens: 16 }),
  responses: (model) => ({ model, input: SAY, max_output_tokens: 16 }),
  messages: (model) => ({ model, messages: [{ role: "user", content: SAY }], max_tokens: 16 }),
};

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether `body` is an answer of `kind`, so a gateway's "ok" page or an error sent as 200 isn't taken for one. */
function answers(kind: Kind, body: Record<string, unknown> | undefined): boolean {
  if (body === undefined || record(body.error) !== undefined || body.status === "failed") return false;
  if (kind === "chat") return Array.isArray(body.choices) && body.choices.length > 0;
  if (kind === "responses") return body.object === "response" || Array.isArray(body.output);
  return body.type === "message" && Array.isArray(body.content);
}

/** An answer that says the key has no money left. */
export const CREDIT = /insufficient[_ ](quota|credit|balance|fund)|out of credit|no credit|not enough credit|credit balance|payment required|billing|exceeded your current quota|suspended/iu;
const MODEL = /model/iu;
const ABOUT_KEY = /authori[sz]|authenticat|api.?key|bearer|credential/iu;

type Refusal = { why: ProbeFailure["why"]; said?: string; tellsNothing?: true; down?: number };

/** Whether `words` name `model`, whole: "chat" isn't named by "/v1/chat/completions". */
const names = (words: string, model: string) => words.split(/[^\w.:/@~+=#[\]-]+/u).some((w) => w === model || w.replace(/[.:]+$/u, "") === model);

/** What an error answer says, by its status and the endpoint's words, which may name `model` alone ("No endpoints found
 * for x"). `tellsNothing`: of the key, as a path that isn't there, or any 4xx without a message it can read or with one
 * about signing in. `down`: the status of an outage without a message. */
export function refusal(status: number, text: string, model?: string): Refusal {
  const body = record(parsed(text));
  const error = record(body?.error);
  const said = [error?.message, body?.message, body?.detail, body?.error].find((s): s is string => typeof s === "string" && s.trim() !== "");
  // An error sent with a 200 names its status in the body.
  const code = status >= 200 && status < 300 && typeof error?.code === "number" ? error.code : status;
  const words = `${said ?? ""} ${String(error?.code ?? "")} ${String(error?.type ?? "")}`;
  const shown = said === undefined ? {} : { said };
  if (code >= 300 && code < 400) return { why: "redirect" };
  if (code === 402 || CREDIT.test(words)) return { why: "credit", ...shown };
  if (code === 401 || code === 403) return { why: "key", ...shown };
  if (code === 429) return { why: "limit", ...shown };
  if (body !== undefined && (code === 404 || code === 400 || code === 422) && (MODEL.test(words) || (model !== undefined && names(words, model)))) return { why: "model", ...shown };
  const tellsNothing = code === 404 || code === 405 || (code < 500 && ABOUT_KEY.test(words)) || (code >= 400 && code < 500 && said === undefined);
  return { why: "answer", ...shown, ...(tellsNothing ? { tellsNothing } : {}), ...(code >= 500 && said === undefined ? { down: code } : {}) };
}

/** Whether a path that refused the key in one header got past that in the other: whatever it says then, a redirect and an
 * outage too, is the cause. Only another refusal, or an answer that tells nothing of the key, leaves the first standing. */
const gotPast = (s: Partial<Refusal>): boolean => s.why !== "key" && s.tellsNothing !== true;

/** Why nothing answered at `address`, as one sentence. */
export function silence(address: string, error: unknown): string {
  const tls = tlsMismatch(address, error);
  if (tls !== undefined) return tls.replace(/\.$/u, "");
  const host = new URL(address).host;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return `${host} didn't answer in time`;
  return `Can't reach ${host}: nothing answers at this address`;
}

const FAILED: Record<Exclude<ProbeFailure["why"], "unreachable" | "refused_address">, (host: string, hasKey: boolean, model: string, standIn?: string) => [ProbeFailure["at"], string]> = {
  redirect: (host) => ["address", `${host} sends requests on to another address. Type the final address: the key goes nowhere else`],
  key: (host, hasKey, _, standIn) => ["key", hasKey ? `${host} refused this key` : `${host} asks for a key${standIn === undefined ? "" : `, and “${standIn}” is too common a word to be one here. Give the endpoint a longer key`}`],
  credit: (host) => ["key", `${host} says this key has no credit left`],
  limit: (host) => ["key", `${host} says this key is at its limit. Try again later`],
  model: (host, _, model) => ["model", `${host} doesn't know the model ${model}`],
  answer: (host) => ["address", `${host} answers, but not as a model endpoint. Most addresses end in /v1`],
};
/** An endpoint that is there, and down. */
const outage = (host: string, status: number): { failure: ProbeFailure } => ({ failure: { at: "address", why: "answer", text: `${host} answers with an error of its own (HTTP ${status}). Try again later` } });
/** The likeliest cause first: a path that isn't there says less than one that names what's wrong. */
const CAUSES: ProbeFailure["why"][] = ["redirect", "credit", "limit", "model", "key", "answer"];
/** Of several that failed alike: one with words of its own, then one that is down, then a path that isn't there. */
const rank = (s: Partial<Refusal>) => (s.said !== undefined && s.tellsNothing !== true ? 0 : s.down !== undefined ? 1 : s.said !== undefined ? 2 : 3);

/** Tests `address`. `model`: a typed one, which the test uses instead of a listed one. */
export async function probeConnection(ask: Ask, input: { address: string; key?: string; model?: string }): Promise<ConnectionProbe> {
  const { address, model } = input;
  const problem = addressProblem(address);
  if (problem !== undefined) return { failure: { at: "address", why: "refused_address", text: problem } };
  const short = input.key === undefined ? undefined : keyProblem(input.key);
  if (short !== undefined) return { failure: { at: "key", why: "key", text: short } };
  const key = keyGiven(input.key);
  const standIn = key === undefined ? input.key : undefined;
  const host = new URL(address).host;
  const until = Date.now() + PROBE_MS;
  const failure = (why: keyof typeof FAILED, about = "", said?: string): { failure: ProbeFailure } => {
    const [at, text] = FAILED[why](host, key !== undefined, about, standIn);
    // The endpoint's own words, only where fleetd has none for the cause.
    const words = why === "answer" && said !== undefined ? `${host} answered: ${clean(key ? said.split(key).join("…") : said, 160)}` : text;
    return { failure: { at, why, text: words } };
  };
  const unreached = (error: unknown): { failure: ProbeFailure } =>
    error instanceof AddressRefused
      ? { failure: { at: "address", why: "refused_address", text: error.message } }
      : { failure: { at: "address", why: "unreachable", text: silence(address, error) } };

  const list = (header: KeyHeader) => ask(`${address}/models`, { method: "GET", headers: { accept: "application/json", ...(header === "x-api-key" ? { "anthropic-version": "2023-06-01" } : {}), ...keyHeaders(key, header) }, timeoutMs: LIST_MS });
  let header: KeyHeader = "bearer";
  let listed: Asked;
  try {
    listed = await list(header);
    if (key !== undefined && (listed.status === 401 || listed.status === 403)) {
      const other = await list("x-api-key");
      if (other.status !== 401 && other.status !== 403) [listed, header] = [other, "x-api-key"];
    }
  } catch (error) {
    return unreached(error);
  }
  if (listed.status >= 300 && listed.status < 400) return failure("redirect");
  if (listed.status === 401 || listed.status === 402 || listed.status === 403 || listed.status === 429) return failure(refusal(listed.status, listed.text).why as keyof typeof FAILED);
  if (listed.status >= 500) return outage(host, listed.status);
  const body = parsed(listed.text);
  if (listed.status < 300 && body === undefined && /^\s*</u.test(listed.text)) return failure("answer");
  const models = listed.status < 300 ? listedModels(body) : [];
  const tries = model !== undefined ? [model] : candidates(models);
  if (tries.length === 0) {
    if (models.length === 0) return { needsModel: true };
    return { failure: { at: "model", why: "model", text: `No model ${host} lists can run an agent: that takes tools and a context of at least ${CONTEXT_MIN.toLocaleString("en-US")} tokens` } };
  }

  /** What each path said of `about` with the key in `header`. */
  const round = (about: string) =>
    Promise.all(
      KINDS.map(async (kind): Promise<{ kind: Kind; ok?: true; error?: unknown } & Partial<Refusal>> => {
        const timeoutMs = Math.min(TRY_MS, until - Date.now());
        if (timeoutMs <= 0) return { kind, why: "unreachable", error: new DOMException("", "TimeoutError") };
        try {
          const got = await ask(address + KIND_PATH[kind], { method: "POST", headers: callHeaders(kind, key, header), body: JSON.stringify(BODY[kind](about)), timeoutMs });
          if (got.status >= 200 && got.status < 300 && answers(kind, record(parsed(got.text)))) return { kind, ok: true };
          return { kind, ...refusal(got.status, got.text, about) };
        } catch (error) {
          return { kind, why: "unreachable", error };
        }
      }),
    );
  let last: { failure: ProbeFailure } | undefined;
  for (const about of tries) {
    let said = await round(about);
    let again: typeof said = [];
    let took = false;
    // An open list tells nothing of the key: one that only `x-api-key` takes is refused here first.
    if (key !== undefined && header === "bearer" && !said.some((s) => s.ok) && said.some((s) => s.why === "key")) {
      header = "x-api-key";
      again = await round(about);
      took = again.some((s, i) => s.ok || (said[i]!.why === "key" && gotPast(s)));
      if (took) said = said.map((s, i) => (s.why === "key" || again[i]!.ok ? again[i]! : s)).filter(gotPast);
      // Another path may take only the first header, so the next model starts with that again.
      if (!said.some((s) => s.ok)) header = "bearer";
    }
    const kinds = said.filter((s) => s.ok).map((s) => s.kind);
    if (kinds.length > 0) return { kinds, keyHeader: header, models, ...(standIn === undefined ? {} : { keyless: true }) };
    const cause = CAUSES.flatMap((why) => said.filter((s) => s.why === why).sort((a, b) => rank(a) - rank(b)))[0];
    // The first model's failure, but no refused key once a later model shows it was taken.
    const taken = took || (cause !== undefined && cause.why !== "key" && cause.why !== "answer");
    if (last === undefined || (last.failure.why === "key" && taken)) {
      if (cause === undefined) last = unreached(said[0]!.error);
      // Down on every path it has: most endpoints have one or two of the three.
      else if (cause.down !== undefined && said.every((s) => s.down !== undefined || s.tellsNothing === true)) last = outage(host, cause.down);
      else last = failure(cause.why as keyof typeof FAILED, about, cause.said);
    }
    // While some path neither took nor refused the key, the next model may tell.
    const refused = cause?.why === "key" && ![...said, ...again].some((s) => s.why === "answer");
    if (cause === undefined || refused || cause.why === "credit" || cause.why === "redirect") break;
  }
  return last!;
}

/** The listed models a test tries: the cheapest priced one that can run an agent, then the list's own order. */
export function candidates(models: readonly ListedModel[]): string[] {
  const fit = models.filter((m) => m.tools !== false && (m.context === undefined || m.context >= CONTEXT_MIN));
  const cost = (m: ListedModel) => (m.price && m.price.input + m.price.output > 0 ? m.price.input + m.price.output : Infinity);
  return [...fit].sort((a, b) => (cost(a) === cost(b) ? 0 : cost(a) - cost(b))).slice(0, TRIES).map((m) => m.id);
}

const LISTED_MAX = 5_000;
const LEVELS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** One line of at most `max` characters, without control characters. */
const clean = (text: string, max: number): string => {
  const one = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};
const tokens = (...found: unknown[]): number | undefined => found.find((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0);
const words = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined);

/** Dollars per million from a list's dollars per token; undefined when it names none, or no believable one. */
function perMillion(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : typeof value === "number" ? value : Number.NaN;
  return n >= 0 && n < 0.01 ? Number((n * 1e6).toPrecision(10)) : undefined;
}

function priceOf(value: unknown): Pick<ListedModel, "price" | "priceVaries"> {
  const p = record(value);
  if (p === undefined) return {};
  if (Number(p.prompt) < 0 || Number(p.completion) < 0) return { priceVaries: true };
  const [input, output, cacheRead, cacheWrite] = [p.prompt, p.completion, p.input_cache_read, p.input_cache_write].map(perMillion);
  if (input === undefined || output === undefined) return {};
  const price: AiConnectionPrice = { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) };
  return { price };
}

/** A model list as the endpoints of the OpenAI and Anthropic shapes send it (`{data: […]}`, or the array itself), with
 * whatever else each entry says. Entries without an ID fleetd can pass on, and ones that say they don't chat, are left
 * out. */
export function listedModels(body: unknown): ListedModel[] {
  const all = Array.isArray(body) ? body : record(body)?.data;
  if (!Array.isArray(all)) return [];
  const models = new Map<string, ListedModel>();
  for (const value of all) {
    if (models.size >= LISTED_MAX) break;
    const m = record(value);
    if (m === undefined || typeof m.id !== "string" || !validEndpointModelId(m.id) || models.has(m.id) || m.supports_chat === false) continue;
    const top = record(m.top_provider);
    const parts = m.id.split("/");
    const full = [m.display_name, m.name].find((n): n is string => typeof n === "string" && n.trim() !== "" && n !== m.id);
    // "Maker: Model", as a list of many makers names them.
    const split = full === undefined ? null : /^([^:]{1,40}): (.+)$/u.exec(full);
    const maker = split?.[1] ?? (parts.length === 2 ? parts[0]!.replace(/^~/u, "") : undefined);
    const params = words(m.supported_parameters);
    const said = words(record(m.reasoning)?.supported_efforts);
    const levels = said !== undefined ? LEVELS.filter((l) => said.includes(l)) : params !== undefined && !params.some((p) => p.startsWith("reasoning")) ? [] : undefined;
    const inputs = words(record(m.architecture)?.input_modalities) ?? words(m.input_modalities);
    const images = inputs !== undefined ? inputs.includes("image") : typeof m.supports_image_input === "boolean" ? m.supports_image_input : undefined;
    const tools = params !== undefined ? params.includes("tools") : typeof m.supports_tools === "boolean" ? m.supports_tools : undefined;
    const context = tokens(m.context_length, m.max_model_len, m.context_window, m.max_context_length, m.max_input_tokens, top?.context_length);
    const maxOutput = tokens(top?.max_completion_tokens, m.max_completion_tokens, m.max_output_tokens);
    models.set(m.id, {
      id: m.id,
      ...(full === undefined ? {} : { name: clean(split?.[2] ?? full, 100) }),
      ...(maker === undefined || maker === "" ? {} : { maker: clean(maker, 40) }),
      ...(context === undefined ? {} : { context }),
      ...(maxOutput === undefined ? {} : { maxOutput }),
      ...priceOf(m.pricing),
      ...(images === undefined ? {} : { images }),
      ...(tools === undefined ? {} : { tools }),
      ...(levels === undefined ? {} : { levels }),
    });
  }
  return [...models.values()];
}
