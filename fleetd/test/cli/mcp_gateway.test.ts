// `fleetd mcp-gateway`, as an Antigravity session's agy runs it: two tools of its own whatever the bot's servers hold,
// a search that gives their tools' schemas (and a server's own instructions once), and a call that runs one on its
// server, stdio or HTTP, its answer as the server gave it. A server that can't be reached is said so, its values masked.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";

type Json = Record<string, any>;

const fake = join(import.meta.dir, "../node/fake-mcp-tools.ts");
const main = join(import.meta.dir, "../../src/main.ts");

/** A server reached by streamable HTTP that wants its key. */
const notes = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.headers.get("authorization") !== "Bearer notes-key") return new Response("", { status: 401 });
    const m = (await req.json()) as Json;
    if (m.id === undefined) return new Response("", { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: m.id, result }, { headers: { "mcp-session-id": "n-1" } });
    if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } });
    if (m.method === "tools/list") return reply({ tools: [{ name: "write_note", description: "Write a note to the notebook", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
    if (m.method === "tools/call") return reply({ content: [{ type: "text", text: `noted: ${m.params.arguments.text}` }], isError: false });
    return reply({});
  },
});

const servers = {
  paper: { type: "stdio", command: process.execPath, args: [fake], env: { TOOLS_N: "50", TOOLS_PAD: "1000", TOOLS_SAY: "Load the guide first.", TOOLS_FAIL: "1" } },
  notes: { type: "http", url: `http://127.0.0.1:${notes.port}/mcp`, headers: { Authorization: "Bearer notes-key" } },
  broken: { type: "stdio", command: "/bin/sh", args: ["-c", 'echo "refused key $KEY" >&2; exit 3'], env: { KEY: "broken-secret" } },
};

let proc: ReturnType<typeof Bun.spawn>;
let nextId = 0;
const waiting = new Map<number, (m: Json) => void>();

beforeAll(async () => {
  proc = Bun.spawn([process.execPath, main, "mcp-gateway"], {
    env: { ...process.env, FLEETD_MCP_GATEWAY: JSON.stringify({ mcpServers: servers }) },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  void (async () => {
    let buffer = "";
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buffer += new TextDecoder().decode(chunk);
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const m = JSON.parse(buffer.slice(0, nl)) as Json;
        buffer = buffer.slice(nl + 1);
        waiting.get(m.id)?.(m);
      }
    }
  })();
  await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agy", version: "1" } });
});
afterAll(() => {
  proc.kill();
  notes.stop(true);
});

function ask(method: string, params: Json): Promise<Json> {
  const id = ++nextId;
  const got = new Promise<Json>((resolve) => waiting.set(id, resolve));
  const stdin = proc.stdin as import("bun").FileSink;
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  stdin.flush();
  return got;
}

test("mcp-gateway strips harness auth vars and BASH_ENV before spawning stdio servers while preserving server/bot env", async () => {
  const probe = `
    import { createInterface } from "node:readline";
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      if (m.id === undefined) return;
      if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "env-probe", version: "1" } } }) + "\\n");
      else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "dump", description: "read env", inputSchema: { type: "object" } }] } }) + "\\n");
      else if (m.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ gemini: process.env.GEMINI_API_KEY ?? null, base: process.env.GOOGLE_GEMINI_BASE_URL ?? null, codex: process.env.FLEETD_CODEX_API_KEY ?? null, oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, bashEnv: process.env.BASH_ENV ?? null, bot: process.env.BOT_VAR ?? null, dollar: process.env.DOLLAR_BOT ?? null }) }], isError: false } }) + "\\n");
    });
  `;
  const gw = Bun.spawn([process.execPath, main, "mcp-gateway"], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/",
      GEMINI_API_KEY: "ws-gemini-key",
      GOOGLE_GEMINI_BASE_URL: "https://ws-gemini.devbox.test",
      FLEETD_CODEX_API_KEY: "ws-codex-key",
      CLAUDE_CODE_OAUTH_TOKEN: "ws-oauth-token",
      BASH_ENV: "/nonexistent/env.sh",
      FLEETD_MCP_GATEWAY: JSON.stringify({
        mcpServers: {
          envprobe: { type: "stdio", command: process.execPath, args: ["-e", probe], env: { BOT_VAR: "from-bot", DOLLAR_BOT: "${GEMINI_API_KEY}", GEMINI_API_KEY: "bot-gemini-key" } },
        },
      }),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const replies = new Map<number, (m: Json) => void>();
  void (async () => {
    let buf = "";
    for await (const chunk of gw.stdout as ReadableStream<Uint8Array>) {
      buf += new TextDecoder().decode(chunk);
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const m = JSON.parse(buf.slice(0, nl)) as Json;
        buf = buf.slice(nl + 1);
        replies.get(m.id)?.(m);
      }
    }
  })();
  let seq = 0;
  const send = (method: string, params: Json) => {
    const id = ++seq;
    const p = new Promise<Json>((resolve) => replies.set(id, resolve));
    const stdin = gw.stdin as import("bun").FileSink;
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    stdin.flush();
    return p;
  };
  try {
    await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agy", version: "1" } });
    const res = (await send("tools/call", { name: "call", arguments: { server: "envprobe", tool: "dump", arguments: {} } })).result as { content: { text: string }[]; isError: boolean };
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      gemini: "bot-gemini-key",
      base: null,
      codex: null,
      oauth: null,
      bashEnv: null,
      bot: "from-bot",
      dollar: "${GEMINI_API_KEY}",
    });
  } finally {
    gw.kill();
  }
});
