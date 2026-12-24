import { expect, test } from "bun:test";
import { join } from "node:path";
import { tempHome } from "../helpers.ts";
import { acpDriver } from "../../src/node/runner/host/session.ts";
import { writeAtomic } from "../../src/node/secrets/files.ts";
import { catalogOf, companyOf, defaultEnabled, listModels, modelKey } from "../../src/shared/ai_models.ts";
import { effortsOf } from "../../src/shared/efforts.ts";
import { args, grokModel, loginEnv, signInUrl, spec, spawnEnv } from "../../src/node/runner/grok_spec.ts";
import { AcpDriver, ruleName } from "../../src/node/runner/host/acp.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { microOf, runRows } from "../../src/hub/workspace_usage/tokens.ts";
import { grokRelay } from "../../src/node/runner/host/grok_relay.ts";

const auth = { kind: "key" as const, key: "workspace-key" };
const options = {
  cwd: "/work", addDirs: [], mcpConfig: JSON.stringify({ mcpServers: { fleetd: { command: "fleetd", args: ["agent-mcp"] } } }),
  model: "grok-4.7", effort: "high", auth, systemPrompt: "Only use fleetd agents.", exactReview: true,
  approval: false, deny: [], allow: [], ask: [], stateFile: "grok-session",
} satisfies Parameters<typeof spec>[0];
const launch = spec(options);

test("Grok subscription sessions use the cached sign-in, never inherited keys, endpoints or interactive login", () => {
  const home = tempHome();
  try {
    const path = join(home.dir, "auth.json");
    const secret = "old-credential-value";
    const renewed = "new-credential-value";
    const refresh = "renewal-grant-value";
    const save = (key: string) => writeAtomic(path, JSON.stringify({ session: { key, refresh_token: refresh } }));
    save(secret);
    const inherited = { XAI_API_KEY: secret, GROK_XAI_API_BASE_URL: "https://wrong.example", GROK_AUTH_PROVIDER_COMMAND: "wrong", CURSOR_API_KEY: secret, OPENAI_API_KEY: secret };
    const signin = { kind: "signin" as const, path };
    const env = spawnEnv(inherited, signin, join(home.dir, "session"));
    const subscription = spec({ ...options, auth: signin });
    expect(env.GROK_AUTH_PATH).toBe(path);
    expect(JSON.stringify([env, loginEnv(inherited, home.dir), subscription])).not.toMatch(/wrong|old-credential-value/);
    expect(signInUrl("https://cursor.com/api/auth/login?redirect_uri=sample\n")).toBe("https://cursor.com/api/auth/login?redirect_uri=sample");
    expect(signInUrl("https://cursor.com.invalid/api/auth/login?redirect_uri=sample\n")).toBeUndefined();
    const driver = acpDriver("test", subscription, "", env);
    driver.start();
    const now = { at: new Date(0).toISOString(), ms: 0 };
    expect(driver.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), now)?.replies[0]).toMatchObject({ method: "authenticate", params: { methodId: "cached_token" } });
    driver.stderr(`before: ${secret}`);
    save(renewed);
    driver.stderr(`after: ${secret} ${renewed} ${refresh}`);
    expect(driver.stderrTail()).toContain("after:");
    expect(driver.stderrTail()).not.toMatch(/credential-value|renewal-grant/);
    driver.send("test", "hello", "plain");
    const error = { code: -32000, message: "Authentication required", data: renewed };
    const result = driver.line(JSON.stringify({ jsonrpc: "2.0", id: 2, error }), now);
    expect(result?.events.at(-1)).toMatchObject({ RunEnded: { outcome: { Failed: { class: "auth", message: expect.stringContaining("Sign in again") } } } });
    expect(JSON.stringify(result)).not.toContain(renewed);
  } finally {
    home.done();
  }
});

test("Grok's ACP payment-required response stops the turn with a subscription limit, not a raw error", () => {
  const driver = new AcpDriver(spec({ ...options, auth: { kind: "signin" } }), undefined, classify);
  const now = { at: new Date(0).toISOString(), ms: 0 };
  const line = (id: number, reply: object) => driver.line(JSON.stringify({ jsonrpc: "2.0", id, ...reply }), now)!;
  driver.start();
  line(1, { result: {} });
  line(2, { result: {} });
  line(3, { result: { sessionId: "session", configOptions: [{ id: "model", currentValue: options.model }, { id: "reasoning_effort", category: "thought_level", currentValue: "high" }] } });
  driver.send("turn", "hello", "plain", now);
  const error = { code: -32603, message: "Internal error", data: { message: "API error (status 402 Payment Required): No usage remaining", http_status: 402 } };
  const result = line(4, { error });
  expect(result.events.at(-1)).toMatchObject({ RunEnded: { outcome: { Failed: { class: "usage_limit", message: expect.stringContaining("Grok subscription") } } } });
  expect(JSON.stringify(result)).not.toContain("402");
});

test("Grok Build trusts the session's checkout or worktree before opening ACP", () => {
  expect(args(options.model, options.effort).slice(0, -2)).toContain("--trust");
});

test("Grok Build launches its official ACP command with isolated auth, no subagents and no default-model substitution", () => {
  expect(companyOf("grok-4.7")).toBe("xai");
  expect(grokModel("xai/grok-custom")).toBe("grok-custom");
  expect([...defaultEnabled(catalogOf("xai"))]).toEqual([modelKey("grok-4.7")]);
  expect(args("grok-4.7", "high")).toContain("--no-subagents");
  expect(args("grok-4.7", "high").slice(-2)).toEqual(["agent", "stdio"]);
  expect(JSON.stringify(launch)).not.toContain(auth.key);
  const driver = new AcpDriver(launch, undefined, classify);
  const now = { at: new Date(0).toISOString(), ms: 0 };
  const line = (message: object) => driver.line(JSON.stringify({ jsonrpc: "2.0", ...message }), now)!;
  driver.start();
  expect(line({ id: 1, result: {} }).replies[0]).toMatchObject({ method: "authenticate", params: { methodId: "xai.api_key", _meta: { headless: true } } });
  expect(line({ id: 2, result: {} }).replies[0]).toMatchObject({ method: "session/new", params: { mcpServers: [{ name: "fleetd", command: "fleetd" }] } });
  const config = (currentValue: string) => [
    { id: "model", currentValue, options: [{ value: "grok-4.7" }] },
    { id: "reasoning_effort", category: "thought_level", currentValue: "high", options: [{ value: "high" }] },
  ];
  expect(line({ id: 3, result: { sessionId: "session", configOptions: config("grok-4.6") } }).replies[0]).toMatchObject({ method: "session/set_config_option", params: { value: "grok-4.7" } });
  line({ id: 4, result: { configOptions: config("grok-4.7") } });
  expect(JSON.stringify(driver.send("first", "test", "plain", now).replies)).toContain("Only use fleetd agents.");
  const usage = { inputTokens: 123, outputTokens: 12, cachedReadTokens: 22 };
  expect(line({ id: 5, result: { stopReason: "end_turn", _meta: { usage } } }).events.at(-1)).toMatchObject({ RunEnded: { usage: { inputTokens: 123, cacheReadInputTokens: 22, outputTokens: 12 } } });
  driver.send("second", "next", "plain", now);
  const error = { code: -32003, message: "Rate limited", data: "API error (status 429 Too Many Requests): Rate limit exceeded, retry after 60s" };
  expect(line({ id: 6, error }).events.at(-1)).toMatchObject({ RunEnded: { outcome: { Failed: { class: "rate_limit", resetAt: new Date(60_000).toISOString() } } } });
  expect(ruleName({ rawInput: { variant: "MCPTool", tool_name: "fleetd__report", tool_input: {} } })[0]).toBe("mcp__fleetd__report");
});

test("a prompt Grok answered in long requests is worth their price; many short ones are not", () => {
  const worth = (usage: object, tools = 0) => {
    const driver = new AcpDriver(launch, undefined, classify);
    const now = { at: new Date(0).toISOString(), ms: 0 };
    const line = (message: object) => driver.line(JSON.stringify({ jsonrpc: "2.0", ...message }), now)!;
    const reply = (id: number, result: object) => line({ id, result });
    driver.start();
    reply(1, {});
    reply(2, {});
    reply(3, { sessionId: "session", configOptions: [{ id: "model", currentValue: "grok-4.7" }, { id: "reasoning_effort", category: "thought_level", currentValue: "high" }] });
    driver.send("first", "test", "plain", now);
    for (let n = 0; n < tools; n++) {
      const call = { toolCallId: `t${n}`, title: "Read", kind: "read" };
      line({ method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "tool_call", status: "pending", ...call } } });
      line({ method: "session/update", params: { sessionId: "session", update: { sessionUpdate: "tool_call_update", status: "completed", ...call } } });
    }
    const span = reply(4, { stopReason: "end_turn", _meta: { usage } }).events.flatMap((e) => ("Spans" in e ? e.Spans : [])).find((x) => x.kind === "run")!;
    const [row] = runRows({ startMs: 0, endMs: 1, m: null, p: null, kind: "agent", who: [], paid: "key", extra: span.extra! });
    return microOf(row!)! / 1e6;
  };
  const tokens = { inputTokens: 200_000, outputTokens: 1_000, cachedReadTokens: 0 };
  expect(worth(tokens)).toBe(0.812);
  expect(worth({ ...tokens, modelCalls: 1 }, 1)).toBe(0.812);
  expect(worth({ ...tokens, inputTokens: 199_999, modelCalls: 1 })).toBeCloseTo(0.406, 5);
  // The same tokens in several requests, by Grok's own count or the tools it called.
  expect(worth({ ...tokens, modelCalls: 5 })).toBe(0.406);
  expect(worth(tokens, 4)).toBe(0.406);
  expect(worth({ ...tokens, inputTokens: 1_000_000, modelCalls: 4 })).toBe(4.012);
  // What xAI says it cost wins, unless it knows only a part.
  expect(worth({ ...tokens, modelCalls: 5, costUsdTicks: 5_000_000_000 })).toBe(0.5);
  expect(worth({ ...tokens, modelCalls: 5, costUsdTicks: 5_000_000_000, costIsPartial: true })).toBe(0.406);
});

test("Grok pickers and launches offer only documented reasoning levels", () => {
  expect(effortsOf("grok-4.7")).toEqual(["low", "medium", "high", "xhigh"]);
  expect(effortsOf("xai/grok-4.6")).toEqual(effortsOf("grok-4.7"));
  expect(effortsOf("grok-4.5")).toEqual(["low", "medium", "high"]);
  expect(effortsOf("grok-4.3")).toEqual(["low", "medium"]);
  expect(args("grok-4.5", "xhigh").slice(-4)).toEqual(["--reasoning-effort", "high", "agent", "stdio"]);
  const custom = ["grok-custom", "xai/custom"];
  const picker = listModels(["xai"], new Map(), undefined, undefined, custom);
  for (const model of custom) {
    expect(picker.find(row => row.id === model)?.efforts).toEqual([]);
    expect(args(model, "high")).not.toContain("--reasoning-effort");
  }
});

test("an assigned Grok review requires ACP to confirm effort only on models with effort levels", () => {
  const start = (model: string) => {
    const driver = new AcpDriver(spec({ ...options, model }), undefined, classify);
    const now = { at: new Date(0).toISOString(), ms: 0 };
    const reply = (id: number, result: object) => driver.line(JSON.stringify({ jsonrpc: "2.0", id, result }), now)!;
    driver.start();
    reply(1, {});
    reply(2, {});
    driver.send("test", "review the diff", "plain", now);
    return reply(3, { sessionId: "session", configOptions: [{ id: "model", currentValue: model }] });
  };
  expect(start("grok-4.7").close).toBe(true);
  expect(start("grok-custom").replies[0]).toMatchObject({ method: "session/prompt" });
});

test("the session relay supplies missing model capabilities but never rewrites the CLI's reasoning", async () => {
  const models = [{ id: "grok-4.7" }, { id: "grok-4.6", supports_reasoning_effort: false }, { id: "grok-4.5", reasoning_efforts: ["low"] }, { id: "grok-custom" }];
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.get("authorization") !== `Bearer ${auth.key}`) return new Response(null, { status: 401 });
    if (new URL(request.url).pathname === "/v1/models") return Response.json({ data: models });
    return Response.json(await request.json());
  } });
  const endpoint = `http://127.0.0.1:${api.port}/v1`;
  const env = spawnEnv({ XAI_API_KEY: "other", GROK_MODELS_LIST_URL: "https://wrong.example" }, { ...auth, endpoint }, "/session/grok");
  let saved = { endpoint, value: auth.key };
  const relay = grokRelay(launch, env, undefined, undefined, () => saved);
  const headers = { authorization: `Bearer ${env.XAI_API_KEY}` };
  const send = (model: string, reasoning?: object) => fetch(`${relay.url}/responses`, { method: "POST", headers, body: JSON.stringify({ model, reasoning }) });
  try {
    expect(JSON.stringify(env)).not.toContain(auth.key);
    expect(env.GROK_MODELS_LIST_URL).toBeUndefined();
    expect(await (await send("grok-4.7")).json()).toEqual({ model: "grok-4.7" });
    for (const reasoning of [{ summary: "concise" }, { summary: "concise", effort: "low" }]) {
      expect(await (await send("grok-4.7", reasoning)).json()).toEqual({ model: "grok-4.7", reasoning });
    }
    expect(await (await fetch(`${relay.url}/models`, { headers })).json()).toEqual({
      data: [{ id: "grok-4.7", reasoning_efforts: ["low", "medium", "high", "xhigh"] }, ...models.slice(1)],
    });
    expect((await send("another")).status).toBe(400);
    saved = { endpoint: "https://elsewhere.example", value: "replacement" };
    expect((await send("grok-4.7")).status).toBe(401);
  } finally {
    relay.stop();
    api.stop(true);
  }
});
