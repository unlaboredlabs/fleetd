import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "../helpers.ts";
import { acpDriver } from "../../src/node/runner/host/session.ts";
import { writeAtomic } from "../../src/node/secrets/files.ts";
import { catalogOf, companyOf, defaultEnabled, listModels, modelKey } from "../../src/shared/ai_models.ts";
import { effortsOf } from "../../src/shared/efforts.ts";
import * as grokInstall from "../../src/node/runner/grok_install.ts";
import { cancelGrok, grokLogin } from "../../src/node/runner/grok_login.ts";
import { args, grokModel, loginEnv, signInUrl, spec, spawnEnv } from "../../src/node/runner/grok_spec.ts";
import { AcpDriver, ruleName } from "../../src/node/runner/host/acp.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { microOf, runRows } from "../../src/hub/workspace_usage/tokens.ts";
import { modelDoor } from "../../src/managed/driver/model.ts";
import { grokRelay } from "../../src/node/runner/host/grok_relay.ts";

const auth = { kind: "key" as const, key: "workspace-key" };
const options = {
  cwd: "/work", addDirs: [], mcpConfig: JSON.stringify({ mcpServers: { fleetd: { command: "fleetd", args: ["agent-mcp"] } } }),
  model: "grok-4.7", effort: "high", auth, systemPrompt: "Only use fleetd agents.", exactReview: true,
  approval: false, deny: [], allow: [], ask: [], stateFile: "grok-session",
} satisfies Parameters<typeof spec>[0];
const launch = spec(options);

const loginUrl = "https://cursor.com/loginDeepControl?challenge=sample&uuid=test&mode=example&redirectTarget=demo&surface=test&supportsSelectedTeamLogin=false";
const loginOutput = `Open this URL in a browser to sign in:\n\n  ${loginUrl}\n\nWaiting for the sign-in to finish...\n`;

test("Grok accepts the device sign-in link only at the exact Cursor address", () => {
  expect(signInUrl(loginOutput)).toBe(loginUrl);
  for (const url of [
    "http://cursor.com/loginDeepControl?challenge=test",
    "https://cursor.com.invalid/loginDeepControl?challenge=test",
    "https://login.cursor.com/loginDeepControl?challenge=test",
    "https://cursor.com/loginDeepControlExtra?challenge=test",
    "https://cursor.com/loginDeepControl/?challenge=test",
    "https://cursor.com/loginDeepControl",
  ]) expect(signInUrl(`${url}\n`)).toBeUndefined();
});

test("Grok login returns the device link printed on stderr", async () => {
  const home = tempHome();
  const binary = join(home.dir, "grok");
  const install = spyOn(grokInstall, "ensure").mockResolvedValue(binary);
  try {
    writeFileSync(binary, `#!/bin/sh\nprintf '%s' '${loginOutput}' >&2\n`, { mode: 0o700 });
    expect(await grokLogin(home.dir, {})).toEqual({ loginUrl });
  } finally {
    cancelGrok(home.dir);
    install.mockRestore();
    home.done();
  }
});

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

test("a Grok turn that says no cost has a price while none of its requests can have been a long one", () => {
  const worth = (usage: object, model = options.model) => {
    const driver = new AcpDriver(spec({ ...options, model }), undefined, classify);
    const now = { at: new Date(0).toISOString(), ms: 0 };
    const reply = (id: number, result: object) => driver.line(JSON.stringify({ jsonrpc: "2.0", id, result }), now)!;
    driver.start();
    reply(1, {});
    reply(2, {});
    reply(3, { sessionId: "session", configOptions: [{ id: "model", currentValue: model }, { id: "reasoning_effort", category: "thought_level", currentValue: "high" }] });
    driver.send("first", "test", "plain", now);
    const span = reply(4, { stopReason: "end_turn", _meta: { usage } }).events.flatMap((e) => ("Spans" in e ? e.Spans : [])).find((x) => x.kind === "run")!;
    const [row] = runRows({ startMs: 0, endMs: 1, m: null, p: null, kind: "agent", who: [], extra: span.extra! });
    return microOf(row!);
  };
  const beta = { inputTokens: 256_000, cachedReadTokens: 100_000, outputTokens: 1_000, modelCalls: 1 };
  expect(worth({ ...beta, inputTokens: 255_999 }, "grok-5-beta")).toBe(168_999);
  expect(worth(beta, "grok-5-beta")).toBe(338_000);
  expect(worth({ ...beta, inputTokens: 300_000 }, "grok-5-beta")).toBe(426_000);
  expect(worth({ ...beta, modelCalls: 2 }, "grok-5-beta")).toBeUndefined();
  const tokens = { inputTokens: 200_000, outputTokens: 1_000, cachedReadTokens: 0 };
  expect(worth({ ...tokens, inputTokens: 199_999 })).toBe(405_998);
  // From there on they can: one of 190,000 and one of 210,000 aren't worth what two of 200,000 are.
  expect(worth(tokens)).toBeUndefined();
  expect(worth({ ...tokens, cachedReadTokens: 150_000 })).toBeUndefined();
  expect(worth({ ...tokens, inputTokens: 400_000, modelCalls: 2 })).toBeUndefined();
  // What xAI says it cost wins, unless it knows only a part.
  expect(worth({ ...tokens, costUsdTicks: 5_000_000_000 })).toBe(500_000);
  expect(worth({ ...tokens, costUsdTicks: 5_000_000_000, costIsPartial: true })).toBeUndefined();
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

test("Grok 5 Beta passes max on the command line and confirms it when ACP starts at low", () => {
  const model = "grok-5-beta";
  const levels = ["low", "medium", "high", "max"] as const;
  expect(effortsOf(model)).toEqual([...levels]);
  for (const effort of levels) {
    expect(args(`xai/${model}`, effort).slice(-6)).toEqual(["--model", model, "--reasoning-effort", effort, "agent", "stdio"]);
  }
  expect(args(model, "xhigh")).not.toContain("xhigh");
  const { exactReview: _, ...lead } = options;
  const driver = new AcpDriver(spec({ ...lead, model, effort: "max" }), undefined, classify);
  const now = { at: new Date(0).toISOString(), ms: 0 };
  const reply = (id: number, result: object) => driver.line(JSON.stringify({ jsonrpc: "2.0", id, result }), now)!;
  driver.start();
  reply(1, {});
  reply(2, {});
  driver.send("turn", "hello", "plain", now);
  const configOptions = (currentValue: string) => [
    { id: "model", currentValue: model },
    { id: "reasoning_effort", category: "thought_level", currentValue, options: levels.map(value => ({ value })) },
  ];
  expect(reply(3, { sessionId: "session", configOptions: configOptions("low") }).replies[0]).toMatchObject({
    method: "session/set_config_option", params: { configId: "reasoning_effort", value: "max" },
  });
  expect(reply(4, { configOptions: configOptions("max") }).replies[0]).toMatchObject({ method: "session/prompt" });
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

test("managed Grok Build receives the beta effort options even when the key lists only model IDs", async () => {
  const home = tempHome();
  const upstream = join(home.dir, "models.sock");
  const catalog = Bun.gzipSync(JSON.stringify({ data: [{ id: "grok-5-beta" }] }));
  const api = Bun.serve({ unix: upstream, fetch: () => new Response(catalog, { headers: { "content-encoding": "gzip", "content-type": "application/json" } }) });
  const authorization = "Bearer stand-in";
  const door = modelDoor(undefined, upstream, { header: "authorization", value: authorization, grok: true },
    () => ({ send: Promise.resolve(true), saved: Promise.resolve("saved") }));
  try {
    const response = await fetch(new URL("/v1/models", door.url), { headers: { authorization, "accept-encoding": "gzip, br, zstd, deflate" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [{ id: "grok-5-beta", reasoning_efforts: ["low", "medium", "high", "max"] }] });
  } finally {
    door.stop(true);
    api.stop(true);
    home.done();
  }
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
