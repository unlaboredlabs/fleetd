// A stand-in model with fixed answers, for the real coding programs: no account, no key, no real model. It answers
// Anthropic's Messages, Gemini and OpenAI's Responses as the real ones stream them, and plays one script per agent: a list
// of tool calls, one per answer, then its last words. Every request is kept, and what the program told the model of
// each call, which is how a check reads what a tool of the program's own did.

type Wire = Record<string, any>;
/** One call of a tool of the program's: `input` as text is a tool that takes plain text (Codex's apply_patch). */
export type Step = { name: string; tool: string; input: Record<string, unknown> | string };

export type Played = {
  /** Every request's body, as text. */
  asked: string[];
  /** What the model was told of each step's call, by the step's name. */
  told: Record<string, string>;
  /** The sign-ins the requests carried. */
  signIns: Set<string>;
};

const LAST = "done";
const sse = (events: Wire[], named: boolean): Response =>
  new Response(events.map((event) => `${named ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

/** OpenAI's Responses: the n-th answer of a script. */
function responses(steps: Step[], n: number, grok = false): Response {
  const step = steps[n - 1];
  const item: Wire = !step
    ? { type: "message", id: `m${n}`, role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: LAST }] }
    : typeof step.input === "string"
      ? { type: "custom_tool_call", id: `ct${n}`, call_id: `call_${n}`, name: step.tool, input: step.input }
      : { type: "function_call", name: step.tool, arguments: JSON.stringify(step.input), call_id: `call_${n}` };
  return sse(
    [
      { type: "response.created", response: { id: `r${n}`, status: "in_progress" } },
      { type: "response.output_item.added", item },
      ...(grok && !step ? [{ type: "response.output_text.delta", delta: LAST, output_index: 0, content_index: 0 }] : []),
      { type: "response.output_item.done", item },
      { type: "response.completed", response: { id: `r${n}`, status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ],
    grok,
  );
}

/** Anthropic's Messages: the answer after `n - 1` results. A request without tools is one of the program's own small
 * questions (a title, a check of its sign-in), and gets a word. */
function messages(steps: Step[], body: Wire, n: number): Response {
  const step = Array.isArray(body.tools) && body.tools.length ? steps[n - 1] : undefined;
  const text = Array.isArray(body.tools) && body.tools.length ? LAST : "ok";
  const usage = { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 };
  const block = step ? { type: "tool_use", id: `call_${n}`, name: step.tool, input: step.input } : { type: "text", text };
  const message = { id: `m${n}`, type: "message", role: "assistant", model: String(body.model), stop_sequence: null, usage };
  if (!body.stream) return Response.json({ ...message, content: [block], stop_reason: step ? "tool_use" : "end_turn" });
  return sse(
    [
      { type: "message_start", message: { ...message, content: [], stop_reason: null } },
      { type: "content_block_start", index: 0, content_block: step ? { ...block, input: {} } : { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: step ? { type: "input_json_delta", partial_json: JSON.stringify(step.input) } : { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: step ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ],
    true,
  );
}

/** The results in a Messages request: the newest one's words, and how many there are. */
function results(body: Wire): { count: number; last?: string } {
  const all = (Array.isArray(body.messages) ? body.messages : []).flatMap((message: Wire) => (Array.isArray(message.content) ? message.content.filter((block: Wire) => block?.type === "tool_result") : []));
  return { count: all.length, last: all.length ? JSON.stringify(all.at(-1).content) : undefined };
}

/** A model that plays `steps`, on a port of this computer. */
export function model(steps: Step[]): { port: number; played: Played; stop(): void } {
  const played: Played = { asked: [], told: {}, signIns: new Set() };
  let turns = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const text = await request.text();
      played.asked.push(text);
      played.signIns.add(request.headers.get("authorization") ?? request.headers.get("x-api-key") ?? request.headers.get("x-goog-api-key") ?? "");
      const body = JSON.parse(text || "{}") as Wire;
      if (pathname.endsWith(":streamGenerateContent")) {
        // A title request has no function declarations. Only a matching result advances the script.
        const tools = body.tools?.some((tool: Wire) => tool.functionDeclarations?.length);
        const result = body.contents?.at(-1)?.parts?.find((part: Wire) => part.functionResponse)?.functionResponse;
        const before = steps[turns];
        if (tools && before && result?.id === `call_${turns + 1}` && result.name === before.tool) {
          played.told[before.name] = JSON.stringify(result.response);
          turns++;
        }
        const step = tools && steps[turns];
        const part = step ? { functionCall: { id: `call_${turns + 1}`, name: step.tool, args: step.input } } : { text: LAST };
        return sse([{
          candidates: [{ index: 0, content: { role: "model", parts: [part] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }], false);
      }
      if (pathname === "/v1/models") return Response.json({ data: [{ id: "grok-4.7", context_window: 200000, reasoning_efforts: ["low", "medium", "high"] }] });
      if (pathname === "/v1/api-key") return Response.json({});
      if (pathname.endsWith("/responses")) {
        const grok = body.model === "grok-4.7";
        if (grok && !body.tools?.some((tool: Wire) => tool.name === "Shell")) return responses([], 1, true);
        const n = ++turns;
        const before = steps[n - 2];
        if (before) played.told[before.name] = JSON.stringify(body.input?.at(-1)?.output ?? body.input?.at(-1));
        return responses(steps, n, grok);
      }
      if (pathname.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 1 });
      if (pathname.endsWith("/messages")) {
        const { count, last } = results(body);
        const before = steps[count - 1];
        if (before && last !== undefined && Array.isArray(body.tools) && body.tools.length) played.told[before.name] = last;
        return messages(steps, body, count + 1);
      }
      return Response.json({ error: { message: `no ${pathname} here` } }, { status: 404 });
    },
  });
  return { port: server.port!, played, stop: () => void server.stop(true) };
}
