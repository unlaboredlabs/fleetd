// A stand-in model endpoint: a model list and one short answer on each path it speaks. It keeps what it was asked.
export type StandIn = {
  /** Its address, on http://127.0.0.1. */
  address: string;
  asked: { method: string; path: string; key?: string; model?: string }[];
  /** Changed while it runs. */
  set: StandInSet;
  stop: () => void;
};
export type StandInSet = {
  /** The key it takes; absent: none is asked for. */
  key?: string;
  /** Takes the key in `x-api-key` only. */
  xApiKey?: boolean;
  kinds: ("chat" | "responses" | "messages")[];
  /** Undefined: it has no list. */
  models?: Record<string, unknown>[];
  /** Models it serves though it doesn't list them. */
  unlisted?: string[];
  /** The list needs no key. */
  openList?: boolean;
  /** Answers every request but the list's with this. */
  refuses?: { status: number; body: unknown };
  /** Sends every request on. */
  redirect?: string;
  /** Answers with a page. */
  page?: string;
};

const PATHS: Record<string, StandInSet["kinds"][number]> = { "/v1/chat/completions": "chat", "/v1/responses": "responses", "/v1/messages": "messages" };
const ANSWER = {
  chat: { object: "chat.completion", choices: [{ message: { role: "assistant", content: "OK" } }] },
  responses: { object: "response", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] },
  messages: { type: "message", content: [{ type: "text", text: "OK" }] },
};

export function standIn(set: StandInSet): StandIn {
  const asked: StandIn["asked"] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const key = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? request.headers.get("x-api-key") ?? undefined;
      const model = request.method === "POST" ? String(((await request.json()) as { model?: unknown }).model) : undefined;
      asked.push({ method: request.method, path, ...(key === undefined ? {} : { key }), ...(model === undefined ? {} : { model }) });
      const now = standing.set;
      if (now.redirect !== undefined) return new Response(null, { status: 307, headers: { location: now.redirect + path } });
      if (now.page !== undefined) return new Response(now.page, { headers: { "content-type": "text/html" } });
      const kind = PATHS[path];
      const list = path === "/v1/models" && now.models !== undefined;
      if (!list && (kind === undefined || !now.kinds.includes(kind))) return new Response("404 page not found", { status: 404 });
      const given = now.xApiKey ? request.headers.get("x-api-key") : request.headers.get("authorization")?.replace(/^Bearer /u, "");
      // Some echo the key they refuse.
      if (now.key !== undefined && given !== now.key && !(list && now.openList)) return Response.json({ error: { message: `Incorrect API key provided: ${key ?? "none"}`, type: "invalid_request_error" } }, { status: 401 });
      if (list) return Response.json({ object: "list", data: now.models });
      if (now.refuses) return Response.json(now.refuses.body, { status: now.refuses.status });
      if (!now.models?.some((m) => m.id === model) && !now.unlisted?.includes(model ?? "")) return Response.json({ error: { message: `The model ${model} does not exist`, code: "model_not_found" } }, { status: 404 });
      return Response.json(ANSWER[kind!]);
    },
  });
  const standing: StandIn = { address: `http://127.0.0.1:${server.port}/v1`, asked, set, stop: () => void server.stop(true) };
  return standing;
}

/** Two models as a list of many makers says them: all facts, and next to none. */
export const LISTED = [
  {
    id: "moonshotai/kimi-k3",
    name: "MoonshotAI: Kimi K3",
    context_length: 262_144,
    architecture: { input_modalities: ["text", "image"] },
    pricing: { prompt: "0.0000006", completion: "0.0000025", input_cache_read: "0.00000015" },
    top_provider: { max_completion_tokens: 65_536 },
    supported_parameters: ["tools", "reasoning", "max_tokens"],
    reasoning: { supported_efforts: ["low", "high"] },
  },
  { id: "openai/gpt-7", object: "model" },
];
