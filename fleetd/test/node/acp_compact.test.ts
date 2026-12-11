// The session host compacts a Gemini conversation at the role's size, since `agy acp` (1.5.29) compacts only past
// about 540k and never reads AGY_CLI_AUTO_COMPACT_OVERRIDE. Shapes as `agy acp` 1.5.29 sent them on the devbox,
// driven against a scripted Gemini endpoint whose prompt grew 40k a step: each step's `usage_update` tells the context
// (`used`), and a `/compact` sent while a turn runs ends that turn's prompt after the step under way (an empty
// `end_turn`), then answers once agy's continuation summary is in.
import { expect, test } from "bun:test";
import { AcpDriver, type AcpOut, CARRY_ON, COMPACT } from "../../src/node/runner/host/acp.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import type { RunUsage } from "../../src/shared/sessions.ts";

const T0 = Date.parse("2026-12-11T16:50:00.000Z");
const at = (s: number) => ({ ms: T0 + s * 1000, at: new Date(T0 + s * 1000).toISOString() });

/** A driver of an agy session that is up, with a writer's size (200k) unless `compactAt` says otherwise (null: none). */
function session(compactAt: number | null = 200_000) {
  const driver = new AcpDriver(
    { cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null", ...(compactAt ? { compactAt } : {}) },
    undefined,
    () => undefined,
  );
  const events: RunnerEvent[] = [];
  /** Every prompt fleetd sent agy, in order: its JSON-RPC id and text. */
  const prompts: { id: number; text: string }[] = [];
  const cancels: unknown[] = [];
  const take = (out: AcpOut | undefined) => {
    for (const r of (out?.replies ?? []) as { id?: number; method?: string; params?: any }[]) {
      if (r.method === "session/prompt") prompts.push({ id: r.id!, text: r.params.prompt[0].text });
      else if (r.method === "session/cancel") cancels.push(r);
      else if (r.method && r.id !== undefined) take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), at(0)));
    }
    events.push(...(out?.events ?? []));
  };
  take(driver.start());
  const send = (s: number, runId: string, text: string, mode: "plain" | "boundary" | "now" = "plain") => take(driver.send(runId, text, mode, at(s)));
  const update = (s: number, u: Record<string, unknown>) => take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } }), at(s)));
  /** agy answers fleetd's prompt `nth`. */
  const answer = (s: number, nth: number, inputTokens: number, stopReason = "end_turn") =>
    take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: prompts[nth]!.id, result: { stopReason, usage: { inputTokens, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } }), at(s)));
  const step = (s: number, used: number, call?: string) => {
    update(s, { sessionUpdate: "usage_update", used, size: 1048576 });
    if (call) update(s, { sessionUpdate: "tool_call", toolCallId: call, name: "run_command", status: "in_progress", kind: "execute", title: "bun test", rawInput: { CommandLine: "bun test" } });
  };
  const done = (s: number, call: string) => update(s, { sessionUpdate: "tool_call_update", toolCallId: call, status: "completed", rawOutput: { output: "ok", exit_code: 0 } });
  const said = (s: number, text: string) => update(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const stop = (s: number) => take(driver.stop(at(s)));
  return { driver, events, prompts, cancels, send, step, done, said, answer, stop };
}

const ended = (events: RunnerEvent[]) =>
  events.flatMap((e) => ("RunEnded" in (e as object) ? [(e as { RunEnded: { run_id: string; outcome: unknown; usage: RunUsage | null } }).RunEnded] : []));
const texts = (s: ReturnType<typeof session>) => s.prompts.map((p) => p.text);

test("a turn whose context passes the writer's 200k compacts at its next call, and goes on as the same run from agy's summary", () => {
  const s = session();
  s.send(0, "run-1", "Fix the flaky test and open the PR.");
  s.step(1, 180_005, "c1");
  s.done(2, "c1");
  // Under the size: the turn runs on as it is.
  expect(texts(s)).toEqual(["Fix the flaky test and open the PR."]);
  s.step(3, 220_005, "c2");
  // Past it, at the step's call: agy compacts once that step is done.
  expect(texts(s)).toEqual(["Fix the flaky test and open the PR.", COMPACT]);
  s.done(4, "c2");
  // agy ends the turn's prompt for the `/compact`; the run goes on.
  s.answer(4, 0, 720_000);
  expect(ended(s.events)).toEqual([]);
  // The compaction's own answer (its summary call): the turn goes on from the summary.
  s.answer(30, 1, 300_000);
  expect(texts(s)).toEqual(["Fix the flaky test and open the PR.", COMPACT, CARRY_ON]);
  s.step(31, 20_005, "c3");
  s.done(32, "c3");
  // Back under the size: no compaction more.
  expect(s.prompts).toHaveLength(3);
  s.said(33, "Opened the PR.");
  s.answer(33, 2, 80_000);
  const [run] = ended(s.events);
  expect(run!.run_id).toBe("run-1");
  expect(run!.outcome).toEqual({ Completed: { text: "Opened the PR." } });
  // Every prompt's tokens and the summary's, as one run's.
  expect(run!.usage).toMatchObject({ inputTokens: 720_000 + 300_000 + 80_000, outputTokens: 15 });
  expect(ended(s.events)).toHaveLength(1);
});

test("a turn that ends past the size compacts before the next turn's prompt, which then goes as it was", () => {
  const s = session();
  s.send(0, "run-1", "Open the PR.");
  s.step(1, 240_005);
  s.said(1, "Opened #12; waiting on CI.");
  s.answer(1, 0, 240_000);
  expect(ended(s.events).map((r) => r.run_id)).toEqual(["run-1"]);
  s.send(60, "run-2", "CI failed: fix it.");
  expect(texts(s)).toEqual(["Open the PR.", COMPACT]);
  // A send meanwhile waits behind it, as a plain one (no steer into a compaction).
  s.send(61, "run-3", "Also rebase.", "boundary");
  expect(texts(s)).toEqual(["Open the PR.", COMPACT]);
  s.answer(80, 1, 240_000);
  expect(texts(s)).toEqual(["Open the PR.", COMPACT, "CI failed: fix it."]);
  s.step(81, 30_005);
  s.said(81, "Fixed.");
  s.answer(81, 2, 30_000);
  // run-3 then goes, its context small: no compaction first.
  expect(texts(s)).toEqual(["Open the PR.", COMPACT, "CI failed: fix it.", "Also rebase."]);
  expect(ended(s.events).find((r) => r.run_id === "run-2")!.usage).toMatchObject({ inputTokens: 270_000 });
});

test("a lead compacts at 300k, a person's own thread (no size) only as agy does", () => {
  const lead = session(300_000);
  lead.send(0, "run-1", "Plan the work.");
  lead.step(1, 260_005, "c1");
  expect(texts(lead)).toEqual(["Plan the work."]);
  lead.step(2, 310_005, "c2");
  expect(texts(lead)).toEqual(["Plan the work.", COMPACT]);

  const own = session(null);
  own.send(0, "run-1", "Look into this.");
  own.step(1, 510_005, "c1");
  own.said(2, "Done.");
  own.answer(2, 0, 510_000);
  own.send(3, "run-2", "And this.");
  expect(texts(own)).toEqual(["Look into this.", "And this."]);
});

test("a stop while agy compacts ends the run interrupted, and the next send compacts first, its context still big", () => {
  const s = session();
  s.send(0, "run-1", "Fix it.");
  s.step(1, 220_005, "c1");
  s.answer(2, 0, 220_000);
  s.stop(3);
  expect(s.cancels).toHaveLength(1);
  s.answer(4, 1, 0, "cancelled");
  expect(ended(s.events).map((r) => [r.run_id, r.outcome])).toEqual([["run-1", "Interrupted"]]);
  s.send(5, "run-2", "Go on.");
  expect(texts(s)).toEqual(["Fix it.", COMPACT, COMPACT]);
});

test("a compaction agy refuses leaves the run going on as it was, and it tries none other", () => {
  const warned: string[] = [];
  const driver = new AcpDriver(
    { cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null", compactAt: 200_000 },
    undefined,
    () => undefined,
    () => {},
    (m) => warned.push(m),
  );
  const ids: { id: number; text: string }[] = [];
  const take = (out: AcpOut | undefined) => {
    for (const r of (out?.replies ?? []) as { id?: number; method?: string; params?: any }[]) {
      if (r.method === "session/prompt") ids.push({ id: r.id!, text: r.params.prompt[0].text });
      else if (r.method && r.id !== undefined) take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), at(0)));
    }
  };
  const line = (m: unknown) => take(driver.line(JSON.stringify(m), at(1)));
  take(driver.start());
  take(driver.send("run-1", "Fix it.", "plain", at(0)));
  line({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 220_005 } } });
  line({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", status: "in_progress", kind: "execute" } } });
  line({ jsonrpc: "2.0", id: ids[0]!.id, result: { stopReason: "end_turn" } });
  line({ jsonrpc: "2.0", id: ids[1]!.id, error: { code: -32603, message: "compaction failed" } });
  expect(warned.join("\n")).toContain("compaction failed");
  expect(ids.map((p) => p.text)).toEqual(["Fix it.", COMPACT, CARRY_ON]);
  line({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 260_005 } } });
  line({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c2", status: "in_progress", kind: "execute" } } });
  expect(ids.map((p) => p.text)).toEqual(["Fix it.", COMPACT, CARRY_ON]);
});
