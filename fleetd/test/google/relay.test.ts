// The Google connection in an agent's session: the relay serves the fixed tools itself, hands each call to the hub and
// never holds a key, a token or an address; what a lead may use unasked is the reads and the plain writes.
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { Relay } from "../../src/cli/mcp_relay.ts";
import { GOOGLE_TOOLS } from "../../src/hub/google/tools.ts";
import { launchRules, toolPolicy, verdict } from "../../src/hub/integrations/policy.ts";
import { keep, kept, sessionConfig } from "../../src/node/actions/mcp.ts";
import { googleTool, relayCall } from "../../src/node/actions/mcp_relay.ts";
import { relayServer } from "../../src/node/sessions/index.ts";
import type { McpServer } from "../../src/shared/contracts.ts";
import { tempHome } from "../helpers.ts";

type Json = Record<string, unknown>;
const home = tempHome();
afterAll(() => home.done());

const transport = { type: "http", url: "https://workspace.google.com/" } as const;
const dir = join(home.dir, "sessions", "th-1");
keep(dir, {
  role: "lead",
  config: { userServers: false, servers: [{ name: "google", secrets: { kind: "global" }, roles: { lead: true, writers: true, reviewers: true }, transport, env: [], headers: [], oauth: true, provider: "composio" }] },
});

/** The relay with a node whose `google_tool` is `answer`. */
function relay(answer: (call: Json) => Promise<Json>) {
  const out: Json[] = [];
  const asked: { call: Json; timeoutMs?: number }[] = [];
  const r = new Relay("google", {
    node: async (call, timeoutMs) => {
      if (call.op !== "google_tool") return relayCall(home.dir, "th-1", call, async () => ({}));
      asked.push({ call, timeoutMs });
      return answer(call);
    },
    fetch: async () => {
      throw new Error("the relay reached the network");
    },
    write: async (line) => void out.push(JSON.parse(line) as Json),
    log: () => {},
    timeoutMs: 5_000,
  });
  return { r, out, asked, last: () => out.at(-1)! };
}
const call = (name: string, args: Json) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
const textOf = (m: Json) => ((m.result as Json).content as { text: string }[])[0]!.text;

test("a session reaches Google through the relay alone, with no address or header of its own", async () => {
  const config = await sessionConfig(home.dir, kept(dir), undefined, "th-1", relayServer(["/opt/fleetd"], "/n/node.sock", "th-1"));
  expect(JSON.parse(config.json).mcpServers).toEqual({
    google: { type: "stdio", command: "/opt/fleetd", args: ["mcp-relay", "--server", "google"], env: { FLEETD_NODE_SOCK: "/n/node.sock", FLEETD_THREAD_ID: "th-1" } },
  });
  expect(config.secrets).toEqual([]);
});

test("the relay lists the fixed tools and passes a call and its answer on", async () => {
  const t = relay(async () => ({ content: [{ type: "text", text: "3 mails" }] }));
  await t.r.deliver({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  expect(t.last()).toMatchObject({ id: 1, result: { capabilities: { tools: {} } } });
  await t.r.deliver({ jsonrpc: "2.0", method: "notifications/initialized" });
  expect(t.out.length).toBe(1);
  await t.r.deliver({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  expect(((t.last().result as Json).tools as { name: string }[]).map((x) => x.name)).toEqual(GOOGLE_TOOLS.map((x) => x.name));
  await t.r.deliver(call("gmail_search", { query: "is:unread" }));
  expect(textOf(t.last())).toBe("3 mails");
  expect(t.asked[0]?.call).toEqual({ op: "google_tool", server: "google", tool: "gmail_search", arguments: { query: "is:unread" } });
  await t.r.deliver({ jsonrpc: "2.0", id: 9, method: "resources/list" });
  expect(t.last()).toMatchObject({ id: 9, error: { code: -32601 } });
});

test("with an address, what the server and each tool say is whose Google it is, and a call carries it", async () => {
  const at = join(home.dir, "sessions", "th-2");
  const server = (name: string, account: string) => ({ name, account, secrets: { kind: "global" as const }, roles: { lead: true, writers: true, reviewers: true }, transport, env: [], headers: [], oauth: true as const, provider: "composio" });
  keep(at, { role: "lead", config: { userServers: false, servers: [server("google", "ann@example.com"), server("google-2", "work@example.com")] } });
  /** What the node hands the hub. */
  const hub: Json[] = [];
  const node = { home: home.dir, area: () => ({ leadCall: async (_op: string, asked: Json) => (hub.push(asked), { result: { content: [{ type: "text", text: "3 mails" }] } }) }) } as never;
  for (const [name, account] of [["google", "ann@example.com"], ["google-2", "work@example.com"]] as const) {
    const out: Json[] = [];
    const r = new Relay(name, {
      node: async (call) => (call.op === "google_tool" ? googleTool(node, "th-2", call) : relayCall(home.dir, "th-2", call, async () => ({}))),
      fetch: async () => Promise.reject(new Error("the relay reached the network")),
      write: async (line) => void out.push(JSON.parse(line) as Json),
      log: () => {},
      timeoutMs: 5_000,
    });
    await r.deliver({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect((out.at(-1)!.result as Json).instructions).toContain(`This is the Google account ${account}`);
    await r.deliver({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (out.at(-1)!.result as Json).tools as { name: string; description: string }[];
    expect(tools.length).toBe(GOOGLE_TOOLS.length);
    expect(tools.filter((x) => !x.description.startsWith(`${account}: `))).toEqual([]);
    await r.deliver(call("gmail_search", { query: "is:unread" }));
    expect(textOf(out.at(-1)!)).toBe("3 mails");
    expect(hub.at(-1)).toEqual({ server: name, tool: "gmail_search", arguments: { query: "is:unread" }, account });
  }
});

test("a refusal reaches the agent as an error; a send cut short says it may have gone", async () => {
  const no = relay(async () => ({ content: [{ type: "text", text: "This needs an approval first." }], isError: true }));
  await no.r.deliver(call("gmail_send", {}));
  expect(no.last()).toMatchObject({ result: { isError: true } });
  const cut = relay(() => Promise.reject("the hub is offline"));
  await cut.r.deliver(call("gmail_send", {}));
  expect(textOf(cut.last())).toContain("may or may not have been done");
  await cut.r.deliver(call("gmail_search", {}));
  expect(textOf(cut.last())).toContain("Try again in a minute");
});

const server = { scope: { kind: "global" }, name: "google", enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport, provider: "composio", updatedAt: "" } as unknown as McpServer;

test("reads and plain writes run unasked; what sends, shares or deletes asks; nothing else is there", () => {
  const { allowed, disallowed } = launchRules([server]);
  expect(allowed).toContain("mcp__google__gmail_search");
  expect(allowed).toContain("mcp__google__gmail_draft");
  // Never the whole server, which would let each of its tools through.
  expect(allowed).not.toContain("mcp__google");
  const asks = ["gmail_send", "gmail_reply", "gmail_send_draft", "calendar_create_event", "calendar_update_event", "calendar_delete_event", "drive_share"];
  expect(GOOGLE_TOOLS.map((t) => t.name).filter((n) => toolPolicy(server, n) !== "read")).toEqual(asks);
  for (const n of asks) expect(allowed).not.toContain(`mcp__google__${n}`);
  expect(disallowed).toEqual([]);
  expect(toolPolicy(server, "gmail_delete")).toBe("blocked");
  const said = (tool: string, input: Json) => verdict(`mcp__google__${tool}`, input, [server]);
  expect(said("gmail_search", { query: "x" })).toEqual({ allow: true });
  expect(said("gmail_send", { to: ["a@example.com"], subject: "Hi", body: "Hi" })).toHaveProperty("ask");
  expect(said("calendar_create_event", { title: "Lunch" })).toEqual({ allow: true });
  expect(said("calendar_create_event", { title: "Lunch", guests: ["a@example.com"] })).toHaveProperty("ask");
  expect(said("gmail_delete", {})).toHaveProperty("block");
});
