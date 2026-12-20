import { expect, test } from "bun:test";
import { catalogOf, companyOf, defaultEnabled, modelKey } from "../../src/shared/ai_models.ts";
import { args, grokModel, spec, spawnEnv } from "../../src/node/runner/grok_spec.ts";
import { AcpDriver, ruleName } from "../../src/node/runner/host/acp.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { grokRelay } from "../../src/node/runner/host/grok_relay.ts";

const auth = { kind: "key" as const, key: "workspace-key" };
const launch = spec({
  cwd: "/work", addDirs: [], mcpConfig: JSON.stringify({ mcpServers: { fleetd: { command: "fleetd", args: ["agent-mcp"] } } }),
  model: "grok-4.7", effort: "high", auth, systemPrompt: "Only use fleetd agents.", exactReview: true,
  approval: false, deny: [], allow: [], ask: [], stateFile: "grok-session",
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
  const options = (currentValue: string) => [{ id: "model", currentValue, options: [{ value: "grok-4.7" }] }];
  expect(line({ id: 3, result: { sessionId: "session", configOptions: options("grok-4.6") } }).replies[0]).toMatchObject({ method: "session/set_config_option", params: { value: "grok-4.7" } });
  line({ id: 4, result: { configOptions: options("grok-4.7") } });
  expect(JSON.stringify(driver.send("first", "test", "plain", now).replies)).toContain("Only use fleetd agents.");
  const usage = { inputTokens: 123, outputTokens: 12, cachedReadTokens: 22 };
  expect(line({ id: 5, result: { stopReason: "end_turn", _meta: { usage } } }).events.at(-1)).toMatchObject({ RunEnded: { usage: { inputTokens: 123, cacheReadInputTokens: 22, outputTokens: 12 } } });
  driver.send("second", "next", "plain", now);
  const error = { code: -32003, message: "Rate limited", data: "API error (status 429 Too Many Requests): Rate limit exceeded, retry after 60s" };
  expect(line({ id: 6, error }).events.at(-1)).toMatchObject({ RunEnded: { outcome: { Failed: { class: "rate_limit", resetAt: new Date(60_000).toISOString() } } } });
  expect(ruleName({ rawInput: { variant: "MCPTool", tool_name: "fleetd__report", tool_input: {} } })[0]).toBe("mcp__fleetd__report");
});

test("only the session relay gets the workspace key, and a replacement can't go to the previous endpoint", async () => {
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.get("authorization") !== `Bearer ${auth.key}`) return new Response(null, { status: 401 });
    return Response.json(await request.json());
  } });
  const endpoint = `http://127.0.0.1:${api.port}/v1`;
  const env = spawnEnv({ XAI_API_KEY: "other", GROK_MODELS_LIST_URL: "https://wrong.example" }, { ...auth, endpoint }, "/session/grok");
  let saved = { endpoint, value: auth.key };
  const relay = grokRelay(launch, env, undefined, undefined, () => saved);
  const send = (model: string) => fetch(`${relay.url}/responses`, { method: "POST", headers: { authorization: `Bearer ${env.XAI_API_KEY}` }, body: JSON.stringify({ model }) });
  try {
    expect(JSON.stringify(env)).not.toContain(auth.key);
    expect(env.GROK_MODELS_LIST_URL).toBeUndefined();
    expect(await (await send("grok-4.7")).json()).toMatchObject({ reasoning: { effort: "high" } });
    expect((await send("another")).status).toBe(400);
    saved = { endpoint: "https://elsewhere.example", value: "replacement" };
    expect((await send("grok-4.7")).status).toBe(401);
  } finally {
    relay.stop();
    api.stop(true);
  }
});
