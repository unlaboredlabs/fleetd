import { afterEach, expect, test } from "bun:test";
import { modelGone } from "../../src/hub/connections/rules.ts";
import { Masker } from "../../src/node/mask.ts";
import { opencodeRelay, SHORT_WAIT_MS } from "../../src/node/runner/host/opencode_relay.ts";
import { REFUSED } from "../../src/node/runner/opencode_spec.ts";
import { KIND_PATH, KINDS, type SessionConnection } from "../../src/shared/connections.ts";
import { type EndpointKind, fakeEndpoint, type Reply } from "./fake-endpoint.ts";

const KEY = "sk-marked-key-0123456789";
const done: (() => void)[] = [];
afterEach(() => {
  for (const f of done.splice(0)) f();
});

const at = (address: string, kind: EndpointKind, over: Partial<SessionConnection> = {}): SessionConnection => ({
  id: "abcdefgh", name: "Stand-in", address, kind, keyHeader: "bearer", hasKey: true,
  model: { id: "maker/model:free", name: "Model", context: 64_000, images: false, levels: [], price: { input: 1, output: 10, cacheRead: 0.1 } },
  ...over,
});

function setup(kind: EndpointKind, reply: (n: number) => Reply, o: { connection?: Partial<SessionConnection>; key?: () => { value: string; endpoint: string } | undefined; spec?: object; masker?: Masker } = {}) {
  const ep = fakeEndpoint(kind, (_, n) => reply(n));
  const connection = at(ep.url, kind, o.connection);
  const relay = opencodeRelay({ connection, ...o.spec }, o.masker, o.key ?? (() => ({ value: KEY, endpoint: ep.url })));
  done.push(ep.stop, relay.stop);
  const body = (tools = true, text = "hello") => ({ model: "maker/model:free", stream: true, ...(tools ? { tools: [{ type: "function" }] } : {}), messages: [{ role: "user", content: text }] });
  const post = async (path: string = KIND_PATH[kind], b: unknown = body(), headers: Record<string, string> = { authorization: `Bearer ${relay.token}` }) => {
    const r = await fetch(relay.url + path, { method: "POST", headers, body: JSON.stringify(b) });
    return { status: r.status, text: await r.text().catch(() => "broken"), headers: r.headers };
  };
  return { ep, relay, post, body };
}

for (const kind of KINDS) {
  test(`${kind}: one path and one model pass, with the key in the endpoint's header and tokens at its price`, async () => {
    const { ep, relay, post, body } = setup(kind, () => ({ text: `hi ${KEY}`, usage: { input: 1_000_000, output: 100_000, cached: 200_000 } }), { connection: { keyHeader: kind === "messages" ? "x-api-key" : "bearer" } });
    expect((await post(undefined, undefined, {})).status).toBe(401);
    expect((await post("/models")).status).toBe(404);
    expect((await post(undefined, { ...body(), model: "other" })).status).toBe(400);
    expect(ep.asked).toHaveLength(0);
    const ok = await post();
    expect(ok.status).toBe(200);
    expect(ok.text).not.toContain(KEY);
    const [asked] = ep.asked;
    expect(asked!.headers[kind === "messages" ? "x-api-key" : "authorization"]).toBe(kind === "messages" ? KEY : `Bearer ${KEY}`);
    expect(asked!.headers["anthropic-version"]).toBe(kind === "messages" ? "2023-06-01" : (undefined as never));
    expect(JSON.stringify(asked!.headers)).not.toContain(relay.token);
    expect(relay.take()).toEqual({ inputTokens: 800_000, outputTokens: 100_000, cacheReadInputTokens: 200_000, cacheCreationInputTokens: 0, costUsd: 0.8 + 1 + 0.02 });
    expect(relay.take()).toBeUndefined();
    expect(relay.failure()).toBeUndefined();
  });
}

test("an endpoint without a price gets tokens and no cost", async () => {
  const { relay, post } = setup("chat", () => ({ text: "hi" }), { connection: { model: { id: "maker/model:free", name: "M", context: 64_000, images: false, levels: [] } } });
  await post();
  expect(relay.take()).toEqual({ inputTokens: 800, outputTokens: 20, cacheReadInputTokens: 200, cacheCreationInputTokens: 0 });
});

test("the key and its address are read at each call: replaced ones hold, and a removed key never goes out", async () => {
  let held: { value: string; endpoint: string } | undefined;
  const { ep, relay, post } = setup("chat", () => ({ text: "hi" }), { key: () => held });
  held = { value: "first-key", endpoint: ep.url };
  await post();
  held = { value: "second-key", endpoint: ep.url };
  await post();
  expect(ep.asked.map((a) => a.headers.authorization)).toEqual(["Bearer first-key", "Bearer second-key"]);
  const moved = fakeEndpoint("chat", () => ({ text: "hi" }));
  held = { value: "third-key", endpoint: moved.url };
  expect((await post()).status).toBe(200);
  expect(moved.asked.map((a) => a.headers.authorization)).toEqual(["Bearer third-key"]);
  moved.stop();
  held = undefined;
  expect((await post()).status).toBe(400);
  expect(relay.failure()).toMatchObject({ class: "auth", message: expect.stringContaining("no key for Stand-in") });
  expect(ep.asked).toHaveLength(2);
});

const refusals: [string, Extract<Reply, { status: number }>, number, object][] = [
  ["a wrong key", { status: 401, body: { error: { message: `Incorrect key ${KEY}` } } }, 400, { class: "auth", apiStatus: 401, message: "Stand-in refused its key: Incorrect key …" }],
  ["no credit", { status: 402, body: { error: { message: "Insufficient credits" } } }, 400, { class: "usage_limit", apiStatus: 402, message: "Stand-in says its key has no credit left: Insufficient credits" }],
  ["a model that's gone", { status: 404, body: { error: { message: "No endpoints found for maker/model:free." } } }, 400, { class: "invalid_request", apiStatus: 404 }],
  ["a long limit", { status: 429, body: { error: { message: "Slow down" } }, headers: { "retry-after": "7200" } }, 400, { class: "usage_limit", apiStatus: 429, resetAt: expect.any(String) }],
  ["a limit of some minutes", { status: 429, body: { error: { message: "Slow down" } }, headers: { "retry-after": String(SHORT_WAIT_MS / 1000 + 60) } }, 400, { class: "rate_limit", resetAt: expect.any(String) }],
  ["a short limit, which OpenCode waits out", { status: 429, body: { error: { message: "Slow down" } }, headers: { "retry-after": "2" } }, 429, { class: "rate_limit", apiStatus: 429 }],
  ["a busy endpoint, which OpenCode tries again", { status: 503, body: { error: { message: "Try later" } } }, 503, { class: "overloaded", apiStatus: 503 }],
  ["a conversation too long, which OpenCode shrinks", { status: 400, body: { error: { message: "This model's maximum context length is 64000 tokens" } } }, 400, { class: "invalid_request", apiStatus: 400, message: expect.stringContaining("maximum context length") }],
  ["a redirect", { status: 307, body: {}, headers: { location: "https://elsewhere.example/v1" } }, 400, { class: "invalid_request", message: "Stand-in sends requests on to another address, which fleetd doesn't follow" }],
];
for (const [what, reply, status, failure] of refusals) {
  test(`${what} is told as it is, and never with the key`, async () => {
    const { ep, relay, post } = setup("chat", (n) => (n === 1 ? reply : { text: "hi" }));
    const answer = await post();
    expect(answer.status).toBe(status);
    expect(answer.text).not.toContain(KEY);
    expect(relay.failure()).toMatchObject(failure);
    expect(JSON.stringify(relay.failure())).not.toContain(KEY);
    expect(ep.asked).toHaveLength(1);
    await post();
    expect(relay.failure()).toBeUndefined();
  });
}

/** An endpoint that answers `body` as it is, with 200. */
function raw(body: string, o: { kind?: EndpointKind; key?: string; type?: string } = {}) {
  let asked = 0;
  const ep = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (asked++, new Response(body, { headers: { "content-type": o.type ?? "text/event-stream" } })) });
  const address = `http://127.0.0.1:${ep.port}/v1`;
  const kind = o.kind ?? "chat";
  const relay = opencodeRelay({ connection: at(address, kind) }, undefined, () => ({ value: o.key ?? KEY, endpoint: address }));
  done.push(relay.stop, () => void ep.stop(true));
  const post = async () => {
    const r = await fetch(relay.url + KIND_PATH[kind], { method: "POST", headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify({ model: "maker/model:free", tools: [{}] }) });
    return { status: r.status, text: await r.text() };
  };
  return { relay, post, asked: () => asked };
}
const events = (...all: object[]) => `${all.map((d) => `data: ${JSON.stringify(d)}\n\n`).join("")}data: [DONE]\n\n`;

const LIMITED = { error: { code: 429, message: "Too many requests, reset after 2h" } };
for (const [how, body, type] of [["as a 200's JSON", JSON.stringify(LIMITED), "application/json"], ["inside a stream", events(LIMITED), "text/event-stream"], ["as JSON called a stream", JSON.stringify(LIMITED), "text/event-stream"]] as const) {
  test(`a long limit sent ${how} ends the turn, and its endpoint isn't called again until the next`, async () => {
    const { relay, post, asked } = raw(body, { type });
    await post();
    expect(relay.failure()).toMatchObject({ class: "usage_limit", apiStatus: 429, resetAt: expect.any(String) });
    if (type === "text/event-stream") expect((await post()).status).toBe(400);
    expect(asked()).toBe(1);
    expect(relay.failure()).toMatchObject({ class: "usage_limit" });
    relay.turn();
    await post();
    expect(asked()).toBe(2);
  });
}

test("an error sent as a 200 reaches OpenCode with its own status when it may try again", async () => {
  const { relay, post } = raw(JSON.stringify({ error: { type: "rate_limit_error", message: "Slow down" } }), { type: "application/json" });
  expect((await post()).status).toBe(429);
  expect(relay.failure()).toMatchObject({ class: "rate_limit", apiStatus: 429 });
});

test("a key named in an error inside a stream is in neither the failure nor the answer", async () => {
  const { relay, post } = raw(events({ error: { code: 401, message: `Invalid key ${KEY}` } }));
  expect((await post()).text).not.toContain(KEY);
  expect(relay.failure()).toMatchObject({ class: "auth", message: "Stand-in refused its key: Invalid key …" });
});

/** The answer's text as OpenCode puts it together. */
const joined = (text: string) => text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6))).map((d) => d.choices?.[0].delta.content ?? d.choices?.[0].delta.tool_calls?.[0].function.arguments ?? d.delta?.text ?? d.delta?.partial_json ?? (typeof d.delta === "string" ? d.delta : "")).join("");
const PIECE: Record<string, [EndpointKind, (text: string) => object]> = {
  "chat text": ["chat", (content) => ({ choices: [{ index: 0, delta: { content } }] })],
  "a chat tool's input": ["chat", (args) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] })],
  "responses text": ["responses", (delta) => ({ type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta })],
  "messages text": ["messages", (text) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })],
  "a messages tool's input": ["messages", (partial_json) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })],
};
for (const [what, [kind, piece]] of Object.entries(PIECE)) {
  test(`a key repeated in ${what} never reaches OpenCode, short or cut anywhere`, async () => {
    for (const key of ["test-key", KEY]) {
      for (let cut = 0; cut <= key.length; cut++) {
        const { post } = raw(events(piece("It is "), piece(`t s ${key.slice(0, cut)}`), piece(`${key.slice(cut)}, and ${key[0]}`), piece("he end")), { kind, key });
        expect(joined((await post()).text)).toBe(`It is t s …, and ${key[0]}he end`);
      }
      const { post } = raw(events(...[...`a ${key} b`].map(piece)), { kind, key });
      expect(joined((await post()).text)).toBe("a … b");
    }
  });
}

test("a placeholder for a key stays an ordinary word, and an answer without the key passes as it came", async () => {
  const body = events({ choices: [{ index: 0, delta: { content: "ollama runs none" } }] }, { choices: [{ index: 0, delta: { content: " locally s" } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  for (const key of ["ollama", "none", KEY]) expect((await raw(body, { key }).post()).text).toBe(body);
});

test("a model the endpoint no longer has is told so its row can say it's gone, whatever its ID", async () => {
  for (const id of ["maker/model:free", "acme/kimi-k3"]) {
    const { relay, post, body } = setup("chat", () => ({ status: 404, body: { error: { message: `No endpoints found for ${id}.` } } }), { connection: { model: { id, name: "M", context: 64_000, images: false, levels: [] } } });
    await post(undefined, { ...body(), model: id });
    expect(relay.failure()!.message).toContain(`doesn't know the model ${id}`);
    expect(modelGone(relay.failure()!)).toBe(true);
  }
});

test("a dead address and an answer dropped halfway end the turn in plain words", async () => {
  const gone = setup("chat", () => ({ text: "hi" }));
  gone.ep.stop();
  expect(await gone.post()).toMatchObject({ status: 400, text: expect.not.stringContaining("connect") });
  expect(gone.relay.failure()).toEqual({ class: "network", retries: 0, message: `Can't reach ${new URL(gone.ep.url).host}: nothing answers at this address` });

  const half = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode("data: {}\n\n")); setTimeout(() => half.stop(true), 20); } })) });
  const relay = opencodeRelay({ connection: at(`http://127.0.0.1:${half.port}/v1`, "chat") }, undefined, () => ({ value: KEY, endpoint: `http://127.0.0.1:${half.port}/v1` }));
  done.push(relay.stop);
  await fetch(relay.url + KIND_PATH.chat, { method: "POST", headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify({ model: "maker/model:free", tools: [{}] }) }).then((r) => r.text()).catch(() => {});
  expect(relay.failure()).toMatchObject({ class: "network", message: "Stand-in dropped its answer halfway" });
});

test("a public address over plain http is refused at the call", async () => {
  const address = "http://93.184.216.34/v1";
  const relay = opencodeRelay({ connection: at(address, "chat") }, undefined, () => ({ value: KEY, endpoint: address }));
  done.push(relay.stop);
  const r = await fetch(relay.url + KIND_PATH.chat, { method: "POST", headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify({ model: "maker/model:free", tools: [{}] }) });
  expect(r.status).toBe(400);
  expect(relay.failure()).toMatchObject({ class: "invalid_request", message: expect.stringContaining("https://") });
});

test("a conversation that shrinks over and over without getting anywhere ends the turn; one that works in between doesn't", async () => {
  const { ep, relay, post, body } = setup("chat", () => ({ text: "hi" }));
  for (let i = 0; i < 6; i++) {
    expect((await post(undefined, body(false))).status).toBe(200);
    await post();
    await post();
  }
  expect(relay.failure()).toBeUndefined();
  const before = ep.asked.length;
  let status = 200;
  for (let i = 0; i < 10 && status === 200; i++) {
    status = (await post(undefined, body(false))).status;
    if (status === 200) await post();
  }
  expect(status).toBe(400);
  expect(ep.asked.length - before).toBe(6);
  expect(relay.failure()).toMatchObject({ class: "invalid_request", message: expect.stringMatching(/context window of 64,000 tokens/) });
});

test("a steer is seen with the call that carries it, and the tokens before it stay the turn's before", async () => {
  const { relay, post, body } = setup("chat", () => ({ text: "hi" }));
  await post();
  relay.expect('do "this"\ninstead');
  await post();
  expect(relay.carried()).toBeUndefined();
  await post(undefined, body(true, 'the user says: do "this"\ninstead'));
  expect(relay.carried()).toBe(3);
  expect(relay.take(3)?.outputTokens).toBe(40);
  expect(relay.take()?.outputTokens).toBe(20);
});

test("on fleetd's computers: the token as a bearer for every kind, one id a request, and the service's own refusal", async () => {
  const own = (status: number, cls: string, message: string) => ({ status, headers: { [REFUSED.header]: cls }, body: { error: { message } } });
  const answers: Reply[] = [{ text: "hi" }, own(401, "auth", "This endpoint was removed from the workspace"), own(502, "network", "Can't reach this endpoint's address"), { status: 401, body: { error: { message: "bad key" } } }];
  const { ep, relay, post } = setup("messages", (n) => answers[n - 1]!, {
    connection: { keyHeader: "x-api-key" }, spec: { hostedRelay: true, auth: { kind: "key", key: "session-token" } }, key: () => undefined,
  });
  await post();
  await post();
  expect(ep.asked.map((a) => a.headers.authorization)).toEqual(["Bearer session-token", "Bearer session-token"]);
  const ids = ep.asked.map((a) => a.headers["x-fleetd-relay-id"]);
  expect(new Set(ids).size).toBe(2);
  expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(relay.failure()).toMatchObject({ class: "auth", message: "This endpoint was removed from the workspace" });
  // Not one to try again: OpenCode would, on a 502.
  expect((await post()).status).toBe(400);
  expect(relay.failure()).toMatchObject({ class: "network", message: "Can't reach this endpoint's address" });
  await post();
  expect(relay.failure()).toMatchObject({ class: "auth", message: expect.stringContaining("refused its key: bad key") });
});

test("a bot's secret in the conversation never leaves for the endpoint", async () => {
  const { ep, post, body } = setup("chat", () => ({ text: "hi" }), { masker: new Masker([["BOT", "bot-secret-value"]]) });
  await post(undefined, body(true, "it is bot-secret-value"));
  expect(ep.asked[0]!.text).not.toContain("bot-secret-value");
});
