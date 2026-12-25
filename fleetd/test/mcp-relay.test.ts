// `fleetd mcp-relay` and the node's half of it, against a stand-in for a server that signs in with OAuth and whose
// tokens end whenever the test says (Paper's last 5 minutes): a session keeps the server past its token's life, never
// holds the token in its config or its output, and is told in plain words when the server can't be used.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Relay, serve } from "../src/cli/mcp_relay.ts";
import { keep, kept, sessionConfig } from "../src/node/actions/mcp.ts";
import { relayCall } from "../src/node/actions/mcp_relay.ts";
import { relayServer } from "../src/node/sessions/index.ts";
import { tempHome } from "./helpers.ts";

type Json = Record<string, unknown>;

/** A server reached by streamable HTTP that takes only the tokens it issued and hasn't ended. */
function standIn() {
  const s = { valid: new Set<string>(), sessions: new Set<string>(), down: false, n: 0, sessionN: 0, seen: [] as string[] };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (s.down) return new Response("busy", { status: 503 });
      const auth = req.headers.get("authorization") ?? "";
      s.seen.push(auth);
      if (!s.valid.has(auth.replace(/^Bearer /, ""))) return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } });
      if (req.method === "DELETE") return new Response("");
      const m = (await req.json()) as Json;
      if (m.method === "initialize") {
        const id = `s-${++s.sessionN}`;
        s.sessions.add(id);
        return Response.json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "1" } } }, { headers: { "mcp-session-id": id } });
      }
      if (!s.sessions.has(req.headers.get("mcp-session-id") ?? "")) return new Response("no such session", { status: 404 });
      if (m.id === undefined) return new Response("", { status: 202 });
      if (m.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "get_basic_info" }] } });
      // A tool's answer on an event stream, after a notification of its own.
      const body = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "working" } })}\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "a frame" }] } })}\n\n`;
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const issue = () => {
    const t = `pt-${++s.n}-${crypto.randomUUID()}`;
    s.valid.add(t);
    return t;
  };
  return { s, server, issue, url: `http://127.0.0.1:${server.port}/mcp`, endAll: () => s.valid.clear() };
}

const paper = standIn();
const home = tempHome();
afterAll(() => {
  paper.server.stop(true);
  home.done();
});

const SESSION = "th-1";
const dir = join(home.dir, "sessions", SESSION);
/** The node holds `token` as the server's header, as the hub's push leaves it in the node's secrets file. */
function hold(token: string | undefined, name = "paper") {
  mkdirSync(join(home.dir, "mcp-secrets", "projects"), { recursive: true });
  const servers = token === undefined ? {} : { [name]: { "header/Authorization": { value: `Bearer ${token}` } } };
  writeFileSync(join(home.dir, "mcp-secrets", "projects", "p1.json"), JSON.stringify({ servers }));
}
keep(dir, {
  role: "writer",
  config: {
    userServers: false,
    servers: [
      {
        name: "paper",
        secrets: { kind: "project", projectId: "p1" },
        roles: { lead: true, writers: true, reviewers: true },
        transport: { type: "http", url: paper.url },
        env: [],
        headers: [{ kind: "secret", name: "Authorization" }],
        oauth: true,
      },
    ],
  },
});

/** The hub's `mcp_oauth_renew` as a test drives it: renews (issuing a token the server takes, or one it turns away), or
 * says the sign-in is gone. */
const hub = { mode: "renew" as "renew" | "refused" | "signed_out", asks: [] as Json[] };
const ask = async (args: Json): Promise<Json> => {
  hub.asks.push(args);
  if (hub.mode === "signed_out" || args.refused) return { renewed: "signed_out", problem: "login.stand-in ended the sign-in (invalid_grant), so you need to sign in again." };
  hold(hub.mode === "renew" ? paper.issue() : `dead-${crypto.randomUUID()}`);
  return { renewed: "yes" };
};

function relay(name = "paper") {
  const out: Json[] = [];
  const lines: string[] = [];
  const r = new Relay(name, {
    node: (call) => relayCall(home.dir, SESSION, call, ask),
    fetch: (url, init) => fetch(url, init),
    write: async (line) => {
      lines.push(line);
      out.push(JSON.parse(line) as Json);
    },
    log: (line) => lines.push(line),
    timeoutMs: 5_000,
  });
  return { r, out, lines, last: () => out.at(-1)! };
}
const call = (id: number, name = "get_basic_info") => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
const textOf = (m: Json) => ((m.result as Json).content as { text: string }[])[0]!.text;

test("a session reaches a signed-in server through the relay, and its config holds no token", async () => {
  const token = paper.issue();
  hold(token);
  const config = await sessionConfig(home.dir, kept(dir), undefined, SESSION, relayServer(["/opt/fleetd"], "/n/node.sock", SESSION));
  expect(JSON.parse(config.json).mcpServers.paper).toEqual({
    type: "stdio",
    command: "/opt/fleetd",
    args: ["mcp-relay", "--server", "paper"],
    env: { FLEETD_NODE_SOCK: "/n/node.sock", FLEETD_THREAD_ID: SESSION },
  });
  expect(config.json).not.toContain(token);
  // Still masked in what the session reports.
  expect(config.secrets).toEqual([["paper.Authorization", `Bearer ${token}`]]);
});

test("the server stays usable past its token's life: each request takes the newest token, and a 401 renews it", async () => {
  hub.mode = "renew";
  hub.asks = [];
  hold(paper.issue());
  const { r, out, lines, last } = relay();
  await serve(
    r,
    (async function* () {
      yield JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "x" } } });
      yield JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
      yield JSON.stringify(call(1));
    })(),
  );
  expect(out[0]).toMatchObject({ id: 0, result: { serverInfo: { name: "stand-in" } } });
  expect(out.find((m) => m.id === 1)).toMatchObject({ result: { content: [{ text: "a frame" }] } });
  // The server's own notification on the tool's stream reaches claude too.
  expect(out.some((m) => m.method === "notifications/message")).toBe(true);

  // The hub renewed at half-life and the old token ended: the next call takes the new one, with nothing to renew.
  paper.endAll();
  hold(paper.issue());
  await r.deliver(call(2));
  expect(textOf(last())).toBe("a frame");
  expect(hub.asks).toEqual([]);

  // The token ended before the hub's renewal reached the machine: the 401 has it renewed now, and the call goes again.
  paper.endAll();
  await r.deliver(call(3));
  expect(last()).toMatchObject({ id: 3, result: { content: [{ text: "a frame" }] } });
  expect(hub.asks).toEqual([{ server: "paper", fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) }]);

  // A session the server forgot is started again, and the call goes through.
  paper.s.sessions.clear();
  await r.deliver(call(4));
  expect(last()).toMatchObject({ id: 4, result: { content: [{ text: "a frame" }] } });

  // No token in anything claude reads.
  expect(lines.join("\n")).not.toContain("pt-");
});
