// The MCP endpoint at /mcp: Streamable HTTP with JSON responses only (POST; no
// GET stream, no DELETE), a static tool list, and the caller's bearer checked on every request, with the wire
// behaviour older hubs had (Effect's `McpServer.layerHttp`): sessions from `initialize`, protocol negotiation, 202 for
// notifications, and the same JSON-RPC errors. Bodies go out with their keys sorted, as serde_json writes them.
import schemaText from "../../../../app/desktop/src/shared/contracts/schema/McpTools.json" with { type: "text" };
import { APP_ONLY, TOOLS, type ToolName } from "../api/tool_roles.ts";
import { VERSION } from "../../shared/version.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { DESCRIPTIONS } from "./descriptions.ts";
import {
  callResult,
  empty,
  INSTRUCTIONS,
  inputSchema,
  isObject,
  type JsonObject,
  jsonResponse,
  PROTOCOL_HEADER,
  PROTOCOLS,
  rpcError,
  SESSION_HEADER,
  sortedJson,
} from "./rpc.ts";
import { contractSchema } from "../../shared/contract_schema.ts";

export { clip, INSTRUCTIONS, inputSchema, invalidInput, PROTOCOLS, sortedJson } from "./rpc.ts";

/** The tools/list result, built from the registry: the described tools in the table's order, then the rest sorted. */
export function toolsList(tools: Registry): { tools: JsonObject[] } {
  // The shared defs a tool's input reaches are joined in, so a client gets the same self-contained schema.
  const doc = contractSchema<JsonObject>(schemaText);
  const described = new Map(DESCRIPTIONS);
  const names: string[] = DESCRIPTIONS.map(([n]) => n).filter((n) => tools.has(n));
  const rest = tools
    .names()
    .filter((n) => !names.includes(n))
    .sort();
  names.push(...rest);
  return {
    tools: names.filter(name => !APP_ONLY.has(name)).map((name) => ({
      name,
      description: described.get(name) ?? "",
      inputSchema: inputSchema(doc, name),
      // Effect's MCP server fills in the hints it isn't given with these values.
      annotations: {
        readOnlyHint: TOOLS[name as ToolName]?.scope === "read",
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    })),
  };
}

/**
 * The sessions one key keeps at once. There is no DELETE and a session never ends by itself, so a key that keeps
 * opening them would grow the workspace's memory for its whole life: past this, the key's least recently used session
 * closes instead. Its next request gets 404, at which a client starts a new session (as `fleetd mcp` and the CLI's own client do).
 */
export const MAX_SESSIONS_PER_KEY = 32;

/** The tools/list result and the sessions `initialize` opened, for the hub's life (there is no DELETE). */
export class McpEndpoint {
  private list: { tools: JsonObject[] } | undefined;
  /** The list as sent, serialized once: it is the largest answer /mcp gives. */
  private listJson: string | undefined;
  /** Session id → negotiated protocol, and the key that opened it. */
  private readonly sessions = new Map<string, { protocol: string; keyId: string }>();
  /** Each key's open sessions, the least recently used first. */
  private readonly byKey = new Map<string, Set<string>>();

  constructor(private readonly tools: Registry) {}

  /** The sessions open now, every key's together. */
  sessionCount(): number {
    return this.sessions.size;
  }

  /** A new session of `keyId`'s; its least recently used ones make way past MAX_SESSIONS_PER_KEY. */
  private open(keyId: string, protocol: string): string {
    const mine = this.byKey.get(keyId) ?? new Set<string>();
    this.byKey.set(keyId, mine);
    for (const oldest of mine) {
      if (mine.size < MAX_SESSIONS_PER_KEY) break;
      mine.delete(oldest);
      this.sessions.delete(oldest);
    }
    const session = crypto.randomUUID();
    mine.add(session);
    this.sessions.set(session, { protocol, keyId });
    return session;
  }

  /** The session's protocol, and the session now its key's most recently used; undefined when there is none. */
  private use(session: string): string | undefined {
    const found = this.sessions.get(session);
    if (found === undefined) return undefined;
    const theirs = this.byKey.get(found.keyId);
    if (theirs?.delete(session)) theirs.add(session);
    return found.protocol;
  }

  /** Built on first use, once every module has registered its tools. */
  toolsList(): { tools: JsonObject[] } {
    this.list ??= toolsList(this.tools);
    return this.list;
  }

  /** One request to /mcp from an already verified caller. */
  async handle(hub: Hub, caller: Caller, req: Request): Promise<Response> {
    if (req.method !== "POST") return empty(405, { allow: "POST" });
    const type = req.headers.get("content-type");
    if (!type || type.split(";")[0]?.trim().toLowerCase() !== "application/json") return empty(415);
    const accept = req.headers.get("accept") ?? "";
    if (!(accept.includes("*/*") || (accept.includes("application/json") && accept.includes("text/event-stream")))) {
      return empty(406);
    }
    let message: unknown;
    try {
      message = JSON.parse(await req.text());
    } catch {
      return jsonResponse(200, rpcError(null, -32700, "Parse error", "ParseError"));
    }
    // Batches were removed from the protocol; Effect answers them with a bare 400.
    if (message === null || typeof message !== "object" || Array.isArray(message)) return empty(400);
    const rpc = message as JsonObject;
    const id = "id" in rpc ? (rpc.id ?? null) : undefined;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const sessionId = req.headers.get(SESSION_HEADER);

    if (method === "initialize") {
      if (sessionId !== null) {
        return jsonResponse(
          400,
          rpcError(id ?? null, -32600, "initialize must not include an MCP-Session-Id header", "InvalidRequest"),
        );
      }
      const params = rpc.params;
      const requested = isObject(params ?? null) ? (params as JsonObject).protocolVersion : undefined;
      const protocol = PROTOCOLS.find((p) => p === requested) ?? PROTOCOLS[0];
      const session = this.open(caller.keyId, protocol);
      const result = {
        protocolVersion: protocol,
        capabilities: { logging: {}, tools: { listChanged: true }, completions: {} },
        serverInfo: { name: "fleetd", version: VERSION },
        instructions: INSTRUCTIONS,
      };
      return jsonResponse(
        200,
        { jsonrpc: "2.0", id: id ?? null, result },
        { [PROTOCOL_HEADER]: protocol, [SESSION_HEADER]: session },
      );
    }

    if (sessionId === null) {
      return jsonResponse(
        400,
        rpcError(id ?? null, -32600, "MCP-Session-Id header is required; send initialize to start a session", "InvalidRequest"),
      );
    }
    const protocol = this.use(sessionId);
    if (protocol === undefined) return empty(404);
    const asked = req.headers.get(PROTOCOL_HEADER);
    if (asked !== null) {
      if (!(PROTOCOLS as readonly string[]).includes(asked)) {
        return jsonResponse(400, {
          jsonrpc: "2.0",
          id: id ?? null,
          error: {
            code: -32022,
            message: `Unsupported protocol version '${asked}'`,
            data: { supported: PROTOCOLS, requested: asked },
          },
        });
      }
      if (asked !== protocol) {
        const text = `MCP-Protocol-Version header '${asked}' does not match negotiated protocol version '${protocol}'`;
        return jsonResponse(400, rpcError(id ?? null, -32020, text));
      }
    }
    // A notification (notifications/initialized, cancelled, …) or a client response: nothing to answer.
    if (id === undefined) return empty(202, { [PROTOCOL_HEADER]: protocol });
    const params = rpc.params ?? null;
    let body: unknown;
    switch (method) {
      case "ping":
      case "logging/setLevel":
        body = { jsonrpc: "2.0", id, result: {} };
        break;
      case "tools/list":
        this.listJson ??= sortedJson(this.toolsList());
        // `id`, `jsonrpc`, `result`: the sorted order, written by hand around the list serialized once.
        return new Response(`{"id":${sortedJson(id)},"jsonrpc":"2.0","result":${this.listJson}}`, {
          status: 200,
          headers: { "content-type": "application/json", [PROTOCOL_HEADER]: protocol },
        });
      case "resources/list":
        body = { jsonrpc: "2.0", id, result: { resources: [] } };
        break;
      case "resources/templates/list":
        body = { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
        break;
      case "prompts/list":
        body = { jsonrpc: "2.0", id, result: { prompts: [] } };
        break;
      case "tools/call": {
        const name = isObject(params) && typeof params.name === "string" ? params.name : undefined;
        if (name === undefined) {
          body = rpcError(id, -32602, "Invalid method parameters", "InvalidParams");
          break;
        }
        if (APP_ONLY.has(name)) {
          body = rpcError(id, -32602, `Tool '${name}' not found`);
          break;
        }
        const input = isObject(params) ? (params.arguments ?? null) : null;
        const outcome = await this.tools.call(hub, caller, name, input);
        body =
          "error" in outcome && outcome.error.kind === "unknown"
            ? rpcError(id, -32602, `Tool '${name}' not found`)
            : { jsonrpc: "2.0", id, result: callResult(name, outcome) };
        break;
      }
      case "completion/complete":
        body = rpcError(id, -32602, "Invalid method parameters", "InvalidParams");
        break;
      default:
        body = rpcError(id, -32601, `Method not found: ${method}`, "MethodNotFound");
    }
    return jsonResponse(200, body, { [PROTOCOL_HEADER]: protocol });
  }
}
