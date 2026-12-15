// The leads area (wakes.rs's debouncer tests, lead.rs, workstreams.rs, cut_off.rs).
import { expect, test } from "bun:test";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";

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
