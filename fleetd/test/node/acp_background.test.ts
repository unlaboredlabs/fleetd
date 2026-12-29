// A command agy runs on in the background, as agy 1.5.28 tells of it over ACP (recorded from a real `agy acp` against a
// scripted Gemini endpoint, trimmed): fleetd waits on it as on a command Claude runs in the background, never cutting
// it off as the turn ends nor taking the quiet wait for a stall, and the agent's own turn when it exits shows it ended.
import { expect, test } from "bun:test";
import { AcpDriver, type AcpOut, BACKGROUND_OUTPUT, CLOSED_TEXT, NATIVE_WAKE_GRACE_MS, WOKE_QUIET_MS } from "../../src/node/runner/host/acp.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import { acpDriver } from "../../src/node/runner/host/session.ts";
import { tempHome } from "../helpers.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import type { ThreadItem } from "../../src/shared/sessions.ts";

const T0 = Date.parse("2026-12-10T12:00:00.000Z");
const at = (s: number) => ({ ms: T0 + s * 1000, at: new Date(T0 + s * 1000).toISOString() });

/** A driver of an agy session that is up, a turn's prompt out: its events from then on. */
function session(classes: typeof classify = () => undefined, authMethod?: string) {
  const driver = new AcpDriver(
    { cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null", ...(authMethod ? { authMethod } : {}) },
    undefined,
    classes,
  );
  const events: RunnerEvent[] = [];
  const wakes: string[] = [];
  const prompts: number[] = [];
  const take = (out: AcpOut | undefined) => {
    if (out?.wake) wakes.push(out.wake);
    for (const r of (out?.replies ?? []) as { id?: number; method?: string }[]) {
      if (r.method === "session/prompt") prompts.push(r.id!);
      // fleetd's start, answered as agy does.
      else if (r.method && r.id !== undefined) take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), at(0)));
    }
    events.push(...(out?.events ?? []));
  };
  take(driver.start());
  take(driver.send("run-1", "Run the benchmark in the background and tell me when it is done.", "plain", at(0)));
  events.length = 0;
  const update = (s: number, u: Record<string, unknown>) => take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } }), at(s)));
  /** agy answers the turn's prompt, the first one out unless `nth` says which. */
  const promptEnds = (s: number, nth = 0) => take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: prompts[nth], result: { stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 10 } } }), at(s)));
  /** The session's timer for a turn agy woke into by itself, fired at `s` (the node fires it at `driver.quietAt()`). */
  const quiet = (s: number) => take(driver.quiet(at(s)));
  const steer = (s: number, runId: string) => take(driver.send(runId, "Also note the p95.", "boundary", at(s)));
  return { events, wakes, update, promptEnds, quiet, steer, driver };
}

const CALL = "c1b59c24";
const args = { CommandLine: "sleep 900; echo BENCH-DONE", WaitMsBeforeAsync: 1000, toolSummary: "Run the benchmark" };
const call = (status: string, extra: Record<string, unknown> = {}) => ({
  sessionUpdate: status === "new" ? "tool_call" : "tool_call_update",
  toolCallId: CALL,
  name: "run_command",
  args,
  ...(status === "new" ? { status: "in_progress" } : { status }),
  kind: "execute",
  title: args.CommandLine,
  rawInput: args,
  ...extra,
});
const exited = { rawOutput: { output: "Duration: 15m0s\nCommand exited with code 0.\n\nCommand output:\nBENCH-DONE\r\n", exit_code: 0 } };
const said = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const items = (events: RunnerEvent[]) =>
  events.flatMap((e) => ("Item" in (e as object) ? [(e as { Item: ThreadItem }).Item] : [])).map((i) => {
    const k = i.kind as { background?: boolean; exitCode?: number; output?: string };
    return [i.id, i.runId, i.status, k.background ?? false, k.exitCode ?? null] as const;
  });
const names = (events: RunnerEvent[]) => events.flatMap((e) => (typeof e === "object" ? Object.keys(e) : [e])).filter((k) => k !== "Delta" && k !== "Spans");

// Both recorded from a real `agy acp` 1.6.4 on an account's sign-in against a stand-in endpoint; 1.5.14 sends no messageId.
const step = (text: string, id?: number) => ({ ...said(text), ...(id ? { messageId: `step-${id}` } : {}) });
const usage = { sessionUpdate: "usage_update", used: 12, size: 1048576 };
const outcome = (updates: Record<string, unknown>[], authMethod?: string) => {
  const agent = session(classify, authMethod);
  updates.forEach((u, i) => agent.update(i + 1, u));
  agent.promptEnds(9);
  return agent.events.flatMap((e) => ("RunEnded" in (e as object) ? [(e as { RunEnded: { outcome: unknown } }).RunEnded.outcome] : []))[0];
};

test("agy's own notice of a refused call ends the turn Failed with its reason, whatever text came before", () => {
  for (const [notice, failed] of [
    ["RESOURCE_EXHAUSTED (code 429): Plan limit reached.", { class: "rate_limit", apiStatus: 429 }],
    ["UNAUTHENTICATED (code 401): Sign in with Google again.", { class: "auth", apiStatus: 401 }],
    ["INVALID_ARGUMENT (code 400): A network issue interrupted the response.", { class: "network", apiStatus: 400 }],
  ] as const) {
    const line = `\n⚠ ${notice}\n`;
    for (const updates of [
      [step("Half", 1), step(line, 2)],
      [{ ...usage, used: 0 }, step("Half"), step(line)],
      [step("Looking.", 1), usage, call("new"), call("completed", exited), step(line, 3)],
      [step(line, 1)],
    ]) expect(outcome(updates)).toEqual({ Failed: expect.objectContaining({ ...failed, message: expect.stringContaining(notice) }) });
  }
});

test("an answer that quotes such a notice, or ends with one word for word, completes", () => {
  const line = "\n⚠ RESOURCE_EXHAUSTED (code 429): Plan limit reached.\n";
  for (const updates of [
    [step("The log says:" + line, 1)],
    [step("The log says:", 1), step(line, 1), step("Wait for the reset.", 1), usage],
    [step("The log says:", 1), step(line, 1), usage],
    [usage, step("The log says:", 1), step(line, 1)],
    [{ ...usage, used: 0 }, step("The log says:"), step(line), usage],
    // 1.5.0 sends neither a messageId nor its usage.
    [step("The log says:"), step(line)],
    [step("Looking.", 1), usage, call("new"), call("completed", exited), usage, step("\n\n" + line, 3)],
  ]) expect(outcome(updates)).toEqual({ Completed: { text: expect.stringContaining("RESOURCE_EXHAUSTED (code 429)") } });
  // As its whole reply it is still taken for agy's.
  expect(outcome([step(line)])).toMatchObject({ Failed: { class: "network" } });
  // A key's refusals are worded another way.
  expect(outcome([usage, step("The log says:", 1), step(line, 2)], "gemini-api-key")).toEqual({ Completed: { text: "The log says:" + line } });
});

test("a Gemini steer preserves a final answer but never publishes tool narration or a give-up notice", () => {
  for (const ending of ["answer", "tool", "notice"]) {
    const agent = session();
    agent.update(1, said("Checking the result."));
    agent.update(2, call("new"));
    agent.update(3, call("completed", exited));
    if (ending === "answer") agent.update(4, said("Finished."));
    if (ending === "notice") agent.update(4, said("\n⚠ There was a network issue connecting to the server, please try again.\n"));
    agent.steer(5, "run-2");
    agent.promptEnds(6);
    agent.update(7, said("Noted."));
    agent.promptEnds(8, 1);
    expect(agent.events.flatMap(e => "RunEnded" in e ? [e.RunEnded.outcome] : [])).toEqual([
      ending === "answer" ? { Completed: { text: "Finished." } } : { Superseded: { by: "run-2" } },
      { Completed: { text: "Noted." } },
    ]);
  }
});

test("Gemini reports a background exit without starting another model step: wake once with status and tail", () => {
  const agent = session();
  agent.update(1, call("new"));
  agent.update(2, said("Done."));
  agent.promptEnds(2);
  agent.events.length = 0;
  const result = call("completed", { rawOutput: { output: `first line\n${"-".repeat(5000)}\nlast line`, exit_code: 23 } });
  agent.update(3, result);
  agent.update(4, result);
  expect(agent.driver.quietAt()).toBe(at(3).ms + NATIVE_WAKE_GRACE_MS);
  agent.quiet(3 + NATIVE_WAKE_GRACE_MS / 1000);
  agent.quiet(120);
  expect(agent.wakes).toHaveLength(1);
  expect(agent.wakes[0]).toContain("code 23");
  expect(agent.wakes[0]).toContain("last line");
  expect(agent.wakes[0]).not.toContain("first line");
  expect(agent.driver.hasOpenRun()).toBe(false);
  expect(names(agent.events)).toEqual(["WatchEnded", "Item"]);
});

test("the native wake can report usage before its first text, without a second wake", () => {
  const agent = session();
  agent.update(1, call("new"));
  agent.promptEnds(2);
  agent.events.length = 0;
  agent.update(3, call("completed", exited));
  agent.update(4, { sessionUpdate: "usage_update", used: 400, size: 1048576 });
  agent.update(5, said("Finished"));
  agent.quiet(120);
  expect(names(agent.events)).toEqual(["WatchEnded", "Item", "RunStarted", "AssistantText", "RunEnded"]);
  expect(agent.wakes).toEqual([]);
});

test("a command agy runs on past its turn (IsDaemon) ends its call into the background, and its exit wakes the agent's own turn", () => {
  const s = session();
  s.update(0.2, call("new"));
  s.update(0.2, call("in_progress"));
  s.update(1.2, said("I started the benchmark in the background; waiting for it to finish."));
  s.promptEnds(1.2);
  // As Claude's `run_in_background` call: completed into the background, which the node keeps agy up for, never
  // cancelled as a call the turn's end cut off.
  expect(items(s.events)).toEqual([
    [CALL, "run-1", "running", false, null],
    [CALL, "run-1", "running", true, null],
    [CALL, "run-1", "completed", true, null],
  ]);
  const backgrounded = s.events.flatMap((e) => ("Item" in (e as object) ? [(e as { Item: ThreadItem }).Item] : [])).at(-1)!;
  expect((backgrounded.kind as { output?: string }).output).toBe(BACKGROUND_OUTPUT);
  expect(names(s.events).at(-1)).toBe("RunEnded");

  // Fifteen minutes on, the job exits: agy says so with no prompt open, and the model answers it in a turn of its own.
  s.events.length = 0;
  s.update(900.2, call("completed", exited));
  s.update(900.3, said("The benchmark finished: BENCH-DONE."));
  s.update(900.3, { sessionUpdate: "usage_update", used: 405, size: 1048576 });
  // Nothing agy sends marks the end of that turn: it ends once agy goes quiet.
  expect(s.driver.quietAt()).toBe(at(900.3).ms + WOKE_QUIET_MS);
  s.quiet(900.3 + WOKE_QUIET_MS / 1000 - 0.1);
  expect(names(s.events)).toEqual(["WatchEnded", "Item", "RunStarted"]);
  s.quiet(900.3 + WOKE_QUIET_MS / 1000);
  s.quiet(1200);
  expect(s.wakes).toEqual([]);
  expect(names(s.events)).toEqual(["WatchEnded", "Item", "RunStarted", "AssistantText", "RunEnded"]);
  expect(s.events.find((e) => typeof e === "object" && "WatchEnded" in e)).toEqual({ WatchEnded: { tool_use_id: CALL } });
  // The call shows how it ended, in the turn that started it, no longer in the background.
  expect(items(s.events)).toEqual([[CALL, "run-1", "completed", false, 0]]);
  const woke = s.events.find((e) => typeof e === "object" && "RunEnded" in e) as { RunEnded: { run_id: string; outcome: unknown } };
  expect(woke.RunEnded.run_id).toStartWith("woke-");
  expect(woke.RunEnded.outcome).toEqual({ Completed: { text: "The benchmark finished: BENCH-DONE." } });
});

test("late cancelled tool_call_update after a watchdog stop never wakes a zombie turn on agy", () => {
  {
    const driver = new AcpDriver(
      { cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null" },
      undefined,
      () => undefined,
    );
    const ev: RunnerEvent[] = [];
    let promptRpcId: number | undefined;
    const take = (out: AcpOut | undefined) => {
      for (const r of (out?.replies ?? []) as { id?: number; method?: string }[]) {
        if (r.method === "session/prompt") promptRpcId = r.id;
        else if (r.method && r.id !== undefined) take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), at(0)));
      }
      ev.push(...(out?.events ?? []));
    };
    take(driver.start());
    take(driver.send("run-1", "Run the benchmark.", "plain", at(0)));
    take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: call("new") } }), at(1)));
    take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: call("in_progress") } }), at(1)));
    take(driver.stop(at(601)));
    take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: promptRpcId, result: { stopReason: "cancelled" } }), at(601)));
    ev.length = 0;
    // 3 ms later, the cancelled command reports failed: must NOT mint a zombie woke-* turn.
    take(
      driver.line(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s1", update: call("failed", { rawOutput: { output: "Command was terminated by signal or canceled.", exit_code: -1 } }) },
        }),
        at(601.003),
      ),
    );
    expect([names(ev), driver.hasOpenRun()]).toEqual([[], false]);
  }

  // Tracked background command terminated by a watchdog stop on a subsequent turn: closes its watch/item without waking a zombie turn.
  const driver = new AcpDriver(
    { cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null" },
    undefined,
    () => undefined,
  );
  const ev: RunnerEvent[] = [];
  const prompts: number[] = [];
  const take = (out: AcpOut | undefined) => {
    for (const r of (out?.replies ?? []) as { id?: number; method?: string }[]) {
      if (r.method === "session/prompt") prompts.push(r.id!);
      else if (r.method && r.id !== undefined) take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), at(0)));
    }
    ev.push(...(out?.events ?? []));
  };
  take(driver.start());
  take(driver.send("run-1", "Start bg.", "plain", at(0)));
  take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: call("new") } }), at(1)));
  take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: call("in_progress") } }), at(1)));
  take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: said("Running in background.") } }), at(2)));
  take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: prompts[0], result: { stopReason: "end_turn" } }), at(2)));
  // Turn 2 runs, stalls, and is stopped by the watchdog.
  take(driver.send("run-2", "Steer.", "plain", at(5)));
  take(driver.stop(at(605)));
  take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: prompts[1], result: { stopReason: "cancelled" } }), at(605)));
  ev.length = 0;
  take(
    driver.line(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "s1", update: call("failed", { rawOutput: { output: "Command was terminated by signal or canceled.", exit_code: -1 } }) },
      }),
      at(605.003),
    ),
  );
  expect(names(ev)).toEqual(["WatchEnded", "Item"]);
  expect(items(ev)).toEqual([[CALL, "run-1", "failed", false, -1]]);
  expect(driver.hasOpenRun()).toBe(false);
});

test("ACP retirement preserves a grouped unread send for the replacement host", () => {
  const home = tempHome();
  try {
    const host = acpDriver("lead", { cwd: home.dir, addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: `${home.dir}/state` }, "");
    const line = (message: object) => host.line(JSON.stringify({ jsonrpc: "2.0", ...message }), at(1))!;
    const respond = (replies: unknown[]) => {
      for (const request of replies as { id?: number; method?: string }[]) {
        if (request.id !== undefined) respond(line({ id: request.id, result: request.method === "session/new" ? { sessionId: "s1" } : {} }).replies);
      }
    };
    respond(host.start().replies);
    const [prompt] = host.send("wake", "wake", "plain").replies as { id: number }[];
    expect(host.send("human", "direct", "plain", [], "ada").replies).toEqual([]);
    line({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "tool", name: "run_workflow", status: "in_progress" } } });
    expect(line({ id: prompt!.id, result: { stopReason: "cancelled" } })).toMatchObject({ close: true, replies: [] });
    const exit = host.exited({ code: 0, signal: null, stderr_tail: "" }, at(2));
    expect(exit.flatMap(event => "RunEnded" in event ? [event.RunEnded] : [])).toMatchObject([
      { run_id: "human", outcome: { Failed: { message: expect.stringContaining(CLOSED_TEXT) } } },
    ]);
  } finally {
    home.done();
  }
});
