// The Test of an added endpoint against a stand-in: its kind, its models, each failure in one sentence, and the key in
// none of them.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionFetch, connectionKey, testConnection } from "../src/node/actions/connections.ts";
import { AddressRefused, addressProblem, type Ask, candidates, connectionAddress, listedModels, probeConnection } from "../src/shared/connection_probe.ts";
import type { ConnectionProbe } from "../src/shared/connections.ts";
import { LISTED, standIn, type StandIn, type StandInSet } from "./stand_in_endpoint.ts";

const KEY = "sk-stand-in-7f3a91c2";
const up: StandIn[] = [];
const start = (set: StandInSet) => {
  const s = standIn(set);
  up.push(s);
  return s;
};
afterEach(() => {
  for (const s of up.splice(0)) s.stop();
});
const failed = (probe: ConnectionProbe) => {
  if (!("failure" in probe)) throw new Error(`it passed: ${JSON.stringify(probe)}`);
  expect(JSON.stringify(probe)).not.toContain(KEY);
  return probe.failure;
};
const host = (s: StandIn) => new URL(s.address).host;

test("the paths that answer are its kinds", async () => {
  await Promise.all(
    (["chat", "responses", "messages"] as const).map(async (kind) => {
      const s = start({ key: KEY, kinds: [kind], models: LISTED });
      const probe = await testConnection(s.address, KEY, undefined);
      expect(probe).toMatchObject({ kinds: [kind], keyHeader: "bearer" });
      // One list, one tiny request on each path, all with a model it lists.
      expect(s.asked.map((a) => a.path).sort()).toEqual(["/v1/chat/completions", "/v1/messages", "/v1/models", "/v1/responses"]);
      expect(new Set(s.asked.flatMap((a) => a.model ?? []))).toEqual(new Set(["moonshotai/kimi-k3"]));
    }),
  );
  const all = start({ kinds: ["messages", "responses", "chat"], models: LISTED });
  expect(await testConnection(all.address, undefined, undefined)).toMatchObject({ kinds: ["chat", "responses", "messages"] });
  expect(all.asked.every((a) => a.key === undefined)).toBe(true);
});

test("an endpoint that takes its key in x-api-key, with its list open or not", async () => {
  for (const openList of [false, true]) {
    const s = start({ key: KEY, xApiKey: true, openList, kinds: ["messages"], models: LISTED });
    expect(await testConnection(s.address, KEY, undefined)).toMatchObject({ kinds: ["messages"], keyHeader: "x-api-key" });
  }
});

test("a key only x-api-key takes: what the endpoint says next is the cause, not the key", async () => {
  const s = start({ key: KEY, xApiKey: true, openList: true, kinds: ["messages"], models: LISTED, refuses: { status: 402, body: { error: { message: "Payment required" } } } });
  expect(failed(await testConnection(s.address, KEY, undefined)).why).toBe("credit");
  s.set = { ...s.set, refuses: undefined };
  expect(failed(await testConnection(s.address, KEY, "none"))).toMatchObject({ at: "model", why: "model" });
  expect(failed(await testConnection(s.address, "wrong-key", undefined)).why).toBe("key");
});

test("each listed model is tried with both headers when paths differ in the one they take", async () => {
  const reply = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) });
  const ask: Ask = async (url, { headers, body }) => {
    if (body === undefined) return reply(200, { data: [{ id: "unavailable" }, { id: "working" }] });
    const chat = url.endsWith("/chat/completions");
    if (!chat && !url.endsWith("/messages")) return reply(404, {});
    if (headers[chat ? "authorization" : "x-api-key"] === undefined) return reply(401, {});
    if (chat && JSON.parse(body).model === "working") return reply(200, { choices: [{ message: { content: "OK" } }] });
    return reply(404, { error: { message: "Unknown model" } });
  };
  expect(await probeConnection(ask, { address: "https://models.example.com/v1", key: KEY })).toMatchObject({ kinds: ["chat"], keyHeader: "bearer" });
});

test("a path that took the key settles it: the others' refusals don't end the test at the first model", async () => {
  const reply = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) });
  for (const words of ["No endpoints found for unavailable", "Nothing here"]) {
    const ask: Ask = async (url, { headers, body }) => {
      if (body === undefined) return reply(200, { data: [{ id: "unavailable" }, { id: "working" }] });
      if (!url.endsWith("/messages") || headers["x-api-key"] === undefined) return reply(401, {});
      return JSON.parse(body).model === "working" ? reply(200, { type: "message", content: [] }) : reply(404, { error: { message: words } });
    };
    expect(await probeConnection(ask, { address: "https://models.example.com/v1", key: KEY })).toMatchObject({ kinds: ["messages"], keyHeader: "x-api-key" });
    // The same with a path that takes the first header.
    const chat: Ask = async (url, { headers, body }) => {
      if (body === undefined) return reply(200, { data: [{ id: "unavailable" }, { id: "working" }] });
      if (!url.endsWith("/chat/completions") || headers.authorization === undefined) return reply(401, {});
      return JSON.parse(body).model === "working" ? reply(200, { choices: [{ message: { content: "OK" } }] }) : reply(404, { error: { message: words } });
    };
    expect(await probeConnection(chat, { address: "https://models.example.com/v1", key: KEY })).toMatchObject({ kinds: ["chat"], keyHeader: "bearer" });
  }
});

test("a list with no model an agent can run says so", async () => {
  for (const model of [{ id: "small", context_length: 8_192 }, { id: "no-tools", supports_tools: false }]) {
    const s = start({ kinds: ["chat"], models: [model] });
    expect(failed(await testConnection(s.address, undefined, undefined))).toEqual({ at: "model", why: "model", text: `No model ${host(s)} lists can run an agent: that takes tools and a context of at least 32,000 tokens` });
    expect(s.asked.map((a) => a.path)).toEqual(["/v1/models"]);
  }
});

test("a list's facts, and only what it says", () => {
  expect(listedModels({ data: LISTED })).toEqual([
    {
      id: "moonshotai/kimi-k3",
      name: "Kimi K3",
      maker: "MoonshotAI",
      context: 262_144,
      maxOutput: 65_536,
      price: { input: 0.6, output: 2.5, cacheRead: 0.15 },
      images: true,
      tools: true,
      levels: ["low", "high"],
    },
    { id: "openai/gpt-7", maker: "openai" },
  ]);
  const [varies, plain] = listedModels([
    { id: "auto", pricing: { prompt: "-1", completion: "-1" } },
    { id: "plain", supported_parameters: ["temperature"], pricing: { prompt: "free", completion: 3 } },
    { id: "has space" },
    { id: "plain" },
    { id: "embed", supports_chat: false },
  ]);
  expect(varies).toEqual({ id: "auto", priceVaries: true });
  // No tools and no levels, said; a price that can't be per token isn't one.
  expect(plain).toEqual({ id: "plain", tools: false, levels: [] });
  // Never one that can't run an agent.
  expect(candidates([{ id: "a", tools: false }, { id: "b", context: 8_000 }, { id: "c" }, { id: "d", price: { input: 1, output: 1 } }])).toEqual(["d", "c"]);
});

test("no list asks for a model, and the typed one is what is tried", async () => {
  const s = start({ key: KEY, kinds: ["chat"], unlisted: ["my-model"] });
  expect(await testConnection(s.address, KEY, undefined)).toEqual({ needsModel: true });
  expect(await testConnection(s.address, KEY, "my-model")).toEqual({ kinds: ["chat"], keyHeader: "bearer", models: [] });
  expect(failed(await testConnection(s.address, KEY, "other"))).toEqual({ at: "model", why: "model", text: `${host(s)} doesn't know the model other` });
});

test("each failure is one plain sentence about one field, without the key", async () => {
  const s = start({ key: "another-key", kinds: ["chat"], models: LISTED });
  expect(failed(await testConnection(s.address, KEY, undefined))).toEqual({ at: "key", why: "key", text: `${host(s)} refused this key` });
  expect(failed(await testConnection(s.address, undefined, undefined))).toEqual({ at: "key", why: "key", text: `${host(s)} asks for a key` });
  s.set = { ...s.set, key: KEY, refuses: { status: 402, body: { error: { message: `Insufficient credits for ${KEY}`, code: 402 } } } };
  expect(failed(await testConnection(s.address, KEY, undefined))).toEqual({ at: "key", why: "credit", text: `${host(s)} says this key has no credit left` });
  s.set = { ...s.set, refuses: { status: 429, body: { error: { code: "insufficient_quota", message: "You exceeded your current quota" } } } };
  expect(failed(await testConnection(s.address, KEY, undefined)).why).toBe("credit");
  s.set = { ...s.set, refuses: { status: 429, body: { error: { message: "Too many requests" } } } };
  expect(failed(await testConnection(s.address, KEY, undefined)).why).toBe("limit");
  // An error sent as 200 is no answer; the endpoint's own words lose the key.
  s.set = { ...s.set, refuses: { status: 200, body: { error: { message: `Backend for ${KEY} fell over`, code: 500 } } } };
  expect(failed(await testConnection(s.address, KEY, undefined)).text).toBe(`${host(s)} answered: Backend for … fell over`);
  // So is a response that failed.
  s.set = { ...s.set, kinds: ["responses"], refuses: { status: 200, body: { object: "response", status: "failed", output: [], error: { code: "server_error", message: "Failed" } } } };
  expect(failed(await testConnection(s.address, KEY, undefined)).text).toBe(`${host(s)} answered: Failed`);
  s.set = { kinds: [], page: "<!doctype html><title>Welcome</title>" };
  expect(failed(await testConnection(s.address, KEY, undefined))).toEqual({ at: "address", why: "answer", text: `${host(s)} answers, but not as a model endpoint. Most addresses end in /v1` });
});

test("a dead address, one that sends requests on and one that may not be called", async () => {
  const other = start({ kinds: ["chat"], models: LISTED });
  const s = start({ kinds: [], redirect: other.address });
  expect(failed(await testConnection(s.address, KEY, undefined))).toMatchObject({ at: "address", why: "redirect" });
  // The key went nowhere else, nor does a session's own call follow.
  expect((await connectionFetch(s.address)(`${s.address}/chat/completions`, { method: "POST", body: "{}" })).status).toBe(307);
  expect(other.asked).toEqual([]);

  const { address } = s;
  s.stop();
  expect(failed(await testConnection(address, KEY, undefined))).toEqual({ at: "address", why: "unreachable", text: `Can't reach ${new URL(address).host}: nothing answers at this address` });
  expect(failed(await testConnection("https://nothing.invalid/v1", KEY, undefined)).text).toBe("Can't reach nothing.invalid: nothing answers at this address");
  // Plain http leaves one's own network: refused before anything is sent.
  expect(failed(await testConnection("http://models.example.com/v1", KEY, undefined)).why).toBe("refused_address");
});

test("the guard: what an address may be, and only paths under it", () => {
  expect(connectionAddress("  https://models.example.com/v1/ ")).toBe("https://models.example.com/v1");
  expect(addressProblem("https://models.example.com/v1")).toBeUndefined();
  for (const bad of ["models.example.com", "ftp://models.example.com", "http://93.184.216.34/v1", "https://me:pw@models.example.com", "https://models.example.com/v1?key=1", "https://models.example.com/#a"]) {
    expect(addressProblem(bad)).toBeString();
    expect(() => connectionFetch(bad)).toThrow(AddressRefused);
  }
  const ask = connectionFetch("https://models.example.com/v1");
  for (const out of ["https://models.example.com/v1evil/x", "https://elsewhere.example/v1/models", "https://models.example.com/"]) expect(() => ask(out)).toThrow(AddressRefused);
});

test("a machine without the key holds none", () => {
  expect(connectionKey(mkdtempSync(join(tmpdir(), "connections-")), "k3f9x2ab")).toBeUndefined();
});
