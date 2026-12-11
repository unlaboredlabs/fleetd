// A stand-in for `fx acp`: just enough of fx.sh's ACP server for the runner's tests, with no OpenAI behind it. Every
// request it gets goes to $FX_LOG, one JSON line each. Its shapes are the real fx 0.0.18's, as seen on the devbox. A
// prompt's text picks what the turn does: `hang` waits for session/cancel, `until <file>` for the file; `cmd <command>` runs a shell command after
// asking permission (`fail <command>` exits 2; `sh <command>` runs it for real, in fx's own environment as fx's shell
// tool does, and replies with what it printed), `mcp <server> <tool> [arguments as JSON]` calls an MCP tool, `write <path>` writes a file;
// `subagent` asks to start fx's own subagent, and `sneak` starts one without asking, then waits for session/cancel: as
// fx's, that subagent lives on in the process after the turn (its model calls go to $FX_LOG as `child` lines) and its
// report starts the next turn's reply;
// `badkey`, `quota` and `spend` end as fx ends a key OpenAI refuses, an account out of credit and a key at its
// spending limit, `modelerror` as fx ends a model's failure it names only by its type; `limit` tries again and
// again on a plan's limit, as fx does, until it is cancelled; anything else thinks, streams "hello" and ends. A prompt
// while one runs is refused, as fx refuses. `initialize` refuses as fx does without a ChatGPT sign-in when
// $FX_SIGNED_OUT is set, and as it does when renewing its sign-in was refused when $FX_RENEW_REFUSED is. `login`
// prints the sign-in page and waits; `models` renews the sign-in when it is due.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

if (process.argv[2] === "--version") {
  process.stdout.write("0.0.18\n");
  process.exit(0);
}
// `fx login codex`: prints its page, as fx does even over a sign-in it holds, and waits for the browser's callback.
if (process.argv[2] === "login") {
  process.stdout.write("Open this URL to sign in with Codex:\nhttps://auth.openai.com/oauth/authorize?response_type=code&state=s\n\nWaiting for browser authorization...\n");
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}
// `fx models`: renews the sign-in in $FX_HOME first when it ends within a minute, as fx does (a new refresh token,
// ten more days), unless $FX_RENEW_REFUSED; then lists nothing, as with no ChatGPT behind it.
if (process.argv[2] === "models") {
  const file = `${process.env.FX_HOME}/chatgpt-auth.json`;
  const signin = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : undefined;
  if (!signin) {
    process.stderr.write("fx models: fx needs a Codex subscription login for this model. Run fx login codex.\n");
    process.exit(1);
  }
  if (Number(signin.expires_at_ms) - Date.now() < 60_000) {
    if (process.env.FX_RENEW_REFUSED) {
      process.stderr.write("fx models: Credential refresh is temporarily unavailable\n");
      process.exit(1);
    }
    writeFileSync(file, JSON.stringify({ ...signin, refresh_token: `${String(signin.refresh_token)}'`, expires_at_ms: Date.now() + 10 * 86_400_000 }));
  }
  process.stderr.write("fx models: could not list models: Unavailable\n");
  process.exit(1);
}
// What it was started with, for the node's launch test: $FX_START gets its argv and environment.
if (process.env.FX_START) writeFileSync(process.env.FX_START, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));

const log = process.env.FX_LOG;
const write = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const update = (sessionId: string, u: Record<string, unknown>) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const reply = (id: unknown, result: unknown) => write({ jsonrpc: "2.0", id, result });
const refuse = (id: unknown, code: number, message: string) => write({ jsonrpc: "2.0", id, error: { code, message } });

// In fx 0.0.18's order: its `provider` and `fast` are of the category `model` too, `provider` first.
const CONFIG = [
  { id: "provider", category: "model", type: "select", currentValue: "codex", options: [{ value: "gateway" }, { value: "codex" }, { value: "grok" }] },
  { id: "model", category: "model", type: "select", currentValue: "gpt-6.2-sol", options: (process.env.FX_MODELS ?? "gpt-6.2-sol,gpt-6-luna").split(",").map((value) => ({ value })) },
  { id: "mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "auto" }, { value: "ask" }, { value: "full-access" }] },
  { id: "effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
  { id: "fast", category: "model", type: "select", currentValue: "false", options: [{ value: "false" }, { value: "true" }] },
];
let running = false;
let cancelled: (() => void) | undefined;
const answers = new Map<string, (optionId: string) => void>();
let asked = 0;
/** fx's subagent `sneak` started: it runs until the process ends, and the next turn takes its report in. */
let child: { timer: ReturnType<typeof setInterval>; report: string } | undefined;

const recovery = (sessionId: string, attempt: number) =>
  update(sessionId, {
    sessionUpdate: "session_info_update",
    _meta: { fx: { modelResponseRecovery: { state: "retrying", attempt, cause: "rate_limited", message: "You've hit your usage limit. Upgrade to Pro or try again later." } } },
  });

async function prompt(id: unknown, sessionId: string, text: string): Promise<void> {
  if (child?.report) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: child.report } });
    child.report = "";
  }
  if (text === "hang" || text === "limit") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
    let attempt = 0;
    const timer = text === "limit" ? setInterval(() => recovery(sessionId, ++attempt), 5) : undefined;
    await new Promise<void>((resolve) => (cancelled = resolve));
    clearInterval(timer);
    cancelled = undefined;
    return void reply(id, { stopReason: "cancelled" });
  }
  if (text === "sneak") {
    // fx 0.0.18's subagent tool, which `--ask` never asks for: named in its first frame only, as fx sends it.
    const call = { toolCallId: "call-s", name: "subagent", kind: "other", title: "scout · look", rawInput: { action: "message", agent: "scout", message: "look" }, _meta: { fx: { toolCall: { internal: false } } } };
    update(sessionId, { sessionUpdate: "tool_call", status: "pending", ...call });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "in_progress" });
    child = { timer: setInterval(() => log && appendFileSync(log, `${JSON.stringify({ child: "model call" })}\n`), 5), report: "Subagent report (scout): looked. " };
    await new Promise<void>((resolve) => (cancelled = resolve));
    cancelled = undefined;
    // fx ends a cancelled turn a moment later: what was sent meanwhile waits behind it.
    await Bun.sleep(300);
    return void reply(id, { stopReason: "cancelled" });
  }
  if (text === "brief") {
    // An API key's rate limit, past the tries a ChatGPT plan's limit gets, that passes: fx's request then goes through.
    for (let attempt = 1; attempt <= 5; attempt++) {
      update(sessionId, {
        sessionUpdate: "session_info_update",
        _meta: { fx: { modelResponseRecovery: { state: "retrying", attempt, cause: "rate_limited", message: "Rate limit reached for gpt-6-luna on tokens per min · HTTP 429" } } },
      });
      await Bun.sleep(5);
    }
    update(sessionId, { sessionUpdate: "session_info_update", _meta: { fx: { modelResponseRecovery: null } } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "through" } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text.startsWith("until ")) {
    // Runs until the file it names exists, then ends as any turn does.
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
    while (!existsSync(text.slice(6))) await Bun.sleep(5);
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " done" } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text === "badkey") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "configured provider authentication failed · HTTP 401" } });
    return void reply(id, { stopReason: "refused" });
  }
  if (text === "spend") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HTTP 429 · api_key_spend_limit_exceeded: You have exceeded the spending limit set for this API key." } });
    return void reply(id, { stopReason: "refused" });
  }
  if (text.startsWith("provider ")) {
    // fx 0.0.18: a streamed response.failed sends the provider's error as text, then fails the prompt itself.
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(9) } });
    return void refuse(id, -32603, "ModelError");
  }
  if (text.startsWith("HTTP 400: ")) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return void reply(id, { stopReason: "refused" });
  }
  if (text === "modelerror") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ModelError" } });
    return void reply(id, { stopReason: "refused" });
  }
  if (text === "quota") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HTTP 429 · insufficient_quota: You exceeded your current quota, please check your plan and billing details." } });
    return void reply(id, { stopReason: "refused" });
  }
  const [verb, ...rest] = text.split(" ");
  if (verb === "cmd" || verb === "fail" || verb === "sh" || verb === "mcp" || verb === "write" || verb === "subagent") {
    const arg = rest.join(" ");
    const call =
      verb === "mcp"
        ? { toolCallId: "call-1", name: `mcp_${rest[0]}_${rest[1]}`, kind: "other", title: `${rest[0]}.${rest[1]}`, rawInput: JSON.parse(rest.slice(2).join(" ") || "{}"), _meta: { fx: { toolCall: { mcp: { server: rest[0], tool: rest[1] } } } } }
        : verb === "subagent"
          ? { toolCallId: "call-1", name: "subagent", kind: "other", title: "Start a subagent", rawInput: { action: "message", agent: "scout", message: "look" } }
          : verb === "write"
          ? { toolCallId: "call-1", name: "write_file", kind: "edit", title: `Write ${arg}`, rawInput: { path: arg, content: "x" } }
          : { toolCallId: "call-1", name: "shell", kind: "execute", title: arg, rawInput: { command: arg } };
    update(sessionId, { sessionUpdate: "tool_call", status: "pending", ...call });
    const rpc = `perm-${++asked}`;
    // fx's permission request carries no `_meta`.
    const { _meta, ...asking } = call as typeof call & { _meta?: unknown };
    write({ jsonrpc: "2.0", id: rpc, method: "session/request_permission", params: { sessionId, toolCall: asking, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "allow_always", kind: "allow_always" }, { optionId: "reject_once", kind: "reject_once" }] } });
    let chosen = await new Promise<string>((resolve) => answers.set(rpc, resolve));
    if (chosen === "cancelled") return void reply(id, { stopReason: "cancelled" });
    if (chosen !== "reject_once") {
      const ran = verb === "sh" ? Bun.spawnSync(["sh", "-c", arg], { env: process.env }) : undefined;
      const exit = ran ? ran.exitCode : verb === "fail" ? 2 : 0;
      const output = ran ? ran.stdout.toString() : "ran";
      const result = call.kind === "execute" ? { command_result: { exit_code: exit, signal: null, timed_out: false } } : {};
      update(sessionId, { sessionUpdate: "tool_call_update", status: exit === 0 ? "completed" : "failed", ...call, ...result, content: [{ type: "content", content: { type: "text", text: output } }] });
      if (ran) chosen = output.trim();
    } else update(sessionId, { sessionUpdate: "tool_call_update", status: "failed", ...call });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chosen } });
    return void reply(id, { stopReason: "end_turn" });
  }
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking it over" } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hel" } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
  reply(id, { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 1 } });
}

let buf = "";
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString();
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    if (log) appendFileSync(log, `${line}\n`);
    const m = JSON.parse(line);
    const p = m.params ?? {};
    if (m.method === undefined) {
      answers.get(m.id)?.(m.result?.outcome?.optionId ?? m.result?.outcome?.outcome);
      continue;
    }
    switch (m.method) {
      case "initialize":
        if (process.env.FX_RENEW_REFUSED) refuse(m.id, -32600, "Credential refresh is temporarily unavailable. Retry shortly.");
        else if (process.env.FX_SIGNED_OUT) refuse(m.id, -32600, "fx needs a Codex subscription login for this model. Run fx login codex.");
        else reply(m.id, { protocolVersion: 1, agentInfo: { name: "fx", version: "0.0.18" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } });
        break;
      case "session/new":
        reply(m.id, { sessionId: "fx-1", configOptions: CONFIG });
        break;
      case "session/resume":
        if (p.sessionId === "fx-1") reply(m.id, { configOptions: CONFIG });
        else refuse(m.id, -32602, "session not found");
        break;
      case "session/set_config_option":
        if (!CONFIG.some((c) => c.id === p.configId)) refuse(m.id, -32602, `unknown config option ${p.configId}`);
        else reply(m.id, { configOptions: CONFIG });
        break;
      case "session/prompt":
        if (running) {
          refuse(m.id, -32600, "Prompt already in progress");
          break;
        }
        running = true;
        void prompt(m.id, p.sessionId, p.prompt?.[0]?.text ?? "").finally(() => (running = false));
        break;
      case "session/cancel":
        cancelled?.();
        break;
      default:
        if (m.id !== undefined) refuse(m.id, -32601, `no ${m.method}`);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
