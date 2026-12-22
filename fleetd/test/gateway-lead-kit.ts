// A lead's call of one of its bot's connections, as the session host of each model family that reaches them through
// fleetd's gateway (`servers`' `call` tool) hands it to the hub: Gemini on Antigravity (ACP) and OpenAI on Codex. The
// real hosts, fed the frames their harness sends for the call, so a test holds from the agent's call to the hub's
// answer and what the gateway then runs. A Claude lead calls a connection's tool by its own name and has no wrapper.
import { Gateway } from "../src/cli/mcp_gateway.ts";
import { AcpDriver, type AcpOut } from "../src/node/runner/host/acp.ts";
import { CodexDriver } from "../src/node/runner/host/codex.ts";
import { systemNow } from "../src/node/runner/host/mapper.ts";

export const GATEWAY_LEADS = ["Gemini", "OpenAI"] as const;
export type GatewayLead = (typeof GATEWAY_LEADS)[number];
/** What a host asks the hub: its node passes these on as the thread's pending permission. */
export type Asked = { requestId: string; toolName: string; input: unknown; summary: string };
/** How a call ended in the thread. */
export type Ended = { status: string; toolName: string; input: unknown; output: string | undefined };
type Wire = Record<string, any>;
/** The tool a harness's frames name: an MCP server's, or (Antigravity only) a call by the harness's own name for it. */
type Tool = { server: string; tool: string } | { name: string };

/** The lead's session on `model`'s harness, up and in a turn, asking the hub about every call (no rule of its own). */
export function gatewayLead(model: GatewayLead) {
  const warned: string[] = [];
  const events: Wire[] = [];
  const replies: Wire[] = [];
  const take = (out: AcpOut | undefined) => {
    events.push(...((out?.events ?? []) as Wire[]));
    replies.push(...((out?.replies ?? []) as Wire[]));
  };
  let n = 0;
  const asked = (from: number): Asked | undefined => {
    const p = events.slice(from).find((e) => e.PermissionRequest)?.PermissionRequest;
    return p ? { requestId: p.request_id, toolName: p.tool_name, input: p.input, summary: p.summary } : undefined;
  };
  const item = (from: number, id: string): Ended | undefined => {
    const i = events.slice(from).findLast((e) => e.Item?.id.endsWith(id))?.Item;
    return i ? { status: i.status, toolName: i.kind.toolName, input: i.kind.input, output: i.kind.output } : undefined;
  };
  type Session = {
    /** agy's or Codex's frames for one call of `tool` (the gateway's `call` unless said) with `input`, up to its ask for leave. */
    call(id: string, rpc: number, input: unknown, tool: Tool): void;
    /** The harness's reply to `rpc`, if the host has answered it. */
    answered(rpc: number): "allow" | "deny" | undefined;
    answer(requestId: string, allow: boolean): void;
    /** The harness's frames for the call's end. */
    end(id: string, input: unknown, text: string, failed: boolean): void;
  };
  let session: Session;
  if (model === "Gemini") {
    const driver = new AcpDriver(
      { cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: true, deny: [], allow: [], ask: [], stateFile: "/dev/null" },
      undefined,
      () => undefined,
      () => {},
      (m) => warned.push(m),
    );
    const now = systemNow;
    const line = (m: Wire) => take(driver.line(JSON.stringify({ jsonrpc: "2.0", ...m }), now()));
    // fleetd's own requests to agy (initialize, session/new) are answered as agy answers them.
    const up = (out: AcpOut | undefined) => {
      for (const r of (out?.replies ?? []) as Wire[]) {
        if (r.method && r.id !== undefined && r.method !== "session/prompt") up(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), now()));
      }
    };
    up(driver.start());
    up(driver.send("run-1", "Send it.", "plain", now()));
    // agy names an MCP server's tool `mcp_<server>_<tool>`.
    const frame = (id: string, input: unknown, tool: Tool) => {
      const name = "name" in tool ? tool.name : `mcp_${tool.server}_${tool.tool}`;
      return { toolCallId: id, name, kind: "other", title: `Run ${name}`, rawInput: input };
    };
    session = {
      call(id, rpc, input, tool) {
        line({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", status: "pending", ...frame(id, input, tool) } } });
        line({ id: rpc, method: "session/request_permission", params: { sessionId: "s1", toolCall: frame(id, input, tool), options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
      },
      answered: (rpc) => replies.find((r) => r.id === rpc && r.result?.outcome)?.result.outcome.optionId,
      answer: (requestId, allow) => take(driver.answer(requestId, allow ? { behavior: "allow" } : { behavior: "deny", message: "no" }, "human", now())),
      end(id, _input, text, failed) {
        line({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: id, status: failed ? "failed" : "completed", rawOutput: { output: text } } } });
      },
    };
  } else {
    const driver = new CodexDriver({ config: {}, cwd: "/w", model: "gpt-6.3-astra", effort: "high", approval: true, deny: [], allow: [], ask: [] }, undefined, () => {}, "sess");
    const line = (m: Wire) => take(driver.line(JSON.stringify(m), systemNow()));
    const event = (method: string, params: Wire, id?: number) => line({ id, method, params: { threadId: "t", turnId: "turn", ...params } });
    take(driver.start());
    take(driver.send("run-1", "Send it.", "plain", []));
    line({ id: 1, result: {} });
    line({ id: 2, result: { modelProvider: "fleetd", model: "gpt-6.3-astra", approvalPolicy: "untrusted", approvalsReviewer: "user", thread: { id: "t", cliVersion: "1" } } });
    line({ id: 3, result: { turn: { id: "turn" } } });
    const of = new Map<string, { server: string; tool: string }>();
    const frame = (id: string, input: unknown) => ({ type: "mcpToolCall", id, ...of.get(id)!, arguments: input });
    session = {
      call(id, rpc, input, tool) {
        if ("name" in tool) throw new Error("Codex names an MCP tool by its server and tool");
        of.set(id, tool);
        event("item/started", { item: frame(id, input) });
        event("mcpServer/elicitation/request", { serverName: tool.server, mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool.tool, tool_params: input } }, rpc);
      },
      answered: (rpc) => {
        const action = replies.find((r) => r.id === rpc && r.result?.action)?.result.action;
        return action === undefined ? undefined : action === "accept" ? "allow" : "deny";
      },
      answer: (requestId, allow) => take(driver.answer(requestId, allow ? { behavior: "allow" } : { behavior: "deny", message: "no" }, "human", systemNow())),
      end(id, input, text, failed) {
        event("item/completed", { item: { ...frame(id, input), status: failed ? "failed" : "completed", result: { content: [{ type: "text", text }], isError: failed } } });
      },
    };
  }
  /** The frame ids of each call's ask for leave. */
  const rpcs = new Map<string, number>();
  return {
    model,
    /** What the host warned of. */
    warned,
    /**
     * The gateway's `call` input for `tool` of `server`, as this harness's model writes it. Antigravity adds a
     * `toolSummary` of its own to every tool's input: `says`, different from one call to the next.
     */
    wraps: (server: string, tool: string, args: unknown, says = `Use ${tool}`) => (model === "Gemini" ? { server, tool, arguments: args, toolSummary: says } : { server, tool, arguments: args }),
    /**
     * The lead calls the gateway's `call` tool with `wrapped` (or, with `tool`, another server's tool with that as its
     * input). What its host does with the harness's ask for leave: asks the hub (`asked`), or answers by itself
     * (`answered`).
     */
    calls(wrapped: unknown, tool: Tool = { server: "servers", tool: "call" }): { id: string; asked?: Asked; answered?: "allow" | "deny" } {
      const [id, rpc, from] = [`call-${++n}`, 900 + n, events.length];
      rpcs.set(id, rpc);
      session.call(id, rpc, wrapped, tool);
      const a = asked(from);
      const answered = session.answered(rpc);
      return { id, ...(a ? { asked: a } : {}), ...(answered ? { answered } : {}) };
    },
    /** The hub's answer to a prompt reaches the agent: what its harness hears for that call. */
    answer(call: { id: string; asked?: Asked }, allow: boolean): "allow" | "deny" | undefined {
      session.answer(call.asked!.requestId, allow);
      return session.answered(rpcs.get(call.id)!);
    },
    /** The call ends as the harness reports it (`text` what the tool answered, `failed` when that is an error): what the thread shows. */
    ends(call: { id: string }, wrapped: unknown, text: string, failed = false): Ended | undefined {
      const from = events.length;
      session.end(call.id, wrapped, text, failed);
      return item(from, call.id);
    },
  };
}

/** What fleetd's gateway runs for a `call` with `wrapped`, once the agent's harness lets it through: the tool of the
 * server and the arguments it passes on, or nothing with the words it answers instead. The server is a stand-in. */
export async function gatewayRuns(wrapped: unknown): Promise<{ ran?: { server: string; tool: string; arguments: unknown }; text?: string }> {
  const ran: { server: string; tool: string; arguments: unknown }[] = [];
  const of = (wrapped ?? {}) as Wire;
  const name = typeof of.server === "string" && of.server ? of.server : "google";
  // One HTTP server stands for whichever connection the call names, with whichever tool it names.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const m = (await req.json()) as Wire;
      if (m.id === undefined) return new Response("", { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: m.id, result }, { headers: { "mcp-session-id": "s-1" } });
      if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1" } });
      if (m.method === "tools/list") return reply({ tools: [{ name: String(of.tool), description: "", inputSchema: { type: "object" } }] });
      if (m.method === "tools/call") {
        ran.push({ server: name, tool: m.params.name, arguments: m.params.arguments });
        return reply({ content: [{ type: "text", text: "done" }], isError: false });
      }
      return reply({});
    },
  });
  const gateway = new Gateway({ [name]: { type: "http", url: `http://127.0.0.1:${server.port}/mcp` } }, { fetch });
  try {
    const out = (await gateway.call(wrapped as Wire)) as { content?: { text?: string }[] };
    return ran[0] ? { ran: ran[0] } : { text: out.content?.[0]?.text ?? "" };
  } finally {
    await gateway.close();
    server.stop(true);
  }
}
