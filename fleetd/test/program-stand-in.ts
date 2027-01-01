// The programs’ stdio protocols, without a model or a sign-in.
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [home, file, thread, door] = Bun.argv.slice(2) as string[];
const path = join(home!, file!);
const grok = file!.startsWith(".grok/");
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

// Antigravity on a Google sign-in: its token is in a file, not in the environment.
const google = file!.startsWith(".gemini/") && !process.env.GEMINI_API_KEY;
const internal = (op: string, body: object) => fetch(`http://localhost/v1internal:${op}?a=1`, {
  unix: door, method: "POST", body: JSON.stringify(body), headers: {
    authorization: "Bearer " + JSON.parse(readFileSync(join(home!, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).token.access_token, "x-goog-api-key": "drop",
  },
});

let planned = true;

let active: string | undefined;
const late: unknown[] = [];
let joining = "";
let queued: string | undefined;
let activeText = "";
const extraRequest = () => model([{ type: "tool_result", tool_use_id: "command", content: "stopped" }]);
async function model(text: unknown, name?: string) {
  const response = await fetch("http://localhost/model?a=1", {
    unix: door, method: "POST", headers: { "x-api-key": process.env.ANTHROPIC_API_KEY! },
    body: JSON.stringify({ ...(name ? { model: name } : {}), messages: [{ role: "user", content: text }] }),
  });
  await response.body?.cancel();
  if (response.status === 409) note("retry " + response.headers.get("x-should-retry"));
  return response.status;
}

for await (const raw of console) {
  const { id, method, params, type, message, uuid, request, request_id } = JSON.parse(raw);
  if (type === "user") {
    const text = JSON.stringify(message.content);
    note("input " + uuid);
    if (message.content === "Generate a short title" || message.content === "Review changes") {
      if (message.content === "Review changes") queued = uuid;
      emit({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
      continue;
    }
    if (text.includes("hold for joined send")) emit({ type: "system", subtype: "init", model: "claude-opus-5-6", cwd: "/work", session_id: "s", tools: ["Bash"], capabilities: ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1", "interrupt_send_now_v1"] });
    if (text.includes("join this send")) {
      receive(text);
      joining = message.content;
      emit({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
      if (!joining.includes("late join")) emit({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
      continue;
    }
    active = uuid;
    activeText = text;
    receive(text);
    const short = message.content === "short" || message.content === "no";
    const lateStart = short || text.includes("late start");
    const start = { type: "command_lifecycle", command_uuid: uuid, state: "started" };
    if (!lateStart) {
      if (late.length) late.push(start);
      else emit(start);
    }
    if (text.includes("hold edit")) {
      emit({ type: "assistant", message: { id: "reply", content: [{ type: "tool_use", id: "write", name: "Write", input: { file_path: "/work/a", content: "x" } }] } });
      emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "write", content: "ok" }] } });
    }
    if (short || text.includes("try model") || text.includes("Read them again")) {
      const answer = model(message.content, lateStart ? "model-1" : undefined);
      // The next HTTP request overtakes stdout, but stdout itself stays in order.
      if (late.length) {
        const extra = text.includes("extra request") && extraRequest();
        await Bun.sleep(text.includes("slow stdout") ? 1250 : 100);
        if (late.length > 1) {
          // Deliver the intermediate start in the same read as the previous result.
          console.log(late.splice(0, 2).map(line => JSON.stringify(line)).join("\n"));
          await Bun.sleep(50);
        }
        late.splice(0).forEach(emit);
        await extra;
      }
      const status = await answer;
      if (lateStart) emit(start);
      if (status !== 200) {
        emit({ type: "result", subtype: "success", terminal_reason: "api_error", is_error: true, result: "API Error: " + status, api_error_status: status, user_message_uuid: uuid });
        active = undefined;
        // Claude can deliver lifecycle bookkeeping in a later stdout read, after the next send.
        await Bun.sleep(5);
        emit({ type: "command_lifecycle", command_uuid: uuid, state: "cancelled" });
        continue;
      }
    }
    if (text.includes("thinking retry")) {
      await model(text);
      emit({ type: "assistant", message: { id: "thinking", content: [{ type: "thinking", thinking: "checking" }] } });
    }
    if (text.includes("compact")) emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 1200 } });
    if (!text.includes("hold")) {
      emit({ type: "result", subtype: "success", is_error: false, result: "done", user_message_uuid: uuid });
      active = undefined;
    }
  } else if (type === "control_request") {
    note(request.subtype);
    if (request.send_now) {
      emit({ type: "control_response", response: { subtype: "success", request_id, response: { send_now: "delivering" } } });
      const result = { type: "tool_result", tool_use_id: "command", content: "done" };
      appendFileSync(path, JSON.stringify({ message: { content: [result] } }) + "\n");
      const answer = model([result, { type: "text", text: "The user sent a new message while you were working:\n" + joining }]);
      if (joining.includes("late join")) {
        await Bun.sleep(100);
        emit({ type: "command_lifecycle", command_uuid: request.message_uuid, state: "started" });
      }
      const status = await answer;
      emit({ type: "result", subtype: "success", is_error: status !== 200, api_error_status: status === 200 ? undefined : status, result: "done", user_message_uuid: active });
      active = undefined;
    } else if (request.subtype === "cancel_async_message") {
      emit({ type: "command_lifecycle", command_uuid: request.message_uuid, state: "cancelled" });
    } else if (request.subtype === "interrupt" && active) {
      if (activeText.includes("extra request")) await extraRequest();
      const end = { type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_by_user", user_message_uuid: active };
      if (activeText.includes("delayed question")) {
        // The middle turn asks only after the second interrupt. Its start is still in stdout.
        const answer = model(JSON.parse(activeText));
        await Bun.sleep(100);
        emit(late.shift());
        const status = await answer;
        note("middle " + status);
        late.splice(0).forEach(emit);
        emit({ type: "result", subtype: "success", is_error: status !== 200, api_error_status: status, result: status === 200 ? "done" : "API Error: " + status, user_message_uuid: active });
        active = undefined;
      } else if (activeText.includes("reminder")) {
        note("reminder " + await model([
          { type: "tool_result", tool_use_id: "command", content: "stopped" },
          { type: "text", text: "<system-reminder>\nDo not edit generated files.\n</system-reminder>" },
        ]));
        emit(end);
      } else if (queued) {
        receive("Review changes");
        if (!activeText.includes("late end")) emit(end);
        await Bun.sleep(50);
        const answer = model("Review changes");
        await Bun.sleep(50);
        if (activeText.includes("late end")) emit(end);
        emit({ type: "command_lifecycle", command_uuid: queued, state: "started" });
        const status = await answer;
        emit({ type: "result", subtype: "success", is_error: status !== 200, api_error_status: status, result: "done", user_message_uuid: queued });
        queued = undefined;
      } else if (activeText.includes("title")) {
        const before = model("Generate a short title");
        await Bun.sleep(50);
        emit(end);
        note("before end " + await before);
      } else if (activeText.includes("late end")) late.push(end);
      else emit(end);
    }
  }
  else if (method === "initialize") emit({ jsonrpc: "2.0", id, result: {} });
  else if (method === "authenticate") emit({ jsonrpc: "2.0", id, result: {} });
  else if (method === "session/new" || method === "session/resume") {
    note(method);
    note(JSON.stringify(params.mcpServers));
    if (google) {
      const { ok, status } = await internal("loadCodeAssist", { project: "" });
      planned = ok;
      note(`plan ${status}`);
    }
    const configOptions = grok ? [{ id: "model", currentValue: "grok-4.7" }, { id: "thought_level", currentValue: "high" }] : undefined;
    emit({ jsonrpc: "2.0", id, result: { sessionId: thread, configOptions } });
  } else if (method === "session/cancel") {
    note(method);
    emit({ jsonrpc: "2.0", id: active, result: { stopReason: "cancelled" } });
  } else if (method === "session/prompt") {
    note(params.prompt[0].text);
    if (!planned) {
      emit({ jsonrpc: "2.0", id, error: { code: -32603, message: "failed to construct executor: plan model not specified; you must specify a valid model" } });
      continue;
    }
    if (grok && params.prompt[0].text.includes("hold")) {
      active = id;
      continue;
    }
    const db = new Database(path);
    db.run("PRAGMA journal_mode = WAL");
    if (grok) {
      db.run("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT)");
      db.run("CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)");
      db.query("INSERT OR REPLACE INTO ItemTable VALUES ('agentHost:sessionManifest', ?)").run(JSON.stringify({
        sessionId: thread, origin: "host-native", createdAtMs: 1, latestRootBlobIdHex: "abc",
      }));
      const write = db.query("INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)");
      write.run("agentKv:blob:request", Buffer.from('{"role":"assistant","toolCallId":"call-1"}'));
      const ask = () => fetch("http://localhost/v1/responses?a=1", {
        unix: door, method: "POST", headers: { authorization: "Bearer " + process.env.XAI_API_KEY },
        body: JSON.stringify({ input: [{ type: "function_call_output", call_id: "call-1", output: "private-value" }] }),
      });
      const response = ask();
      await Bun.sleep(80);
      write.run("agentKv:blob:answer", Buffer.from('{"role":"tool","content":[{"toolCallId":"call-1","content":"private-value"}]}'));
      let answer = await response;
      db.close();
      // Like 2.0.25, retry an incomplete event stream.
      if (answer.ok && !(await answer.text()).includes("response.completed")) answer = await ask();
      if (answer.ok) emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      else {
        const { error } = await answer.json() as { error: { message: string } };
        emit({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error", data: {
          message: `API error (status ${answer.status} ${answer.statusText}): ${error.message}`, http_status: answer.status,
        } } });
      }
      continue;
    }
    db.run("CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, step_payload BLOB, label TEXT, task_details BLOB)");
    db.query("INSERT INTO steps VALUES (15, 3, ?, ?, NULL)").run(Buffer.from("call-1"), "private-value");
    const status = ({ stopped: 6, failed: 7, background: 2 } as Record<string, number>)[params.prompt[0].text] ?? 3;
    const pending = db.query("INSERT INTO steps VALUES (132, 2, ?, 'running', NULL)").run(Buffer.from("call-1"));
    const input = { contents: [{ parts: [{ functionResponse: { id: "call-1", response: { output: "private-value" } } }] }] };
    const ask = (requestId: string) => internal("streamGenerateContent", { project: "proj", requestId, request: input });
    const response = google ? ask("agent/1") : fetch("http://localhost/g/v1beta/models/gemini-4-neon:streamGenerateContent?a=1", {
      unix: door, method: "POST", headers: { "x-goog-api-key": process.env.GEMINI_API_KEY!, authorization: "drop", "x-api-key": "drop" },
      body: JSON.stringify(input),
    });
    await Bun.sleep(100);
    db.query("UPDATE steps SET status = ?, step_payload = ?, task_details = ? WHERE rowid = ?")
      .run(status, Buffer.from("call-1:private-value:ok"), status === 2 ? Buffer.from("task") : null, pending.lastInsertRowid);
    const answer = await response;
    if (google) {
      // Like agy on this sign-in, take an error only as a line of its own, and say it in a chunk of its own.
      const line = (await answer.text()).split("\n").find(l => l.startsWith('{"error"'));
      const { error } = line ? JSON.parse(line) : {};
      if (error) emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: thread, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n⚠ ${error.status} (code ${error.code}): ${error.message}\n` },
      } } });
      else {
        emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: thread, update: { sessionUpdate: "tool_call", toolCallId: "call-2", kind: "edit", title: "a", status: "completed", rawInput: { path: "/work/a" } } } });
        await Bun.sleep(50);
        note(`again ${(await ask("agent/2")).status}`);
      }
    } else if (answer.ok) await answer.body?.cancel();
    else {
      const { error } = await answer.json() as { error: { code: number; message: string } };
      emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: thread, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n⚠ agent executor error: Error ${error.code}, Message: ${error.message}\n` },
      } } });
    }
    db.close();
    emit({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  else if (method === "thread/start" || method === "thread/resume") {
    note(method);
    note(JSON.stringify(params.config.mcp_servers));
    note(JSON.stringify(params.config.model_providers));
    emit({ id, result: {
      modelProvider: "fleetd", model: params.model, approvalPolicy: "untrusted", approvalsReviewer: "user", thread: { id: thread, cliVersion: "1" },
    } });
  } else if (method === "turn/start" || method === "turn/steer") {
    const text = JSON.stringify(params.input);
    if (!text.includes("before log")) receive(text);
    emit({ id, result: method === "turn/steer" ? { turnId: "turn" } : { turn: { id: "turn" } } });
    emit({ method: "item/completed", params: { threadId: thread, turnId: "turn", item: {
      id: params.clientUserMessageId, type: "userMessage", clientId: params.clientUserMessageId,
    } } });
    if (text.includes("hold patch")) {
      emit({ method: "item/completed", params: { threadId: thread, turnId: "turn", item: {
        id: "patch", type: "fileChange", status: "completed", changes: ["/work/a", "/work/b"].map(path => ({ path, kind: { type: "update" } })),
      } } });
      emit({ method: "item/completed", params: { threadId: thread, turnId: "turn", item: {
        id: "after-patch", type: "agentMessage", phase: "commentary", text: "Checking the patch",
      } } });
    }
    if (text.includes("compact")) emit({ method: "item/completed", params: { threadId: thread, turnId: "turn", item: { id: "compact", type: "contextCompaction" } } });
    if (!text.includes("hold")) emit({ method: "turn/completed", params: { threadId: thread, turnId: "turn", turn: {
      id: "turn", status: text.includes("failure") ? "failed" : "completed", items: [{ type: "agentMessage", id: "result", phase: "final_answer", text: "done" }],
    } } });
  } else if (method === "turn/interrupt") note("interrupt");
}
