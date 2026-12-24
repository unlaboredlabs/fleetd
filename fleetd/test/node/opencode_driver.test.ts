// What the host makes of OpenCode's words (runner/host/opencode.ts), frame by frame.
import { expect, test } from "bun:test";
import { AcpDriver } from "../../src/node/runner/host/acp.ts";
import { opencodeDriver } from "../../src/node/runner/host/opencode.ts";
import type { OpencodeRelay } from "../../src/node/runner/host/opencode_relay.ts";
import * as oc from "../../src/node/runner/opencode_spec.ts";

function session() {
  let summaries = 0;
  const none = () => undefined;
  const relay: OpencodeRelay = { url: "http://127.0.0.1:1", token: "t", failure: none, turn: none, take: none, expect: none, carried: none, summaries: () => summaries, context: none, stop: none };
  const spec = oc.spec({
    home: "/h", cwd: "/c", addDirs: [], mcpConfig: "{}", effort: "high", approval: false, deny: [], allow: [], ask: [], role: "worker", stateFile: "/s", env: {},
    connection: { id: "abcdefgh", name: "Stand-in", address: "http://127.0.0.1:1", kind: "chat", keyHeader: "bearer", hasKey: false, model: { id: "m1", name: "M1", context: 64_000, images: false, levels: ["high"] } },
  });
  const driver = opencodeDriver(spec, relay, (s, keep) => new AcpDriver(s, undefined, keep) as unknown as ReturnType<typeof opencodeDriver>);
  const id = (o: { replies: unknown[] } | undefined) => (o!.replies[0] as { id: number }).id;
  const hear = (m: object) => driver.line(JSON.stringify({ jsonrpc: "2.0", ...m }), { at: "2026-12-23T00:00:00Z", ms: 1_000 });
  const opened = id(hear({ id: id(driver.start()), result: {} }));
  hear({ id: opened, result: { sessionId: "s1", configOptions: [{ id: "model", category: "model", currentValue: "endpoint/m1", options: [{ value: "endpoint/m1" }] }] } });
  return { driver, id, hear, summarize: () => summaries++ };
}

for (const timing of ["before", "after"] as const) test(`a steer just ${timing} the turn ends sends one prompt and ends each run once`, () => {
  const { driver, id, hear } = session();
  const first = driver.send("r1", "Go", "plain");
  const end = (request: number) => hear({ id: request, result: { stopReason: "end_turn" } })!;
  const finished = timing === "after" ? end(id(first)) : undefined;
  const second = driver.send("r2", "Skip the next step", "boundary");
  expect(second.replies).toHaveLength(1);
  expect(second.replies).toMatchObject([{ method: "session/prompt", params: { prompt: [{ text: "Skip the next step" }] } }]);
  const last = finished ?? end(id(first));
  const reply = end(id(second));
  expect([...last.replies, ...reply.replies]).toEqual([]);
  const events = [first, ...(finished ? [finished, second] : [second, last]), reply].flatMap(o => o.events);
  expect(events.flatMap(e => "RunStarted" in e ? [e.RunStarted.run_id] : [])).toEqual(["r1", "r2"]);
  expect(events.flatMap(e => "RunEnded" in e ? [e.RunEnded.run_id] : [])).toEqual(["r1", "r2"]);
});

// The pinned version gives a thought an id of its own; the other form is the protocol's.
for (const [ids, thought] of [["an id of its own", "p"], ["the message's id", "m"]] as const) test(`a summary after a thought with ${ids} stays out of the chat, and the reply after it comes through`, () => {
  const { driver, id, hear, summarize } = session();
  const prompt = id(driver.send("r1", "Go", "plain"));
  summarize();
  const says = (sessionUpdate: string, messageId: string, text: string) => hear({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate, messageId, content: { type: "text", text } } } })?.events ?? [];
  const events = [
    ...says("agent_thought_chunk", `${thought}1`, "what to keep"),
    ...says("agent_message_chunk", "m1", "SUM"),
    ...says("agent_message_chunk", "m1", "MARY"),
    ...says("agent_thought_chunk", `${thought}2`, "go on"),
    ...says("agent_message_chunk", "m2", "The answer."),
    ...(hear({ id: prompt, result: { stopReason: "end_turn" } })?.events ?? []),
  ];
  expect(events.filter((e) => typeof e === "object" && "AssistantText" in e)).toMatchObject([{ AssistantText: { text: "The answer." } }]);
  expect(JSON.stringify(events)).not.toContain("what to keep");
});
