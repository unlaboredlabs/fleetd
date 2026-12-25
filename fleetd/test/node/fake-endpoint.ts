// A stand-in for a model endpoint someone adds by address: chat completions, OpenAI Responses or Anthropic Messages,
// streamed as the real ones do. `reply` decides each answer; every request it got is kept.
export type EndpointKind = "chat" | "responses" | "messages";
export const ENDPOINT_PATHS: Record<EndpointKind, string> = { chat: "/v1/chat/completions", responses: "/v1/responses", messages: "/v1/messages" };

export type Asked = {
  path: string;
  headers: Record<string, string>;
  body: Record<string, any>;
  /** The whole request as text: prompts, tools and results are found in it for every kind. */
  text: string;
  /** Tools' results in the request, so a reply knows how far its turn is. */
  results: number;
};
/** `cost`: what it says it billed, as some routers do. */
export type Usage = { input: number; output: number; cached?: number; cost?: number };
export type Reply =
  /** `thought`: what a model that reasons sends first. `pieces`: `text` as it is cut when streamed. `each`: awaited before each frame of it. */
  | { text: string; pieces?: string[]; thought?: string; usage?: Usage; afterMs?: number; each?: () => unknown }
  | { tool: string; input: Record<string, unknown>; usage?: Usage }
  | { status: number; body: unknown; headers?: Record<string, string> }
  /** A stream of exactly these data lines. */
  | { lines: string[] }
  /** Never answers. */
  | "hang"
  /** Starts its text, then goes quiet. */
  | { stall: string };

const USAGE: Usage = { input: 1_000, output: 20, cached: 200 };

function results(body: Record<string, any>): number {
  const messages: any[] = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
  return messages.filter((m) => m?.role === "tool" || m?.type === "function_call_output" || (Array.isArray(m?.content) && m.content.some((c: any) => c?.type === "tool_result"))).length;
}

function frames(kind: EndpointKind, model: string, reply: Extract<Reply, { text: string } | { tool: string } | { stall: string }>, n: number): { head: string[]; end: string[] } {
  const usage = ("usage" in reply && reply.usage) || USAGE;
  const cached = usage.cached ?? 0;
  const cost = usage.cost === undefined ? {} : { cost: usage.cost };
  const text = "text" in reply ? reply.text : "stall" in reply ? reply.stall : undefined;
  const tool = "tool" in reply ? reply : undefined;
  const id = `call_${n}`;
  const args = tool ? JSON.stringify(tool.input) : "";
  const thought = "thought" in reply ? reply.thought : undefined;
  const said = ("pieces" in reply && reply.pieces) || [text];
  if (kind === "chat") {
    const chunk = (delta: unknown, finish: string | null = null, extra: object = {}) =>
      `data: ${JSON.stringify({ id: `c${n}`, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
    return {
      head: [...(thought ? [chunk({ role: "assistant", reasoning_content: thought })] : []), ...(tool ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: tool.tool, arguments: args } }] })] : said.map((content) => chunk({ role: "assistant", content })))],
      end: [
        chunk({}, tool ? "tool_calls" : "stop"),
        `data: ${JSON.stringify({ id: `c${n}`, object: "chat.completion.chunk", created: 1, model, choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output, prompt_tokens_details: { cached_tokens: cached }, ...cost } })}\n\n`,
        "data: [DONE]\n\n",
      ],
    };
  }
  /** Where the text or the tool stands: after the thought, when there is one. */
  const at = thought ? 1 : 0;
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  if (kind === "messages") {
    return {
      head: [
        event("message_start", { message: { id: `m${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: 1 } } }),
        ...(thought
          ? [
              event("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
              event("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: thought } }),
              event("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "c2ln" } }),
              event("content_block_stop", { index: 0 }),
            ]
          : []),
        event("content_block_start", { index: at, content_block: tool ? { type: "tool_use", id, name: tool.tool, input: {} } : { type: "text", text: "" } }),
        ...(tool ? [{ type: "input_json_delta", partial_json: args }] : said.map((text) => ({ type: "text_delta", text }))).map((delta) => event("content_block_delta", { index: at, delta })),
      ],
      end: [
        event("content_block_stop", { index: at }),
        event("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output, ...cost } }),
        event("message_stop", {}),
      ],
    };
  }
  const item = tool
    ? { type: "function_call", id: `fc_${n}`, call_id: id, name: tool.tool, arguments: args, status: "completed" }
    : { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const response = { id: `r${n}`, object: "response", created_at: 1, model, status: "in_progress", output: [] as unknown[] };
  return {
    head: [
      event("response.created", { response }),
      ...(thought
        ? [
            event("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: `rs_${n}`, summary: [] } }),
            event("response.reasoning_summary_part.added", { item_id: `rs_${n}`, output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }),
            event("response.reasoning_summary_text.delta", { item_id: `rs_${n}`, output_index: 0, summary_index: 0, delta: thought }),
            event("response.output_item.done", { output_index: 0, item: { type: "reasoning", id: `rs_${n}`, summary: [{ type: "summary_text", text: thought }] } }),
          ]
        : []),
      event("response.output_item.added", { output_index: at, item: tool ? { ...item, arguments: "", status: "in_progress" } : { ...item, content: [], status: "in_progress" } }),
      ...(tool
        ? [event("response.function_call_arguments.delta", { item_id: `fc_${n}`, output_index: at, delta: args })]
        : said.map((delta) => event("response.output_text.delta", { item_id: `msg_${n}`, output_index: at, content_index: 0, delta }))),
    ],
    end: [
      event("response.output_item.done", { output_index: at, item }),
      event("response.completed", { response: { ...response, status: "completed", output: [item], usage: { input_tokens: usage.input, input_tokens_details: { cached_tokens: cached }, output_tokens: usage.output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: usage.input + usage.output, ...cost } } }),
    ],
  };
}

/** `holdMs`: how long each answer's connection stays open after its last event, as behind a proxy; `reset`: it breaks then. */
export function fakeEndpoint(kind: EndpointKind, reply: (asked: Asked, n: number) => Reply | Promise<Reply>, { holdMs = 0, reset = false } = {}) {
  const asked: Asked[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const text = await request.text();
      const body = JSON.parse(text || "{}") as Record<string, any>;
      const one: Asked = { path: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), body, text, results: results(body) };
      asked.push(one);
      if (one.path !== ENDPOINT_PATHS[kind]) return Response.json({ error: { message: `no ${one.path} here` } }, { status: 404 });
      const n = asked.length;
      const how = await reply(one, n);
      if (how === "hang") return new Promise<Response>(() => {});
      if ("status" in how) return Response.json(how.body, { status: how.status, headers: how.headers });
      if ("lines" in how) return new Response(how.lines.map((l) => `data: ${l}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      const { head, end } = frames(kind, String(body.model), how, n);
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            try {
              for (const f of head) {
                if ("each" in how) await how.each?.();
                controller.enqueue(encoder.encode(f));
              }
              if ("stall" in how) return;
              if ("afterMs" in how && how.afterMs) await Bun.sleep(how.afterMs);
              for (const f of end) controller.enqueue(encoder.encode(f));
              if (holdMs) await Bun.sleep(holdMs);
              if (reset) void server.stop(true);
              else controller.close();
            } catch {} // the caller hung up
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, asked, stop: () => void server.stop(true) };
}
