// What the host makes of OpenCode's words (runner/host/opencode.ts), frame by frame.
import { expect, test } from "bun:test";
import { AcpDriver } from "../../src/node/runner/host/acp.ts";
import { opencodeDriver } from "../../src/node/runner/host/opencode.ts";
import type { OpencodeRelay } from "../../src/node/runner/host/opencode_relay.ts";
import * as oc from "../../src/node/runner/opencode_spec.ts";

const TOOLS = [{ name: "fleetd", command: "fleetd", args: [], env: [] }];
function session(o: { resume?: string; history?: string } = {}) {
  let carried: number | undefined;
  const none = () => undefined;
  const relay: OpencodeRelay = { url: "http://127.0.0.1:1", token: "t", failure: none, turn: none, take: none, expect: none, carried: () => carried, context: none, stop: none };
  const spec = oc.spec({
    home: "/h", cwd: "/c", addDirs: [], mcpConfig: "{}", effort: "high", approval: true, deny: [], allow: [], ask: [], role: "worker", stateFile: "/s", env: {}, history: o.history,
    connection: { id: "abcdefgh", name: "Stand-in", address: "http://127.0.0.1:1", kind: "chat", keyHeader: "bearer", hasKey: false, model: { id: "m1", name: "M1", context: 64_000, images: false, levels: ["high"] } },
  });
  const driver = opencodeDriver({ ...spec, mcpServers: TOOLS }, relay, (s, keep) => new AcpDriver(s, o.resume, keep) as unknown as ReturnType<typeof opencodeDriver>);
  const id = (o: { replies: unknown[] } | undefined) => (o!.replies[0] as { id: number }).id;
  const hear = (m: object) => driver.line(JSON.stringify({ jsonrpc: "2.0", ...m }), { at: "2026-12-23T00:00:00Z", ms: 1_000 });
  const update = (u: object) => hear({ method: "session/update", params: { sessionId: "s1", update: u } })?.events ?? [];
  const opening = hear({ id: id(driver.start()), result: {} });
  const configOptions = [{ id: "model", category: "model", currentValue: "endpoint/m1", options: [{ value: "endpoint/m1" }] }];
  const opened = () => hear({ id: id(opening), result: { sessionId: "s1", configOptions } });
  return { driver, id, hear, update, opening, opened, configOptions, carry: (n?: number) => (carried = n) };
}
type Told = NonNullable<ReturnType<ReturnType<typeof session>["hear"]>>;
const runs = (all: Told[], what: "RunStarted" | "RunEnded") => all.flatMap((o) => o.events).flatMap((e) => (what in (e as object) ? [(e as any)[what].run_id] : []));

/** Each way a steer can go: whether OpenCode took it, and whether its answer comes before the turn's end. */
for (const [name, outcome, early, next] of [
  ["too late for the turn", "promptRequired", true, "Skip the next step"],
  ["too late, its answer after the turn's end", "promptRequired", false, "Skip the next step"],
  ["taken, but never sent to the model", "injected", true, "Go on with my last message."],
] as const) test(`a steer ${name} gets a prompt of its own and ends each run once`, () => {
  const { driver, id, hear, opened } = session();
  opened();
  const first = driver.send("r1", "Go", "plain");
  const second = driver.send("r2", "Skip the next step", "boundary");
  expect(second.replies).toMatchObject([{ method: "_session/steering", params: { prompt: [{ text: "Skip the next step" }] } }]);
  const end = (request: unknown) => hear({ id: request, result: { stopReason: "end_turn" } })!;
  const taken = () => hear({ id: id(second), result: { outcome } })!;
  const both = early ? [taken(), end(id(first))] : [end(id(first)), taken()];
  const prompts = both.flatMap((o) => o.replies) as { id: string; method: string }[];
  expect(prompts).toMatchObject([{ method: "session/prompt", params: { prompt: [{ text: next }] } }]);
  const last = end(prompts[0]!.id);
  expect(last.replies).toEqual([]);
  expect(runs([first, second, ...both, last], "RunStarted")).toEqual(["r1", "r2"]);
  expect(runs([first, second, ...both, last], "RunEnded")).toEqual(["r1", "r2"]);
});

test("a steer the model has heard begins its run with the first words after it, and OpenCode's one answer ends it", () => {
  const { driver, id, hear, opened, carry } = session();
  opened();
  const first = driver.send("r1", "Go", "plain");
  const second = driver.send("r2", "Skip the next step", "boundary");
  hear({ id: id(second), result: { outcome: "injected" } });
  carry(1);
  const says = hear({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Skipped." } } } })!;
  expect(runs([says], "RunEnded")).toEqual(["r1"]);
  const last = hear({ id: id(first), result: { stopReason: "end_turn" } })!;
  expect(last.replies).toEqual([]);
  expect(runs([last], "RunEnded")).toEqual(["r2"]);
});

test("a call keeps the tool's own name and its input through OpenCode's frames, and one to its own helper isn't shown as running", () => {
  const { driver, opened, update } = session();
  opened();
  driver.send("r1", "Go", "plain");
  const call = (name: string, title: string, rawInput: object) => [
    ...update({ sessionUpdate: "tool_call", toolCallId: name, name, title: name, status: "pending", rawInput: { cwd: "/c" } }),
    ...update({ sessionUpdate: "tool_call_update", toolCallId: name, title, status: "in_progress", rawInput }),
  ];
  expect(call("shell", "ls", { command: "ls", cwd: "/c" })).toContainEqual(expect.objectContaining({ Item: expect.objectContaining({ title: "ls", kind: expect.objectContaining({ toolName: "Bash", input: { command: "ls" } }) }) }));
  expect(call("fleetd_task_show", "task_show", { taskId: "T1" })).toContainEqual(expect.objectContaining({ Item: expect.objectContaining({ kind: expect.objectContaining({ toolName: "mcp__fleetd__task_show", input: { taskId: "T1" } }) }) }));
  expect(call("subagent", "Look", { prompt: "Look" })).toEqual([]);
});

test("a no to a call ends OpenCode's turn, and the same run goes on without it", () => {
  const { driver, id, hear, opened, update } = session();
  opened();
  const prompt = id(driver.send("r1", "Go", "plain"));
  update({ sessionUpdate: "tool_call", toolCallId: "c1", name: "shell", title: "shell", status: "pending", rawInput: { cwd: "/c" } });
  const asked = hear({ id: 90, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "c1", name: "shell", rawInput: { command: "rm x", cwd: "/c" } }, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } })!;
  const request = asked.events.flatMap((e) => (typeof e === "object" && "PermissionRequest" in e ? [e.PermissionRequest.request_id] : []))[0]!;
  expect(driver.answer(request, { behavior: "deny", message: "no" }, "human", { at: "2026-12-23T00:00:01Z", ms: 2_000 })!.replies).toMatchObject([{ id: 90, result: { outcome: { optionId: "reject" } } }]);
  const goesOn = hear({ id: prompt, result: { stopReason: "cancelled" } })!;
  expect(goesOn.replies).toMatchObject([{ method: "session/prompt", params: { prompt: [{ text: expect.stringContaining("denied") }] } }]);
  expect(runs([goesOn], "RunEnded")).toEqual([]);
  expect(runs([hear({ id: (goesOn.replies[0] as { id: string }).id, result: { stopReason: "end_turn" } })!], "RunEnded")).toEqual(["r1"]);
});

test("a conversation that didn't shrink when asked ends its run as failed, and in plain words also when OpenCode ends the turn itself", () => {
  const { driver, id, hear, opened, update } = session();
  opened();
  const end = (runId: string, text: string, status: string, reason: string, error: object | undefined, answer: object) => {
    const sent = id(driver.send(runId, text, "plain"));
    update({ sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started", messageId: "m", reason } } });
    update({ sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status, messageId: "m", reason, error } } });
    return hear({ id: sent, ...answer })!.events.flatMap((e) => (typeof e === "object" && "RunEnded" in e ? [e.RunEnded.outcome] : []))[0];
  };
  const none = { type: "compaction.failed", message: "Compaction produced no summary" };
  const ok = { result: { stopReason: "end_turn" } };
  const plain = { Failed: { message: "OpenCode couldn't shrink this conversation: Compaction produced no summary" } };
  expect(end("r1", "/compact", "failed", "manual", none, ok)).toMatchObject(plain);
  expect(end("r2", "Go", "failed", "auto", none, { error: { code: -32603, message: `Internal error: ${none.message}`, data: {} } })).toMatchObject(plain);
  // The next turn is clear of it, one that goes on without it went well, and a stop is a stop.
  expect(end("r3", "/compact", "completed", "manual", undefined, ok)).toMatchObject({ Completed: {} });
  expect(end("r4", "Go", "failed", "auto", none, ok)).toMatchObject({ Completed: {} });
  expect(end("r5", "/compact", "failed", "manual", { type: "compaction.unavailable", message: "Nothing to compact yet" }, ok)).toMatchObject({ Completed: {} });
  driver.stop();
  expect(end("r6", "/compact", "failed", "manual", { type: "aborted", message: "Compaction cancelled" }, { result: { stopReason: "cancelled" } })).toBe("Interrupted");
});

test("a conversation is asked for twice, then a new one goes on with what was said, and the chat says so", () => {
  const { driver, id, hear, opening, configOptions } = session({ resume: "s0", history: "HISTORY" });
  expect(opening!.replies).toMatchObject([{ method: "session/resume", params: { sessionId: "s0" } }]);
  const refused = { id: id(opening), error: { code: -32602, message: "Invalid params: session not found: s0" } };
  expect(hear(refused)!.replies).toEqual(opening!.replies);
  const again = hear(refused)!;
  expect(again.replies).toMatchObject([{ method: "session/new" }]);
  hear({ id: id(again), result: { sessionId: "s1", configOptions } });
  const sent = driver.send("r1", "Go", "plain");
  const text = (sent.replies[0] as { params: { prompt: { text: string }[] } }).params.prompt[0]!.text;
  expect(text).toMatch(/HISTORY[\s\S]*The current message:\n\nGo$/u);
  expect(JSON.stringify(hear({ id: id(sent), result: { stopReason: "end_turn" } })!.events)).toContain("couldn't open this session's earlier conversation");
});
