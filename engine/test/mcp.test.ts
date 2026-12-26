// `/mcp` on the wire, as the hub's endpoint answers: statuses, JSON-RPC errors, and a session that is no instance's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../src/instance.ts";
import { BASE_DOMAIN, database, instance, key, mcpClient, type TestDb, team, stopCluster } from "./harness.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let secret: string;
let client: Awaited<ReturnType<typeof mcpClient>>;

beforeAll(async () => {
  db = await database();
  const a = await team(db, "a");
  await team(db, "b");
  secret = await key(db, a, "agent", { role: "operate" });
  one = await instance(db, "one");
  two = await instance(db, "two");
  client = await mcpClient([one.httpPort, two.httpPort], "a", secret);
});
afterAll(() => stopCluster(db, one, two));

const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const raw = (init: RequestInit & { headers?: Record<string, string> }, teamName = "a", bearer: string | null = secret) =>
  fetch(`http://127.0.0.1:${one.httpPort}/mcp`, { method: "POST", ...init, headers: { Host: `${teamName}.${BASE_DOMAIN}`, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...HEADERS, ...init.headers } });
const initialize = (protocolVersion: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion } });
const answer = async (response: Response) => [response.status, await response.json()];

test("no key, or another team's, is unauthorized before anything else", async () => {
  expect((await raw({ body: initialize("2025-06-18") }, "a", null)).status).toBe(401);
  expect((await raw({ body: initialize("2025-06-18") }, "b")).status).toBe(401);
  expect((await raw({ method: "GET" }, "a", "fld_nope")).status).toBe(401);
});

test("initialize agrees a protocol and gives a session any instance takes", async () => {
  expect(client.opened.status).toBe(200);
  expect(client.opened.headers.get("mcp-protocol-version")).toBe("2025-06-18");
  expect(await client.opened.json()).toEqual({
    jsonrpc: "2.0",
    id: 0,
    result: { protocolVersion: "2025-06-18", capabilities: { logging: {}, tools: { listChanged: true }, completions: {} }, serverInfo: { name: "fleetd", version: "dev" } },
  });
  // A version nobody speaks gets the newest.
  const newest = await raw({ body: initialize("1999-01-01") });
  expect(newest.headers.get("mcp-protocol-version")).toBe("2025-11-25");
  // The client's requests go to the two instances in turn: the session opened on one is the other's too.
  expect(await client.rpc("ping")).toEqual({ jsonrpc: "2.0", id: 1, result: {} } as never);
  expect(await client.rpc("ping")).toEqual({ jsonrpc: "2.0", id: 2, result: {} } as never);

  const ping = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" });
  expect(await answer(await raw({ body: initialize("2025-06-18"), headers: client.session }))).toEqual([
    400,
    { jsonrpc: "2.0", id: 1, error: { code: -32600, message: "initialize must not include an MCP-Session-Id header", _tag: "InvalidRequest" } },
  ]);
  expect(await answer(await raw({ body: ping }))).toEqual([
    400,
    { jsonrpc: "2.0", id: 7, error: { code: -32600, message: "MCP-Session-Id header is required; send initialize to start a session", _tag: "InvalidRequest" } },
  ]);
  expect((await raw({ body: ping, headers: { "mcp-session-id": "made-up" } })).status).toBe(404);
  expect(await answer(await raw({ body: ping, headers: { ...client.session, "mcp-protocol-version": "2025-03-26" } }))).toEqual([
    400,
    { jsonrpc: "2.0", id: 7, error: { code: -32020, message: "MCP-Protocol-Version header '2025-03-26' does not match negotiated protocol version '2025-06-18'" } },
  ]);
  expect(await answer(await raw({ body: ping, headers: { ...client.session, "mcp-protocol-version": "1999-01-01" } }))).toEqual([
    400,
    { jsonrpc: "2.0", id: 7, error: { code: -32022, message: "Unsupported protocol version '1999-01-01'", data: { supported: ["2025-11-25", "2025-06-18", "2025-03-26"], requested: "1999-01-01" } } },
  ]);
  const notified = await raw({ body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), headers: client.session });
  expect([notified.status, await notified.text()]).toEqual([202, ""]);
});
