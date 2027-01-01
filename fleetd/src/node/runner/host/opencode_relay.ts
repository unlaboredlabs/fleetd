// The one way an OpenCode session reaches its endpoint (../opencode_spec.ts). OpenCode gets this local address and a
// throwaway token; the endpoint's key is read here at each call and goes nowhere else. Only the session's kind of call
// and its one model pass, to paths under the endpoint's address, and a redirect ends the turn (../../actions/connections.ts
// `connectionFetch`).
//
// It also knows what OpenCode doesn't pass on: the tokens of every call, the summaries of a shrinking conversation
// included, and why a call failed. OpenCode can retry a busy endpoint or wait out a short limit. For managed agents
// the service decides when to retry. When the relay ends a turn (`giveUp`), the driver reports the reason kept here
// (`failure`).
import { AddressRefused, callHeaders, refusal, silence } from "../../../shared/connection_probe.ts";
import { type ConnectionKey, keyGiven, keyProblem, KIND_PATH, KINDS, saysDollars } from "../../../shared/connections.ts";
import { LONG_COOLDOWN_MS, resetMs, some, textLimit } from "../../../shared/limit_text.ts";
import { MANAGED_STEP, type RunFailure, type RunUsage } from "../../../shared/sessions.ts";
import { connectionFetch } from "../../actions/connections.ts";
import type { Fetcher } from "../../sandbox/tailnet_fetch.ts";
import type { RequestMasker } from "../../mask_output.ts";
import { type OpencodeSpec, REFUSED } from "../opencode_spec.ts";
import { timestamp } from "./failure.ts";
import { withoutKey } from "./key_echo.ts";
import { ALIVE_MS } from "./mapper.ts";

/** The longest one call may take: a model may think for long before its first word. */
const CALL_MS = 35 * 60_000;
/** The longest wait an endpoint names that OpenCode waits out inside the turn. */
export const SHORT_WAIT_MS = 60_000;
/** How often in a row a turn's conversation may shrink with no more than one step of work between. */
const SHRINKS_MAX = 3;
/** What OpenCode is told of a call that ends its turn: words it takes for nothing worth another try. */
const GIVE_UP = "fleetd ended this turn.";
/** How OpenCode's ask for a summary begins, the conversation being too long; and its second one, when the model wrote the
 * first without the headings asked for (its session/compaction.ts). */
const SUMMARIZE = /^\s*(?:You MUST summarize the conversation above into a structured summary|Update the existing checkpoint in the conversation above)/u;
const SUMMARIZE_AGAIN = /^\s*The previous response did not fill in the required summary template/u;
/** One of the headings asked for: without any, OpenCode takes no summary, and the conversation could never go on. */
const HEADING = "## Work State\n\n";
/** Where an answer says it is whole, in each API's words: a stream that closes without it was cut off. With it the answer
 * is done, however its connection ends: OpenCode hangs up at the last event, while an endpoint may hold on for longer. */
const WHOLE = /^data:\s*\[DONE\]|"(?:finish|stop)_reason":\s*"|"response\.(?:completed|incomplete|failed)"/u;

export type OpencodeRelay = {
  managed?: true;
  url: string;
  token: string;
  /** Why the last call failed; undefined once one went through, or a new turn began (`turn`). */
  failure(): RunFailure | undefined;
  turn(): void;
  /** The tokens and cost since the last `take`, of the calls before number `until`. */
  take(until?: number): RunUsage | undefined;
  /** `text` was sent while a turn runs: `carried` says which call first carried it to the model. */
  expect(text: string): void;
  carried(): number | undefined;
  /** The tokens the conversation held at its last call. */
  context(): number | undefined;
  stop(): void;
};

/** `cost`: what the endpoint says it billed for the call, in its own unit. */
type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number };
type Json = Record<string, any>;

const count = (...values: unknown[]): number | undefined => values.find((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);

/** The tokens one line of an answer tells, over what the lines before it told. `input` is without the cached ones. */
function told(d: Json, was: Tokens | undefined): Tokens | undefined {
  // Anthropic Messages counts cached tokens apart; the start tells what went in, the end what came out.
  const messages = d.type === "message_start" ? d.message?.usage : d.type === "message_delta" ? d.usage : undefined;
  if (messages) {
    return {
      input: count(messages.input_tokens, was?.input) ?? 0,
      output: count(messages.output_tokens, was?.output) ?? 0,
      cacheRead: count(messages.cache_read_input_tokens, was?.cacheRead) ?? 0,
      cacheWrite: count(messages.cache_creation_input_tokens, was?.cacheWrite) ?? 0,
      cost: count(messages.cost, was?.cost),
    };
  }
  const u: Json | undefined = d.response?.usage ?? d.usage;
  if (!u || typeof u !== "object") return was;
  const details = u.prompt_tokens_details ?? u.input_tokens_details;
  const all = count(u.prompt_tokens, u.input_tokens) ?? 0;
  const cacheRead = Math.min(all, count(details?.cached_tokens) ?? 0);
  const cacheWrite = Math.min(all - cacheRead, count(details?.cache_write_tokens) ?? 0);
  return { input: all - cacheRead - cacheWrite, output: count(u.completion_tokens, u.output_tokens) ?? 0, cacheRead, cacheWrite, cost: count(u.cost, was?.cost) };
}

/** One call the endpoint took. `answered`: some of its answer came, or it ended well, so it has a cost, told or not; one
 * that failed before has none. `dollars`: the `cost` it tells is in US dollars. */
type Call = { n: number; dollars: boolean; answered?: true; tokens?: Tokens };

/** The last text a request has in the user's name, in each API's shape. */
function lastWords(request: Json): string {
  const all: unknown = request.messages ?? request.input;
  const content = Array.isArray(all) ? all.findLast((m) => m?.role === "user")?.content : undefined;
  return String((Array.isArray(content) ? content.findLast((p) => typeof p?.text === "string")?.text : content) ?? "");
}

/** Whether a line of an answer has some of what the model said: chat's first one may only name its role. */
function says(d: Json | undefined): boolean {
  const delta = d?.choices?.[0]?.delta ?? d?.delta;
  return typeof delta === "string" ? delta !== "" : Object.entries(delta ?? {}).some(([k, v]) => k !== "role" && v !== "" && v !== null);
}

/** A line of a summary's answer with `HEADING` before its text; undefined when it has none. */
function headed(line: string): string | undefined {
  const d = json(line.replace(/^data:/u, ""));
  const holder: Json | undefined = d?.type === "response.output_text.delta" ? d : (d?.choices?.[0]?.delta ?? (d?.delta?.type === "text_delta" ? d.delta : undefined));
  const at = holder === d ? "delta" : d?.choices ? "content" : "text";
  if (typeof holder?.[at] !== "string" || !holder[at].trim()) return undefined;
  holder[at] = HEADING + holder[at];
  return `data: ${JSON.stringify(d)}`;
}

/** The HTTP status an error inside an answer sent as 200 stands for: its own number, or what it calls itself. */
function statusOf(error: Json): number {
  const code = Number(error.code ?? error.status ?? Number.NaN);
  if (code >= 400 && code < 600) return code;
  const called = `${error.type ?? ""} ${error.code ?? ""}`;
  if (/rate_?limit/iu.test(called)) return 429;
  if (/authentication|permission|api_key/iu.test(called)) return 401;
  return /not_found/iu.test(called) ? 404 : /invalid_request|context_length/iu.test(called) ? 400 : 500;
}

/** Words of a request's own parts: an error with one is about that part, however it names the model. */
const PART = /\b(?:param(?:eter)?s?|options?|arguments?|fields?|settings?|values?|features?|tools?|images?|reasoning|thinking|temperature|(?!model_)[a-z]+(?:_[a-z]+)+)\b/iu;
const LINK = "(?:(?:is|was|has|been|be|does|can|could|currently|you|requested) )*";
const MISSING = new RegExp(
  [
    `\\bmodels?:? ${LINK}not ${LINK}(?:found|exist|available|supported|accessible|recogni[sz]ed|a valid)\\b(?! (?:with|for)\\b)`,
    `\\bmodels?:? ${LINK}(?:unavailable|deprecated|decommissioned|discontinued|retired|no longer (?:available|supported|offered|served|exists?))\\b`,
    `\\bmodels?:? ${LINK}(?:unknown|invalid)(?=\\W*$|[.,;])`,
    "\\b(?:unknown|no such|invalid|unsupported|unrecogni[sz]ed|not a valid|not find(?: the| a)?(?: requested)?) model\\b(?! (?:input|output|config\\w*)\\b)",
  ].join("|"),
  "iu",
);
/** Whether an endpoint says that it has no model `id`, not that the model takes no such parameter, tool or image. */
function modelMissing(status: number, words: string, code: unknown, id: string): boolean {
  if (/^(?:model_not_found|unknown_model|invalid_model)$/iu.test(String(code))) return true;
  const short = id.slice(id.lastIndexOf("/") + 1);
  const named = words.replaceAll(id, "model");
  const said = (short.length < 4 ? named : named.replaceAll(short, "model"))
    .replace(/["'`‘’“”](?=\s|\W|$)|(?<=^|\W)["'`‘’“”]/gu, "")
    .replace(/n['’]t\b|(?<=\bcan)not\b/giu, " not")
    .replace(/\bmodel(?:(?: id| name)?[\s:]+model)+\b/giu, "model");
  if (PART.test(said)) return false;
  // Not every endpoint calls it a model: "No endpoints found for acme/kimi".
  return MISSING.test(said) || (status === 404 && named !== words && !/\bsupports?\b/iu.test(said));
}

/** When the endpoint says to come back, in epoch ms. */
function comeBack(headers: Headers, text: string, now: number): number | undefined {
  const ms = Number(headers.get("retry-after-ms") ?? Number.NaN);
  const after = headers.get("retry-after");
  const seconds = Number(after ?? Number.NaN);
  const date = after === null ? Number.NaN : Date.parse(after);
  // Epoch seconds or milliseconds; some send how many seconds are left.
  const reset = Number(headers.get("x-ratelimit-reset") ?? Number.NaN);
  const at = ms > 0 ? now + ms : seconds > 0 ? now + seconds * 1000 : date > now ? date : reset > 1e11 ? reset : reset > 1e9 ? reset * 1000 : reset > 0 ? now + reset * 1000 : undefined;
  return resetMs(text, at, now);
}

/** Starts the session's relay. `key`: reads the connection's key on this machine; absent on a computer that is given
 * one with the launch (`spec.auth`). `writing`: told now and then (`ALIVE_MS`) while an answer comes in, with the tokens
 * of the turn so far: OpenCode says nothing of a long thought or of a tool's input until it is whole, and the hub's stall
 * watchdog would take a slow model at work for a stuck one. */
export function opencodeRelay(spec: Pick<OpencodeSpec, "connection" | "auth" | "hostedRelay"> & { managed?: true }, masker?: RequestMasker, key?: () => ConnectionKey | undefined, writing?: (soFar: RunUsage) => void): OpencodeRelay {
  const { connection } = spec;
  const { name, model } = connection;
  const kind = KINDS.find((k) => k === connection.kind);
  if (kind === undefined) throw new Error(`This version of fleetd can't run ${name}: it speaks "${connection.kind}"`);
  const token = crypto.randomUUID();
  let failure: RunFailure | undefined;
  /** An answer already on its way named a failure that ends the turn: a next call of the turn isn't made. */
  let over = false;
  let calls: Call[] = [];
  let made = 0;
  let shrinks = 0;
  let steps = 0;
  let context: number | undefined;
  let awaited: { text: string; at?: number } | undefined;
  let toldMs = Date.now();

  const usageOf = (done: Call[]): RunUsage => {
    const known = done.flatMap((c) => (c.tokens ? [c.tokens] : []));
    const sum = (of: Exclude<keyof Tokens, "cost">) => known.reduce((all, t) => all + t[of], 0);
    return { inputTokens: sum("input"), outputTokens: sum("output"), cacheReadInputTokens: sum("cacheRead"), cacheCreationInputTokens: sum("cacheWrite") };
  };

  const fail = (cls: RunFailure["class"], message: string, more: Partial<RunFailure> = {}): void => {
    failure = some<RunFailure>({ class: cls, message, retries: 0, ...more });
  };
  /** Ends OpenCode's turn: an answer it doesn't try again. */
  const giveUp = () => Response.json({ error: { message: GIVE_UP } }, { status: 400 });

  /** The key for one call and the address kept with it, read anew: a replaced key or address holds in a running session,
   * a removed key ends its turn, and none ever goes to another address than its own. */
  const keyNow = (): { key?: string; address: string } | undefined => {
    if (spec.auth) return { key: spec.auth.key, address: connection.address };
    if (!connection.hasKey) return { address: connection.address };
    const held = key?.();
    if (held === undefined) fail("auth", `This machine has no key for ${name}. Add it again in Settings › AI & models`);
    else {
      const short = keyProblem(held.value);
      if (short === undefined) return { key: keyGiven(held.value), address: held.endpoint };
      fail("auth", `${short}: type the one of ${name} again in Settings › AI & models`);
    }
    return undefined;
  };

  /** Notes why the endpoint refused a call. True: OpenCode may try again by itself. */
  const refused = (status: number, headers: Headers, text: string, now: number): boolean => {
    const { why: told, said } = refusal(status, text);
    // The bridge sends the marker in error.message, or as plain text on older drivers.
    if (spec.managed && status === 502 && (said === MANAGED_STEP || text === MANAGED_STEP)) {
      fail("overloaded", MANAGED_STEP, { apiStatus: status });
      return false;
    }
    const words = (said ?? "").replace(/\s+/gu, " ").trim().slice(0, 500);
    // Only words that say the model itself is missing mark it gone: a bad request may name it and be about something else.
    const why = told !== "model" && told !== "answer" ? told : status < 500 && modelMissing(status, words, errorIn(text)?.code, model.id) ? "model" : "answer";
    const because = words ? `: ${words}` : "";
    const apiStatus = status;
    // The service's own refusals on its computers are whole sentences, and end the turn (`REFUSED`).
    const own = spec.hostedRelay ? REFUSED.classes.find((c) => c === headers.get(REFUSED.header)) : undefined;
    if (own) {
      fail(own, words || `fleetd cloud refused the call to ${name}`, { apiStatus });
      return false;
    }
    switch (why) {
      case "redirect":
        fail("invalid_request", `${name} sends requests on to another address, which fleetd doesn't follow`, { apiStatus });
        return false;
      case "credit":
        fail("usage_limit", `${name} says its key has no credit left${because}`, { apiStatus, resetAt: at(comeBack(headers, text, now)) });
        return false;
      case "key":
        fail("auth", `${name} refused its key${because}`, { apiStatus });
        return false;
      case "limit": {
        const reset = comeBack(headers, text, now);
        const long = reset !== undefined && reset - now > SHORT_WAIT_MS;
        const usage = textLimit(text, now)?.class === "usage_limit" || (reset !== undefined && reset - now >= LONG_COOLDOWN_MS);
        fail(usage ? "usage_limit" : "rate_limit", `${name} is at its limit${because}`, { apiStatus, resetAt: at(reset) });
        return !long && !spec.managed;
      }
      case "model":
        fail("invalid_request", `${name} doesn't know the model ${model.id}${because}`, { apiStatus });
        return false;
    }
    if (status >= 500) fail("overloaded", `${name} answered with an error of its own (HTTP ${status})${because}`, { apiStatus });
    else fail("invalid_request", `${name} refused the request (HTTP ${status})${because}`, { apiStatus });
    // A conversation too long for the model is OpenCode's to shrink, from the endpoint's own words.
    return status < 500 || !spec.managed;
  };
  const at = (ms: number | undefined) => (ms === undefined ? undefined : timestamp(ms));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 512 * 1024 * 1024,
    async fetch(request) {
      const given = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? request.headers.get("x-api-key");
      if (given !== token) return new Response(null, { status: 401 });
      if (request.method !== "POST" || new URL(request.url).pathname !== KIND_PATH[kind]) return new Response(null, { status: 404 });
      const parsed = (await request.json().catch(() => undefined)) as Json | undefined;
      if (!parsed || parsed.model !== model.id) return Response.json({ error: { message: "That isn't this session's model." } }, { status: 400 });
      if (over) return giveUp();
      const n = ++made;
      const asked = lastWords(parsed);
      const again = SUMMARIZE_AGAIN.test(asked);
      const shrinking = again || SUMMARIZE.test(asked);
      if (!shrinking && ++steps > 1) shrinks = 0;
      if (shrinking) {
        steps = 0;
        if (shrinks >= SHRINKS_MAX && !again) {
          fail("invalid_request", `This work no longer fits the model's context window of ${model.context.toLocaleString("en-US")} tokens: shrinking the conversation ${SHRINKS_MAX} times in a row didn't help. A model with a larger context is needed`);
          return giveUp();
        }
      }
      if (!shrinking && awaited && awaited.at === undefined && JSON.stringify(parsed).includes(awaited.text)) awaited.at = n;

      const held = keyNow();
      if (!held) return giveUp();
      const { key: secret, address } = held;
      let answer: Response;
      try {
        const headers = callHeaders(kind, secret, spec.auth ? "bearer" : connection.keyHeader);
        for (const h of ["accept", "user-agent", "x-session-affinity"]) {
          const value = request.headers.get(h);
          if (value) headers[h] = value;
        }
        if (spec.hostedRelay) headers["x-fleetd-relay-id"] = crypto.randomUUID();
        const mask = typeof masker === "function" ? masker() : masker;
        const body = JSON.stringify(mask && !mask.empty ? mask.jsonValue(parsed) : parsed);
        // `timeout`: Bun's own for a silent connection, five minutes unless said.
        const post = () => connectionFetch(address, connection.reach)(address + KIND_PATH[kind], { method: "POST", headers, body, signal: request.signal, timeout: CALL_MS } as Parameters<Fetcher>[1]);
        // The service runs a request with the same id once, so one lost on the way there is sent again.
        answer = await post().catch((error: NodeJS.ErrnoException) => {
          if (!spec.hostedRelay || spec.managed || request.signal.aborted || (error.code !== "ECONNRESET" && error.code !== "EPIPE")) throw error;
          return post();
        });
      } catch (error) {
        if (request.signal.aborted) return new Response(null, { status: 499 });
        // One that `reach` refuses is out of reach like a dead address: it pauses the endpoint's work alone.
        if (error instanceof AddressRefused) fail(connection.reach ? "network" : "invalid_request", error.message);
        else fail("network", silence(address, error));
        return giveUp();
      }

      const clean = withoutKey(secret);
      // Only what these can say goes on, so none carries the key.
      const type = answer.headers.get("content-type") ?? "";
      const back = new Headers({ "content-type": /event-stream/iu.test(type) ? "text/event-stream" : /json/iu.test(type) ? "application/json" : "text/plain" });
      for (const h of ["retry-after", "retry-after-ms"]) {
        const value = answer.headers.get(h) ?? "";
        if (/^[\d.]+$/u.test(value)) back.set(h, value);
        else if (Date.parse(value)) back.set(h, new Date(value).toUTCString());
      }
      if (!answer.ok) {
        const text = clean.whole(await answer.text().catch(() => ""));
        return refused(answer.status, answer.headers, text, Date.now()) ? new Response(text, { status: answer.status, headers: back }) : giveUp();
      }

      let body = answer.body;
      // An error may come as a 200 that isn't a stream: OpenCode gets it with the status it stands for.
      if (/json/iu.test(answer.headers.get("content-type") ?? "")) {
        const text = clean.whole(await answer.text().catch(() => ""));
        const error = errorIn(text);
        if (error) {
          const status = statusOf(error);
          return refused(status, answer.headers, JSON.stringify({ error }), Date.now()) ? new Response(text, { status, headers: back }) : giveUp();
        }
        body = new Response(text).body;
      }

      const call: Call = { n, dollars: connection.dollars ?? saysDollars(address) };
      calls.push(call);
      if (shrinking && !again) shrinks++;
      let broke = false;
      let whole = false;
      const came = (): void => {
        whole = true;
        if (broke) return;
        failure = undefined;
        call.answered = true;
      };
      const read = (line: string): void => {
        if (line.startsWith("data:") && Date.now() - toldMs >= ALIVE_MS) {
          toldMs = Date.now();
          writing?.(usageOf(calls));
        }
        if (!call.answered && /"delta"/u.test(line) && says(json(line.replace(/^data:/u, "")))) call.answered = true;
        if (!/^(?:data:|\{)/u.test(line) || !/"(?:usage|error)"/u.test(line)) return;
        const d = json(line.replace(/^data:/u, ""));
        if (!d) return;
        const t = (call.tokens = told(d, call.tokens));
        if (t && !shrinking) context = t.input + t.cacheRead + t.cacheWrite + t.output;
        // An endpoint may fail in the middle of an answer it began well.
        const error = errorOf(d);
        if (error) {
          broke = true;
          over = !refused(statusOf(error), new Headers(), clean.whole(JSON.stringify({ error })), Date.now());
        }
      };
      // Asked for the headings a second time, a model that still writes none has its summary taken as it is.
      let bare = again;
      const heading = (line: string): string => {
        const titled = bare && line.startsWith("data:") ? headed(line) : undefined;
        if (titled !== undefined) bare = false;
        return titled ?? line;
      };
      const each = (line: string): string[] => {
        read(line);
        if (!whole && WHOLE.test(line)) came();
        return clean.line(heading(line));
      };
      return new Response(lines(body, each, (error) => {
        // One that isn't called a stream needn't say that it is whole.
        if (!whole && !error && !/event-stream/iu.test(type)) came();
        if (whole || (broke && !error)) return clean.end();
        // OpenCode retries a broken stream as a new call. Keep that retry local until the next turn.
        if (spec.managed) over = true;
        // OpenCode takes a half answer for a step done and asks again at once, for ever: it hears of a drop instead.
        if (!broke) fail("network", `${name} dropped its answer halfway`);
        return undefined;
      }), { status: answer.status, headers: back });
    },
  });

  return {
    ...(spec.managed ? { managed: true as const } : {}),
    url: `http://127.0.0.1:${server.port}`,
    token,
    failure: () => failure,
    turn() {
      shrinks = 0;
      failure = undefined;
      over = false;
    },
    take(until = Number.POSITIVE_INFINITY) {
      // A call that failed before any answer isn't counted, also when it told its prompt's tokens first.
      const done = calls.filter((c) => c.n < until && c.answered);
      calls = calls.filter((c) => c.n >= until);
      if (done.length === 0) return undefined;
      const usage = usageOf(done);
      // An answer's own cost first, where it is in dollars: an endpoint that routes to several hosts, or asks more for a
      // long prompt, bills another price than its list's. A call with neither, or one that told no tokens, leaves the turn
      // without a cost, not with a part of it.
      const { price } = model;
      const costs = done.map(({ tokens: t, dollars }) => {
        if (t && dollars && t.cost !== undefined) return t.cost;
        return t && price && (t.input * price.input + t.output * price.output + t.cacheRead * (price.cacheRead ?? price.input) + t.cacheWrite * (price.cacheWrite ?? price.input)) / 1_000_000;
      });
      return costs.every((c) => c !== undefined) ? { ...usage, costUsd: costs.reduce((all, c) => all + c, 0) } : usage;
    },
    expect(text) {
      awaited = { text: JSON.stringify(text.trim().slice(0, 300)).slice(1, -1) };
    },
    carried: () => awaited?.at,
    context: () => context,
    stop: () => void server.stop(true),
  };
}

function json(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}
/** The error an answer's line or body names, as an object. */
function errorOf(d: Json): Json | undefined {
  const error = d.error ?? d.response?.error;
  return typeof error === "string" && error ? { message: error } : error && typeof error === "object" ? error : undefined;
}
const errorIn = (text: string) => errorOf(json(text) ?? {});

/** `body` line by line through `each`; `done` once it ended, with the error it broke off with. Both say what goes on;
 * nothing from `done`: the answer was cut off, and its reader hears so. */
function lines(body: ReadableStream<Uint8Array> | null, each: (line: string) => string[], done: (error?: unknown) => string[] | undefined): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const reader = body?.getReader();
  let rest = "";
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const part = await reader?.read();
          if (!part || part.done) {
            const last = rest + decoder.decode();
            const out = last ? each(last) : [];
            const end = done();
            if (!end) return controller.error(new Error("cut off"));
            out.push(...end);
            if (out.length > 0) controller.enqueue(encoder.encode(`${out.join("\n")}\n`));
            return controller.close();
          }
          rest += decoder.decode(part.value, { stream: true });
          const end = rest.lastIndexOf("\n") + 1;
          if (!end) continue;
          const whole = rest.slice(0, end - 1).split("\n").flatMap(each);
          rest = rest.slice(end);
          if (whole.length === 0) continue;
          return controller.enqueue(encoder.encode(`${whole.join("\n")}\n`));
        }
      } catch (error) {
        const end = done(error);
        if (!end) return controller.error(error);
        try {
          if (end.length > 0) controller.enqueue(encoder.encode(`${end.join("\n")}\n`));
          controller.close();
        } catch {} // its reader hung up
      }
    },
    cancel: (why) => void reader?.cancel(why).catch(() => {}),
  });
}
