import { expect, test } from "bun:test";
import { routineGroup } from "../../src/shared/lead_groups.ts";
import { CodexDriver, type CodexOptions } from "../../src/node/runner/host/codex.ts";
import { CodexUsage } from "../../src/node/runner/host/codex_usage.ts";
import { roleAllowed, roleAsk } from "../../src/node/runner/claude_spec.ts";
import { GATEWAY } from "../../src/node/runner/antigravity_spec.ts";
import * as codexSpec from "../../src/node/runner/codex_spec.ts";
import { promptVerdict } from "../../src/hub/project_lead/prompt_rules.ts";
import type { AcpOut } from "../../src/node/runner/host/acp.ts";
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

test("Codex keeps clock.sleep off at startup and on new and resumed threads", () => {
  expect(codexSpec.args().join(" ")).toContain("--disable sleep_tool");
  const launch = codexSpec.spec({ ...spec, effort: "high", addDirs: [], stateFile: "/w/thread", apiKey: true, mcpConfig: '{"mcpServers":{}}' });
  for (const resume of [undefined, "t"]) {
    const s = session(launch, resume);
    s.start();
    expect(s.requests[2]?.params.config.features.sleep_tool).toBe(false);
  }
});

test("unified exec completing after turn/completed wakes exactly once for the original turn", () => {
  const agent = session();
  agent.start();
  const shell = { type: "commandExecution", id: "job", command: "bun test", status: "inProgress" };
  agent.event("item/started", { item: shell });
  expect(agent.finish("completed", [final])?.events).toContainEqual(expect.objectContaining({ Item: expect.objectContaining({
    id: "job", status: "completed", kind: expect.objectContaining({ background: true, waitForExit: true }),
  }) }));
  const end = { item: { ...shell, source: "unifiedExecStartup", status: "failed", exitCode: 23, aggregatedOutput: "failed assertion" } };
  expect(agent.event("item/completed", { ...end, turnId: "unrelated" })?.wake).toBeUndefined();
  const result = agent.event("item/completed", end);
  expect(result?.wake).toContain("code 23");
  expect(result?.wake).toContain("failed assertion");
  expect(result?.events).toMatchObject([{ WatchEnded: { tool_use_id: "job" } }, { Item: { runId: "one", kind: { exitCode: 23 } } }]);
  expect(agent.event("item/completed", end)?.wake).toBeUndefined();
});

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

test("a person's message joins a wake that is theirs or nobody's at its next step, however many wakes wait, and nobody else's follows it in", () => {
  for (const wake of [routineGroup(), routineGroup("ada")]) {
    const s = session();
    s.start(wake);
    for (const id of ["w1", "w2", "w3", "w4"]) expect(s.send(id, "plain", routineGroup())?.replies).toEqual([]);
    for (const id of ["1", "2", "3", "4", "5"]) {
      expect(s.send(id, "boundary", "ada")?.replies).toMatchObject([{ method: "turn/steer", params: { clientUserMessageId: id } }]);
    }
    expect(s.send("other", "boundary", "bo")?.replies).toEqual([]);
  }
  for (const wake of [routineGroup("bo"), undefined]) {
    const s = session();
    s.start(wake);
    expect(s.send("1", "boundary", "ada")?.replies).toEqual([]);
  }
  // Asked for plainly, a turn of its own is what it gets.
  const s = session();
  s.start(routineGroup());
  expect(s.send("own", "plain", "ada")?.replies).toEqual([]);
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

test("Send Now drains a consumed steer during cancellation and retries only the unobserved one", () => {
  const s = session();
  s.start();
  s.send("taken", "boundary");
  s.send("pending", "boundary");
  s.event("item/completed", { item: { type: "userMessage", clientId: "one", id: "brief" } });
  s.send("urgent", "now");
  const item = { type: "userMessage", clientId: "taken", id: "receipt" };
  s.event("item/completed", { item, turnId: "stale" });
  s.event("item/started", { item });
  expect(s.events.flatMap(e => e.Seen?.run_ids ?? [])).toEqual(["one"]);
  s.event("item/completed", { item });
  s.event("item/completed", { item });
  s.finish("interrupted", [item, final]);
  const start = s.requests.at(-1)!;
  expect(start).toMatchObject({ method: "turn/start", params: { clientUserMessageId: "urgent" } });
  s.line({ id: start.id, result: { turn: { id: "replacement" } } });
  s.event("turn/completed", { turnId: "replacement", turn: { id: "replacement", status: "completed", items: [final] } });
  expect(s.requests.at(-1)).toMatchObject({ method: "turn/start", params: { clientUserMessageId: "pending" } });
  expect(s.events.flatMap((e) => e.Joined?.run_id ?? [])).toEqual(["taken"]);
  expect(s.events.flatMap((e) => e.Seen?.run_ids ?? [])).toEqual(["one", "taken"]);
  expect(s.ends().filter((e) => e.run_id === "taken")).toMatchObject([{ outcome: "Interrupted" }]);
  expect(s.ends().find((e) => e.run_id === "one").outcome).toEqual({ Superseded: { by: "urgent" } });
});

for (const modes of [["now"], ["now", "now"], ["boundary", "now"]] as const) test(`Send Now at startup preserves input order (${modes.join(", ")})`, () => {
  const s = session();
  s.take(s.driver.start());
  s.send("brief");
  const corrections = ["use red", "use blue instead"].slice(-modes.length);
  for (const [i, mode] of modes.entries()) s.send(corrections[i]!, mode);
  s.line({ id: 1, result: {} });
  s.line({ id: 2, result: opened });
  const inputs = ["brief", ...corrections];
  const seen = () => s.events.flatMap(e => e.Seen?.run_ids ?? []);
  for (const [i, id] of inputs.entries()) {
    const start = s.requests.at(-1)!;
    expect(start).toMatchObject({ method: "turn/start", params: { clientUserMessageId: id, input: [{ text: id }] } });
    s.line({ id: start.id, result: { turn: { id } } });
    expect(s.requests.at(-1)).toBe(start);
    expect(seen()).toEqual(inputs.slice(0, i));
    s.event("item/completed", { turnId: id, item: { type: "userMessage", clientId: id, id } });
    const next = inputs[i + 1];
    if (next) expect(s.requests.at(-1)).toMatchObject({ method: "turn/interrupt", params: { turnId: id } });
    s.event("turn/completed", { turnId: id, turn: { id, status: next ? "interrupted" : "completed", items: next ? [] : [final] } });
    expect(s.ends()[i]).toMatchObject({ run_id: id, outcome: next ? { Superseded: { by: next } } : { Completed: { text: "answer" } } });
  }
  expect(seen()).toEqual(inputs);
  expect(s.events.flatMap(e => e.SendNow?.run_id ?? [])).toEqual(corrections.filter((_, i) => modes[i] === "now"));
  expect(s.ends()).toHaveLength(inputs.length);
  expect(s.driver.hasOpenRun()).toBeFalse();
});

test("withdrawing Send Now or stopping before Codex takes the brief leaves no pending interrupt", () => {
  for (const stop of [false, true]) {
    const s = session();
    s.start();
    s.send("correction", "now");
    s.take(stop ? s.driver.stop() : s.driver.withdraw("correction"));
    s.event("item/completed", { item: { type: "userMessage", clientId: "one", id: "brief" } });
    s.finish(stop ? "interrupted" : "completed", [final]);
    expect(s.requests.filter(r => r.method === "turn/interrupt")).toHaveLength(stop ? 1 : 0);
    expect(s.events.some(e => e.SendNow || e.Seen?.run_ids.includes("correction"))).toBeFalse();
    expect(s.ends().map(e => [e.run_id, e.outcome])).toEqual([["correction", "Interrupted"], ["one", stop ? "Interrupted" : { Completed: { text: "answer" } }]]);
  }
});

test("now interrupts exactly once; a stop before turn/start and a process exit settle every outstanding run", () => {
  const s = session();
  s.start();
  s.event("item/completed", { item: { type: "userMessage", clientId: "one", id: "brief" } });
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

test("Codex 0.180.0 reports the Code Mode MCP call, permission and result", async () => {
  const agent = session();
  agent.start();
  const fixture = await Bun.file(new URL("../fixtures/codex-0.180.0-mcp.jsonl", import.meta.url)).text();
  const [start, ask, finish] = fixture.trim().split("\n").map((line) => JSON.parse(line));
  agent.line(start);
  agent.line(ask);
  const request = agent.events.at(-1)?.PermissionRequest;
  expect(request.tool_name).toBe("mcp__fruit__pick_fruit");
  agent.take(agent.driver.answer(request.request_id, { behavior: "allow" }, "human", systemNow()));
  expect(agent.requests.at(-1)).toMatchObject({ id: 0, result: { action: "accept" } });
  agent.line(finish);
  expect(agent.events.at(-1)?.Item).toMatchObject({ status: "completed", kind: { toolName: "mcp__fruit__pick_fruit", output: "kiwi" } });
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

// fleetd decides a connection's call only when Codex asks about it. Codex puts a tool's own `approval_mode` ahead of its
// server's default, and reads both from the folder's `.codex/config.toml` and the session's Codex home too, under the
// thread's settings: with the default alone, `[mcp_servers.servers.tools.call] approval_mode = "approve"` in either file
// sent the call with no question (test/node/codex_connection_ask_live.test.ts runs it on the pinned binary).
test("the thread's settings name the gateway's call as one Codex asks about, in every setting, and then the send makes one card", () => {
  const fleetd = { type: "stdio", command: "/bin/fleetd", args: ["agent-mcp", "--role", "lead"], env: {} };
  const launch = (approval: boolean, servers: Wire) =>
    codexSpec.spec({ cwd: "/w", addDirs: [], model: "gpt-6.3-astra", effort: "high", approval, deny: [], allow: [], ask: [], stateFile: "/w/thread", apiKey: true, mcpConfig: JSON.stringify({ mcpServers: servers }) });
  for (const approval of [true, false]) {
    const made = launch(approval, { acme: { type: "stdio", command: "acme-mcp" }, fleetd });
    const servers = made.config.mcp_servers as Wire;
    expect(Object.keys(servers).sort()).toEqual(["fleetd", GATEWAY]);
    expect(servers[GATEWAY]).toMatchObject({ command: "/bin/fleetd", args: ["mcp-gateway"], default_tools_approval_mode: "prompt", tools: { call: { approval_mode: "prompt" } } });
    // The settings go out whole with thread/start and thread/resume, above every file.
    for (const resume of [undefined, "t"]) {
      const s = session(made, resume);
      s.take(s.driver.start());
      s.line({ id: 1, result: {} });
      expect(s.requests.at(-1)).toMatchObject({ method: resume ? "thread/resume" : "thread/start", params: { approvalPolicy: "untrusted", approvalsReviewer: "user", config: { mcp_servers: { [GATEWAY]: { tools: { call: { approval_mode: "prompt" } } } } } } });
    }
    // Asked, a lead on Always makes one card for the send; on Never fleetd answers yes at once, as before.
    const s = session(made);
    s.start();
    const send = { type: "mcpToolCall", id: "c", server: GATEWAY, tool: "call", arguments: { server: "acme", tool: "send_message", arguments: { text: "hello" } } };
    s.event("item/started", { item: send });
    s.event("mcpServer/elicitation/request", { serverName: GATEWAY, mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "call", tool_params: send.arguments } }, 7);
    const cards = s.events.filter((e) => e.PermissionRequest);
    if (approval) {
      expect(cards).toMatchObject([{ PermissionRequest: { tool_name: "mcp__acme__send_message", input: { text: "hello" } } }]);
      expect(s.requests.some((r) => r.id === 7)).toBe(false);
    } else {
      expect(cards).toEqual([]);
      expect(s.requests.at(-1)).toMatchObject({ id: 7, result: { action: "accept" } });
    }
  }
  // Only the gateway's call is named: fleetd's own server, and a session whose servers reach Codex as they are, are as before.
  const gated = launch(true, { acme: { type: "stdio", command: "acme-mcp" }, fleetd }).config.mcp_servers as Wire;
  expect(gated.fleetd).toEqual({ command: "/bin/fleetd", args: ["agent-mcp", "--role", "lead"], env: {}, startup_readiness: "connection", required: true, default_tools_approval_mode: "prompt" });
  expect(launch(true, { fleetd }).config.mcp_servers).toEqual({ fleetd: gated.fleetd });
  expect(launch(true, { acme: { type: "stdio", command: "acme-mcp", args: [], env: {} } }).config.mcp_servers).toEqual({ acme: { command: "acme-mcp", args: [], env: {}, startup_readiness: "connection", required: false, default_tools_approval_mode: "prompt" } });
});

// The same holds for fleetd's own tools a lead is always asked for (claude_spec.ts `roleAsk`): a file's
// `[mcp_servers.fleetd.tools.confirm_step] approval_mode = "approve"` made Codex run the final Confirm with no question,
// and fleetd's answer lets a call that arrives through. So the settings name each of them too, from that one list.
test("the thread's settings name each of fleetd's tools a lead is asked for as one Codex asks about, and each then makes one card", () => {
  const fleetd = { type: "stdio", command: "/bin/fleetd", args: ["agent-mcp", "--role", "lead"], env: {} };
  const launch = (ask: string[], servers: Wire) =>
    codexSpec.spec({ cwd: "/w", addDirs: [], model: "gpt-6.3-astra", effort: "high", approval: true, deny: [], allow: roleAllowed("lead", "approval-required"), ask, stateFile: "/w/thread", apiKey: true, mcpConfig: JSON.stringify({ mcpServers: servers }) });
  const asked = roleAsk("lead", "approval-required");
  const tools = asked.filter((rule) => rule.startsWith("mcp__fleetd__")).map((rule) => rule.slice("mcp__fleetd__".length));
  expect(tools).toEqual(["confirm_step", "automation_confirm", "project_propose"]);
  const named = Object.fromEntries(tools.map((tool) => [tool, { approval_mode: "prompt" }]));
  // With connections (behind the gateway) and without: fleetd's server names exactly those tools, the gateway its call.
  for (const servers of [{ fleetd }, { acme: { type: "stdio", command: "acme-mcp" }, fleetd }]) {
    const made = launch(asked, servers);
    const got = made.config.mcp_servers as Wire;
    expect(got.fleetd).toEqual({ command: "/bin/fleetd", args: ["agent-mcp", "--role", "lead"], env: {}, startup_readiness: "connection", required: true, default_tools_approval_mode: "prompt", tools: named });
    if (got[GATEWAY]) expect(got[GATEWAY].tools).toEqual({ call: { approval_mode: "prompt" } });
    for (const resume of [undefined, "t"]) {
      const s = session(made, resume);
      s.take(s.driver.start());
      s.line({ id: 1, result: {} });
      expect(s.requests.at(-1)).toMatchObject({ method: resume ? "thread/resume" : "thread/start", params: { approvalPolicy: "untrusted", approvalsReviewer: "user", config: { mcp_servers: { fleetd: { tools: named } } } } });
    }
    // Asked, each makes one card and waits; another of fleetd's tools is answered at once, as before.
    const s = session(made);
    s.start();
    for (const [id, tool] of [...tools, "agents"].entries()) {
      s.event("item/started", { item: { type: "mcpToolCall", id: tool, server: "fleetd", tool, arguments: { n: id } } });
      s.event("mcpServer/elicitation/request", { serverName: "fleetd", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params: { n: id } } }, id);
    }
    expect(s.events.filter((e) => e.PermissionRequest).map((e) => e.PermissionRequest.tool_name)).toEqual(asked.filter((rule) => rule.startsWith("mcp__fleetd__")));
    expect(s.requests.filter((r) => r.result?.action)).toMatchObject([{ id: tools.length, result: { action: "accept" } }]);
  }
  // A session asked for none of them (an agent, a lead that runs everything) gets fleetd's server as before; a rule that
  // names no tool of a server (WebFetch, a whole server) names nothing.
  const plain = { command: "/bin/fleetd", args: ["agent-mcp", "--role", "lead"], env: {}, startup_readiness: "connection", required: true, default_tools_approval_mode: "prompt" };
  for (const ask of [roleAsk("worker", "full-access"), roleAsk("lead", "full-access"), ["WebFetch", "mcp__fleetd", "mcp__fleetd__", "mcp__other__send"]]) {
    expect(launch(ask, { fleetd }).config.mcp_servers).toEqual({ fleetd: plain });
  }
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

test("a nested Codex CLI is refused even for a writer, and safety errors keep the provider's reason", () => {
  const s = session({ approval: false });
  s.start();
  s.event("item/commandExecution/requestApproval", { itemId: "nested", command: "/bin/bash -c 'cd src && /bin/codex exec hi'" }, 5);
  expect(s.requests.at(-1)?.result).toEqual({ decision: "decline" });
  s.event("error", { willRetry: false, error: { codexErrorInfo: "other", message: JSON.stringify({ error: { code: "content_policy_violation", message: "Please change the request." } }) } });
  s.finish("failed");
  expect(s.ends()[0]?.outcome.Failed).toMatchObject({ class: "content_safety", keptTurn: true, message: expect.stringContaining("content_policy_violation: Please change the request.") });
});

test("a compact steer releases later messages on actual delivery, not RPC receipt or rejection", () => {
  for (const accepted of [true, false]) {
    const s = session();
    s.start();
    s.take(s.driver.send("edit", "/compact", "boundary"));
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
  expect(s.requests.filter((r) => r.method === "turn/steer").map((r) => r.params.clientUserMessageId)).toEqual(["person1", "person2", "person3", "person4"]);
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

test("a run's tokens in requests over OpenAI's long-context size are told apart", () => {
  const usage = new CodexUsage(undefined, (prompt) => prompt >= 272_001);
  const ask = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({ inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0, totalTokens: inputTokens + outputTokens });
  const first = ask(100_000, 80_000, 10);
  const second = ask(300_000, 250_000, 20);
  usage.update({ last: first, total: first });
  expect(usage.long).toBeUndefined();
  usage.update({ last: second, total: ask(400_000, 330_000, 30) });
  expect(usage.usage).toEqual({ inputTokens: 400_000, cacheReadInputTokens: 330_000, cacheCreationInputTokens: 0, outputTokens: 30 });
  expect(usage.long).toEqual({ inputTokens: 300_000, cacheReadInputTokens: 250_000, cacheCreationInputTokens: 0, outputTokens: 20 });
});
