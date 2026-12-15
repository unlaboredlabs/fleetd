// The checklist.
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { answer } from "../src/hub/checklist/calls.ts";
import { apply, digestLines, read } from "../src/hub/checklist/index.ts";
import { DIGEST_MAX_CHARS, renderLeadDigest } from "../src/hub/leads/digest.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import type { LeadCall, LeadCaller } from "../src/hub/leads/seams.ts";
import { events } from "../src/hub/store/events.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { workstream } from "./work-kit.ts";

const lead: LeadCaller = { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" } };
const call = (body: Record<string, unknown>) => ({ op: "checklist", ...body }) as LeadCall;
const shape = (items: unknown) => (items as { id: number; state: string; text: string }[]).map((i) => [i.id, i.state, i.text]);

const full = () => Array.from({ length: 49 }, (_, index) => ({ text: `Other ${index}`, state: index < 26 ? "done" as const : "todo" as const }));

test("a missed tick survives close and a busy digest until the lead confirms the outcome", async () => {
  const { hub, clock, done } = testHub();
  try {
    const order = workstream(hub, PROJECT, "Forty runs");
    const link = { workstreamId: order.workstreamId };
    const { list } = apply(hub.db, PROJECT, { items: [...full(), { text: order.title, state: "doing", link }] }, clock.ms);
    clock.ms += 60_000;
    const closed = await workstreams(hub).close(PROJECT, order.workstreamId, "Report delivered, 40 of 40", lead.by);
    expect(closed.next).toContain("50 todo: Verify: Forty runs");
    const busy = () => renderLeadDigest({
      projectRef: PROJECT, title: "Bench", at: new Date(clock.ms).toISOString(), openRequests: [], decisions: [], facts: new Map(),
      workstreams: Array.from({ length: 12 }, (_, index) => ({ ...order, title: `Sibling ${index}`, workstreamId: `W${index + 2}`,
        brief: { goal: "Active", why: "Compare", constraints: [], pointers: [], doneWhen: Array(12).fill("outcome ".repeat(16)) } })),
      tasks: Array(20).fill("agent ".repeat(20)), train: Array(10).fill("change ".repeat(14)),
      checklist: digestLines(hub, PROJECT, clock.ms)!,
    });
    expect(busy().length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    expect(busy()).toContain("50 todo: Verify: Forty runs");
    expect(read(hub.db, PROJECT)).toEqual(list);
    expect(() => answer(hub, lead, call({ items: [{ id: 50, state: "done" }, { id: 51, state: "done" }] }))).toThrow("No item 51");
    expect(busy()).toContain("50 todo: Verify: Forty runs");
    answer(hub, lead, call({ items: [{ id: 50, state: "done" }] }));
    expect(busy()).not.toContain("Forty runs");
    const after = read(hub.db, PROJECT).items;
    expect(after.at(-1)?.state).toBe("done");
    expect(after.slice(0, -1)).toEqual(list.items.slice(0, -1));
  } finally { done(); }
});

test("completed history costs no open slots; edits that exceed fifty open items are atomic", () => {
  const { hub, done } = testHub();
  try {
    const edit = (items: unknown[]) => answer(hub, lead, call({ items }));
    edit([...full(), { text: "Benchmark", state: "doing" }]);
    const original = read(hub.db, PROJECT).items;
    edit([{ text: "New" }]);
    expect(read(hub.db, PROJECT).items.slice(0, 50)).toEqual(original);
    edit(Array(25).fill({ text: "Current" }));
    const before = read(hub.db, PROJECT);
    expect(() => edit([{ id: 1, state: "doing" }])).toThrow("50 open");
    expect(read(hub.db, PROJECT)).toEqual(before);
    edit([{ id: 1, state: "doing" }, { id: 51, state: "done" }]);
    expect(read(hub.db, PROJECT).nextId).toBe(77);
  } finally { done(); }
});

test("a person takes items off; an agent key may not", async () => {
  const { hub, done } = testHub();
  const tools = new Registry();
  registerAll(tools);
  answer(hub, lead, call({ items: [{ text: "a" }, { text: "b", state: "done" }] }));
  const refused = await tools.call(hub, caller("operate"), "checklist_remove", { projectRef: PROJECT, ids: [2] });
  expect(refused).toMatchObject({ error: { kind: "tool", error: { code: "forbidden" } } });
  const removed = (await tools.call(hub, caller("operate", true), "checklist_remove", { projectRef: PROJECT, ids: [2] })) as {
    output: { items: unknown };
  };
  expect(shape(removed.output.items)).toEqual([[1, "todo", "a"]]);
  const last = events(hub).page(0).events.filter((e) => e.type === "checklist.changed").at(-1);
  expect(last?.data).toMatchObject({ by: "human:Ada's phone", done: 0, total: 1 });
  done();
});

