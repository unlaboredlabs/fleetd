// The leads area (wakes.rs's debouncer tests, lead.rs, workstreams.rs, cut_off.rs).
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { events } from "../src/hub/store/events.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { quickWakes } from "./quick_wakes.ts";

function withLead() {
  const t = testHub();
  const launches: { machineId: string; prompt: string; system?: string; role: string }[] = [];
  const sends: [string, string][] = [];
  // After the start, which wires the real ports: these stand in for the executor and the queue.
  start(t.hub);
  Object.assign(leadWiring(t.hub).ports, {
    launch: async (machineId: string, input: { prompt: string; systemPrompt?: string }, role: string) => {
      launches.push({ machineId, prompt: input.prompt, ...(input.systemPrompt ? { system: input.systemPrompt } : {}), role });
      return `lead-${launches.length}`;
    },
    send: async (_thread: unknown, message: string, crid: string) => {
      sends.push([message, crid]);
      return false;
    },
  });
  return { ...t, launches, sends };
}

test("lead_start launches once with the lead prompt and digest; a wake reaches it with its event lines", async () => {
  const { hub, clock, launches, sends, done } = withLead();
  quickWakes(hub);
  const tools = new Registry();
  registerAll(tools);
  const ws = workstreams(hub).intake({ projectRef: PROJECT, text: "add dark mode", clientRequestId: "c1", channel: "app", by: "human" });
  expect(ws.workstreamId).toBe("W1");
  // Made before the lead started: its first message lists it, so no wake says it again.
  clock.ms += 1000;
  const out = (await tools.call(hub, caller("operate"), "lead_start", { machineId: "lab-a", projectId: "p1" })) as { output: Record<string, unknown> };
  expect(out.output).toMatchObject({ threadId: "lead-1", state: "starting", sessionGeneration: 0 });
  expect(launches.length).toBe(1);
  expect(launches[0]?.role).toBe("lead");
  expect(launches[0]?.prompt).toContain("# bot Shop,");
  expect(launches[0]?.prompt).toContain("- W1 open: add dark mode");
  expect(launches[0]?.system).toContain("## Automations");
  expect(launches[0]?.system).toContain("[reply:ask]");
  expect(launches[0]?.system).toContain("[reply:info]");
  await tools.call(hub, caller("operate"), "lead_start", { machineId: "lab-a", projectId: "p1" });
  expect(launches.length).toBe(1);
  expect(events(hub).page(0).events.filter((e) => e.type === "lead.started").length).toBe(1);
  // A trigger after the lead started wakes it.
  leads(hub).wakes.trigger(PROJECT, { kind: "line", line: "task_result", text: "- T1 finished: dark mode" });
  // The wake's own 10 s wait: a thousandth of it in real time (quickWakes), all of it nightly.
  for (let i = 0; i < 1500 && sends.length === 0; i++) await Bun.sleep(10);
  expect(sends.length).toBe(1);
  expect(sends[0]?.[0]).toContain("- T1 finished: dark mode");
  expect(sends[0]?.[1]).toStartWith("fleetd-wake:lab-a/p1:0:");
  const woken = events(hub).page(0).events.find((e) => e.type === "lead.woken");
  expect(woken).toMatchObject({ summary: "Lead of p1 woken with 1 trigger", data: { triggers: ["task_result"] } });
  done();
}, 30_000);

test("the intake area opens an order once per request, announced, and wakes the lead", async () => {
  const { hub, done } = withLead();
  const input = { projectRef: PROJECT, text: "Fix the check `rust` on main", clientRequestId: "train:1", channel: "train" as const, by: "train" };
  const { intake } = await import("../src/hub/leads/workstreams.ts");
  expect(intake(hub).intake(input)).toEqual({ workstreamId: "W1" });
  expect(intake(hub).submit(input)).toEqual({ workstreamId: "W1" });
  expect(events(hub).page(0).events.filter((e) => e.type === "workstream.created").map((e) => e.summary)).toEqual(["New intent W1: Fix the check `rust` on main"]);
  expect(leads(hub).wakes.pending(PROJECT)).toBe(true);
  expect(await intake(hub).close(PROJECT, "W1", "fixed", "train")).toMatchObject({ state: "done" });
  done();
});

test("with the real ports, a lead start reaches the executor, and autoStart holds with why", async () => {
  const t = testHub();
  start(t.hub);
  const tools = new Registry();
  registerAll(tools);
  const out = (await tools.call(t.hub, caller("operate"), "lead_start", { machineId: "lab-a", projectId: "p1" })) as { error?: { error?: Error } };
  expect(out.error?.error?.message).toBeDefined();
  expect(out.error?.error?.message).not.toContain("not wired");
  const held = await leads(t.hub).autoStart(PROJECT);
  expect(held.kind).toBe("held");
  if (held.kind === "held") expect(held.message).toBe(held.error.message);
  t.done();
});



test("an outside PR needing a review plan starts a missing lead even when its order already has a brief", async () => {
  const { hub, launches, done } = withLead();
  try {
    workstreams(hub).openBriefed({ projectRef: PROJECT, text: "Review external PR", clientRequestId: "train-label:shop#7", channel: "train", by: "train" },
      { goal: "Review external PR", why: "Labelled for the train", pointers: [], constraints: [], doneWhen: ["Checks pass"] });
    const host = new HubHost(hub);
    expect(leads(hub).get(PROJECT)).toBeUndefined();
    await host.wakeLead(PROJECT, "#7 needs review_plan", "review");
    expect(launches).toHaveLength(1);
    expect(launches[0]?.prompt).toContain("#7 needs review_plan");
    expect(leads(hub).wakes.pending(PROJECT)).toBe(false);
    await host.wakeLead(PROJECT, "#8 needs review_plan", "review");
    expect(launches).toHaveLength(1);
    expect(leads(hub).wakes.pending(PROJECT)).toBe(true);
  } finally { done(); }
});
