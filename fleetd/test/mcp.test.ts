import { afterAll, expect, test } from "bun:test";
import { McpClient } from "../src/cli/mcp_client.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { MAX_SESSIONS_PER_KEY, type McpEndpoint } from "../src/hub/mcp/endpoint.ts";
import { build } from "../src/hub/serve/index.ts";
import { hubHome, insertKey } from "./helpers.ts";

const home = hubHome();
const { hub, tools } = build(home.dir, { host: "127.0.0.1", port: 0 });
tools.add("hub_info", () => ({ version: "9.9.9" }) as never);
const server = serve(hub, tools, 0);
const url = `http://127.0.0.1:${server.port}/mcp`;
afterAll(async () => {
  await stop(server);
  hub.db.close();
  home.done();
});

const reader = insertKey(hub.db, [{ role: "read", machines: "*" }], "reader");
const JSON_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

const post = (key: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, ...JSON_HEADERS, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function connect(key: string, protocolVersion = "2025-06-18") {
  const init = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "t", version: "0" } } };
  const reply = await post(key, init);
  expect(reply.status).toBe(200);
  const session = reply.headers.get("mcp-session-id") ?? "";
  const body = (await reply.json()) as { result: Record<string, unknown> };
  const rpc = async (method: string, params: unknown = {}, headers: Record<string, string> = {}) => {
    const res = await post(key, { jsonrpc: "2.0", id: 1, method, params }, { "mcp-session-id": session, ...headers });
    return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as Record<string, any> };
  };
  const call = async (name: string, args: unknown) => {
    const { body } = await rpc("tools/call", { name, arguments: args });
    const result = body.result;
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    return { isError: result.isError as boolean, value: result.structuredContent };
  };
  return { session, init: body.result, headers: reply.headers, rpc, call };
}

test("the transport's refusals: method, media type, accept, parse errors, batches, sessions, protocol", async () => {
  const get = await fetch(url, { headers: { authorization: `Bearer ${reader}` } });
  expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
  expect((await post(reader, "{}", { "content-type": "text/plain" })).status).toBe(415);
  expect((await post(reader, "{}", { "content-type": "Application/JSON; charset=utf-8", accept: "*/*" })).status).toBe(400);
  expect((await post(reader, "{}", { accept: "application/json" })).status).toBe(406);
  const parse = await post(reader, "{nope");
  expect([parse.status, await parse.json()]).toEqual([200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error", _tag: "ParseError" } }]);
  expect((await post(reader, [{ jsonrpc: "2.0", id: 1, method: "ping" }])).status).toBe(400);
  const noSession = await post(reader, { jsonrpc: "2.0", id: 2, method: "ping" });
  expect([noSession.status, ((await noSession.json()) as any).error.message]).toEqual([
    400,
    "MCP-Session-Id header is required; send initialize to start a session",
  ]);
  expect((await post(reader, { jsonrpc: "2.0", id: 2, method: "ping" }, { "mcp-session-id": "gone" })).status).toBe(404);

  const mcp = await connect(reader);
  const unsupported = await mcp.rpc("ping", {}, { "mcp-protocol-version": "2020-01-01" });
  expect([unsupported.status, unsupported.body.error]).toEqual([
    400,
    { code: -32022, message: "Unsupported protocol version '2020-01-01'", data: { supported: ["2025-11-25", "2025-06-18", "2025-03-26"], requested: "2020-01-01" } },
  ]);
  const mismatch = await mcp.rpc("ping", {}, { "mcp-protocol-version": "2025-03-26" });
  expect([mismatch.status, mismatch.body.error]).toEqual([
    400,
    { code: -32020, message: "MCP-Protocol-Version header '2025-03-26' does not match negotiated protocol version '2025-06-18'" },
  ]);
  const note = await post(reader, { jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-session-id": mcp.session });
  expect([note.status, note.headers.get("mcp-protocol-version"), await note.text()]).toEqual([202, "2025-06-18", ""]);
});

test("a key keeps a bounded number of sessions: opening one more closes its least recently used, never another key's", async () => {
  const mine = insertKey(hub.db, [{ role: "read", machines: "*" }], "opens many");
  const other = await connect(insertKey(hub.db, [{ role: "read", machines: "*" }], "opens one"));
  const endpoint = hub.area("mcp", (): McpEndpoint => {
    throw new Error("the first request made the endpoint");
  });
  const before = endpoint.sessionCount();
  const ping = async (session: string, key = mine) => (await post(key, { jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-session-id": session })).status;
  const sessions: string[] = [];
  for (let i = 0; i < MAX_SESSIONS_PER_KEY; i++) sessions.push((await connect(mine)).session);
  // All of them live, and the oldest just used.
  expect(await ping(sessions[0]!)).toBe(200);
  const extra = (await connect(mine)).session;
  // The one it used longest ago is gone (404: a client starts a new session); the rest carry on.
  expect(await ping(sessions[1]!)).toBe(404);
  expect(await Promise.all([sessions[0]!, sessions[2]!, sessions.at(-1)!, extra].map((s) => ping(s)))).toEqual([200, 200, 200, 200]);
  expect((await other.rpc("ping")).status).toBe(200);
  // However many it opens, it holds no more than that.
  for (let i = 0; i < MAX_SESSIONS_PER_KEY * 3; i++) await connect(mine);
  expect(endpoint.sessionCount()).toBe(before + MAX_SESSIONS_PER_KEY);
});

// A command that stays open (`fleetd init --step` at a prompt, `steer --wait`) shares its key with every one-shot
// `fleetd status` run meanwhile, each a session of its own.
test("the CLI's client carries on in a new session when the workspace has closed its own", async () => {
  const key = insertKey(hub.db, [{ role: "read", machines: "*" }], "the CLI's");
  const waiting = await McpClient.connect(`http://127.0.0.1:${server.port}`, key, "fleetd-test", 5_000);
  expect((await waiting.callTool("hub_info", {}, 5_000)).body).toEqual({ version: "9.9.9" });
  for (let i = 0; i < MAX_SESSIONS_PER_KEY; i++) await connect(key);
  expect(await waiting.callTool("hub_info", {}, 5_000)).toEqual({ isError: false, body: { version: "9.9.9" } });
  expect(await waiting.callTool("hub_info", {}, 5_000)).toEqual({ isError: false, body: { version: "9.9.9" } });
});
