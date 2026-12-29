// The Test of an added endpoint against a stand-in: its kind, its models, each failure in one sentence, and the key in
// none of them.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionFetch, connectionKey, testConnection } from "../src/node/actions/connections.ts";
import { AddressRefused, addressProblem, type Ask, candidates, connectionAddress, listedModels, probeConnection, refusal } from "../src/shared/connection_probe.ts";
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

test("a key under four characters is refused before any call, and a well-known placeholder is no key, exactly as written", async () => {
  const open = start({ kinds: ["chat"], models: LISTED });
  for (const key of ["Q7!", "a"]) expect(failed(await testConnection(open.address, key, undefined))).toEqual({ at: "key", why: "key", text: "An endpoint's key has at least 4 characters" });
  expect(open.asked).toEqual([]);
  expect(await testConnection(open.address, "ollama", undefined)).toMatchObject({ kinds: ["chat"], keyless: true });
  expect(open.asked.every((a) => a.key === undefined)).toBe(true);
  // One that asks for a key says why the typed word is none, whether its list is open or not.
  for (const openList of [false, true]) {
    const locked = start({ key: "test", openList, kinds: ["chat"], models: LISTED });
    expect(failed(await testConnection(locked.address, "test", undefined))).toEqual({ at: "key", why: "key", text: `${host(locked)} asks for a key, and “test” is too common a word to be one here. Give the endpoint a longer key` });
  }
  const named = start({ key: "Ollama", kinds: ["chat"], models: LISTED });
  const probe = await testConnection(named.address, "Ollama", undefined);
  expect(probe).toMatchObject({ kinds: ["chat"] });
  expect(probe).not.toHaveProperty("keyless");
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

/** An endpoint with an open list of two models, which answers a path by its name, its headers and the model. */
type Said = [status: number, body: unknown];
const twoModels =
  (path: (name: string, bearer: string | undefined, apiKey: string | undefined, model: string) => Said): Ask =>
  async (url, { headers, body }) => {
    const [status, said] = body === undefined ? [200, { data: [{ id: "unavailable" }, { id: "working" }] }] : path(url.split("/v1/")[1]!, headers.authorization?.replace("Bearer ", ""), headers["x-api-key"], JSON.parse(body).model);
    return { status, text: typeof said === "string" ? said : JSON.stringify(said) };
  };
const REFUSED: Said = [401, { error: { message: "Invalid API key" } }];
const CHAT: Said = [200, { choices: [{ message: { content: "OK" } }] }];
const MESSAGE: Said = [200, { type: "message", content: [] }];
const say = (status: number, message: string): Said => [status, { error: { message } }];
const chat = { kinds: ["chat"], keyHeader: "bearer" };
const messages = { kinds: ["messages"], keyHeader: "x-api-key" };
const fails = (why: string) => ({ failure: { why } });

/** Chat that checks a Bearer key before it looks at the path; any other path is `missing`. */
const checksFirst = (key: string, missing: Said) =>
  twoModels((name, bearer) => {
    if (bearer !== undefined && bearer !== key) return REFUSED;
    if (name !== "chat/completions") return missing;
    return bearer === key ? CHAT : REFUSED;
  });
/** Messages that takes x-api-key and says `unknown` of the first model; the other paths refuse every key. */
const onlyMessages = (unknown: Said, second: Said = MESSAGE) =>
  twoModels((name, _bearer, apiKey, model) => (name !== "messages" || apiKey !== KEY ? REFUSED : model === "working" ? second : unknown));
/** The same for Chat, which takes the usual header. */
const onlyChat = (unknown: Said) => twoModels((name, bearer, _apiKey, model) => (name !== "chat/completions" || bearer !== KEY ? REFUSED : model === "working" ? CHAT : unknown));

test.each<[string, Ask, object]>([
  ["a wrong key, checked before the path; a bare 404", checksFirst("another", [404, ""]), fails("key")],
  ["a wrong key, checked before the path; a 404 page", checksFirst("another", [404, "Not Found"]), fails("key")],
  ["a wrong key, checked before the path; a 404 with a JSON error", checksFirst("another", say(404, "Not Found")), fails("key")],
  ["a wrong key; a 404 that names the path", checksFirst("another", say(404, "Invalid URL (POST /v1/messages)")), fails("key")],
  ["a wrong key; other paths ask for the header", checksFirst("another", say(400, "Missing Authorization header")), fails("key")],
  ["a good key, checked before the path; a bare 404", checksFirst(KEY, [404, ""]), chat],
  ["a good key, checked before the path; a 404 with a JSON error", checksFirst(KEY, say(404, "Not Found")), chat],
  ["the first model unknown by its ID alone", onlyMessages(say(404, "No endpoints found for unavailable")), messages],
  ["the first model unknown in words that don't say so", onlyMessages(say(404, "Nothing here")), messages],
  ["the first model unknown with a bare 404", onlyMessages([404, ""]), messages],
  ["the same on Chat, by its ID", onlyChat(say(404, "No endpoints found for unavailable.")), chat],
  ["the same on Chat, in other words", onlyChat(say(404, "Nothing here")), chat],
  ["the same on Chat, with a bare 404", onlyChat([404, ""]), chat],
  ["no model known", onlyMessages(say(404, "Unknown model"), say(404, "Unknown model")), fails("model")],
  ["the second model shows the key was taken", onlyMessages([404, ""], say(404, "Unknown model")), fails("model")],
  ["the key taken, then an error of its own", onlyMessages(say(500, "Overloaded"), say(500, "Overloaded")), { failure: { why: "answer", text: "models.example.com answered: Overloaded" } }],
  ["no path ever shows it took the key", onlyMessages([404, ""], [404, ""]), fails("key")],
  [
    "Chat takes one header and Messages the other",
    twoModels((name, bearer, apiKey, model) => {
      if (name === "responses") return [404, {}];
      if ((name === "messages" ? apiKey : bearer) !== KEY) return REFUSED;
      return name === "chat/completions" && model === "working" ? CHAT : say(404, "Unknown model");
    }),
    chat,
  ],
])("what a path says of the key: %s", async (_name, ask, expected) => {
  expect(await probeConnection(ask, { address: "https://models.example.com/v1", key: KEY })).toMatchObject(expected);
});

/** What Test says when Messages answers 401, then this to the retry with x-api-key: with a message it can read, with one
 * about signing in, and with a body that has none (whatever that says). */
const AFTER_401: [status: number, message: string, signIn: string, unread: string][] = [
  [200, "answer", "key", "answer"],
  [307, "redirect", "redirect", "redirect"],
  [400, "answer", "key", "key"],
  [401, "key", "key", "key"],
  [403, "key", "key", "key"],
  [404, "key", "key", "key"],
  [405, "key", "key", "key"],
  [422, "answer", "key", "key"],
  [429, "limit", "limit", "limit"],
  [500, "answer", "answer", "answer"],
  [503, "answer", "answer", "answer"],
];
const OTHER = "Something happened";
const SIGN_IN = "Missing Authorization header";
const page = (text: string) => `<!doctype html><title>${text}</title>`;
const rows = AFTER_401.flatMap(([status, message, signIn, unread]): [number, string, string, unknown][] => [
  [status, "error.message", message, { error: { message: OTHER } }],
  [status, "error.message about signing in", signIn, { error: { message: SIGN_IN } }],
  [status, "only title and status", unread, { title: OTHER, status }],
  [status, "only a title about signing in", unread, { title: SIGN_IN, status }],
  [status, "plain text", unread, OTHER],
  [status, "plain text about signing in", unread, SIGN_IN],
  [status, "a page", unread, page(OTHER)],
  [status, "a page about signing in", unread, page(SIGN_IN)],
  [status, "nothing", unread, ""],
]);
test.each(rows)("a 401, then %i with %s in x-api-key: %s", async (status, _name, why, body) => {
  // The other paths refuse both headers, aren't there, or are there only while the key isn't in x-api-key.
  for (const others of [() => REFUSED, () => [404, ""] as Said, (apiKey: string | undefined) => (apiKey === undefined ? REFUSED : ([404, ""] as Said))]) {
    const ask = twoModels((name, _bearer, apiKey) => (name !== "messages" ? others(apiKey) : apiKey === undefined ? REFUSED : [status, body]));
    const probe = await probeConnection(ask, { address: "https://models.example.com/v1", key: KEY });
    expect(probe).toMatchObject(fails(why));
    // Only a message it can read is ever shown.
    if (typeof body === "string" || !("error" in (body as object))) for (const raw of [OTHER, SIGN_IN]) expect(JSON.stringify(probe)).not.toContain(raw);
  }
});

test("a 401, then in x-api-key an answer, an outage of signing in, or silence", async () => {
  const after = (then: () => Said) => probeConnection(twoModels((name, _bearer, apiKey) => (name !== "messages" || apiKey === undefined ? REFUSED : then())), { address: "https://models.example.com/v1", key: KEY });
  expect(await after(() => MESSAGE)).toMatchObject(messages);
  expect(await after(() => say(503, "Authorization service unavailable"))).toMatchObject(fails("answer"));
  const silent = await after(() => {
    throw new DOMException("", "TimeoutError");
  });
  expect(silent).toEqual({ failure: { at: "address", why: "unreachable", text: "models.example.com didn't answer in time" } });
});

test("a 404 names a model only by its whole ID", () => {
  expect(refusal(404, JSON.stringify({ error: { message: "Invalid URL (POST /v1/chat/completions)" } }), "chat")).toMatchObject({ why: "answer", tellsNothing: true });
  expect(refusal(404, JSON.stringify({ error: { message: "No endpoints found for openai/gpt-7." } }), "openai/gpt-7").why).toBe("model");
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
  // A DNS miss without depending on the machine's resolver or its timeouts.
  const dns = spyOn(globalThis, "fetch").mockRejectedValue(Object.assign(new Error("getaddrinfo ENOTFOUND nothing.invalid"), { code: "ENOTFOUND" }));
  try {
    expect(failed(await testConnection("https://nothing.invalid/v1", KEY, undefined)).text).toBe("Can't reach nothing.invalid: nothing answers at this address");
    expect(dns.mock.calls[0]?.[0]).toBe("https://nothing.invalid/v1/models");
  } finally {
    dns.mockRestore();
  }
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

test.each([500, 503])("every path there is answers HTTP %d: an outage, not a wrong address, unless it says more itself", async (status) => {
  const test = (body: unknown, other: Said = [status, body], there: readonly string[] = ["chat/completions", "responses"]) =>
    probeConnection(twoModels((name) => (there.includes(name) ? [status, body] : other)), { address: "https://models.example.com/v1", key: KEY });
  const down = { failure: { at: "address" as const, why: "answer" as const, text: `models.example.com answers with an error of its own (HTTP ${status}). Try again later` } };
  for (const body of ["", "<h1>Down for maintenance</h1>", { status }]) expect(await test(body)).toEqual(down);
  expect(await test({ error: { message: "Overloaded" } })).toEqual({ failure: { at: "address", why: "answer", text: "models.example.com answered: Overloaded" } });
  // Most endpoints have one or two of the three paths: what the others say of not being there doesn't hide it.
  for (const there of [["chat/completions"], ["responses"], ["messages"], ["chat/completions", "responses"]])
    for (const none of [[404, ""], [405, ""], [404, { error: { message: "Not Found" } }]] as Said[]) {
      expect(await test("<h1>Down</h1>", none, there)).toEqual(down);
      expect(await test({ error: { message: "Overloaded" } }, none, there)).toMatchObject({ failure: { text: "models.example.com answered: Overloaded" } });
    }
  // A path that answers with something else, or none there at all, is no outage.
  const wrong = { failure: { text: "models.example.com answers, but not as a model endpoint. Most addresses end in /v1" } };
  expect(await test("", [200, "<h1>Welcome</h1>"])).toMatchObject(wrong);
  expect(await test("", [404, ""], [])).toMatchObject(wrong);
});
