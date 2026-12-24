// A stand-in for Claude Code's stream-json (`claude -p --input-format stream-json …`), for `claude_steer.test.ts`: how it
// takes a message in while a turn runs, what a call it drops answers, and its ask, stop and withdraw frames. They are
// 2.1.355's: with CLAUDE_TEST_BIN the same tests run on the real one, so keep the two alike.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

type Wire = Record<string, any>;
const SKIPPED = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const STOPPED = "The user doesn't want to proceed with this tool use. STOP what you are doing and wait for the user to tell you how to proceed.";
const ASK_ABORTED = "Tool permission request aborted";

const asks = process.argv.includes("manual");
const put = (line: Wire) => process.stdout.write(`${JSON.stringify(line)}\n`);
const life = (uuid: string, state: string) => put({ type: "command_lifecycle", command_uuid: uuid, state });
const history: Wire[] = [];
const queue: Wire[] = [];
const answers = new Map<string, (response: Wire) => void>();
/** The running turn: `now` once a `priority: "now"` message came, `stop` once it was interrupted. */
let turn: { uuid: string; cut?: "now" | "stop"; cutting: PromiseWithResolvers<void>; child?: Bun.Subprocess } | undefined;
const cut = (how: "now" | "stop") => {
  if (!turn || turn.cut === "stop") return;
  turn.cut = how;
  turn.cutting.resolve();
  if (how === "stop") turn.child?.kill("SIGKILL");
};

/** One request to the model; undefined when the turn was cut while it wrote. */
async function ask(t: NonNullable<typeof turn>): Promise<Wire[] | undefined> {
  const res = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: JSON.stringify({ messages: history }) });
  const body = await Promise.race([res.text(), t.cutting.promise]);
  if (body === undefined) return undefined;
  const content: Wire[] = [];
  put({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } });
  for (const [, data] of body.matchAll(/^data: (.*)$/gm)) {
    const { type, index, content_block, delta } = JSON.parse(data!) as Wire;
    if (type === "content_block_start") content[index] = { ...content_block };
    else if (delta?.type === "text_delta") content[index]!.text += delta.text;
    else if (delta?.type === "input_json_delta") content[index]!.input = JSON.parse(delta.partial_json);
  }
  return content;
}

async function call(t: NonNullable<typeof turn>, use: Wire): Promise<string> {
  if (t.cut) return t.cut === "now" ? SKIPPED : STOPPED;
  if (asks) {
    const id = crypto.randomUUID();
    const answered = new Promise<Wire>((done) => answers.set(id, done));
    put({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: use.name, tool_use_id: use.id, input: use.input } });
    const answer = await Promise.race([answered, t.cutting.promise]);
    if (!answer) {
      put({ type: "control_cancel_request", request_id: id });
      return ASK_ABORTED;
    }
    if (answer.behavior !== "allow") return answer.message;
  }
  const child = Bun.spawn(["bash", "-c", use.input.command], { stdout: "pipe", stderr: "ignore" });
  t.child = child;
  const printed = await new Response(child.stdout).text();
  await child.exited;
  return t.cut === "stop" ? STOPPED : printed.trim();
}

async function run(first: Wire): Promise<void> {
  const t = (turn = { uuid: first.uuid as string, cutting: Promise.withResolvers<void>() } as NonNullable<typeof turn>);
  life(t.uuid, "started");
  if (first.message.content === "/compact") {
    put({ type: "system", subtype: "status", status: "compacting" });
    const summary = await ask(t);
    put({ type: "system", subtype: "status", status: null, compact_result: summary ? "success" : "failed" });
    if (summary) {
      history.splice(0, history.length, { role: "user", content: summary });
      put({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 15, post_tokens: 390 } });
    } else put({ type: "assistant", message: { id: `${t.uuid}-1`, role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Compaction canceled." }] } });
    return ended(t, { subtype: "success", is_error: false, result: summary ? "" : "Compaction canceled." });
  }
  history.push({ role: "user", content: [{ type: "text", text: first.message.content }] });
  const joined: string[] = [];
  let answer = "";
  for (let n = 1; ; n++) {
    const content = await ask(t);
    if (!content) break;
    history.push({ role: "assistant", content });
    for (const block of content) put({ type: "assistant", message: { id: `${t.uuid}-${n}`, role: "assistant", content: [block] } });
    const uses = content.filter((b) => b.type === "tool_use");
    answer = content.map((b) => b.text ?? "").join("");
    if (!uses.length) break;
    const results: Wire[] = [];
    for (const use of uses) {
      const result = { type: "tool_result", tool_use_id: use.id, content: await call(t, use) };
      results.push(result);
      put({ type: "user", message: { role: "user", content: [result] } });
    }
    history.push({ role: "user", content: results });
    if (t.cut) break;
    // What waits joins the turn beside the results.
    for (const next of queue.splice(0)) {
      results.push({ type: "text", text: `The user sent a new message while you were working:\n${next.message.content}` });
      joined.push(next.uuid);
      life(next.uuid, "started");
    }
  }
  for (const uuid of joined) life(uuid, "completed");
  ended(t, { subtype: t.cut === "stop" ? "error_during_execution" : "success", is_error: t.cut === "stop", result: answer, terminal_reason: t.cut ? "aborted_tools" : "completed" });
}

function ended(t: NonNullable<typeof turn>, result: Wire): void {
  put({ type: "result", ...result, user_message_uuid: t.uuid });
  life(t.uuid, t.cut ? "cancelled" : "completed");
  turn = undefined;
  const next = queue.shift();
  if (next) void run(next);
}

put({ type: "system", subtype: "init", model: "claude-opus-5-6", cwd: process.cwd(), session_id: "s", tools: ["Bash"], capabilities: ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1", "interrupt_send_now_v1"] });
for await (const raw of createInterface({ input: process.stdin })) {
  const line = JSON.parse(raw) as Wire;
  if (line.type === "user") {
    life(line.uuid, "queued");
    if (!turn) void run(line);
    else {
      queue.push(line);
      if (line.priority === "now") cut("now");
    }
  } else if (line.type === "control_response") answers.get(line.response.request_id)?.(line.response.response);
  // With a file `deaf` in its folder it takes no stop or withdraw, as one that hangs.
  else if (line.type === "control_request" && existsSync("deaf")) continue;
  else if (line.request?.subtype === "interrupt") {
    const { send_now } = line.request;
    put({ type: "control_response", response: { subtype: "success", request_id: line.request_id, response: { still_queued: queue.map((q) => q.uuid), ...(send_now ? { send_now: "stopped" } : {}) } } });
    // A withdraw that follows a stop is read before the stopped turn ends.
    setTimeout(() => cut("stop"));
  } else if (line.request?.subtype === "cancel_async_message") {
    const at = queue.findIndex((q) => q.uuid === line.request.message_uuid);
    if (at >= 0) life(queue.splice(at, 1)[0]!.uuid, "cancelled");
    put({ type: "control_response", response: { subtype: "success", request_id: line.request_id, response: { cancelled: at >= 0, message_uuid: line.request.message_uuid } } });
  }
}
process.exit(0);
