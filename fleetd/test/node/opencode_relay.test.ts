import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import { modelGone } from "../../src/hub/connections/rules.ts";
import { failureClass } from "../../src/hub/executor/shell_mapper.ts";
import { modelDoor } from "../../src/managed/driver/model.ts";
import { Masker } from "../../src/node/mask.ts";
import { opencodeRelay, SHORT_WAIT_MS } from "../../src/node/runner/host/opencode_relay.ts";
import { REFUSED } from "../../src/node/runner/opencode_spec.ts";
import { KIND_PATH, KINDS, saysDollars, type SessionConnection } from "../../src/shared/connections.ts";
import { MANAGED_STEP, type RunUsage } from "../../src/shared/sessions.ts";
import { type EndpointKind, fakeEndpoint, type Reply } from "./fake-endpoint.ts";

const KEY = "sk-marked-key-0123456789";
const done: (() => void)[] = [];
afterEach(() => {
  for (const f of done.splice(0)) f();
  setSystemTime();
});

const at = (address: string, kind: EndpointKind, over: Partial<SessionConnection> = {}): SessionConnection => ({
  id: "abcdefgh", name: "Stand-in", address, kind, keyHeader: "bearer", hasKey: true,
  model: { id: "maker/model:free", name: "Model", context: 64_000, images: false, levels: [], price: { input: 1, output: 10, cacheRead: 0.1 } },
  ...over,
});

function setup(kind: EndpointKind, reply: (n: number) => Reply, o: { connection?: Partial<SessionConnection>; key?: () => { value: string; endpoint: string } | undefined; spec?: object; masker?: Masker; writing?: (soFar: RunUsage) => void } = {}) {
  const ep = fakeEndpoint(kind, (_, n) => reply(n));
  const connection = at(ep.url, kind, o.connection);
  const relay = opencodeRelay({ connection, ...o.spec }, o.masker, o.key ?? (() => ({ value: KEY, endpoint: ep.url })), o.writing);
  done.push(ep.stop, relay.stop);
  const body = (text = "hello") => ({ model: "maker/model:free", stream: true, tools: [{ type: "function" }], messages: [{ role: "user", content: text }] });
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
  const { relay, post } = setup("chat", () => ({ text: "hi" }), { connection: { model: UNPRICED } });
  await post();
  expect(relay.take()).toEqual({ inputTokens: 800, outputTokens: 20, cacheReadInputTokens: 200, cacheCreationInputTokens: 0 });
});

/** Each frame comes `ms` after the one before, by the clock. */
function slowly(ms: number): () => Promise<void> {
  let at = Date.now();
  return async () => {
    setSystemTime((at += ms));
    await Bun.sleep(10);
  };
}

for (const kind of KINDS) test(`${kind}: a model that writes slowly says it is at work, once a minute at most, with the tokens so far`, async () => {
  const told: RunUsage[] = [];
  const pieces = ["a", "b", "c", "d", "e", "f"];
  const { relay, post } = setup(kind, (n) => ({ text: "abcdef", pieces, thought: "Hm", each: slowly(n === 1 ? 1_000 : 40_000) }), { writing: (u) => told.push(u) });
  await post();
  expect(told).toEqual([]);
  await post();
  // Some eight frames, 40 s apart: every other one is a minute after the last told.
  expect(told.length).toBeGreaterThanOrEqual(3);
  expect(told.length).toBeLessThanOrEqual(6);
  // The first call's, still to be counted at the turn's end.
  expect(told[0]!.outputTokens).toBeGreaterThanOrEqual(20);
  expect(relay.take()!.outputTokens).toBe(40);
});

const UNPRICED = { id: "maker/model:free", name: "M", context: 64_000, images: false, levels: [] };

const realFetch = globalThis.fetch;

/** A relay whose endpoint is known by OpenRouter's address, and answered by the stand-in. */
function router(kind: EndpointKind, reply: (n: number) => Reply, connection: Partial<SessionConnection> = {}) {
  const address = "https://openrouter.ai/api/v1";
  const s = setup(kind, reply, { connection, key: () => ({ value: KEY, endpoint: address }) });
  const spy = spyOn(globalThis, "fetch").mockImplementation(((url: string, init?: RequestInit) => realFetch(url.startsWith(address) ? s.ep.url + url.slice(address.length) : url, init)) as typeof fetch);
  done.push(() => spy.mockRestore());
  return s;
}

test("a cost the answers state in dollars is the turn's, before the list's price", async () => {
  const usage = { input: 1_000_000, output: 100_000, cached: 200_000 };
  for (const kind of KINDS) {
    const { relay, post } = router(kind, (n) => ({ text: "hi", usage: { ...usage, ...(n === 1 ? { cost: 4.5 } : n === 2 ? { cost: 0 } : {}) } }));
    await post();
    expect(relay.take()?.costUsd).toBe(4.5);
    // Nothing billed is a cost too; the third call states none, so it is counted at the list's price.
    await post();
    await post();
    expect(relay.take()?.costUsd).toBeCloseTo(1.82, 10);
  }
});

test("a cost stated by a host that isn't known to bill in dollars is left out: the list's price, or none", async () => {
  const reply = (): Reply => ({ text: "hi", usage: { input: 1_000_000, output: 100_000, cached: 200_000, cost: 4.5 } });
  for (const kind of KINDS) {
    const priced = setup(kind, reply);
    await priced.post();
    expect(priced.relay.take()?.costUsd).toBeCloseTo(1.82, 10);
    const { relay, post } = setup(kind, reply, { connection: { model: UNPRICED } });
    await post();
    expect(relay.take()).toEqual({ inputTokens: 800_000, outputTokens: 100_000, cacheReadInputTokens: 200_000, cacheCreationInputTokens: 0 });
  }
  expect(["https://openrouter.ai/api/v1", "https://eu.openrouter.ai/api/v1", "https://openrouter.ai.example.com/v1", "https://polza.ai/api/v1"].map(saysDollars)).toEqual([true, true, false, false]);
});

test("behind the service's relay, whose address tells nothing, the launch says whether a stated cost is in dollars", async () => {
  for (const kind of KINDS) {
    for (const [dollars, cost] of [[true, 4.5], [false, 1.82], [undefined, 1.82]] as const) {
      const { relay, post } = setup(kind, () => ({ text: "hi", usage: { input: 1_000_000, output: 100_000, cached: 200_000, cost: 4.5 } }), { connection: { dollars }, spec: { hostedRelay: true, auth: { kind: "key", key: KEY } } });
      await post();
      expect(relay.take()?.costUsd).toBeCloseTo(cost, 10);
    }
  }
});

test("a turn with an answered call of unknown cost has its tokens and no cost; a call that failed before any answer takes none away", async () => {
  const told = { text: "hi", usage: { input: 1_000, output: 20, cost: 0.5 } };
  const tokens = { inputTokens: 1_000, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  const silent: Record<string, unknown> = { choices: [{ message: { role: "assistant", content: "hi" } }] };
  const chat = (...lines: unknown[]): Reply => ({ lines: lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))) });
  const delta = (d: object) => ({ choices: [{ index: 0, delta: d }] });
  const busy = { error: { code: 429, message: "Try again soon" } };
  for (const [first, cost] of [
    [chat(delta({ role: "assistant", content: "hi" }), "[DONE]"), undefined],
    [{ status: 200, body: silent }, undefined],
    // It said something before it broke off: what that cost isn't known.
    [chat(delta({ role: "assistant", content: "hi" }), busy), undefined],
    [chat(delta({ role: "assistant", content: "" }), busy), 0.5],
    [{ status: 429, body: busy }, 0.5],
  ] as [Reply, number | undefined][]) {
    // A price in the list doesn't make up for tokens nobody told.
    for (const connection of [{}, { model: UNPRICED }]) {
      const { relay, post } = router("chat", (n) => (n === 1 ? first : told), connection);
      await post();
      await post();
      expect(relay.take()).toEqual({ ...tokens, ...(cost === undefined ? {} : { costUsd: cost }) });
      // Alone, one of unknown cost is still told apart from a turn that got no answer.
      const one = router("chat", () => first, connection);
      await one.post();
      expect(one.relay.take()).toEqual(cost === undefined ? { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } : undefined);
    }
  }
});

test("a call that told its prompt's tokens and failed before any answer is no free one: neither they nor a cost of 0 are the turn's", async () => {
  const began = { type: "message_start", message: { role: "assistant", content: [], usage: { input_tokens: 10_000, output_tokens: 1 } } };
  const failed: Reply = { lines: [began, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }].map((l) => JSON.stringify(l)) };
  for (const [connection, cost] of [[{}, 0.0012], [{ model: UNPRICED }, undefined]] as const) {
    const { relay, post } = setup("messages", (n) => (n < 3 ? failed : { text: "hi", usage: { input: 1_000, output: 20 } }), { connection });
    await post();
    expect(relay.take()).toBeUndefined();
    await post();
    await post();
    expect(relay.take()).toEqual({ inputTokens: 1_000, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, ...(cost === undefined ? {} : { costUsd: cost }) });
  }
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
const joined = (text: string) => text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6))).map((d) => d.choices?.[0]?.delta.content ?? d.choices?.[0]?.delta.tool_calls?.[0].function.arguments ?? d.delta?.text ?? d.delta?.partial_json ?? (typeof d.delta === "string" ? d.delta : "")).join("");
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

/** Every string in an answer's frames, each of which must still be JSON. */
const strings = (text: string): string[] => {
  const found: string[] = [];
  for (const l of text.split("\n")) if (l.startsWith("data: {")) JSON.parse(l.slice(6), (_, v) => (typeof v === "string" && found.push(v), v));
  return found;
};
const KEYS = { "eight mixed letters": "MxVqZcAb", "a lowercase word": "marigold", "a short one": "test-key", "a number": "1234", "a long one": KEY };
for (const kind of KINDS) {
  for (const [what, key] of Object.entries(KEYS)) {
    test(`${kind}: ${what} as a key goes from every text, however it arrives, and no number does`, async () => {
      const half = key.length / 2;
      const usage = { input: 1234, output: 20 };
      for (const pieces of [[key], [key.slice(0, half), key.slice(half)], [key.slice(0, half), "", key.slice(half)], [...key]]) {
        const { relay, post } = setup(kind, () => ({ text: `It is ${key}, m`, pieces: ["It is ", ...pieces, ", ", "m"], thought: `So ${key}`, usage }), { key: () => ({ value: key, endpoint: "" }), spec: { auth: { kind: "key", key } } });
        const { status, text } = await post();
        expect(status).toBe(200);
        expect(joined(text)).toEndWith("It is …, m");
        expect(strings(text).filter((s) => s.includes(key))).toEqual([]);
        expect(text).toMatch(/"(?:prompt|input)_tokens":1234\b/u);
        expect(relay.take()).toMatchObject({ inputTokens: 1234, outputTokens: 20 });
        expect(relay.failure()).toBeUndefined();
      }
      const tool = setup(kind, () => ({ tool: "bash", input: { command: `echo ${key}` } }), { spec: { auth: { kind: "key", key } } });
      const { text } = await tool.post();
      expect(strings(text).filter((s) => s.includes(key))).toEqual([]);
      expect(strings(text)).toContain('{"command":"echo …"}');
      // An error: refused, as a 200, and in the middle of a stream.
      const error = { type: "invalid_request_error", message: `Bad ${key}`, tokens: 1234 };
      const refused = setup(kind, () => ({ status: 400, body: { error } }), { spec: { auth: { kind: "key", key } } });
      const streams = [raw(events({ type: "error", error }), { kind, key }), raw(JSON.stringify({ error }), { kind, key, type: "application/json" })];
      for (const { relay, post } of [refused, ...streams]) {
        const { text } = await post();
        expect(JSON.parse(/\{.*\}/u.exec(text)![0]).error).toEqual({ ...error, message: "Bad …" });
        expect(relay.failure()!.message).toBe("Stand-in refused the request (HTTP 400): Bad …");
      }
    });
  }
}

test("a key around a thought, a sign of life or another block is one text, and what waited comes before its end", async () => {
  const chat = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
  const block = (index: number, text: string) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
  const said = async (kind: EndpointKind, ...all: object[]) => (await raw(events(...all), { kind, key: "MxVqZcAb" }).post()).text;
  const thought = await said("chat", chat({ content: "MxVq" }), chat({ reasoning_content: "hm" }), { choices: [] }, chat({ content: "ZcAb" }), chat({}, "stop"));
  expect(joined(thought)).toBe("…");
  const blocks = await said("messages", block(0, "a MxVq"), { type: "ping" }, block(1, "b M"), block(0, "ZcAb"), { type: "content_block_stop", index: 0 }, { type: "content_block_stop", index: 1 });
  expect(joined(blocks)).toBe("a b …M");
  const lines = blocks.split("\n").filter(Boolean);
  expect(lines.at(-3)).toBe(`data: ${JSON.stringify(block(1, "M"))}`);
  // A thought ends as the answer begins, not after it.
  expect((await said("chat", chat({ reasoning_content: "I a" }), chat({ reasoning_content: "M" }), chat({ content: "Hi" }), chat({}, "stop"))).split("\n").filter(Boolean).slice(1, 4)).toEqual([chat({ reasoning_content: "" }), chat({ reasoning_content: "M" }), chat({ content: "Hi" })].map((d) => `data: ${JSON.stringify(d)}`));
});

test("the end of an answer still gives what waited, and a line that isn't JSON is cleaned as text", async () => {
  const body = `: is ${KEY}\n\nevent: x\ndata: {"choices":[{"index":0,"delta":{"content":"so s"}}]}\n\ndata: [DONE]\n\n`;
  const { text } = await raw(body).post();
  expect(text).toStartWith(": is …\n\nevent: x\n");
  expect(joined(text)).toBe("so s");
});

const hosted = { hostedRelay: true, auth: { kind: "key", key: KEY } };
const managed = { ...hosted, managed: true };

const cutThenDone = (n: number): Reply => n === 1 ? { lines: ['{"type":"content_block_delta","delta":{"text":"half"}}'] } : { text: "done" };

test("managed OpenCode preserves the model bridge's plain-text 502 for the host", async () => {
  const bridge = modelDoor(undefined, "missing-" + crypto.randomUUID(), { header: "authorization", value: "Bearer " + KEY },
    () => ({ send: Promise.resolve(true), saved: Promise.resolve("saved") }));
  done.push(() => void bridge.stop(true));
  const connection = at(`http://127.0.0.1:${bridge.port}/x`, "responses");
  const relay = opencodeRelay({ connection, auth: { kind: "key", key: KEY }, hostedRelay: true, managed: true });
  done.push(relay.stop);
  const response = await fetch(relay.url + "/responses", {
    method: "POST", headers: { authorization: "Bearer " + relay.token }, body: JSON.stringify({ model: connection.model.id, input: "hi" }),
  });
  expect(response.status).toBe(400);
  const failure = relay.failure()!;
  expect(failure).toMatchObject({ class: "overloaded", message: MANAGED_STEP, apiStatus: 502 });
  expect(failureClass(failure.class, failure.message)).toBe("managed");
});

test("after a cut only the service can retry a managed OpenCode step", async () => {
  const { ep, relay, post } = setup("messages", cutThenDone, { spec: managed });
  await post().catch(() => {});
  expect((await post()).status).toBe(400);
  expect(ep.asked).toHaveLength(1);
  expect(relay.failure()).toMatchObject({ class: "network", message: "Stand-in dropped its answer halfway" });
  relay.turn();
  expect((await post()).status).toBe(200);
  expect(ep.asked).toHaveLength(2);
  expect(relay.failure()).toBeUndefined();
});

test("OpenCode on a personal or hosted computer can still retry a dropped answer", async () => {
  for (const spec of [{}, hosted]) {
    const { ep, relay, post } = setup("messages", cutThenDone, { spec });
    await post().catch(() => {});
    expect(relay.failure()?.class).toBe("network");
    expect((await post()).status).toBe(200);
    expect(ep.asked).toHaveLength(2);
    expect(relay.failure()).toBeUndefined();
  }
});

for (const [status, reason, cls, message] of [
  [502, "The endpoint gave no answer", "overloaded", "Stand-in answered with an error of its own (HTTP 502): The endpoint gave no answer"],
  [503, "Busy", "overloaded", "Stand-in answered with an error of its own (HTTP 503): Busy"],
  [429, "Slow down", "rate_limit", "Stand-in is at its limit: Slow down"],
] as const) test(`managed OpenCode ends the turn with the endpoint's reason for HTTP ${status}`, async () => {
  const { relay, post } = setup("chat", () => ({ status, body: { error: { message: reason } } }), { spec: managed });
  expect((await post()).status).toBe(400);
  expect(relay.failure()).toMatchObject({ class: cls, apiStatus: status, message });
});

// OpenCode took one for a step done and asked again at once, 14 times a second for as long as the endpoint did it.
for (const kind of KINDS) {
  test(`${kind}: an answer whose stream closes before it says it is whole was dropped, and one that says so wasn't`, async () => {
    const { ep, relay, post } = setup(kind, () => ({ text: "half an answer" }));
    const { text } = await post();
    expect(relay.failure()).toBeUndefined();
    const cut = raw(text.slice(0, text.lastIndexOf("half an answer")).replace(/[^\n]*$/u, "").replaceAll("[DONE]", ""), { kind });
    await cut.post().catch(() => {});
    expect(cut.relay.failure()).toMatchObject({ class: "network", message: "Stand-in dropped its answer halfway" });
    ep.stop();
  });
}

/** Reads a call's answer until it has `last`, then hangs up, as OpenCode does with the answer's last event. */
async function hangUpAt(relay: ReturnType<typeof opencodeRelay>, kind: EndpointKind, last: string): Promise<void> {
  const r = await fetch(relay.url + KIND_PATH[kind], { method: "POST", headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify({ model: "maker/model:free", tools: [{}] }) });
  const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
  for (let text = ""; !text.includes(last); ) text += (await reader.read()).value ?? "";
  await reader.cancel();
}
const LAST: Record<EndpointKind, string> = { chat: "[DONE]\n\n", responses: '"status":"completed","output":', messages: '"type":"message_stop"' };
const WHOLE: Record<string, Reply> = { "an answer": { text: "All of it." }, "a tool call": { tool: "shell", input: { command: "ls" } } };

for (const kind of KINDS) for (const [what, reply] of Object.entries(WHOLE)) {
  test(`${kind}: ${what} that came whole is done, whether OpenCode hangs up on a connection still open or the endpoint breaks it`, async () => {
    const tokens = { inputTokens: 800, outputTokens: 20, cacheReadInputTokens: 200 };
    const held = fakeEndpoint(kind, (_, n) => (n === 1 ? { status: 503, body: { error: { message: "busy" } } } : reply), { holdMs: 60_000 });
    const relay = opencodeRelay({ connection: at(held.url, kind) }, undefined, () => ({ value: KEY, endpoint: held.url }));
    done.push(held.stop, relay.stop);
    // The try before it failed: that is over with the last event, not with the connection.
    await hangUpAt(relay, kind, "busy");
    expect(relay.failure()).toMatchObject({ class: "overloaded" });
    await hangUpAt(relay, kind, LAST[kind]);
    expect(relay.failure()).toBeUndefined();
    await Bun.sleep(50);
    expect(relay.failure()).toBeUndefined();
    expect(relay.take()).toMatchObject(tokens);

    const broken = fakeEndpoint(kind, () => reply, { holdMs: 50, reset: true });
    const other = opencodeRelay({ connection: at(broken.url, kind) }, undefined, () => ({ value: KEY, endpoint: broken.url }));
    done.push(broken.stop, other.stop);
    const r = await fetch(other.url + KIND_PATH[kind], { method: "POST", headers: { authorization: `Bearer ${other.token}` }, body: JSON.stringify({ model: "maker/model:free", tools: [{}] }) });
    expect(await r.text()).toContain(LAST[kind]);
    expect(other.failure()).toBeUndefined();
    expect(other.take()).toMatchObject(tokens);
  });
}

for (const kind of KINDS) test(`${kind}: an answer that breaks off before its end was dropped, and one that names an error keeps that reason when OpenCode hangs up`, async () => {
  const ep = fakeEndpoint(kind, () => ({ stall: "half an answer" }));
  const relay = opencodeRelay({ connection: at(ep.url, kind) }, undefined, () => ({ value: KEY, endpoint: ep.url }));
  done.push(ep.stop, relay.stop);
  setTimeout(ep.stop, 50);
  await hangUpAt(relay, kind, "never said").catch(() => {});
  expect(relay.failure()).toMatchObject({ class: "network", message: "Stand-in dropped its answer halfway" });

  const line = `data: ${JSON.stringify({ error: { type: "authentication_error", message: "Key revoked" } })}\n\n`;
  const named = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(line)) }), { headers: { "content-type": "text/event-stream" } }) });
  const address = `http://127.0.0.1:${named.port}/v1`;
  const told = opencodeRelay({ connection: at(address, kind) }, undefined, () => ({ value: KEY, endpoint: address }));
  done.push(told.stop, () => void named.stop(true));
  await hangUpAt(told, kind, "Key revoked");
  await Bun.sleep(50);
  expect(told.failure()).toMatchObject({ class: "auth" });
});

test("a header carries no key, and a key that is a word of the protocol breaks nothing", async () => {
  for (const key of ["event", "assistant", "data", "content", "DONE"]) {
    const { status, text } = await setup("chat", () => ({ text: "Hi" }), { spec: { auth: { kind: "key", key } } }).post();
    expect(status).toBe(200);
    expect(text).toContain('"delta":{"role":"assistant","content":"Hi"}');
    expect(text).toEndWith("data: [DONE]\n\n");
  }
  const { headers } = await setup("chat", () => ({ status: 503, body: {}, headers: { "retry-after": KEY, "content-type": `text/plain; ${KEY}` } })).post();
  expect(JSON.stringify([...headers])).not.toContain(KEY);
});

test("a well-known placeholder for a key is no key, exactly as written: it isn't sent, and stays an ordinary word", async () => {
  const body = events({ choices: [{ index: 0, delta: { content: "ollama runs none" } }] }, { choices: [{ index: 0, delta: { content: " locally s" } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  for (const key of ["ollama", "none", "test", "EMPTY"]) {
    expect((await raw(body, { key }).post()).text).toBe(body);
    let endpoint = "";
    const { ep, relay, post } = setup("chat", () => ({ text: "hi" }), { key: () => ({ value: key, endpoint }) });
    endpoint = ep.url;
    await post();
    expect(relay.failure()).toBeUndefined();
    expect(ep.asked[0]!.headers).not.toHaveProperty("authorization");
  }
  for (const key of ["PlAcEhOlDeR", "Test", "Ollama"]) {
    const { text } = await raw(events({ choices: [{ index: 0, delta: { content: `Your key is ${key}.` } }] }), { key }).post();
    expect(joined(text)).toBe("Your key is ….");
  }
});

test("a key too short to take out of an answer is never sent", async () => {
  for (const key of ["Q7!", "a"]) {
    const { relay, post, asked } = raw(events(), { key });
    expect((await post()).status).toBe(400);
    expect(asked()).toBe(0);
    expect(relay.failure()).toEqual({ class: "auth", retries: 0, message: "An endpoint's key has at least 4 characters: type the one of Stand-in again in Settings › AI & models" });
  }
});

const ID = "maker/model:free";
const MISSING: [number, string, string?][] = [
  [404, `No endpoints found for ${ID}.`],
  [404, `model: ${ID}`],
  [404, `The model \`${ID}\` does not exist or you do not have access to it.`, "model_not_found"],
  [404, `model '${ID}' not found, try pulling it first`],
  [404, "Model not found, inaccessible, and/or not deployed"],
  [400, `${ID} is not a valid model ID`],
  [400, `Unknown model: ${ID}`],
  [400, "Model Not Exist"],
  [400, `The model '${ID}' has been decommissioned and is no longer supported.`],
  [400, `The requested model '${ID}' is not supported.`],
  [422, `Model ${ID} isn't available`],
  [400, "Something else", "model_not_found"],
];
const PARAMETER: [number, string, string?][] = [
  [400, "Unknown parameter reasoning_effort for this model."],
  [400, "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", "unsupported_parameter"],
  [400, `The parameter reasoning_effort for model ${ID} is not supported.`],
  [400, `For model ${ID}, reasoning_effort is not supported`],
  [400, `Model ${ID}: unknown field \`thinking\``],
  [400, `The model ${ID} does not support image input`],
  [400, `Invalid model parameters for ${ID}`],
  [400, `Tool choice is not available for the model ${ID}`],
  [404, `No endpoints found for ${ID} that support tool use.`],
  [404, "No endpoints found that support image input"],
  [400, `This model's maximum context length is 64000 tokens`],
];
for (const [gone, all] of [[true, MISSING], [false, PARAMETER]] as const) for (const [status, message, code] of all) {
  test(`${gone ? "marks the model gone" : "leaves the model on offer"}: ${status} ${message}`, async () => {
    const { relay, post } = setup("chat", () => ({ status, body: { error: { message, ...(code ? { code } : {}) } } }));
    await post();
    expect(modelGone(relay.failure()!)).toBe(gone);
    expect(relay.failure()!.message).toBe(gone ? `Stand-in doesn't know the model ${ID}: ${message}` : `Stand-in refused the request (HTTP ${status}): ${message}`);
  });
}

for (const kind of KINDS) {
  test(`${kind}: kept to public addresses, a private one is never called, and one that turned private since its Test isn't either`, async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([{ address: "10.0.0.7", family: 4 }] as never);
    done.push(() => lookup.mockRestore());
    for (const [host, endpoint] of [["127.0.0.1", undefined], ["models.example.com", "https://models.example.com/v1"]] as const) {
      const { ep, relay, post } = setup(kind, () => ({ text: "hi" }), { connection: { reach: "public" }, ...(endpoint ? { key: () => ({ value: KEY, endpoint }) } : {}) });
      expect((await post()).status).toBe(400);
      expect(ep.asked).toHaveLength(0);
      // As a dead address: it pauses the endpoint, and nothing else.
      expect(relay.failure()).toEqual({ class: "network", retries: 0, message: `${host} leads to a private address on this machine, and fleetd cloud calls only public addresses and your own tailnet` });
    }
  });
}

test("kept to a team's tailnet, nothing is called from a machine that isn't on that one", async () => {
  const { ep, relay, post } = setup("chat", () => ({ text: "hi" }), { connection: { reach: { tailnet: "nobody.invalid" } }, key: () => ({ value: KEY, endpoint: "http://100.101.1.2:8000/v1" }) });
  expect((await post()).status).toBe(400);
  expect(ep.asked).toHaveLength(0);
  expect(relay.failure()).toEqual({ class: "network", retries: 0, message: "This machine isn't on your team's tailnet, so fleetd doesn't call 100.101.1.2 from it" });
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

/** How OpenCode asks for a summary (its session/compaction.ts), with its tools as in any call. */
const SUMMARIZE = "You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.";
const AGAIN = "The previous response did not fill in the required summary template. Do not call tools.";
test("a conversation that shrinks over and over without getting anywhere ends the turn; one that works in between doesn't", async () => {
  const { ep, relay, post, body } = setup("chat", () => ({ text: "hi" }));
  for (let i = 0; i < 6; i++) {
    expect((await post(undefined, body(SUMMARIZE))).status).toBe(200);
    await post();
    await post();
  }
  expect(relay.failure()).toBeUndefined();
  const before = ep.asked.length;
  let status = 200;
  for (let i = 0; i < 10 && status === 200; i++) {
    status = (await post(undefined, body(SUMMARIZE))).status;
    if (status !== 200) break;
    // A summary asked for again, in the right shape, is the same shrinking.
    await post(undefined, body(AGAIN));
    await post();
  }
  expect(status).toBe(400);
  expect(ep.asked.length - before).toBe(9);
  expect(relay.failure()).toMatchObject({ class: "invalid_request", message: expect.stringMatching(/context window of 64,000 tokens/) });
});

test("each turn may shrink its conversation anew", async () => {
  const { relay, post, body } = setup("chat", () => ({ text: "hi" }));
  for (let i = 0; i < 8; i++) {
    relay.turn();
    expect((await post(undefined, body(SUMMARIZE))).status).toBe(200);
    await post();
  }
});

for (const kind of KINDS) test(`${kind}: a summary asked for again gets one of the headings OpenCode looks for before its first words, and no other answer does`, async () => {
  const { post, body } = setup(kind, () => ({ text: "", pieces: ["", "We did ", "things."], thought: "Hm" }));
  const said = async (ask: string) => {
    const { text } = await post(undefined, body(ask));
    const all = text.split("\n").flatMap((l) => (l.startsWith("data: {") ? [JSON.parse(l.slice(6))] : []));
    return all.map((d) => (d.type === "response.output_text.delta" ? d.delta : (d.choices?.[0]?.delta?.content ?? d.delta?.text ?? ""))).join("");
  };
  expect(await said(AGAIN)).toBe("## Work State\n\nWe did things.");
  expect(await said(SUMMARIZE)).toBe("We did things.");
  expect(await said("hello")).toBe("We did things.");
});

test("a steer is seen with the call that carries it, and the tokens before it stay the turn's before", async () => {
  const { relay, post, body } = setup("chat", () => ({ text: "hi" }));
  await post();
  relay.expect('do "this"\ninstead');
  await post();
  expect(relay.carried()).toBeUndefined();
  await post(undefined, body('the user says: do "this"\ninstead'));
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
  await post(undefined, body("it is bot-secret-value"));
  expect(ep.asked[0]!.text).not.toContain("bot-secret-value");
});
