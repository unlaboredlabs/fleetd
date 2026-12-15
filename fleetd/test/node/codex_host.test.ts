import { expect, test } from "bun:test";
import { CodexDriver, type CodexOptions } from "../../src/node/runner/host/codex.ts";
import { roleAllowed, roleAsk } from "../../src/node/runner/claude_spec.ts";
import { promptVerdict } from "../../src/hub/project_lead/prompt_rules.ts";
import type { AcpOut } from "../../src/node/runner/host/acp.ts";
import { actionsOf, applyThreadEvent, newView, toAction } from "../../src/hub/executor/thread_view.ts";
import { actionLabel } from "../../../app/desktop/src/shared/steps.ts";
import { estimateReviewCostUsd } from "../../src/hub/workspace_usage/read.ts";
import { systemNow } from "../../src/node/runner/host/mapper.ts";

type Wire = Record<string, any>;
const spec = { config: {}, cwd: "/w", model: "gpt-6.3-astra", effort: "high", approval: true, deny: ["Bash(git push *--no-verify*)", "Write"], allow: ["mcp__fleetd"], ask: ["mcp__fleetd__confirm_step"] };
const opened = { modelProvider: "fleetd", model: spec.model, approvalPolicy: "untrusted", approvalsReviewer: "user", thread: { id: "t", cliVersion: "1" } };
const final = { type: "agentMessage", id: "msg", phase: "final_answer", text: "answer" };
const usage = { totalTokens: 110, inputTokens: 100, cachedInputTokens: 75, cacheWriteInputTokens: 2, outputTokens: 10, reasoningOutputTokens: 6 };
const threadUsage = (n: number) => ({ tokenUsage: { last: usage, total: Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, v * n])) } });

function session(options: Partial<CodexOptions> = {}, resume?: string, passes?: ConstructorParameters<typeof CodexDriver>[4]) {
  const kept: string[] = [];
  const driver = new CodexDriver({ ...spec, ...options }, resume, (id) => kept.push(id), "sess", passes);
  const events: Wire[] = [];
  const requests: Wire[] = [];
  function take(out: AcpOut | undefined) {
    if (!out) return;
    events.push(...out.events);
    requests.push(...out.replies as Wire[]);
    return out;
  }
  const line = (msg: Wire) => take(driver.line(JSON.stringify(msg), systemNow()));
  const event = (method: string, params: Wire, id?: number) => line({ id, method, params: { threadId: "t", turnId: "turn", ...params } });
  const send = (run: string, mode: "plain" | "boundary" | "now" = "plain", group?: string) => take(driver.send(run, run, mode, [], group));
  const start = (group?: string) => {
    take(driver.start());
    send("one", "plain", group);
    line({ id: 1, result: {} });
    line({ id: 2, result: opened });
    line({ id: 3, result: { turn: { id: "turn" } } });
  };
  const ends = () => events.flatMap((e) => e.RunEnded ? [e.RunEnded] : []);
  const finish = (status = "completed", items: Wire[] = []) => event("turn/completed", { turn: { id: "turn", status, items } });
  return { driver, kept, events, requests, line, event, take, send, start, ends, finish };
}

test("lead groups follow a consumed steer but never another person, a wake, or a concurrent host", () => {
  const first = session();
  const second = session();
  first.start("ada");
  second.start("bo");
  expect(first.send("wake")?.replies).toEqual([]);
  expect(first.send("clarify", "boundary", "ada")?.replies).toMatchObject([{ method: "turn/steer" }]);
  first.event("item/completed", { item: { type: "userMessage", clientId: "clarify", id: "seen" } });
  expect(first.send("new question", "boundary", "bo")?.replies).toEqual([]);
  expect(second.send("clarify", "boundary", "ada")?.replies).toEqual([]);
  expect(first.finish("completed", [final])?.replies).toMatchObject([{ method: "turn/start", params: { clientUserMessageId: "new question" } }]);
  expect(second.finish("completed", [final])?.replies).toMatchObject([{ method: "turn/start", params: { clientUserMessageId: "clarify" } }]);
  expect(first.ends().map(end => end.run_id)).toEqual(["one", "clarify"]);
});

test("Send Now interrupts an incompatible lead turn and Stop withdraws held work", () => {
  const active = session();
  active.start();
  expect(active.send("waiting", "boundary", "ada")?.replies).toEqual([]);
  expect(active.send("stop now", "now", "bo")?.replies).toMatchObject([{ method: "turn/interrupt" }]);
  expect(active.finish("interrupted")?.replies).toMatchObject([{ method: "turn/start", params: { clientUserMessageId: "stop now" } }]);
  expect(active.driver.stop().events).toContainEqual({ Withdrawn: { run_id: "waiting", cancelled: true, by_stop: true } });
});

test("resume supplies the current instructions and effort, never replays text or historical usage, counts reasoning once", () => {
  const s = session({ systemPrompt: "current", serviceTier: "priority" }, "t");
  s.start();
  expect(s.kept).toEqual([]);
  expect(s.requests[2]).toMatchObject({ method: "thread/resume", params: { threadId: "t", excludeTurns: true, approvalPolicy: "untrusted" } });
  expect(s.requests[3]).toMatchObject({ method: "turn/start", params: { serviceTier: "priority", effort: "high" } });
  expect(s.requests[3]?.params.additionalContext.fleetd.value).toContain("current");
  s.event("thread/tokenUsage/updated", { turnId: "old", ...threadUsage(7) });
  for (const n of [8, 8, 9]) s.event("thread/tokenUsage/updated", threadUsage(n));
  s.event("item/completed", { item: final, turnId: "old" });
  const commentary = { ...final, id: "intro", phase: "commentary", text: "working" };
  s.event("item/started", { item: commentary });
  s.event("item/agentMessage/delta", { itemId: "intro", delta: "working" });
  s.event("item/completed", { item: commentary });
  s.event("item/started", { item: final });
  s.event("item/agentMessage/delta", { itemId: final.id, delta: "ans" });
  s.event("item/completed", { item: final });
  s.finish("completed", [final]);
  s.finish("completed", [final]);
  expect(s.events.flatMap((e) => e.Delta ?? [])).toEqual([{ message_id: "one:msg", append: "ans" }]);
  expect(s.events.flatMap((e) => e.AssistantText ?? [])).toEqual([{ message_id: "one:msg", text: "answer" }]);
  expect(s.events.flatMap((e) => e.Usage?.usage.inputTokens ?? [])).toEqual([100, 200]);
  expect(s.ends()).toEqual([{ run_id: "one", outcome: { Completed: { text: "answer" } }, usage: { inputTokens: 200, outputTokens: 20, cacheReadInputTokens: 150, cacheCreationInputTokens: 4 }, tool_calls: 0 }]);
  const spans = s.events.flatMap((e) => e.Spans ?? []);
  expect(spans.flatMap((span) => span.extra?.thinkingTokens ?? [])).toEqual([6, 6]);
});

test("a routed OpenAI model keeps its provider in review usage, not in the endpoint request", () => {
  const s = session({ model: "cyber/gpt-7" });
  s.take(s.driver.start());
  s.send("one");
  s.line({ id: 1, result: {} });
  expect(s.requests[2]?.params.model).toBe("cyber/gpt-7");
  s.line({ id: 2, result: { ...opened, model: "cyber/gpt-7" } });
  s.line({ id: 3, result: { turn: { id: "turn" } } });
  s.event("thread/tokenUsage/updated", threadUsage(1));
  s.finish("completed", [final]);
  const run = s.events.flatMap((e) => e.Spans ?? []).find((span) => span.kind === "run").extra;
  expect(estimateReviewCostUsd(run.model, { ...run, outputTokens: run.runOutputTokens }).totalInputTokens).toBe(usage.inputTokens);
  expect(run.model).toBe("openai/cyber/gpt-7");
});

test("a steer delivered at a boundary takes over the running turn; a rejected steer is sent once as a new turn", () => {
  const s = session();
  s.start();
  s.send("two", "boundary");
  expect(s.requests.at(-1)).toMatchObject({ method: "turn/steer", params: { expectedTurnId: "turn", clientUserMessageId: "two" } });
  s.line({ id: 4, result: { turnId: "turn" } });
  expect(s.ends()).toHaveLength(0);
  s.event("thread/tokenUsage/updated", threadUsage(1));
  s.event("item/completed", { item: { type: "userMessage", clientId: "two", id: "user" } });
  expect(s.events.at(-1)).toEqual({ Seen: { run_ids: ["two"] } });
  s.send("three", "boundary");
  s.line({ id: 5, error: { message: "no active turn" } });
  s.event("thread/tokenUsage/updated", threadUsage(1)); // repeated across a steer
  s.event("thread/tokenUsage/updated", threadUsage(2));
  s.finish("completed", [final]);
  expect(s.ends().map((e) => [e.outcome, e.usage.inputTokens])).toEqual([[{ Superseded: { by: "two" } }, 100], [{ Completed: { text: "answer" } }, 100]]);
  expect(s.requests.at(-1)).toMatchObject({ method: "turn/start", params: { clientUserMessageId: "three" } });
  s.line({ id: 6, result: { turn: { id: "next" } } });
  s.finish("completed", [final]); // stale completion
  s.event("turn/completed", { turnId: "next", turn: { id: "next", items: [final], status: "completed" } });
  expect(s.ends().map((e) => e.run_id)).toEqual(["one", "two", "three"]);
});

test("Send Now starts before unobserved steers, preserving FIFO and not replaying an input already taken", () => {
  for (const resume of [undefined, "t"]) {
    const s = session({}, resume);
    s.start();
    s.send("taken", "boundary");
    s.event("item/completed", { item: { type: "userMessage", clientId: "taken", id: "seen" } });
    for (const id of ["do the work", "then report"]) {
      s.send(id, "boundary");
      s.line({ id: s.requests.at(-1)!.id, result: { turnId: "turn" } }); // RPC acceptance only
    }
    s.send("hold off", "now");
    s.finish("interrupted");
    expect(s.ends().at(-1)).toMatchObject({ run_id: "taken", outcome: { Superseded: { by: "hold off" } } });
    const order = ["hold off", "do the work", "then report"];
    for (const id of order) {
      const start = s.requests.at(-1)!;
      expect(start).toMatchObject({ method: "turn/start", params: { clientUserMessageId: id } });
      s.line({ id: start.id, result: { turn: { id } } });
      s.event("item/completed", { turnId: id, item: { type: "userMessage", id: `u-${id}`, clientId: id } });
      expect(s.requests.at(-1)).toBe(start);
      s.event("turn/completed", { turnId: id, turn: { id, status: "completed", items: [final] } });
    }
    expect(s.events.flatMap((e) => e.Seen?.run_ids ?? [])).toEqual(["taken", ...order]);
    expect(s.ends().map((e) => e.run_id)).toEqual(["one", "taken", ...order]);
    expect(s.driver.hasOpenRun()).toBe(false);
  }
});

test("Send Now drains a consumed steer during cancellation and retries only the unobserved one", () => {
  const s = session();
  s.start();
  s.send("taken", "boundary");
  s.send("pending", "boundary");
  s.send("urgent", "now");
  const item = { type: "userMessage", clientId: "taken", id: "receipt" };
  s.event("item/completed", { item, turnId: "stale" });
  s.event("item/started", { item });
  expect(s.events.some((e) => e.Seen)).toBe(false);
  s.event("item/completed", { item });
  s.event("item/completed", { item });
  s.finish("interrupted", [item, final]);
  const start = s.requests.at(-1)!;
  expect(start).toMatchObject({ method: "turn/start", params: { clientUserMessageId: "urgent" } });
  s.line({ id: start.id, result: { turn: { id: "replacement" } } });
  s.event("turn/completed", { turnId: "replacement", turn: { id: "replacement", status: "completed", items: [final] } });
  expect(s.requests.at(-1)).toMatchObject({ method: "turn/start", params: { clientUserMessageId: "pending" } });
  expect(s.events.flatMap((e) => e.Joined?.run_id ?? [])).toEqual(["taken"]);
  expect(s.events.flatMap((e) => e.Seen?.run_ids ?? [])).toEqual(["taken"]);
  expect(s.ends().filter((e) => e.run_id === "taken")).toMatchObject([{ outcome: "Interrupted" }]);
  expect(s.ends().find((e) => e.run_id === "one").outcome).toEqual({ Superseded: { by: "urgent" } });
});

test("Send Now respects a queued instruction update and does not let a held older steer join the replacement", () => {
  const s = session();
  s.start();
  const replacement = "## Custom instructions from the human (replace all earlier custom instructions, including those at session start)\nUpdated.\n\n## Current message\nMonitor done.";
  s.take(s.driver.send("wake", replacement, "plain"));
  expect(s.send("do the work", "boundary")?.replies).toEqual([]);
  s.send("hold off", "now");
  s.finish("interrupted");
  for (const id of ["wake", "hold off", "do the work"]) {
    const start = s.requests.at(-1)!;
    expect(start).toMatchObject({ method: "turn/start", params: { clientUserMessageId: id } });
    s.line({ id: start.id, result: { turn: { id } } });
    s.event("item/completed", { turnId: id, item: { type: "userMessage", id: `u-${id}`, clientId: id } });
    expect(s.requests.at(-1)).toBe(start);
    s.event("turn/completed", { turnId: id, turn: { id, status: "completed", items: [final] } });
  }
  expect(s.driver.hasOpenRun()).toBe(false);
});

test("now interrupts exactly once; a stop before turn/start and a process exit settle every outstanding run", () => {
  const s = session();
  s.start();
  s.send("urgent", "now");
  expect(s.requests.at(-1)).toMatchObject({ method: "turn/interrupt", params: { threadId: "t", turnId: "turn" } });
  expect(s.driver.interrupt()).toEqual([]);
  s.finish("interrupted", [final]);
  expect(s.events.some((e) => e.AssistantText)).toBeFalse();
  s.send("later");
  s.take(s.driver.stop());
  s.line({ id: 5, result: { turn: { id: "urgent-turn" } } });
  expect(s.requests.at(-1)).toMatchObject({ method: "turn/interrupt", params: { turnId: "urgent-turn" } });
  s.events.push(...s.driver.exited({ code: 1, signal: null, stderr_tail: "" }, systemNow()));
  expect(s.ends().map((e) => [e.run_id, e.outcome])).toEqual([["one", { Superseded: { by: "urgent" } }], ["later", "Interrupted"], ["urgent", "Interrupted"]]);
  expect(s.driver.hasOpenRun()).toBeFalse();
});

test("Codex checks each command in a chain and asks for the complete original input", () => {
  const request = (cmd: string, policy: Partial<CodexOptions>) => {
    const s = session(policy);
    s.start();
    const out = s.event("item/commandExecution/requestApproval", { itemId: "cmd", command: cmd }, 0)!;
    return (out.replies[0] as Wire)?.result.decision ?? (out.events[0] as Wire).PermissionRequest.input.command;
  };
  for (const join of [" && ", " || ", "; ", " | ", "\n"]) {
    expect(request(`pwd${join}git push origin --no-verify`, { approval: false })).toBe("decline");
    const cmd = `agent-device --help${join}echo extra`;
    expect(request(cmd, { allow: ["Bash(agent-device *)"] })).toBe(cmd);
    expect(request(cmd, { allow: ["Bash(agent-device *)"], allowedOnly: true })).toBe("decline");
    expect(request(cmd, { allow: ["Bash"], ask: ["Bash(echo extra)"] })).toBe(cmd);
  }
  expect(request("agent-device 'one && two' && agent-device --help", { allow: ["Bash(agent-device *)"] })).toBe("accept");
  expect(request("agent-device $(echo extra)", { allowedOnly: true, allow: ["Bash(agent-device *)"] })).toBe("decline");
  expect(request("echo $PWD && echo deny", { approval: false, deny: ["Bash(echo deny)"] })).toBe("decline");
});

test("command and each patch path are fenced, including shell quoting, with no persistent permissions", () => {
  const s = session();
  s.start();
  const ask = "item/commandExecution/requestApproval";
  s.event(ask, { itemId: "bad", command: "/bin/bash -lc 'git push origin --no-verify'" }, 0);
  expect(s.requests.at(-1)).toEqual({ id: 0, result: { decision: "decline" } });
  s.event("item/started", { item: { type: "fileChange", id: "patch", changes: [{ path: "ok", kind: { type: "update" } }, { path: "denied", kind: { type: "add" } }] } });
  s.event("item/fileChange/requestApproval", { itemId: "patch" }, 1);
  expect(s.requests.at(-1)?.result).toEqual({ decision: "decline" });
  s.event("item/permissions/requestApproval", { itemId: "broad", permissions: { network: { enabled: true } } }, 2);
  expect(s.requests.at(-1)?.result).toEqual({ permissions: {}, scope: "turn" });
  s.event(ask, { itemId: "shell", command: "/bin/bash -lc 'touch hi'" }, 3);
  const req = s.events.at(-1)?.PermissionRequest;
  expect(req).toMatchObject({ tool_name: "Bash", input: { command: "touch hi" } });
  s.take(s.driver.answer(req.request_id, { behavior: "allow" }, "human", systemNow()));
  expect(s.requests.at(-1)).toEqual({ id: 3, result: { decision: "accept" } });
  s.event("item/completed", { item: { type: "commandExecution", id: "shell", command: "touch hi", status: "failed", exitCode: 2, aggregatedOutput: "denied" } });
  expect(s.events.at(-1)?.Item).toMatchObject({ status: "completed", kind: { type: "command", exitCode: 2, output: "denied" } });
});

test("the lead's gated MCP tools reach fleetd and a resource registration waits for the bot's decision", () => {
  const lead = session({ ask: roleAsk("lead", "approval-required"), allow: roleAllowed("lead", "approval-required") });
  lead.start();
  const call = (id: number, tool: string, input: Wire) => {
    lead.event("item/started", { item: { type: "mcpToolCall", id: tool, server: "fleetd", tool, arguments: input } });
    return lead.event("mcpServer/elicitation/request", { serverName: "fleetd", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params: input } }, id);
  };
  for (const [id, tool] of ["gated_run", "purchase_request", "fill_credential", "request_takeover"].entries()) {
    expect(call(id, tool, {})?.replies).toMatchObject([{ id, result: { action: "accept" } }]);
  }
  const input = { site: "developer.example", button: "Register", does: "Registers the approved Demo Widgets App Group to share snapshots" };
  expect(call(89, "confirm_step", input)?.replies).toEqual([]);
  const request = lead.events.at(-1)?.PermissionRequest;
  expect(request).toMatchObject({ tool_name: "mcp__fleetd__confirm_step", input });
  expect(promptVerdict(request.tool_name, request.input, undefined)).toMatchObject({ ask: { action: "confirm" } });
  expect(lead.driver.answer(request.request_id, { behavior: "allow" }, "human", systemNow())?.replies).toMatchObject([{ id: 89, result: { action: "accept" } }]);
});

test("MCP asks beat allowed server, cancellation closes prompts; gateway and monitor results keep their real names and inputs", () => {
  const s = session();
  s.start();
  const confirm = { type: "mcpToolCall", id: "c", server: "fleetd", tool: "confirm_step", arguments: { charged: 3 } };
  s.event("item/started", { item: confirm });
  s.event("mcpServer/elicitation/request", { serverName: "fleetd", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "confirm_step", tool_params: confirm.arguments } }, 0);
  const req = s.events.at(-1)?.PermissionRequest;
  expect(req).toMatchObject({ tool_name: "mcp__fleetd__confirm_step", input: confirm.arguments });
  s.take(s.driver.stop());
  expect(s.requests.at(-1)).toMatchObject({ id: 0, result: { action: "decline" } });
  expect(s.driver.answer(req.request_id, { behavior: "allow" }, "human", systemNow())).toBeUndefined();
  s.finish("interrupted");
  const active = session();
  active.start();
  const result = { content: [{ type: "text", text: "armed" }] };
  active.event("item/completed", { item: { ...confirm, tool: "monitor", arguments: { command: "check" }, result } });
  expect(active.events.at(-1)?.Item.kind).toMatchObject({ toolName: "mcp__fleetd__monitor", input: { command: "check" }, output: "armed" });
  active.event("item/completed", { item: { ...confirm, id: "g", server: "servers", tool: "call", arguments: { server: "chat", tool: "send", arguments: { message: "test" } }, error: { message: "offline" } } });
  expect(active.events.at(-1)?.Item).toMatchObject({ status: "failed", kind: { toolName: "mcp__chat__send", input: { message: "test" }, output: "offline" } });
});

test("a transient provider error can recover, but a plan rejection reports the reset and a refusal is never a successful verdict", () => {
  const s = session();
  s.start();
  s.event("error", { willRetry: true, error: { codexErrorInfo: "serverOverloaded", message: "try again" } });
  expect(s.events.at(-1)?.Item.kind.type).toBe("api_retry");
  s.finish("completed", [final]);
  expect(s.ends()[0]?.outcome).toEqual({ Completed: { text: "answer" } });
  const limited = session();
  limited.start();
  limited.event("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 100, resetsAt: 2_000_000_000 } } });
  limited.event("error", { willRetry: false, error: { codexErrorInfo: "usageLimitExceeded", message: "plan limit" } });
  limited.finish("failed");
  expect(limited.ends()[0]?.outcome.Failed).toMatchObject({ class: "usage_limit", resetAt: "2033-05-18T03:33:20.000Z" });
  const refused = session();
  refused.start();
  refused.finish("completed", [{ ...final, phase: "commentary" }]);
  expect(refused.ends()[0]?.outcome.Failed.class).toBe("refused");
});

test("no implicit account, thread or model substitution, and no credentials echoed in errors", () => {
  for (const response of [{ result: { ...opened, model: "different" } }, { error: { message: "resume failure" } }, { result: { ...opened, approvalPolicy: "never" } }]) {
    const s = session({}, "t");
    s.take(s.driver.start());
    s.line({ id: 1, result: {} });
    s.line({ id: 2, ...response });
    expect(s.send("one")?.close).toBe(true);
    expect(s.ends()[0]?.outcome.Failed).toBeDefined();
    expect(s.requests.some((r) => r.method === "thread/start")).toBe(false);
  }
  const auth = session({ apiKey: true });
  auth.start();
  auth.event("error", { error: { codexErrorInfo: "unauthorized", message: "incorrect api key sk-fakevalue" } });
  auth.finish("failed");
  expect(auth.ends()[0]?.outcome.Failed.class).toBe("auth");
  expect(JSON.stringify(auth.events)).not.toContain("fakevalue");
});

test("a subagent stops the process; unknown requests cannot block the server", () => {
  const s = session();
  s.start();
  s.event("unknown", {}, 7);
  expect(s.requests.at(-1)?.error.code).toBe(-32601);
  expect(s.event("item/started", { item: { type: "collabAgentToolCall", id: "nested" } })?.close).toBe(true);
  expect(s.requests.at(-1)?.method).toBe("turn/interrupt");
  s.finish("interrupted");
  expect(s.ends()[0]?.outcome.Failed.message).toContain("subagent");
});

test("only-tools sessions cannot get native shell or image access or grant themselves extra permissions", () => {
  const s = session({ allowedOnly: true, allow: [] });
  s.start();
  expect(s.requests[2]?.params.config.features).toMatchObject({ shell_tool: false, view_image: false, multi_agent_v2: false });
  s.event("item/commandExecution/requestApproval", { command: "pwd", itemId: "cmd" }, 12);
  expect(s.requests.at(-1)).toMatchObject({ id: 12, result: { decision: "decline" } });
  const out = s.event("account/chatgptAuthTokens/refresh", { previousAccountId: "dummy" }, 21);
  expect(out?.close).toBe(true);
  expect(s.ends()[0]?.outcome.Failed.class).toBe("auth");
  expect(JSON.stringify(out)).not.toContain("dummy");
});

test("stream fragments and duplicate tool events make one identifiable activity per call, with only public prose", () => {
  const s = session();
  s.start();
  const reasoning = { id: "r", type: "reasoning", summary: ["hidden summary"], content: ["hidden text"] };
  s.event("item/started", { item: reasoning });
  s.event("item/reasoning/textDelta", { itemId: "r", delta: "hidden content" });
  s.event("item/reasoning/summaryTextDelta", { itemId: "r", delta: "hidden summary" });
  s.event("item/completed", { item: reasoning });
  const publicUpdate = { id: "a", type: "agentMessage", phase: "commentary", text: "Checking the report." };
  const mcp = { id: "b", type: "mcpToolCall", server: "fleetd", tool: "report", arguments: {}, result: { content: [{ text: "recorded" }] } };
  for (const item of [publicUpdate, mcp, { id: "c", type: "imageView", path: "/w/logo.png" }]) {
    s.event("item/started", { item });
    s.event("item/started", { item });
    for (const delta of publicUpdate.text) s.event("item/agentMessage/delta", { itemId: "a", delta });
    s.event("item/completed", { item });
    s.event("item/completed", { item });
  }
  s.finish("completed", [final]);
  const view = newView();
  const items = s.events.flatMap((e) => e.Item ?? []);
  for (const item of items) applyThreadEvent(view, { type: "item", ...item });
  const steps = actionsOf(view, 20, false).map(([, action]) => actionLabel(action));
  expect(steps).toHaveLength(3);
  expect(items.filter((i) => i.id === "b").map((i) => actionLabel(toAction(i)!)?.raw)).toEqual(["mcp__fleetd__report", "mcp__fleetd__report"]);
  expect(steps.some((step) => step?.raw === "/w/logo.png")).toBe(true);
  expect(steps.some((step) => step?.prose && step.text === publicUpdate.text)).toBe(true);
  expect(JSON.stringify(s.events)).not.toContain("hidden");
  expect(s.ends()[0]?.tool_calls).toBe(2);
});

test("a lead's identity comes from the verified launch, not stale memory, on start and resume", () => {
  for (const resume of [undefined, "t"]) {
    const s = session({ model: `openai/${spec.model}`, systemPrompt: "Memory: the lead runs on Opus." }, resume);
    s.start();
    const context = s.requests[3]?.params.additionalContext.fleetd.value;
    const actual = s.events.find((e) => e.Init)?.Init.model;
    expect(context.indexOf("GPT-6.3 Astra")).toBeGreaterThan(context.indexOf("Opus"));
    expect(context).toContain(actual);
    expect(context).toContain("OpenAI Codex");
  }
});

test("a reported model change cannot leave a lead answering under the wrong identity", () => {
  for (const [method, params] of [
    ["model/rerouted", { fromModel: spec.model, toModel: "other-model" }],
    ["thread/settings/updated", { threadSettings: { model: "other-model" } }],
  ] as const) {
    const s = session();
    s.start();
    expect(s.event(method, params)?.close).toBe(true);
    s.finish("completed", [final]);
    expect(s.ends()[0]?.outcome.Failed.message).toContain("other-model");
    expect(s.events.some((e) => e.AssistantText)).toBe(false);
  }
});

test("a nested Codex CLI is refused even for a writer, and safety errors keep the provider's reason", () => {
  const s = session({ approval: false });
  s.start();
  s.event("item/commandExecution/requestApproval", { itemId: "nested", command: "/bin/bash -c 'cd src && /bin/codex exec hi'" }, 5);
  expect(s.requests.at(-1)?.result).toEqual({ decision: "decline" });
  s.event("error", { willRetry: false, error: { codexErrorInfo: "other", message: JSON.stringify({ error: { code: "content_policy_violation", message: "Please change the request." } }) } });
  s.finish("failed");
  expect(s.ends()[0]?.outcome.Failed).toMatchObject({ class: "content_safety", keptTurn: true, message: expect.stringContaining("content_policy_violation: Please change the request.") });
});

test("a prewarmed lead only records a resumable thread when the first user message is accepted", () => {
  const s = session({ history: "older message" });
  s.take(s.driver.start());
  s.line({ id: 1, result: {} });
  s.line({ id: 2, result: opened });
  expect(s.kept).toEqual([]);
  s.send("one");
  s.line({ id: 3, result: { turn: { id: "turn" } } });
  s.event("item/completed", { item: { type: "userMessage", id: "first", clientId: "one" } });
  expect(s.kept).toEqual(["t"]);
});

test("a human steer jumps routine wakes but cannot pass an instruction replacement on a wake", () => {
  const replacement = "## Custom instructions from the human (replace all earlier custom instructions, including those at session start)\nUpdated.\n\n## Current message\nMonitor done.";
  const s = session();
  s.start();
  s.send("routine");
  expect(s.send("first human", "boundary")?.replies).toMatchObject([{ method: "turn/steer" }]);
  s.event("item/completed", { item: { type: "userMessage", clientId: "first human", id: "first" } });
  s.take(s.driver.send("wake", replacement, "plain"));
  expect(s.send("second human", "boundary")?.replies).toEqual([]);
  s.finish("completed", [final]);
  // A replacement in a wake goes before the new question, ahead of routine wakes.
  expect(s.requests.at(-1)).toMatchObject({ method: "turn/start", params: { clientUserMessageId: "wake", input: [{ text: replacement }] } });
  s.line({ id: 5, result: { turn: { id: "wake" } } });
  expect(s.requests.at(-1)?.method).toBe("turn/start");
  s.event("item/completed", { turnId: "wake", item: { type: "userMessage", clientId: "wake", id: "second" } });
  expect(s.requests.at(-1)).toMatchObject({ method: "turn/steer", params: { clientUserMessageId: "second human", expectedTurnId: "wake" } });
});

test("an instruction-bearing steer releases later messages on actual delivery, not RPC receipt or rejection", () => {
  for (const accepted of [true, false]) {
    const s = session();
    s.start();
    s.take(s.driver.send("edit", "## Custom instructions from the human (replace all earlier custom instructions, including those at session start)\nUpdated.\n\n## Current message\nHello", "boundary"));
    s.line({ id: 4, ...(accepted ? { result: { turnId: "turn" } } : { error: { message: "no active turn" } }) });
    expect(s.send("later", "boundary")?.replies).toEqual([]);
    if (accepted) {
      s.event("item/completed", { item: { type: "userMessage", clientId: "edit", id: "update" } });
      expect(s.requests.at(-1)).toMatchObject({ method: "turn/steer", params: { clientUserMessageId: "later" } });
    } else {
      s.finish("completed", [final]);
      expect(s.requests.at(-1)).toMatchObject({ method: "turn/start", params: { clientUserMessageId: "edit" } });
    }
  }
});


test("busy Codex starts missed steers before old wakes, with a bound on passes and no duplicated run", () => {
  const s = session();
  s.start();
  for (const id of ["wake1", "wake2"]) s.send(id);
  for (const id of ["person1", "person2", "person3", "person4"]) s.send(id, "boundary");
  expect(s.requests.filter((r) => r.method === "turn/steer").map((r) => r.params.clientUserMessageId)).toEqual(["person1", "person2", "person3"]);
  // The old turn finished before Codex accepted any of the steers.
  s.finish("completed", [final]);
  const order = ["person1", "person2", "person3", "wake1", "person4", "wake2"];
  for (const id of order) {
    const next = s.requests.at(-1)!;
    expect(next).toMatchObject({ method: "turn/start", params: { clientUserMessageId: id } });
    s.line({ id: next.id, result: { turn: { id } } });
    if (id === "wake1") expect(s.requests.at(-1)?.method).toBe("turn/start");
    s.event("turn/completed", { turnId: id, turn: { id, status: "completed", items: [final] } });
  }
  expect(s.ends().map((end) => end.run_id)).toEqual(["one", ...order]);
  expect(s.driver.hasOpenRun()).toBe(false);
});

test("a replacement Codex receives the right first retry and keeps the remaining wake budget", () => {
  const handoff = { previous: 0, keep(count: number) { this.previous = count; } };
  for (const first of ["person", "person", "person", "wake"]) {
    const s = session({}, undefined, handoff);
    s.start();
    s.send("wake");
    s.send("person", "boundary");
    s.event("item/started", { item: { type: "collabAgentToolCall", id: "blocked" } });
    s.finish("interrupted");
    expect(s.ends().map((end) => end.run_id)).toEqual(["one", first, first === "person" ? "wake" : "person"]);
  }
});

test("a blocked request's failure says what it carried, by tool, size and key-like position, never the value", () => {
  const s = session({ approval: false });
  s.start();
  // The first reply's call: its result went in the second request, which the model answered.
  const old = { type: "commandExecution", id: "old", command: "ls", status: "completed", exitCode: 0, aggregatedOutput: "a.ts" };
  s.event("item/started", { item: { ...old, status: "inProgress" } });
  s.event("item/completed", { item: old });
  s.event("thread/tokenUsage/updated", threadUsage(1));
  s.event("thread/tokenUsage/updated", threadUsage(2));
  const token = `ghp_${"x".repeat(36)}`;
  const env = `build ok\nGITHUB_TOKEN=${token}\n`;
  const envItem = { type: "commandExecution", id: "env", command: `echo ${token}`, status: "completed", exitCode: 0, aggregatedOutput: env };
  const m = { type: "mcpToolCall", id: "m", server: "fleetd", tool: "agents", arguments: {}, result: { content: [{ type: "text", text: "none" }] } };
  s.event("item/started", { item: { ...envItem, status: "inProgress", aggregatedOutput: null } });
  s.event("item/started", { item: { ...m, status: "inProgress", result: null } });
  // Codex runs calls while their reply streams: a quick one ends before the reply's usage, and still goes in the next request.
  s.event("item/completed", { item: envItem });
  s.event("thread/tokenUsage/updated", threadUsage(3));
  s.event("item/completed", { item: m });
  const blocked = JSON.stringify({ error: { message: "Request blocked.", type: "invalid_request_error", code: "invalid_request_error" } });
  s.event("error", { willRetry: false, error: { codexErrorInfo: "other", message: `stream disconnected before completion: ${blocked}` } });
  s.finish("failed");
  const failure = s.ends()[0]?.outcome.Failed;
  expect(failure.message).toEndWith(`\nLast request: 2 tool results: Bash ${env.length} chars, key-like: github_token at ${env.indexOf("ghp_")}; mcp__fleetd__agents 4 chars.`);
  expect(JSON.stringify(s.events.filter((e) => e.RunEnded || e.Item?.kind?.type === "error"))).not.toContain(token);
});

test("a long tool result is never scanned whole: a block scans its head and tail, with offsets into the whole", () => {
  const s = session({ approval: false });
  s.start();
  const blob = Buffer.from(new Uint8Array(300_000).map((_, i) => (i * 7919) % 251)).toString("base64url");
  const token = `ghp_${"y".repeat(36)}`;
  const out = `${blob}\nGITHUB_TOKEN=${token}\n`;
  const started = performance.now();
  s.event("item/completed", { item: { type: "commandExecution", id: "big", command: "cat blob", status: "completed", exitCode: 0, aggregatedOutput: out } });
  expect(performance.now() - started).toBeLessThan(200);
  const blocked = JSON.stringify({ error: { message: "Request blocked.", type: "invalid_request_error" } });
  s.event("error", { willRetry: false, error: { codexErrorInfo: "other", message: `stream disconnected before completion: ${blocked}` } });
  s.finish("failed");
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(s.ends()[0]?.outcome.Failed.message).toEndWith(`\nLast request: 1 tool result: Bash ${out.length} chars, key-like: github_token at ${out.indexOf("ghp_")}.`);
});
