// A command agy runs on in the background, as agy 1.5.28 tells of it over ACP (recorded from a real `agy acp` against a
// scripted Gemini endpoint, trimmed): fleetd waits on it as on a command Claude runs in the background, never cutting
// it off as the turn ends nor taking the quiet wait for a stall, and the agent's own turn when it exits shows it ended.
import { expect, test } from "bun:test";
import { AcpDriver, type AcpOut, BACKGROUND_OUTPUT, CLOSED_TEXT, COMPACTED_FROM, WOKE_QUIET_MS } from "../../src/node/runner/host/acp.ts";
import { acpDriver } from "../../src/node/runner/host/session.ts";
import { tempHome } from "../helpers.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { classify } from "../../src/node/runner/host/failure.ts";
import type { ThreadItem } from "../../src/shared/sessions.ts";

const T0 = Date.parse("2026-12-10T12:00:00.000Z");
const at = (s: number) => ({ ms: T0 + s * 1000, at: new Date(T0 + s * 1000).toISOString() });

/** A driver of an agy session that is up, a turn's prompt out: its events from then on. */
function session() {
  const driver = new AcpDriver(
    { cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null" },
    undefined,
    () => undefined,
  );
  const events: RunnerEvent[] = [];
  const prompts: number[] = [];
  const take = (out: AcpOut | undefined) => {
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
  return { events, update, promptEnds, quiet, steer, driver };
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
  expect(names(s.events)).toEqual(["RunStarted", "WatchEnded", "Item"]);
  s.quiet(900.3 + WOKE_QUIET_MS / 1000);
  expect(names(s.events)).toEqual(["RunStarted", "WatchEnded", "Item", "AssistantText", "RunEnded"]);
  expect(s.events.find((e) => typeof e === "object" && "WatchEnded" in e)).toEqual({ WatchEnded: { tool_use_id: CALL } });
  // The call shows how it ended, in the turn that started it, no longer in the background.
  expect(items(s.events)).toEqual([[CALL, "run-1", "completed", false, 0]]);
  const woke = s.events.find((e) => typeof e === "object" && "RunEnded" in e) as { RunEnded: { run_id: string; outcome: unknown } };
  expect(woke.RunEnded.run_id).toStartWith("woke-");
  expect(woke.RunEnded.outcome).toEqual({ Completed: { text: "The benchmark finished: BENCH-DONE." } });
});

test("a command agy moves to the background while it holds the turn open shows as one, and ends with its output in that turn", () => {
  const s = session();
  s.update(0.3, call("new"));
  s.update(0.3, call("pending"));
  // agy asks before it runs it: the model's words then are not about a running command.
  s.update(0.3, call("in_progress"));
  s.update(1.3, said("I started the benchmark in the background; waiting for it to finish."));
  expect(items(s.events)).toEqual([
    [CALL, "run-1", "running", false, null],
    [CALL, "run-1", "running", true, null],
  ]);
  s.update(900.3, call("completed", exited));
  s.update(900.4, said("The benchmark finished: BENCH-DONE."));
  s.promptEnds(900.4);
  expect(items(s.events).at(-1)).toEqual([CALL, "run-1", "completed", false, 0]);
  expect(names(s.events).filter((n) => n === "WatchEnded" || n === "RunStarted")).toEqual([]);
});

test("a command still waiting for its permission isn't taken for one in the background", () => {
  const s = session();
  s.update(0.3, call("new"));
  s.update(0.3, call("pending"));
  s.update(0.4, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Waiting for approval." } });
  expect(items(s.events)).toEqual([[CALL, "run-1", "running", false, null]]);
});

/** A session whose benchmark agy ran on past the turn has just exited, at 900.2 s: the agent's own turn is open. */
function woken() {
  const s = session();
  s.update(0.2, call("new"));
  s.update(0.2, call("in_progress"));
  s.update(1.2, said("Waiting for the benchmark."));
  s.promptEnds(1.2);
  s.update(900.2, call("completed", exited));
  s.events.length = 0;
  return s;
}
const usage = { sessionUpdate: "usage_update", used: 405, size: 1048576 };
const ended = (events: RunnerEvent[]) => events.flatMap((e) => (typeof e === "object" && "RunEnded" in e ? [(e as { RunEnded: { outcome: unknown } }).RunEnded.outcome] : []));
const started = (events: RunnerEvent[]) => names(events).filter((n) => n === "RunStarted").length;

test("the agent's own turn ends with its whole reply, whichever agy tells first, its usage or its words, in one piece or many", () => {
  for (const usageFirst of [false, true])
    for (const chunks of [["The benchmark finished: BENCH-DONE."], ["The benchmark ", "finished: ", "BENCH-DONE."]]) {
      const s = woken();
      if (usageFirst) s.update(900.3, usage);
      for (const [i, c] of chunks.entries()) s.update(900.3 + i * 0.1, said(c));
      if (!usageFirst) s.update(900.6, usage);
      expect(ended(s.events)).toEqual([]);
      s.quiet(910);
      expect([usageFirst, chunks.length, ended(s.events), started(s.events)]).toEqual([usageFirst, chunks.length, [{ Completed: { text: "The benchmark finished: BENCH-DONE." } }], 0]);
    }
});

test("the agent's own turn runs on through a call it makes, its usage told before or after the call; it ends with its last words", () => {
  for (const usageBeforeCall of [false, true]) {
    const s = woken();
    s.update(900.3, said("Checking bench.log."));
    if (usageBeforeCall) s.update(900.3, usage);
    s.update(900.3, { sessionUpdate: "tool_call", toolCallId: "c2", name: "view_file", args: {}, status: "in_progress", kind: "read", title: "bench.log" });
    if (!usageBeforeCall) s.update(900.3, usage);
    // A call open: never due, however long it takes.
    expect(s.driver.quietAt()).toBeUndefined();
    s.quiet(1200);
    s.update(1200.1, { sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", kind: "read", title: "bench.log", rawOutput: { output: "412 ms" } });
    // Its step is done, the next one not yet told: still not due, while the model thinks.
    expect(s.driver.quietAt()).toBeUndefined();
    s.update(1230, said("412 ms, down from 980 ms."));
    s.update(1230, usage);
    s.quiet(1240);
    expect(items(s.events).filter(([id]) => id === "c2").map(([, , status]) => status)).toEqual(["running", "completed"]);
    expect([usageBeforeCall, ended(s.events)]).toEqual([usageBeforeCall, [{ Completed: { text: "412 ms, down from 980 ms." } }]]);
  }
});

test("a command running as a steer takes its turn over goes on in the background, as at a turn's plain end", () => {
  const s = session();
  s.update(0.2, call("new"));
  s.update(0.2, call("in_progress"));
  s.update(1.2, said("I started the benchmark in the background; waiting for it to finish."));
  s.steer(1.5, "run-2");
  s.promptEnds(1.6);
  expect(items(s.events).filter(([id]) => id === CALL)).toEqual([
    [CALL, "run-1", "running", false, null],
    [CALL, "run-1", "running", true, null],
    [CALL, "run-1", "completed", true, null],
  ]);
  expect(ended(s.events)).toEqual([{ Superseded: { by: "run-2" } }]);
  // It exits during the steer's turn: the wait on it ends, its call shows how.
  s.events.length = 0;
  s.update(900.2, call("completed", exited));
  expect(names(s.events)).toEqual(["WatchEnded", "Item"]);
  expect(items(s.events)).toEqual([[CALL, "run-1", "completed", false, 0]]);
});

test("a second command exiting while the agent's own turn for the first is ending keeps that turn open for its answer", () => {
  const s = session();
  const suite = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ ...call(status, extra), toolCallId: id, title: id });
  for (const id of ["bg1", "bg2"]) {
    s.update(0.2, suite(id, "new"));
    s.update(0.2, suite(id, "in_progress"));
  }
  s.update(1.2, said("Waiting for both suites."));
  s.promptEnds(1.2);
  s.events.length = 0;
  s.update(900.2, suite("bg1", "completed", exited));
  s.update(900.3, said("Suite 1 passed. "));
  s.update(900.3, usage);
  s.update(902.3, suite("bg2", "completed", exited));
  // agy goes on to answer the second exit: not due, however long the model takes.
  expect(s.driver.quietAt()).toBeUndefined();
  s.quiet(907.3);
  expect(ended(s.events)).toEqual([]);
  s.update(920, said("Suite 2 passed."));
  s.update(920, usage);
  s.quiet(925);
  expect(names(s.events).filter((n) => n === "WatchEnded").length).toBe(2);
  expect([ended(s.events), started(s.events), s.driver.hasOpenRun()]).toEqual([[{ Completed: { text: "Suite 2 passed." } }], 1, false]);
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

test("agy compacting its context, which ACP tells only as the context's fall, is kept as a compaction as claude's is", () => {
  const s = session();
  const compactions = () =>
    s.events.flatMap((e) => ("Item" in (e as object) ? [(e as { Item: ThreadItem }).Item] : [])).filter((i) => i.kind.type === "compaction").map((i) => [i.status, i.kind]);
  // A small context going down (a new turn's smaller step) is no compaction, nor a large one shrinking by less than half.
  s.update(1, { sessionUpdate: "usage_update", used: 30_000, size: 1048576 });
  s.update(2, { sessionUpdate: "usage_update", used: 10_000, size: 1048576 });
  s.update(3, { sessionUpdate: "usage_update", used: 400_000, size: 1048576 });
  s.update(4, { sessionUpdate: "usage_update", used: 250_000, size: 1048576 });
  expect(compactions()).toEqual([]);
  // A fall from 250k to 60k is.
  s.update(5, { sessionUpdate: "usage_update", used: 60_000, size: 1048576 });
  expect(compactions()).toEqual([["completed", { type: "compaction", trigger: "auto", preTokens: 250_000, postTokens: 60_000 }]]);
  expect(COMPACTED_FROM).toBeLessThan(250_000);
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

test("agy ending mid-turn is named as itself in the failure, never as claude", () => {
  // As the node makes it (runner/host/session.ts), with failure.ts's classify.
  const driver = new AcpDriver({ cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null" }, undefined, classify);
  for (const r of (driver.start().replies ?? []) as { id?: number; method?: string }[]) if (r.id !== undefined) driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), at(0));
  driver.send("run-1", "Go.", "plain", at(0));
  const ended = driver.exited({ code: 3, signal: null, stderr_tail: "" }, at(9));
  const failed = ended.flatMap((e) => ("RunEnded" in (e as object) ? [(e as { RunEnded: { outcome: { Failed?: { message: string } } } }).RunEnded.outcome.Failed?.message] : []));
  expect(failed).toEqual(["Antigravity exited with code 3 before the run finished"]);
});
