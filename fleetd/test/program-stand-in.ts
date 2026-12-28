// Both stdio protocols, without a model or a sign-in.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [home, file, thread] = Bun.argv.slice(2) as string[];
const path = join(home!, file!);
const note = (s: string) => appendFileSync(join(home!, "seen"), s + "\n");
const emit = (value: unknown) => console.log(JSON.stringify(value));
mkdirSync(dirname(path), { recursive: true });
function receive(text: string) {
  note(text);
  if (text.includes("crash")) {
    appendFileSync(path, '{"unfinished":');
    process.exit(1);
  }
  if (text.includes("compact")) writeFileSync(path, '{"summary":"short"}\n');
  else appendFileSync(path, JSON.stringify({ text }) + "\n");
}

for await (const raw of console) {
  const { id, method, params, type, message, uuid, request } = JSON.parse(raw);
  if (type === "user") {
    const text = JSON.stringify(message.content);
    receive(text);
    emit({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
    if (text.includes("hold edit")) {
      emit({ type: "assistant", message: { id: "reply", content: [{ type: "tool_use", id: "write", name: "Write", input: { file_path: "/work/a", content: "x" } }] } });
      emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "write", content: "ok" }] } });
    }
    if (text.includes("compact")) emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 1200 } });
    if (!text.includes("hold")) emit({ type: "result", subtype: "success", is_error: false, result: "done", user_message_uuid: uuid });
  } else if (type === "control_request") note(request.subtype);
  else if (method === "initialize") emit({ id, result: {} });
  else if (method === "thread/start" || method === "thread/resume") {
    note(method);
    note(JSON.stringify(params.config.mcp_servers));
    note(JSON.stringify(params.config.model_providers));
    emit({ id, result: {
      modelProvider: "fleetd", model: params.model, approvalPolicy: "untrusted", approvalsReviewer: "user", thread: { id: thread, cliVersion: "1" },
    } });
  } else if (method === "turn/start" || method === "turn/steer") {
    const text = JSON.stringify(params.input);
    receive(text);
    emit({ id, result: method === "turn/steer" ? { turnId: "turn" } : { turn: { id: "turn" } } });
    emit({ method: "item/completed", params: { threadId: thread, turnId: "turn", item: {
      id: params.clientUserMessageId, type: "userMessage", clientId: params.clientUserMessageId,
    } } });
    if (text.includes("hold patch")) emit({ method: "item/completed", params: { threadId: thread, turnId: "turn", item: {
      id: "patch", type: "fileChange", status: "completed", changes: ["/work/a", "/work/b"].map(path => ({ path, kind: { type: "update" } })),
    } } });
    if (text.includes("compact")) emit({ method: "item/completed", params: { threadId: thread, turnId: "turn", item: { id: "compact", type: "contextCompaction" } } });
    if (!text.includes("hold")) emit({ method: "turn/completed", params: { threadId: thread, turnId: "turn", turn: {
      id: "turn", status: text.includes("failure") ? "failed" : "completed", items: [{ type: "agentMessage", id: "result", phase: "final_answer", text: "done" }],
    } } });
  } else if (method === "turn/interrupt") note("interrupt");
}
