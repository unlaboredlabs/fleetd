// A stand-in for `opencode acp` 2.6.7, for the tests that run without the real binary: it reads the settings fleetd
// writes, calls the model at the address and with the token they name, runs the one tool `shell`, and keeps its
// conversation in OpenCode's tables (./opencode-tables.ts). Its frames are those the real one sent in the same tests
// (sessions_opencode.test.ts runs on either). A message that steers a turn goes to the model with its next call, as the
// real one does.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATABASE } from "../../src/node/runner/opencode_spec.ts";
import { conversation } from "./opencode-tables.ts";

const { HOME: home = "", ...env } = process.env;
if (!env.OPENCODE_DISABLE_PROJECT_CONFIG || !env.OPENCODE_DISABLE_CLAUDE_CODE) throw new Error("OpenCode started without its fence");
const at = join(home, ".config/opencode");
const config = JSON.parse(readFileSync(join(at, "opencode.json"), "utf8"));
const [provider, model] = [config.providers.endpoint, Object.keys(config.providers.endpoint.models)[0]!];
const kind = Object.entries({ responses: /responses$/u, messages: /anthropic/u, chat: /openai-compatible$/u }).find(([, name]) => name.test(provider.package))![0];

type Part = { type: "text"; text: string } | { type: "tool"; id: string; state: { input: { command: string }; content: [{ type: "text"; text: string }] } };
type Kept = { role: "user" | "assistant"; part: Part };
const write = (m: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);

let effort = "low";
const options = () => [
  { id: "model", category: "model", currentValue: config.model, options: [{ value: config.model, name: model }] },
  { id: "effort", category: "thought_level", currentValue: effort, options: provider.models[model].variants.map(({ id }: { id: string }) => ({ value: id })) },
];

/** The conversation as each kind of endpoint takes it. */
function body(kept: Kept[]) {
  const system = [config.agents.build.system, ...config.instructions.map((f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } })].join("\n");
  if (kind === "chat")
    return {
      reasoning_effort: effort,
      tools: [{ type: "function", function: { name: "shell" } }],
      messages: [
        { role: "system", content: system },
        ...kept.flatMap<object>(({ role, part }) =>
          part.type === "text"
            ? [{ role, content: part.text }]
            : [
                { role: "assistant", tool_calls: [{ id: part.id, type: "function", function: { name: "shell", arguments: JSON.stringify(part.state.input) } }] },
                { role: "tool", tool_call_id: part.id, content: part.state.content[0].text },
              ],
        ),
      ],
    };
  if (kind === "responses")
    return {
      reasoning: { effort },
      tools: [{ type: "function", name: "shell" }],
      instructions: system,
      input: kept.flatMap<object>(({ role, part }) =>
        part.type === "text"
          ? [{ role, content: part.text }]
          : [
              { type: "function_call", call_id: part.id, name: "shell", arguments: JSON.stringify(part.state.input) },
              { type: "function_call_output", call_id: part.id, output: part.state.content[0].text },
            ],
      ),
    };
  return {
    max_tokens: 1_000,
    output_config: { effort },
    tools: [{ name: "shell" }],
    system,
    messages: kept.flatMap<object>(({ role, part }) =>
      part.type === "text"
        ? [{ role, content: part.text }]
        : [
            { role: "assistant", content: [{ type: "tool_use", id: part.id, name: "shell", input: part.state.input }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: part.id, content: part.state.content[0].text }] },
          ],
    ),
  };
}

/** One streamed answer: its text, or the call it makes. */
async function answer(response: Response): Promise<{ text: string; call?: { id: string; input: { command: string } } }> {
  let [text, id, args] = ["", "", ""];
  for (const line of (await response.text()).split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const e = JSON.parse(line.slice(6));
    const delta = e.choices?.[0]?.delta ?? {};
    text += delta.content ?? (e.type === "response.output_text.delta" ? e.delta : (e.delta?.text ?? ""));
    id ||= delta.tool_calls?.[0]?.id ?? e.item?.call_id ?? e.content_block?.id ?? "";
    args += delta.tool_calls?.[0]?.function.arguments ?? (e.type === "response.function_call_arguments.delta" ? e.delta : (e.delta?.partial_json ?? ""));
  }
  return { text, ...(id ? { call: { id, input: JSON.parse(args) } } : {}) };
}

let sessionId = "";
let cwd = "";
let kept!: ReturnType<typeof conversation>;
const db = () => new Database(join(home, DATABASE));
/** The conversation is read anew for each call, so what a process before this one kept is in it. */
function history(): Kept[] {
  const from = db();
  const rows = from.query<{ m: string; p: string | null }, [string]>("SELECT m.data AS m, p.data AS p FROM session_message m LEFT JOIN session_part p ON p.message_id = m.id WHERE m.session_id = ? ORDER BY m.seq").all(sessionId);
  from.close();
  return rows.map(({ m, p }) => (p ? { role: "assistant", part: JSON.parse(p) } : { role: "user", part: { type: "text", text: JSON.parse(m).text } }));
}
/** Whether its database has the conversation it is asked for. */
function knows(id: string): boolean {
  if (!existsSync(join(home, DATABASE))) return false;
  const at = db();
  const found = at.query("SELECT 1 FROM session_v2 WHERE id = ?").get(id);
  at.close();
  return found !== null;
}
const update = (u: object) => write({ method: "session/update", params: { sessionId, update: u } });

/** Messages taken while the turn runs. */
let steered = 0;
let abort: AbortController | undefined;
let messages = 0;

async function shell(id: string, input: { command: string }, signal: AbortSignal): Promise<void> {
  const place = { kind: "execute", locations: [{ path: cwd }] };
  update({ sessionUpdate: "tool_call", toolCallId: id, name: "shell", title: "shell", status: "pending", ...place, rawInput: { cwd } });
  update({ sessionUpdate: "tool_call_update", toolCallId: id, title: input.command, status: "in_progress", ...place, rawInput: { ...input, cwd } });
  const part = (output: string, status: string) => ({ type: "tool", name: "shell", id, state: { status, input, content: [{ type: "text", text: output }] } });
  // Kept before it runs: a process killed here leaves the call in the conversation.
  const message = kept.add("assistant", { content: [] }, [part("[Tool execution was interrupted]", "running")]);
  const run = Bun.spawn([env.SHELL!, "-c", input.command], { cwd, env: { ...process.env, OPENCODE: "1" }, stdout: "pipe", stderr: "ignore", signal });
  const output = await new Response(run.stdout).text();
  const to = db();
  to.query("UPDATE session_part SET data = ? WHERE message_id = ?").run(JSON.stringify(part(output, "completed")), message);
  to.close();
  const exit = await run.exited;
  update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: output } }], rawOutput: { metadata: { status: "completed", truncated: false, exit } } });
}

async function turn(id: number): Promise<void> {
  abort = new AbortController();
  const { signal } = abort;
  let end: object = { result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } } };
  try {
    for (;;) {
      const asked = steered;
      const path = { chat: "/chat/completions", responses: "/responses", messages: "/messages" }[kind]!;
      const token: Record<string, string> = kind === "messages" ? { "x-api-key": provider.settings.apiKey } : { authorization: `Bearer ${provider.settings.apiKey}` };
      const response = await fetch(provider.settings.baseURL + path, { method: "POST", signal, headers: { ...token, "content-type": "application/json" }, body: JSON.stringify({ model, stream: true, ...body(history()) }) });
      if (!response.ok) {
        const said = (await response.json()) as { error: { message: string } };
        end = { error: { code: -32603, message: `Internal error: ${said.error.message}`, data: { service: "session", errorName: "APIError" } } };
        break;
      }
      const { text, call } = await answer(response);
      if (call) await shell(call.id, call.input, signal);
      else {
        update({ sessionUpdate: "agent_message_chunk", messageId: `msg_${process.pid}_${++messages}`, content: { type: "text", text } });
        kept.say("assistant", text);
        if (steered === asked) break;
      }
      if (signal.aborted) break;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  if (signal.aborted) end = { result: { stopReason: "cancelled", usage: { inputTokens: 0, outputTokens: 0 } } };
  abort = undefined;
  update({ sessionUpdate: "usage_update", used: 1_000, size: 131_072, cost: { amount: 0, currency: "USD" } });
  write({ id, ...end });
}

for await (const line of console) {
  const { id, method, params: p } = JSON.parse(line);
  if (method === "initialize") write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, agentInfo: { name: "OpenCode", version: "2.6.7" } } });
  else if (method === "session/new" || method === "session/resume") {
    sessionId = p.sessionId ?? `ses_${process.pid}`;
    if (method === "session/resume" && !knows(sessionId)) {
      write({ id, error: { code: -32602, message: `Invalid params: session not found: ${sessionId}` } });
      continue;
    }
    kept = conversation(home, sessionId, p.cwd);
    // It works where the conversation is kept, whatever folder it is resumed with.
    const from = db();
    cwd = from.query<{ directory: string }, [string]>("SELECT directory FROM session_v2 WHERE id = ?").get(sessionId)!.directory;
    from.close();
    write({ id, result: { ...(method === "session/new" ? { sessionId } : {}), configOptions: options() } });
  } else if (method === "session/set_config_option") {
    effort = p.value;
    write({ id, result: { configOptions: options() } });
  } else if (method === "session/prompt" || method === "_session/steering") {
    const steers = method === "_session/steering";
    if (steers && !abort) {
      write({ id, result: { outcome: "promptRequired", reason: "noRunningTurn" } });
      continue;
    }
    kept.say("user", p.prompt.map((b: { text?: string }) => b.text ?? "").join(""));
    if (steers) {
      steered++;
      write({ id, result: { outcome: "injected" } });
    } else void turn(id);
  } else if (method === "session/cancel") abort?.abort();
}
process.exit(0);
