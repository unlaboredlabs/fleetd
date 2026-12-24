import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { answerLine, type LeadSocketHooks } from "../lead/channel.ts";
import * as claude from "../runner/claude_spec.ts";
import * as codex from "../runner/codex_spec.ts";
import { HostLink, PROTOCOL, type HostHandlers } from "../runner/host_link.ts";
import { CodexDriver, withHistory } from "../runner/host/codex.ts";
import type { AcpOut } from "../runner/host/acp.ts";
import type { SessionCommand, RunnerEvent } from "../runner/host/events.ts";
import { systemNow } from "../runner/host/mapper.ts";
import type { BenchTurn } from "./bench.ts";
import type { SessionRow } from "./store.ts";

export async function offlineHost(path: string, turn: BenchTurn, row: SessionRow, history?: string, hooks?: LeadSocketHooks) {
  const { dispatchId, identity } = turn;
  const { sessionId } = identity;
  const { model, effort, runtimeMode } = row.summary;
  const { role, systemPrompt, allowedOnly, exactReview, fast, ultrafast } = row.local;
  if (!identity.runId || !role || role === "plain" || codex.codexModel(model) !== "gpt-6.3-astra" || effort !== "medium" || fast || ultrafast) {
    throw new Error("Offline Bench supports only assigned Codex gpt-6.3-astra medium turns");
  }
  const fleetd = { command: "/bin/fleetd", args: ["agent-mcp", "--role", role === "worker" ? "worker" : "lead"],
    env: { FLEETD_THREAD_ID: sessionId, FLEETD_NODE_SOCK: "/run/broker.sock" } };
  const spec = codex.spec({
    model, effort, cwd: "/work", systemPrompt, addDirs: [], stateFile: "", apiKey: true, history,
    approval: runtimeMode === "approval-required" || !!allowedOnly, allowedOnly: !!allowedOnly,
    allow: [...(row.local.allowedTools ?? []), ...(allowedOnly ? [] : claude.roleAllowed(role, runtimeMode))],
    deny: [...claude.ALWAYS_DISALLOWED, ...claude.roleDisallowed(role), ...(row.local.disallowedTools ?? []), "Monitor"],
    ask: allowedOnly ? [] : claude.roleAsk(role, runtimeMode), mcpConfig: JSON.stringify({ mcpServers: { fleetd } }),
  });
  spec.config.shell_environment_policy = { inherit: "all", exclude: ["BENCH_MODEL"] };
  const driver = new CodexDriver(spec, turn.carry?.threadId, threadId => { turn.threadId = threadId; }, sessionId);
  turn.threadId = turn.carry?.threadId;
  const socket = createConnection(path);
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const write = (value: unknown) => socket.write(`${JSON.stringify(value)}\n`);
  let host: HostHandlers | undefined;
  let seq = 0;
  let sent = false;
  let requestId: number | undefined;
  let witnessed = false;
  const pending: RunnerEvent[] = [];
  const opened = Promise.withResolvers<number>();
  const accepted = Promise.withResolvers<void>();
  turn.accepted = accepted.promise;
  void accepted.promise.catch(() => {});
  const abort = () => socket.destroy();
  const timer = setTimeout(abort, 60_000);
  turn.abort.signal.addEventListener("abort", abort, { once: true });
  function emit(event: RunnerEvent) {
    host?.data(null, Buffer.from(`${JSON.stringify({ seq: ++seq, event })}\n`));
  }
  function output(out?: AcpOut, spent = false) {
    if (!out) return;
    for (const reply of out.replies) {
      const request = reply as { method?: string; id?: number };
      if (request.method === "turn/start") requestId = request.id;
      write({ rpc: reply });
    }
    for (const event of out.events) {
      if (spent && typeof event === "object" && "RunEnded" in event && typeof event.RunEnded.outcome === "object" && "Failed" in event.RunEnded.outcome) {
        const { resetAt: _, ...failure } = event.RunEnded.outcome.Failed;
        event.RunEnded.outcome = { Failed: { ...failure, class: "tries_spent" } };
      }
      if (witnessed) emit(event);
      else pending.push(event);
    }
    if (out.close) abort();
  }
  function command(cmd: SessionCommand) {
    if (typeof cmd === "object" && "Send" in cmd && !sent && cmd.Send.run_id === (turn.alias ?? identity.runId)) {
      sent = true;
      write({ plannedInput: withHistory(history, [{ type: "text", text: cmd.Send.text, text_elements: [] }]) });
      output(driver.start());
      output(driver.send(cmd.Send.run_id, cmd.Send.text, cmd.Send.mode, [], cmd.Send.leadGroup));
    } else if (typeof cmd === "object" && "Answer" in cmd) {
      output(driver.answer(cmd.Answer.request_id, cmd.Answer.decision, cmd.Answer.by ?? undefined, systemNow()));
    } else {
      driver.stopping();
      abort();
    }
  }
  lines.on("line", line => {
    try {
      const frame = JSON.parse(line);
      if (frame.dispatchId !== dispatchId) return abort();
      if (!sent && Number.isSafeInteger(frame.pid) && frame.pid > 1) return opened.resolve(frame.pid);
      if (!sent) return abort();
      if (frame.turnId !== undefined) {
        if (witnessed || requestId === undefined || frame.rpc?.id !== requestId || frame.rpc.error || frame.rpc.method ||
          typeof frame.turnId !== "string" || !frame.turnId.trim() || frame.rpc.result?.turn?.id !== frame.turnId) return abort();
        output(driver.line(JSON.stringify(frame.rpc), systemNow()));
        witnessed = true;
        clearTimeout(timer);
        for (const event of pending.splice(0)) emit(event);
        return accepted.resolve();
      }
      if (frame.rpc) return output(driver.line(JSON.stringify(frame.rpc), systemNow()), frame.spent === true);
      if (witnessed && exactReview && hooks && frame.broker?.t === "lead_call" && frame.broker.threadId === sessionId &&
        frame.broker.call?.op === "review_verdict") {
        void answerLine(JSON.stringify({ ...frame.broker, cwd: identity.path }), { box: sessionId }, hooks)
          .then(result => write({ result })).catch(abort);
        return;
      }
      abort();
    } catch { abort(); }
  });
  lines.on("error", abort);
  socket.on("error", abort);
  socket.on("close", () => {
    clearTimeout(timer);
    turn.abort.signal.removeEventListener("abort", abort);
    const error = new Error("Offline Bench lost the protected host before turn acceptance");
    opened.reject(error);
    accepted.reject(error);
    const exit = { code: witnessed && !driver.hasOpenRun() ? 0 : 1, signal: null, stderr_tail: "" };
    for (const event of driver.exited(exit, systemNow())) emit(event);
    host?.close();
  });
  write({ ...identity, profile: turn.config.profile, event: "launch", dispatchId, alias: turn.alias ?? null, role, review: !!exactReview,
    writer: !!row.local.branch, model: spec.model, effort, args: codex.args(), config: driver.threadConfig() });
  const pid = await opened.promise;
  return HostLink.open({
    registration: { protocol: PROTOCOL, pid, hostPid: pid, marker: dispatchId, leadGroup: true, routineJoins: true },
    dial: async handlers => {
      host = handlers;
      if (socket.destroyed) throw new Error("Offline Bench host closed");
      return {
        write(bytes) {
          const frame = JSON.parse(new TextDecoder().decode(bytes));
          if (frame.command) command(frame.command);
          return bytes.length;
        },
        end: abort,
      };
    },
  });
}
