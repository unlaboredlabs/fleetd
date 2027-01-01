// A stand-in for `agy acp`: just enough of Antigravity's ACP server for the runner's tests, with no Google behind it.
// Every request it gets goes to $AGY_LOG, one JSON line each. A prompt's text picks what the turn does:
// `hang` waits for session/cancel, or for a prompt sent mid-turn, which steers it as agy does (`hang-drop` ends on its
// network notice when steered); `cmd <command>` runs a command after asking permission (and `mcp <server> <tool> [arguments as JSON]`
// calls an MCP tool so), and a cancel answers that permission `cancelled`; one holding `plan-limit:` fails at a usage
// limit on any account but the team's key (GEMINI_API_KEY=team-key); anything else thinks,
// streams "hello" and ends. `authenticate` takes GEMINI_API_KEY, or `oauth-personal` once $AGY_SIGNIN exists;
// `session/new` with $AGY_SIGNED_OUT refuses. A session option's set is answered a moment later, as agy applies it, and a
// set or prompt that comes while one is unanswered is logged as `{"overlap": <method>}`. On a Gemini key, the prompt
// `call-model` asks the key's endpoint ($GOOGLE_GEMINI_BASE_URL) for the session's model as agy does, and says its answer.
// `drop-once` ends its first turn as agy 1.5.14 does once its tries at a call that got no answer run out (its words as
// the turn's last text, then `end_turn`), and every later turn as any other; `notice <words>` ends its turn on a notice
// in those words, after a tool call, as agy does. `swarm` adds a worker unasked, then waits for session/cancel;
// `workflow` asks for run_workflow after announcing it in progress, as agy 1.5.29 does.
// `acp --login` plays Antigravity's sign-in: a Google link, then the code
// `good-code` creates $AGY_SIGNIN.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { keptFile, keptText } from "../../src/shared/share_kept.ts";
import { agentInfo, configOptions as keyOptions } from "../fixtures/agy-1.6.7-session.json";
import { configOptions as signinOptions } from "../fixtures/agy-1.6.7-signin.json";

const CONFIG = process.env.GEMINI_API_KEY ? keyOptions : signinOptions;

if (process.argv[2] === "--version") {
  process.stdout.write(`${agentInfo.version}\n`);
  process.exit(0);
}
// What it was started with, for the node's launch test: $AGY_START gets its argv and environment.
if (process.env.AGY_START) writeFileSync(process.env.AGY_START, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));

if (process.argv.includes("--login")) {
  process.stdout.write("Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?state=fake\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n");
  let got = "";
  process.stdin.setRawMode?.(true);
  process.stdin.on("data", (d: Buffer) => {
    got += d.toString();
    if (!got.includes("\r")) return;
    const ok = got.trim() === "good-code";
    if (ok && process.env.AGY_SIGNIN) writeFileSync(process.env.AGY_SIGNIN, "");
    process.stdout.write(ok ? "\nSigned in.\n" : "\nThat code didn't work.\n");
    process.exit(ok ? 0 : 1);
  });
}

const log = process.env.AGY_LOG;
const write = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const update = (sessionId: string, u: Record<string, unknown>) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const reply = (id: unknown, result: unknown) => write({ jsonrpc: "2.0", id, result });
const refuse = (id: unknown, code: number, message: string) => write({ jsonrpc: "2.0", id, error: { code, message } });

let model = CONFIG[0]!.currentValue;
let setting = 0;
const overlap = (method: string) => {
  if (setting > 0 && log) appendFileSync(log, `${JSON.stringify({ overlap: method })}\n`);
};
let cancelled: ((how: "cancel" | "steer") => void) | undefined;
const answers = new Map<string, (optionId: string) => void>();
let asked = 0;
let dropped = false;

async function prompt(id: unknown, sessionId: string, text: string): Promise<void> {
  if (text === "detached-many") {
    // The turn ends once all six are up in sessions of their own: one still starting then isn't seen as left running.
    const command = "for i in 1 2 3 4 5 6; do setsid sh -c 'echo >> up; while [ ! -e go ]; do sleep 0.05; done; exit 0' </dev/null >/dev/null 2>&1 & done; until [ \"$(cat up 2>/dev/null | wc -l)\" -eq 6 ]; do sleep 0.02; done";
    const call = { toolCallId: "many", name: "run_command", kind: "execute", title: "Start servers", rawInput: { CommandLine: command, toolSummary: "Start servers" } };
    update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
    update(sessionId, { sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: { exit_code: Bun.spawnSync(["sh", "-c", command]).exitCode } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started." } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text === "serves-app") {
    // A server of the agent's own on a port it chose, under a shell as `npm run dev` runs one, left up past the turn.
    const server = `require("node:net").createServer().listen(${readFileSync("port", "utf8")}, "127.0.0.1", () => require("node:fs").writeFileSync("ready", "up\\n"))`;
    writeFileSync("server.cjs", server);
    Bun.spawnSync(["sh", "-c", `setsid sh -c '"${process.execPath}" server.cjs; exit 5' </dev/null >/dev/null 2>&1 & cat ready`]);
    update(sessionId, { sessionUpdate: "tool_call", status: "completed", toolCallId: "serve", name: "run_command", kind: "execute", title: "Start the app", rawInput: { CommandLine: "npm run dev &" } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Its link is up." } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text === "serves-own" || text === "tests-app") {
    // The same server run by agy itself, past the turn's end, as a script its shell becomes, so no process is named as
    // the command is; `tests-app` starts it for a test run beside it, which is there before the server says it is up.
    writeFileSync("server.cjs", `#!${process.execPath}\nrequire("node:net").createServer().listen(${readFileSync("port", "utf8")}, "127.0.0.1", () => require("node:fs").writeFileSync("ready", "up\\n"))`, { mode: 0o755 });
    writeFileSync("tests.cjs", `#!${process.execPath}\nfor (const [bin, arg] of [["sleep", "600"], ["./server.cjs"]]) require("node:child_process").spawn(bin, arg ? [arg] : [])`, { mode: 0o755 });
    const command = `cd . && NODE_ENV=test ./${text === "serves-own" ? "server.cjs" : "tests.cjs"}`;
    update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", toolCallId: "serve", name: "run_command", kind: "execute", title: "Start the app", rawInput: { CommandLine: command, IsDaemon: true } });
    Bun.spawn(["bash", "-c", command], { stdio: ["ignore", "ignore", "ignore"] });
    readFileSync("ready");
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It is up." } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (["detached-check", "native-check", "shared-check"].includes(text)) {
    const command = text === "native-check" ? "bun test" : "setsid sh -c 'echo $$ > ready; read answer < release; exit 23' </dev/null >/dev/null 2>&1 & cat ready";
    const call = { toolCallId: "check", name: "run_command", kind: "execute", title: "Run check", rawInput: { CommandLine: command, toolSummary: "Run check" } };
    update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
    if (text !== "native-check") {
      const shell = Bun.spawnSync(["sh", "-c", command]);
      if (text === "shared-check") {
        const pid = Number(shell.stdout.toString().trim());
        const file = keptFile(join(dirname(log!), "node", "hosts", text));
        writeFileSync(file, keptText([{ port: 4173, untilMs: Date.now() + 60_000, group: { pid, pgid: pid } }]));
      }
      update(sessionId, { sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: { exit_code: shell.exitCode } });
    }
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text === "call-model") {
    const base = process.env.GOOGLE_GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com";
    const answer = await fetch(`${base}/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": process.env.GEMINI_API_KEY ?? "", "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${answer.status} ${await answer.text()}` } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text === "hang" || text === "hang-drop") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
    let mine: ((how: "cancel" | "steer") => void) | undefined;
    const how = await new Promise<"cancel" | "steer">((resolve) => (cancelled = mine = resolve));
    if (cancelled === mine) cancelled = undefined;
    // Steered: agy answers the running prompt at once, with no usage, and the new prompt carries the turn on;
    // `hang-drop` gives up on the model first, as a turn steered in agy's tries at a call does.
    if (how === "steer" && text === "hang-drop") update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ There was a network issue connecting to the server, please try again.\n" } });
    reply(id, how === "steer" ? { stopReason: "end_turn" } : { stopReason: "cancelled" });
    return;
  }
  if (text.startsWith("cmd ") || text.startsWith("mcp ")) {
    const command = text.slice(4);
    const [server, tool, ...args] = command.split(" ");
    const call = text.startsWith("cmd ")
      ? { toolCallId: "call-1", name: "run_command", kind: "execute", title: command, rawInput: { CommandLine: command } }
      : { toolCallId: "call-1", name: "mcp_tool", kind: "other", title: `Run mcp_${server}_${tool}`, rawInput: { ServerName: server, ToolName: tool, ...(args.length ? { Arguments: args.join(" ") } : {}) } };
    update(sessionId, { sessionUpdate: "tool_call", status: "pending", ...call });
    const rpc = `perm-${++asked}`;
    write({ jsonrpc: "2.0", id: rpc, method: "session/request_permission", params: { sessionId, toolCall: call, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    const chosen = await new Promise<string>((resolve) => answers.set(rpc, resolve));
    // A cancelled turn's permission comes back cancelled: the turn ends so.
    if (chosen === "cancelled") return void reply(id, { stopReason: "cancelled" });
    if (chosen === "allow") update(sessionId, { sessionUpdate: "tool_call_update", status: "completed", ...call, rawOutput: { output: "ran", exit_code: 0 } });
    else update(sessionId, { sessionUpdate: "tool_call_update", status: "failed", ...call, rawOutput: { output: "denied" } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chosen } });
    reply(id, { stopReason: "end_turn" });
    return;
  }
  if (text === "tool-daemons") {
    // What agent-browser, adb, agent-device and an app run under Xvfb leave behind, under the names and arguments they really run with.
    const daemon = "$PWD/helpers/agent-device/dist/src/internal/daemon.js";
    const left = "</dev/null >/dev/null 2>&1 &";
    const command = [
      `mkdir -p "$(dirname "${daemon}")"; mkfifo helpers/hold; echo 'echo $$ >> helpers/up; read x < helpers/hold' | tee helpers/serve > "${daemon}"`,
      `AGENT_BROWSER_DAEMON=1 setsid bash -c 'exec -a "$PWD/bin/agent-browser" bash "$0"' helpers/serve ${left}`,
      `setsid bash -c 'exec -a adb bash "$0" -L tcp:5037 fork-server server --reply-fd 4' helpers/serve ${left}`,
      `setsid bash "${daemon}" ${left}`,
      `for name in dbus-daemon dbus-launch Xvfb; do setsid bash -c 'exec -a "/usr/bin/$1" bash "$0"' helpers/serve $name ${left} done`,
      `until [ "$(cat helpers/up 2>/dev/null | wc -l)" -eq 6 ]; do sleep 0.02; done`,
    ].join("\n");
    const call = { toolCallId: "daemons", name: "run_command", kind: "execute", title: "Open the app", rawInput: { CommandLine: command, toolSummary: "Open the app" } };
    update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
    update(sessionId, { sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: { exit_code: Bun.spawnSync(["bash", "-c", command]).exitCode } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text === "swarm") {
    // agy 1.5.29's swarm adds a worker conversation unasked; its frames after the first name no tool.
    const call = { toolCallId: "call-w", name: "swarm", kind: "other", title: "swarm", rawInput: { action: "add", name: "scout" } };
    update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
    await new Promise<void>((resolve) => (cancelled = () => resolve()));
    cancelled = undefined;
    return void reply(id, { stopReason: "cancelled" });
  }
  if (text === "workflow") {
    // agy 1.5.29's run_workflow: announced in progress, then pending, then asked for; refused, it runs and fails.
    const call = { toolCallId: "call-f", name: "run_workflow", kind: "other", title: "run_workflow", rawInput: { script: "agent('scout')" } };
    update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...call });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "pending" });
    const rpc = `perm-${++asked}`;
    write({ jsonrpc: "2.0", id: rpc, method: "session/request_permission", params: { sessionId, toolCall: call, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    const chosen = await new Promise<string>((resolve) => answers.set(rpc, resolve));
    if (chosen === "cancelled") return void reply(id, { stopReason: "cancelled" });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "in_progress" });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: chosen === "allow" ? "completed" : "failed" });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chosen } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text === "drop-once" && !dropped) {
    dropped = true;
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading the diff." } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ There was a network issue connecting to the server, please try again.\n" } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text.startsWith("notice ")) {
    const call = { toolCallId: "call-n", name: "view_file", kind: "read", title: "Read README.md", rawInput: { AbsolutePath: "README.md" } };
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading." } });
    update(sessionId, { sessionUpdate: "tool_call", status: "completed", ...call, rawOutput: { output: "readme" } });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n⚠ ${text.slice(7)}\n` } });
    return void reply(id, { stopReason: "end_turn" });
  }
  if (text.startsWith("limit-once:") || (text.includes("plan-limit:") && process.env.GEMINI_API_KEY !== "team-key")) return void refuse(id, -32000, "You've hit your usage limit for Gemini 4 Argon.");
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking it over" } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hel" } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
  update(sessionId, { sessionUpdate: "usage_update", used: 10, size: 100 });
  reply(id, { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 3, cachedReadTokens: 2, cachedWriteTokens: 0 } });
}

let buf = "";
if (!process.argv.includes("--login")) process.stdin.on("data", (chunk: Buffer) => {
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
        reply(m.id, { protocolVersion: 1, agentInfo, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } });
        break;
      case "authenticate":
        if (p.methodId === "oauth-personal" && process.env.AGY_SIGNIN && existsSync(process.env.AGY_SIGNIN)) reply(m.id, { _meta: { antigravity: { tier: { name: "Google AI Pro" } } } });
        else if (p.methodId === "gemini-api-key" && process.env.GEMINI_API_KEY) reply(m.id, {});
        else refuse(m.id, -32000, "Authentication required");
        break;
      case "session/new":
        if (process.env.AGY_SIGNED_OUT) refuse(m.id, -32000, "Authentication required");
        else reply(m.id, { sessionId: "agy-1", configOptions: CONFIG });
        break;
      case "session/resume":
        if (p.sessionId === "agy-1") reply(m.id, { configOptions: CONFIG });
        else refuse(m.id, -32602, "conversation not found");
        break;
      case "session/set_config_option":
        overlap(m.method);
        setting++;
        void Bun.sleep(20).then(() => {
          setting--;
          if (p.configId === "model") model = p.value;
          const option = CONFIG.find((o) => o.id === p.configId);
          if (option && !process.env.AGY_IGNORE_CONFIG) option.currentValue = p.value;
          reply(m.id, { configOptions: CONFIG });
        });
        break;
      case "session/prompt":
        overlap(m.method);
        if (cancelled) {
          // A prompt mid-turn: the running one answers first, then this one carries the turn on.
          cancelled("steer");
          void Bun.sleep(10).then(() => prompt(m.id, p.sessionId, p.prompt?.[0]?.text ?? ""));
        } else void prompt(m.id, p.sessionId, p.prompt?.[0]?.text ?? "");
        break;
      case "session/cancel":
        cancelled?.("cancel");
        break;
      default:
        if (m.id !== undefined) refuse(m.id, -32601, `no ${m.method}`);
    }
  }
});
if (!process.argv.includes("--login")) process.stdin.on("end", () => process.exit(0));
