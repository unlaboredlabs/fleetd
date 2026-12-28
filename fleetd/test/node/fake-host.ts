// A stand-in for `fleetd session-host` (src/node/runner/host/serve.ts) that plays its claude too: `bun fake-host.ts session-host <dir>
// <session id> -- <program> <args…>`. It registers in <dir> (host.json), serves <dir>/sock with the host's lines
// ({"seq","event"} out, {"ack"} / {"command"} / "stop" in), and plays a claude that answers each Send with one run:
// RunStarted, an AssistantText "ok: <text>", the run's spans (the host's own builder), RunEnded Completed.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SpanBuilder, type SpanWire } from "../../src/node/runner/host/spans.ts";

const shellVar = (name: string): string => {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (envFile && existsSync(envFile)) {
    const out = Bun.spawnSync(["bash", "-c", `. "$1"; printf '%s' "\${!2:-}"`, "--", envFile, name], { env: process.env });
    if (out.exitCode === 0) return out.stdout.toString("utf8");
  }
  return process.env[name] ?? "";
};

const argv = process.argv.slice(2);
const [, dir, session] = argv;
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const model = flag("--model") ?? "";
if (!dir || !session) {
  // As `fleetd session-host` answers it.
  console.error("usage: fleetd session-host <dir> <session id> -- <program> <args…>");
  process.exit(2);
}
// As the Rust host: its dir is the node's to make (launch makes it); one swept away is no host.
if (!existsSync(dir)) process.exit(1);
// A machine too busy to get here: while the test holds starts back, this host never registers.
while (existsSync(join(dir, "../../held-starts"))) await Bun.sleep(20);
if (!existsSync(dir)) process.exit(1);
if (session === "devbox-mcp") {
  const { fleetd } = JSON.parse(readFileSync(flag("--mcp-config")!, "utf8")).mcpServers;
  const server = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/main.ts"), ...fleetd.args], {
    env: { ...process.env, ...fleetd.env }, stdin: "pipe", stdout: "pipe", detached: true,
  });
  server.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
  await server.stdin.flush();
  if ((await server.stdout.getReader().read()).done) throw new Error("agent-mcp exited before initialization");
  process.on("exit", () => server.stdin.end());
}
const kept: [number, string][] = [];
let seq = 0;
let conn: Bun.Socket<undefined> | undefined;
const spans = new SpanBuilder(session);
const emit = (event: unknown) => {
  const { RunStarted, RunEnded } = event as { RunStarted?: { run_id: string }; RunEnded?: { run_id: string; outcome: unknown } };
  if (RunStarted) spans.runStarted(RunStarted.run_id, Date.now());
  if (RunEnded) {
    const status: SpanWire["status"] = RunEnded.outcome === "Interrupted" ? "cancelled" : JSON.stringify(RunEnded.outcome).startsWith('{"Failed"') ? "failed" : "ok";
    const ran = spans.runEnded(RunEnded.run_id, status, [undefined, undefined], Date.now());
    if (ran.length) emit({ Spans: ran });
  }
  const line = JSON.stringify({ seq: ++seq, event });
  kept.push([seq, line]);
  conn?.write(`${line}\n`);
};
let waiting: { run: string; text: string; command?: string; tool?: string } | undefined;
const queued: { run: string; text: string }[] = [];
const armed: string[] = [];
const answer = (run: string, text: string) => {
  emit({ AssistantText: { message_id: `msg-${run}`, text: `ok: ${text}` } });
  emit({ RunEnded: { run_id: run, outcome: { Completed: { text: `ok: ${text}` } }, usage: null } });
};
// A turn that asks the endpoint first (ANTHROPIC_BASE_URL), then the next queued Send.
const viaApi = async (run: string, text: string) => {
  waiting = { run, text };
  const answered = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: "{}" }).catch(() => undefined);
  if (waiting?.run !== run) return;
  waiting = undefined;
  if (answered?.status === 529)
    emit({ RunEnded: { run_id: run, outcome: { Failed: { class: "overloaded", message: "API Error: Repeated 529 Overloaded errors", apiStatus: 529, retries: 0 } }, usage: null } });
  else if (answered?.status === 401)
    emit({ RunEnded: { run_id: run, outcome: { Failed: { class: "auth", message: "Invalid API key · Fix external API key", apiStatus: 401, retries: 0 } }, usage: null } });
  else answer(run, text);
  const next = queued.shift();
  if (next) {
    emit({ RunStarted: { run_id: next.run } });
    void viaApi(next.run, next.text);
  }
};
const exit = () => {
  emit({ Exited: { code: 0, signal: null, stderr_tail: "" } });
  setTimeout(() => process.exit(0), 200);
};
const sock = join(dir, "sock");
rmSync(sock, { force: true });
let buf = "";
const decoder = new TextDecoder();
Bun.listen({
  unix: sock,
  socket: {
    open(s) {
      conn = s;
      for (const [, line] of kept) s.write(`${line}\n`);
    },
    data(_s, chunk) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (line === "stop") return exit();
        if (line.ack !== undefined) {
          while (kept.length && kept[0]![0] <= line.ack) kept.shift();
          continue;
        }
        const cmd = line.command;
        if (cmd === "Interrupt" && waiting) {
          emit({ RunEnded: { run_id: waiting.run, outcome: "Interrupted", usage: null } });
          waiting = undefined;
        } else if (cmd?.Withdraw) {
          const at = queued.findIndex((q) => q.run === cmd.Withdraw.run_id);
          if (at >= 0) queued.splice(at, 1);
          emit({ Withdrawn: { run_id: cmd.Withdraw.run_id, cancelled: at >= 0, by_stop: false } });
          if (at >= 0) emit({ RunEnded: { run_id: cmd.Withdraw.run_id, outcome: "Interrupted", usage: null } });
        } else if (cmd?.Send && waiting) {
          const text = cmd.Send.text;
          queued.push({ run: cmd.Send.run_id, text: text === "echo send mode" ? cmd.Send.mode : text });
        } else if (cmd?.Send) {
          const { run_id, text } = cmd.Send;
          emit({ RunStarted: { run_id } });
          // Only a test's own stand-in on this machine: an account's endpoint elsewhere (a tailnet gateway in a test's
          // settings) is never called, as it may answer for real or never.
          if (/^http:\/\/(127\.0\.0\.1|localhost)[:/]/u.test(process.env.ANTHROPIC_BASE_URL ?? "")) {
            void viaApi(run_id, text);
            continue;
          }
          if (text.includes("flaky:")) {
            emit({ RunEnded: { run_id, outcome: { Failed: { class: "network", message: "Connection error.", retries: 0 } }, usage: null } });
            continue;
          }
          // `plan-limit:` fails as a plan at its usage limit while claude runs on a person's plan (a token, no key).
          if (text.includes("plan-limit:") && process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
            emit({ RunEnded: { run_id, outcome: { Failed: { class: "usage_limit", message: "You've hit your limit · resets 6pm", retries: 0 } }, usage: null } });
            continue;
          }
          // `cooled-model:` fails as CLIProxyAPI turns a model away while all its credentials cool down (2026-12-13),
          // classed as the runner classes those words, on any model but the profile's own.
          if (text.includes("cooled-model:") && model !== "claude-opus-5-5") {
            const message = `API Error: Request rejected (429) · All credentials for model ${model} are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (retry after 96h49m25s)`;
            const resetAt = new Date(Date.now() + (96 * 3600 + 49 * 60 + 25) * 1000).toISOString();
            emit({ RunEnded: { run_id, outcome: { Failed: { class: "usage_limit", message, apiStatus: 429, resetAt, retries: 0, model } }, usage: null } });
            continue;
          }
          if (text.includes("monitor:")) {
            const at = new Date().toISOString();
            const input = { description: "ci", timeout_ms: 600000 };
            emit({ Item: { id: `mon-${run_id}`, runId: run_id, status: "completed", title: "Monitor", startedAt: at, completedAt: at, updatedAt: at, kind: { type: "tool", toolName: "Monitor", input } } });
            armed.push(`mon-${run_id}`);
          }
          if (text.includes("hang:")) {
            // A turn whose stream went quiet: it ends only when interrupted.
            waiting = { run: run_id, text: "" };
            continue;
          }
          const [, how, printed] = /(print|shell):([A-Z_]+)/.exec(text) ?? [];
          if (printed !== undefined) {
            const value = shellVar(printed);
            const lines = `${printed}=${value}`.split("\n");
            const b64Wrapped = Buffer.from(value, "utf8").toString("base64").match(/.{1,76}/g)!.join("\n");
            const envFile = process.env.CLAUDE_ENV_FILE;
            const envText = envFile && existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
            const output =
              how === "shell"
                ? `${envText}\n$'${value.replaceAll("\n", "\\n")}'\n${b64Wrapped}\n`
                : `${value}\n${lines.map((l) => l.split("=")[0]).join("\n")}\n`;
            const command =
              how === "shell"
                ? `cat "$CLAUDE_ENV_FILE"; printf '%q\\n' "$${printed}"; printf '%s' "$${printed}" | base64`
                : `printenv ${printed}; env | cut -d= -f1`;
            const at = new Date().toISOString();
            const tool = `cmd-${run_id}`;
            emit({ Item: { id: tool, runId: run_id, status: "completed", title: "Bash", startedAt: at, completedAt: at, updatedAt: at, kind: { type: "command", command, output, exitCode: 0 } } });
            const config = process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME ?? "", ".claude");
            const project = join(config, "projects", realpathSync(process.cwd()).replace(/[^A-Za-z0-9]/g, "-"));
            mkdirSync(project, { recursive: true });
            for (const entry of [
              { type: "assistant", sessionId: session, message: { role: "assistant", content: [{ type: "tool_use", id: tool, name: "Bash", input: { command } }] } },
              { type: "user", sessionId: session, message: { role: "user", content: [{ type: "tool_result", tool_use_id: tool, content: output }] } },
            ])
              appendFileSync(join(project, `${session}.jsonl`), `${JSON.stringify(entry)}\n`);
            emit({ AssistantText: { message_id: `msg-${run_id}`, text: `it printed:\n${output}` } });
            emit({ RunEnded: { run_id, outcome: { Completed: { text: `it printed:\n${output}` } }, usage: null } });
            continue;
          }
          // A call of a connection's tool, asked for as claude asks: `tool:<name> <its input as JSON>`.
          const [, tool, toolInput] = /^tool:(\S+) (.*)$/s.exec(text) ?? [];
          if (tool !== undefined) {
            waiting = { run: run_id, text, tool };
            emit({ PermissionRequest: { request_id: `req-${run_id}`, tool_use_id: "tu1", tool_name: tool, input: JSON.parse(toolInput!), summary: tool } });
            continue;
          }
          if (text.includes("ask:")) {
            const [, holding] = /ask:([A-Z_]+)/.exec(text) ?? [];
            const command = holding === undefined ? "ls" : `echo '${shellVar(holding)}' | wc -c`;
            waiting = { run: run_id, text, command };
            emit({ PermissionRequest: { request_id: `req-${run_id}`, tool_use_id: "tu1", tool_name: "Bash", input: { command }, summary: command.slice(0, 40) } });
          } else answer(run_id, text);
        } else if (cmd?.Answer && waiting) {
          const w = waiting;
          waiting = undefined;
          const decided = cmd.Answer.decision as { behavior?: string; updatedInput?: { command?: string } | null };
          const ran = decided?.behavior === "allow" ? (decided.updatedInput?.command ?? w.command) : undefined;
          if (w.tool !== undefined) answer(w.run, decided?.behavior === "allow" ? `ran ${w.tool}` : `didn't run ${w.tool}`);
          else answer(w.run, /ask:[A-Z_]/.test(w.text) ? `${w.text} (${ran === undefined ? "not run" : ran === w.command ? "ran claude's command" : "ran a changed command"})` : w.text);
          for (const q of queued.splice(0)) {
            emit({ RunStarted: { run_id: q.run } });
            answer(q.run, q.text);
          }
        } else if (cmd?.Shutdown) exit();
      }
    },
    close() {
      conn = undefined;
    },
  },
});
process.on("SIGTERM", () => {
  for (const id of armed.splice(0)) emit({ WatchEnded: { tool_use_id: id } });
  emit({ Exited: { code: null, signal: 15, stderr_tail: "" } });
  setTimeout(() => process.exit(143), 200);
});
// What the session's claude would have been started with, for tests to read.
writeFileSync(join(dir, "env.json"), JSON.stringify(process.env));
writeFileSync(join(dir, "argv.json"), JSON.stringify(argv));
writeFileSync(join(dir, "host.json"), JSON.stringify({ protocol: 1, leadGroup: !session.startsWith("devbox-legacy") || undefined, liveOrderMask: true, doneAtLastEvent: true, boundaryJoins: true, routineJoins: true, hostPid: process.pid, hostStart: null, pid: process.pid, start: null, marker: process.env.FLEETD_RUNNER_SESSION ?? "" }));
