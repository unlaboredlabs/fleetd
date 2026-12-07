import { describe, expect, it } from "vitest";
import type { SlotState } from "../../../shared/contracts";
import { projectAgents } from "./agentsModel";

const storefront = { machineId: "devbox", projectId: "storefront" };
const billing = { machineId: "devbox", projectId: "billing" };
const slots: SlotState = {
  cap: 12,
  used: 8,
  queued: 1,
  perProject: [
    { projectRef: storefront, maxAgents: 6, running: 6, queued: 2 },
    { projectRef: billing, maxAgents: 12, running: 2, queued: 0 },
  ],
};

describe("max agents", () => {
  it("reads a bot's max, and the fleet cap when it has none of its own", () => {
    const at12 = { cap: 12, machineCap: 12, machineOwn: 12, top: 12 };
    expect(projectAgents(slots, storefront)).toEqual({ running: 6, queued: 2, max: 6, limit: 6, free: 4, ...at12, own: true });
    expect(projectAgents(slots, billing)).toEqual({ running: 2, queued: 0, max: 12, limit: 12, free: 4, ...at12, own: false });
    expect(projectAgents(slots, { machineId: "devbox", projectId: "new" })).toEqual({ running: 0, queued: 0, max: 12, limit: 12, free: 4, ...at12, own: false });
    // A share above a cap lowered later is held to the cap.
    expect(projectAgents({ ...slots, cap: 4 }, storefront).max).toBe(4);
  });

  it("holds a bot to its machine's cap, and a bot at that cap has no max of its own", () => {
    const machines: SlotState = {
      cap: 20,
      used: 0,
      queued: 0,
      perMachine: [
        { machineId: "devbox", cap: 6, auto: 6, running: 0, why: "memory 18 GB" },
        { machineId: "builder", cap: 14, auto: 14, running: 0, why: "14 of 16 CPUs" },
      ],
      perProject: [
        { projectRef: storefront, maxAgents: 6, running: 0, queued: 0 },
        { projectRef: billing, maxAgents: 3, running: 0, queued: 0 },
      ],
    };
    // No fleet cap: the sliders go past what the machines fit, to 64.
    const on6 = { cap: 6, machineCap: 6, machineOwn: 6, top: 64, free: 6 };
    expect(projectAgents(machines, storefront)).toEqual({ running: 0, queued: 0, max: 6, limit: 6, ...on6, own: false });
    expect(projectAgents(machines, billing)).toEqual({ running: 0, queued: 0, max: 3, limit: 3, ...on6, own: true });
    expect(projectAgents(machines, { machineId: "builder", projectId: "new" }).max).toBe(14);
    // A fleet cap below the machine's holds the project to it.
    expect(projectAgents({ ...machines, cap: 4, fleetCap: 4 }, storefront)).toMatchObject({ max: 4, cap: 4, top: 4, own: false });
  });
});
