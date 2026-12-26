// `/mcp` as the hub answers it (its hub/mcp/endpoint.ts and hub/api/registry.ts), for the tools that are here so
// far. The tools' names, roles, descriptions, schemas and input decoding are the hub's own
// (fleetd/tools, imported), and so are the JSON-RPC's protocols, headers, schemas and answers' shapes
// (fleetd/hub/mcp/rpc). The endpoint's handler holds the hub's sessions in memory and calls its registry, so it is
// written again here, status for status and word for word.
//
// Where it differs from the hub:
// - A session is nothing an instance keeps. The hub remembers each session's protocol in memory; here the session
//   id carries it (`<protocol>.<uuid>`), so the next request can go to any instance. The key is checked on every
//   request either way.
// - The tools are those the areas declare (src/registry.ts); a call goes through src/call.ts.
// - The two sign-in tools describe the browser check of a service of many teams. Only a self-hosted app calls oauth_finish.
// - A tool that isn't here yet isn't listed, and a call to it answers as the hub answers an unknown tool.
// - `initialize` carries no instructions: the hub's tell a lead to call tools that aren't here yet.
// - A key may have tools of its own (src/plugs/frame.ts `ownTools`: an outside app's connection), and sees no other.
// - It also speaks 2026-07-28, which the hub doesn't yet: a request whose `_meta` carries its protocol version (or
//   whose MCP-Protocol-Version header names no session-era version, sent with no session) is served on its own, with
//   no initialize and no session (`stateless` below). Claude, ChatGPT and other apps that sign in to the service
//   may speak either.
import { randomUUID } from "node:crypto";
import { empty, inputSchema, isObject, type Json, type JsonObject, jsonResponse as json, PROTOCOL_HEADER, PROTOCOLS, rpcError, SESSION_HEADER, sortedJson } from "fleetd/hub/mcp/rpc";
import { SCHEMAS, TOOL_LIST, type ToolName } from "fleetd/tools";
import type { Caller, Service } from "./area.ts";
import { isUuid } from "./db.ts";
import { builtFrom, ownTools } from "./plugs/frame.ts";
import { REVIEW_AMEND } from "./train/planned.ts";

export type Mcp = (team: string, caller: Caller, request: Request) => Promise<Response>;

const SIGN_IN_DESCRIPTIONS: Partial<Record<ToolName, string>> = {
  mcp_oauth_start: "Human keys only. Sign in to a saved HTTP or SSE server with OAuth. If needsClient is returned, register a client with redirectUri and try again with client.clientId and any secret sealed to needsClient.boxPubKey. Open authorizeUrl in the person's own browser. Only the person who started the sign-in can finish it while signed in to fleetd in this workspace. Check the server's oauth status with mcp_servers_get.",
  google_connect: "Human keys only. Connect a Google account to this workspace: another one, or with server the one to sign in to again. Open the returned url in the person's own browser. Only the person who pressed Connect can finish it while signed in to fleetd in this workspace. Check the oauth status of the server it returns with mcp_servers_get. Use mcp_server_remove to disconnect it.",
};

export function mcp(service: Service): Mcp {
  /** The tools/list result, in the hub's order, made once, and serialized once. */
  const makeTools = () => ({
    tools: TOOL_LIST.filter((tool) => String(tool.name) !== REVIEW_AMEND && service.registry.tools.has(tool.name)).map((tool) => ({
      name: tool.name,
      description: SIGN_IN_DESCRIPTIONS[tool.name] ?? tool.description,
      inputSchema: inputSchema(SCHEMAS as JsonObject, tool.name),
      annotations: { readOnlyHint: tool.scope === "read", destructiveHint: true, idempotentHint: false, openWorldHint: false },
    })),
  });
  let tools: ReturnType<typeof makeTools> | undefined;
  const toolsValue = () => (tools ??= makeTools());
  let listed: string | undefined;
  let statelessList: string | undefined;
  /** A tool call as the caller may make it: a key with tools of its own reaches those only, every era alike. */
  const callTool = async (team: string, caller: Caller, name: string, input: Json) => {
    if (name === REVIEW_AMEND) return undefined;
    const own = await ownTools(service, team, caller);
    return own ? await own.call(name, input) : await service.call(team, caller, name, input);
  };
  /** The tools/list result for this caller, as a value. */
  const listFor = async (team: string, caller: Caller): Promise<JsonObject> => {
    return (await ownTools(service, team, caller))?.list ?? toolsValue();
  };
  const toolList = async (team: string, caller: Caller, id: Json, protocol: string) => {
    const value = await listFor(team, caller);
    const stateless = protocol === STATELESS[0];
    const result = stateless ? complete(value, LIST_CACHE) : value;
    if (value !== tools) return json(200, { jsonrpc: "2.0", id, result }, { [PROTOCOL_HEADER]: protocol });
    const serialized = stateless ? (statelessList ??= sortedJson(result)) : (listed ??= sortedJson(result));
    return new Response(`{"id":${sortedJson(id)},"jsonrpc":"2.0","result":${serialized}}`, { status: 200, headers: { "content-type": "application/json", [PROTOCOL_HEADER]: protocol } });
  };

  return async (team, caller, request) => {
    if (request.method !== "POST") return empty(405, { allow: "POST" });
    const type = request.headers.get("content-type");
    if (!type || type.split(";")[0]?.trim().toLowerCase() !== "application/json") return empty(415);
    const accept = request.headers.get("accept") ?? "";
    if (!(accept.includes("*/*") || (accept.includes("application/json") && accept.includes("text/event-stream")))) return empty(406);
    let message: Json;
    try {
      message = JSON.parse(await request.text());
    } catch {
      return json(200, rpcError(null, -32700, "Parse error", "ParseError"));
    }
    if (!isObject(message)) return empty(400);
    const id = "id" in message ? (message.id ?? null) : undefined;
    const method = typeof message.method === "string" ? message.method : "";
    const session = request.headers.get(SESSION_HEADER);
    if (isStateless(message, method, session, request.headers.get(PROTOCOL_HEADER))) return await stateless(team, caller, request, message, { toolList, callTool });

    if (method === "initialize") {
      if (session !== null) return json(400, rpcError(id ?? null, -32600, "initialize must not include an MCP-Session-Id header", "InvalidRequest"));
      const requested = isObject(message.params) ? message.params.protocolVersion : undefined;
      const protocol = PROTOCOLS.find((p) => p === requested) ?? (PROTOCOLS[0] as string);
      const result = { protocolVersion: protocol, capabilities: { logging: {}, tools: { listChanged: true }, completions: {} }, serverInfo: { name: "fleetd", version: builtFrom().version } };
      return json(200, { jsonrpc: "2.0", id: id ?? null, result }, { [PROTOCOL_HEADER]: protocol, [SESSION_HEADER]: `${protocol}.${randomUUID()}` });
    }

    if (session === null) return json(400, rpcError(id ?? null, -32600, "MCP-Session-Id header is required; send initialize to start a session", "InvalidRequest"));
    const dot = session.indexOf(".");
    const protocol = session.slice(0, dot);
    if (!(PROTOCOLS as readonly string[]).includes(protocol) || !isUuid(session.slice(dot + 1))) return empty(404);
    const asked = request.headers.get(PROTOCOL_HEADER);
    if (asked !== null) {
      if (!(PROTOCOLS as readonly string[]).includes(asked)) {
        return json(400, { jsonrpc: "2.0", id: id ?? null, error: { code: -32022, message: `Unsupported protocol version '${asked}'`, data: { supported: PROTOCOLS, requested: asked } } });
      }
      if (asked !== protocol) return json(400, rpcError(id ?? null, -32020, `MCP-Protocol-Version header '${asked}' does not match negotiated protocol version '${protocol}'`));
    }
    // A notification or a client's response: nothing to answer.
    if (id === undefined) return empty(202, { [PROTOCOL_HEADER]: protocol });
    const params = message.params ?? null;
    let body: unknown;
    switch (method) {
      case "ping":
      case "logging/setLevel":
        body = { jsonrpc: "2.0", id, result: {} };
        break;
      case "tools/list":
        return toolList(team, caller, id, protocol);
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
        const input = isObject(params) ? (params.arguments ?? null) : null;
        const outcome = await callTool(team, caller, name, input);
        body = outcome
          ? { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: sortedJson(outcome.value) }], structuredContent: outcome.value, isError: outcome.isError } }
          : rpcError(id, -32602, `Tool '${name}' not found`);
        break;
      }
      case "completion/complete":
        body = rpcError(id, -32602, "Invalid method parameters", "InvalidParams");
        break;
      default:
        body = rpcError(id, -32601, `Method not found: ${method}`, "MethodNotFound");
    }
    return json(200, body, { [PROTOCOL_HEADER]: protocol });
  };
}

/** The protocol versions served with no session: every request names its own in `_meta`. */
export const STATELESS = ["2026-07-28"] as const;
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const METHOD_HEADER = "mcp-method";
const NAME_HEADER = "mcp-name";
/** How long a client may keep a list: a connection's tools change when a person changes what it may do. */
const LIST_CACHE = { ttlMs: 60_000, cacheScope: "private" } as const;
/** How long it may keep server/discover's answer: the same for everyone until a deploy. */
const DISCOVER_TTL_MS = 5 * 60_000;
/** The methods whose Mcp-Name header carries a parameter, and which one. */
const NAMED: Record<string, string> = { "tools/call": "name", "prompts/get": "name", "resources/read": "uri" };

const metaOf = (message: JsonObject): JsonObject | undefined => (isObject(message.params) && isObject(message.params._meta) ? message.params._meta : undefined);

/**
 * Whether the request is one of 2026-07-28's: its `_meta` names its protocol version, or (with no session) its header
 * names a version that isn't one of the session-era ones, which then gets the versions it may use. `initialize` and a
 * session's requests are the session era's, as before.
 */
function isStateless(message: JsonObject, method: string, session: string | null, header: string | null): boolean {
  if (method === "initialize") return false;
  if (metaOf(message)?.[META_VERSION] !== undefined) return true;
  return session === null && header !== null && !(PROTOCOLS as readonly string[]).includes(header);
}

/** An Mcp-Name or Mcp-Param value as it was sent: plain, or its `=?base64?…?=` form decoded. */
function headerValue(raw: string): string | undefined {
  const sentinel = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw);
  if (!sentinel) return raw;
  const bytes = Buffer.from(sentinel[1] as string, "base64");
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
}

type Shared = {
  toolList: (team: string, caller: Caller, id: Json, protocol: string) => Promise<Response>;
  callTool: (team: string, caller: Caller, name: string, input: Json) => Promise<{ value: unknown; isError: boolean } | undefined>;
};

type Cache = { ttlMs: number; cacheScope: "public" | "private" };
const complete = (value: JsonObject, cache?: Cache) => ({ ...value, resultType: "complete", ...cache, _meta: { [SERVER_INFO]: { name: "fleetd", version: builtFrom().version } } });

/**
 * A 2026-07-28 request: its headers checked against its body, its version against ours, then answered on its own.
 * Results carry `resultType` and the server's name; lists carry how long they may be kept, for this key alone.
 */
async function stateless(team: string, caller: Caller, request: Request, message: JsonObject, shared: Shared): Promise<Response> {
  const id = "id" in message ? (message.id ?? null) : undefined;
  const method = typeof message.method === "string" ? message.method : "";
  const params = isObject(message.params) ? message.params : {};
  const meta = metaOf(message) ?? {};
  const headers = { [PROTOCOL_HEADER]: STATELESS[0] };
  const error = (status: number, code: number, text: string, data?: Json) => json(status, { jsonrpc: "2.0", id: id ?? null, error: { code, message: text, ...(data === undefined ? {} : { data }) } }, headers);
  const mismatch = (text: string) => error(400, -32020, `Header mismatch: ${text}`);

  const header = request.headers.get(PROTOCOL_HEADER);
  const version = meta[META_VERSION];
  if (header === null) return mismatch("the MCP-Protocol-Version header is missing");
  if (version !== undefined && version !== header) return mismatch(`MCP-Protocol-Version header '${header}' does not match body value '${String(version)}'`);
  if (!(STATELESS as readonly string[]).includes(header)) return error(400, -32022, "Unsupported protocol version", { supported: [...STATELESS], requested: header });
  if (typeof version !== "string" || !isObject(meta[META_CAPABILITIES])) {
    return error(400, -32602, `Invalid params: _meta must carry ${META_VERSION} and ${META_CAPABILITIES}`);
  }
  const sentMethod = request.headers.get(METHOD_HEADER);
  if (sentMethod === null) return mismatch("the Mcp-Method header is missing");
  if (sentMethod !== method) return mismatch(`Mcp-Method header '${sentMethod}' does not match body value '${method}'`);
  const field = NAMED[method];
  if (field !== undefined) {
    const sentName = request.headers.get(NAME_HEADER);
    if (sentName === null) return mismatch("the Mcp-Name header is missing");
    const decoded = headerValue(sentName);
    if (decoded === undefined || decoded !== params[field]) return mismatch(`Mcp-Name header does not match body value of params.${field}`);
  }
  // A notification: nothing to answer. This version defines none over HTTP.
  if (id === undefined) return empty(202, headers);

  const result = (value: JsonObject, cache?: Cache) => json(200, { jsonrpc: "2.0", id, result: complete(value, cache) }, headers);
  switch (method) {
    case "server/discover":
      return result({ supportedVersions: [...STATELESS], capabilities: { tools: {} } }, { ttlMs: DISCOVER_TTL_MS, cacheScope: "public" });
    case "tools/list":
      return shared.toolList(team, caller, id, STATELESS[0]);
    case "resources/list":
      return result({ resources: [] }, LIST_CACHE);
    case "resources/templates/list":
      return result({ resourceTemplates: [] }, LIST_CACHE);
    case "prompts/list":
      return result({ prompts: [] }, LIST_CACHE);
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string") return error(400, -32602, "Invalid params: params.name must be the tool's name");
      const outcome = await shared.callTool(team, caller, name, params.arguments ?? null);
      if (!outcome) return error(200, -32602, `Tool '${name}' not found`);
      return result({ content: [{ type: "text", text: sortedJson(outcome.value) }], structuredContent: outcome.value as Json, isError: outcome.isError });
    }
    default:
      // ping, logging/setLevel and completion/complete are the session era's; nothing else is served.
      return error(404, -32601, `Method not found: ${method}`);
  }
}
