// The session host compacts a Gemini conversation at the role's size on an agy before 1.5.32, whose ACP server compacts
// only past about 540k and never reads AGY_CLI_AUTO_COMPACT_OVERRIDE; a later agy does it by itself. Shapes as `agy acp` 1.5.29 sent them on the devbox,
// driven against a scripted Gemini endpoint whose prompt grew 40k a step: each step's `usage_update` tells the context
// (`used`), and a `/compact` sent while a turn runs ends that turn's prompt after the step under way (an empty
// `end_turn`), then answers once agy's continuation summary is in.
import { expect, test } from "bun:test";
import { AcpDriver, type AcpOut, CARRY_ON, COMPACT } from "../../src/node/runner/host/acp.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import type { RunUsage } from "../../src/shared/sessions.ts";

const T0 = Date.parse("2026-12-11T16:50:00.000Z");
const at = (s: number) => ({ ms: T0 + s * 1000, at: new Date(T0 + s * 1000).toISOString() });

/** A driver of an agy session that is up, with a writer's size (200k) unless `compactAt` says otherwise (null: none).
 * `version`: agy's own, which tells whether it compacts by itself; one that names none doesn't. */
function session(compactAt: number | null = 200_000, approval = false, version?: string) {
  const warned: string[] = [];
  const driver = new AcpDriver(
    { cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval, deny: [], allow: [], ask: [], stateFile: "/dev/null", ...(compactAt ? { compactAt } : {}) },
    undefined,
    () => undefined,
    () => {},
    (m) => warned.push(m),
  );
  const events: RunnerEvent[] = [];
  /** Every prompt fleetd sent agy, in order: its JSON-RPC id and text. */
  const prompts: { id: number; text: string }[] = [];
  const cancels: unknown[] = [];
  const take = (out: AcpOut | undefined) => {
    for (const r of (out?.replies ?? []) as { id?: number; method?: string; params?: any }[]) {
      if (r.method === "session/prompt") prompts.push({ id: r.id!, text: r.params.prompt[0].text });
      else if (r.method === "session/cancel") cancels.push(r);
      else if (r.method && r.id !== undefined) take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : r.method === "initialize" && version ? { agentInfo: { version } } : {} }), at(0)));
    }
    events.push(...(out?.events ?? []));
  };
  take(driver.start());
  const send = (s: number, runId: string, text: string, mode: "plain" | "boundary" | "now" = "plain") => take(driver.send(runId, text, mode, at(s)));
  const update = (s: number, u: Record<string, unknown>) => take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: u } }), at(s)));
  /** agy answers fleetd's prompt `nth`. */
  const answer = (s: number, nth: number, inputTokens: number, stopReason = "end_turn") =>
    take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: prompts[nth]!.id, result: { stopReason, usage: { inputTokens, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 } } }), at(s)));
  /** agy refuses fleetd's prompt `nth`, as it does a prompt while the turn waits on a permission's answer. */
  const refuse = (s: number, nth: number) =>
    take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: prompts[nth]!.id, error: { code: -32603, message: "Can't add this prompt to session s1: the running prompt is waiting for a permission or question answer" } }), at(s)));
  /** agy asks to run call `call`: fleetd answers at once unless the session asks the hub (`approval`). */
  const asks = (s: number, call: string) =>
    take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: call, name: "run_command", rawInput: { CommandLine: "bun test" } }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } }), at(s)));
  const step = (s: number, used: number, call?: string) => {
    update(s, { sessionUpdate: "usage_update", used, size: 1048576 });
    if (call) update(s, { sessionUpdate: "tool_call", toolCallId: call, name: "run_command", status: "in_progress", kind: "execute", title: "bun test", rawInput: { CommandLine: "bun test" } });
  };
  const done = (s: number, call: string) => update(s, { sessionUpdate: "tool_call_update", toolCallId: call, status: "completed", rawOutput: { output: "ok", exit_code: 0 } });
  const said = (s: number, text: string) => update(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const stop = (s: number) => take(driver.stop(at(s)));
  return { driver, events, prompts, cancels, warned, send, update, step, done, said, answer, refuse, asks, stop };
}

const ended = (events: RunnerEvent[]) =>
  events.flatMap((e) => ("RunEnded" in (e as object) ? [(e as { RunEnded: { run_id: string; outcome: unknown; usage: RunUsage | null } }).RunEnded] : []));
const texts = (s: ReturnType<typeof session>) => s.prompts.map((p) => p.text);

test("a turn whose context passes the writer's 200k compacts once its call ends, and goes on as the same run from agy's summary", () => {
  const s = session();
  s.send(0, "run-1", "Fix the flaky test and open the PR.");
  s.step(1, 180_005, "c1");
  s.done(2, "c1");
  // Under the size: the turn runs on as it is.
  expect(texts(s)).toEqual(["Fix the flaky test and open the PR."]);
  s.step(3, 220_005, "c2");
  // Past it, while the step's call runs (agy may still be asking leave to run it, and would refuse a prompt): no
  // compaction yet.
  expect(texts(s)).toEqual(["Fix the flaky test and open the PR."]);
  s.done(4, "c2");
  // Its call ended: agy compacts once the step it takes next is done.
  expect(texts(s)).toEqual(["Fix the flaky test and open the PR.", COMPACT]);
  // agy ends the turn's prompt for the `/compact`; the run goes on.
  s.answer(5, 0, 720_000);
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

test("no compaction while a call waits on the hub's answer to its permission, nor while another call is open", () => {
  const s = session(200_000, true);
  s.send(0, "run-1", "Fix it.");
  s.step(1, 220_005, "c1");
  s.update(1, { sessionUpdate: "tool_call", toolCallId: "c2", name: "run_command", status: "pending", kind: "execute", title: "git push" });
  s.asks(1, "c2");
  s.done(2, "c1");
  expect(texts(s)).toEqual(["Fix it."]);
  s.driver.answer("acp-900", { behavior: "allow" } as never, undefined, at(3));
  s.done(4, "c2");
  expect(texts(s)).toEqual(["Fix it.", COMPACT]);
});

test("a stop after the compaction ended the turn's prompt ends the run interrupted, and the next send compacts first", () => {
  const s = session();
  s.send(0, "run-1", "Fix it.");
  s.step(1, 220_005, "c1");
  s.done(1, "c1");
  s.answer(2, 0, 220_000);
  s.stop(3);
  expect(s.cancels).toHaveLength(1);
  s.answer(4, 1, 0, "cancelled");
  expect(ended(s.events).map((r) => [r.run_id, r.outcome])).toEqual([["run-1", "Interrupted"]]);
  s.send(5, "run-2", "Go on.");
  expect(texts(s)).toEqual(["Fix it.", COMPACT, COMPACT]);
});

test("a compaction agy refuses while the turn runs ends nothing: a steer goes in at once, and the turn ends by itself, its words whole", () => {
  const s = session();
  s.send(0, "run-1", "Fix it.");
  s.step(1, 220_005, "c1");
  s.done(1, "c1");
  s.refuse(2, 1);
  expect(s.warned.join("\n")).toContain("waiting for a permission");
  s.send(3, "run-2", "Also note the p95.", "boundary");
  expect(texts(s)).toEqual(["Fix it.", COMPACT, "Also note the p95."]);
  s.answer(4, 0, 300_000);
  s.said(5, "Noted.");
  s.answer(5, 2, 100_000);
  // No carry-on prompt: nothing compacted, and each run ended by itself.
  expect(texts(s)).toHaveLength(3);
  expect(ended(s.events).map((r) => [r.run_id, r.outcome])).toEqual([
    ["run-1", { Superseded: { by: "run-2" } }],
    ["run-2", { Completed: { text: "Noted." } }],
  ]);
});

// From a writer's thread of 28 Dec 2026: agy 1.6.4 compacted between two steps, and fleetd's `/compact`, sent at the same
// moment, summarized that fresh summary again (241 times on the devbox since 16 Dec, about 35 s each).
test("an agy that compacts by itself gets no /compact: the turn goes on as one, and its compaction is still shown", () => {
  const s = session(200_000, false, "1.6.4");
  s.send(0, "run-1", "Fix the flaky test and open the PR.");
  s.step(1, 199_000, "c1");
  s.done(2, "c1");
  s.step(3, 221_145, "c2");
  s.done(4, "c2");
  // agy compacted here, between its two steps.
  s.step(20, 32_635, "c3");
  s.done(21, "c3");
  s.said(24, "Opened the PR.");
  s.answer(24, 0, 500_000);
  expect(texts(s)).toEqual(["Fix the flaky test and open the PR."]);
  expect(ended(s.events)).toMatchObject([{ run_id: "run-1", outcome: { Completed: { text: "Opened the PR." } } }]);
  const shown = s.events.flatMap((e) => (typeof e === "object" && "Item" in e && e.Item.kind.type === "compaction" ? [e.Item.kind] : []));
  expect(shown).toEqual([{ type: "compaction", trigger: "auto", preTokens: 221_145, postTokens: 32_635 }]);
});

test("a message after such an agy's turn ended past the size goes as it is, and a /compact someone sends still reaches it", () => {
  const s = session(200_000, false, "1.5.32");
  s.send(0, "run-1", "Fix it.");
  s.step(1, 221_145);
  s.answer(2, 0, 220_000);
  s.send(3, "run-2", "Go on.");
  s.answer(4, 1, 220_000);
  s.send(5, "run-3", COMPACT);
  expect(texts(s)).toEqual(["Fix it.", "Go on.", COMPACT]);
});

test("such an agy that lets two steps in a row pass well over the size gets fleetd's /compact once", () => {
  const s = session(200_000, false, "1.6.4");
  s.send(0, "run-1", "Fix it.");
  // One large result: agy has had no chance to compact yet.
  s.step(1, 260_000, "c1");
  s.done(2, "c1");
  expect(texts(s)).toEqual(["Fix it."]);
  s.step(3, 262_000, "c2");
  s.done(4, "c2");
  expect(texts(s)).toEqual(["Fix it.", COMPACT]);
  s.answer(5, 0, 500_000);
  s.answer(30, 1, 260_000);
  s.step(31, 30_000, "c3");
  s.done(32, "c3");
  expect(texts(s)).toEqual(["Fix it.", COMPACT, CARRY_ON]);
});

test("an agy before 1.5.32 keeps fleetd's /compact at the size", () => {
  const s = session(200_000, false, "1.5.31");
  s.send(0, "run-1", "Fix it.");
  s.step(1, 200_000, "c1");
  s.done(2, "c1");
  expect(texts(s)).toEqual(["Fix it.", COMPACT]);
});
