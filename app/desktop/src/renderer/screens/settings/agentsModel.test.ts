import { describe, expect, it } from "vitest";
import type { SlotState } from "../../../shared/contracts";
import {
  appliedLine,
  changeLine,
  clampMax,
  extrasLine,
  extrasOver,
  fleetTop,
  fleetCapInput,
  fleetCapLine,
  fleetCapValue,
  FLEET_CAP_MAX,
  holdOf,
  holdsLink,
  machineAgents,
  machineHolds,
  machineSource,
  pauseLine,
  projectAgents,
  providedHold,
  serialNote,
  sourceLine,
  topLine,
  topPlace,
} from "./agentsModel";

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

describe("machines", () => {
  // devbox: 60 GB, whose memory term fits 22; a project there set to 30 under a fleet cap of 50.
  const devbox = { machineId: "devbox", cap: 22, auto: 22, running: 22, why: "memory 60 GB, about 2 GB an agent" };
  const fleet: SlotState = {
    cap: 50,
    fleetCap: 50,
    used: 22,
    queued: 8,
    perMachine: [devbox, { machineId: "builder", cap: 40, maxAgents: 40, auto: 28, running: 0, why: "28 of 32 CPUs" }],
    perProject: [{ projectRef: storefront, maxAgents: 30, own: true, running: 22, queued: 8 }],
  };

  it("says where each machine's number comes from in plain words", () => {
    expect(machineSource(devbox)).toBe("Auto: memory 60 GB, about 2 GB an agent.");
    expect(machineAgents(fleet)).toEqual([
      { machineId: "devbox", cap: 22, set: false, auto: 22, running: 22, source: "Auto: memory 60 GB, about 2 GB an agent." },
      { machineId: "builder", cap: 40, set: true, auto: 28, running: 0, source: "Set by you. Auto would be 28: 28 of 32 CPUs." },
    ]);
    // A hub from before machine caps sends none.
    expect(machineAgents(slots)).toEqual([]);
  });

  it("lets a bot's slider go to the fleet cap, and says when its machine holds it below", () => {
    const a = projectAgents(fleet, storefront);
    expect(a).toMatchObject({ max: 30, cap: 22, machineCap: 22, top: 50, limit: 22, own: true });
    expect(a).toMatchObject({ running: 22, queued: 8 });
    expect(machineHolds(a, 22, "devbox")).toBeNull();
    // Raising it while devbox runs its 22: the queued wait for the machine, not start.
    expect(changeLine(a, 40)).toBe("Up to 40 at once, but its machine runs 22 at most: the 8 queued wait for it.");
    const room = projectAgents(
      { ...fleet, used: 20, perMachine: [{ ...devbox, running: 20 }], perProject: [{ projectRef: storefront, maxAgents: 20, own: true, running: 20, queued: 8 }] },
      storefront,
    );
    expect(changeLine(room, 40)).toBe("Up to 40 at once. 2 of the 8 queued can start now; the rest wait for its machine.");
    expect(changeLine(room, 21)).toBe("Up to 21 at once. 1 of the 8 queued can start now.");
    // Under a fleet cap below devbox's, the fleet holds them.
    const fleet20: SlotState = { ...fleet, cap: 20, fleetCap: 20, perProject: [{ projectRef: storefront, maxAgents: 19, own: true, running: 20, queued: 8 }] };
    expect(changeLine(projectAgents(fleet20, storefront), 20)).toBe("Up to 20 at once, but the whole fleet runs 20 at most: the 8 queued wait for it.");
    expect(machineHolds(a, 30, "devbox")).toBe("devbox runs at most 22 agents at once, so this bot runs 22 until an admin raises devbox.");
    // A busy project on the default: its row says the fleet's number, and it follows its machine's.
    const busy = { projectRef: billing, maxAgents: 50, own: false, running: 2, queued: 0 };
    expect(projectAgents({ ...fleet, perProject: [busy] }, billing)).toMatchObject({ max: 22, cap: 22, limit: 22, own: false });
  });

  it("holds a bot whose Runs on is a boat.dev size by boat.dev's limit alone, never its machine's cap", () => {
    // The human's case: devbox runs 10, the bot's max is 64, its agents on boat.dev · 2 vCPU / 4 GB, boat.dev's limit 20.
    const ten: SlotState = { cap: 64, used: 0, queued: 0, perMachine: [{ ...devbox, cap: 10, running: 0 }], perProject: [{ projectRef: storefront, maxAgents: 64, own: true, running: 0, queued: 0 }] };
    const boat = { providers: [{ provider: "boat", connected: true, limit: 20 }] };
    const hold = holdOf({ kind: "boat" }, boat);
    expect(hold).toEqual({ pinned: { name: "fleetd's computers", limit: 20 }, spill: [] });
    const a = projectAgents(ten, storefront, hold);
    expect(a.machineCap).toBe(20);
    const note = machineHolds(a, 64, "devbox", hold);
    expect(note).toBe("fleetd's computers run at most 20 agents at once, so this bot runs 20 until an admin raises their limit.");
    expect(note).not.toContain("devbox");
    expect(holdsLink(a, "devbox", hold)).toEqual({ text: "the limit of fleetd's computers (20) in Workspace › Machines", provider: true });
    expect(sourceLine(ten, { ...a, own: false }, "devbox", hold)).toBe("Follows the default: the limit of fleetd's computers.");
    // Automatic: devbox's 10, then boat.dev's 20.
    const auto = holdOf(undefined, boat);
    const b = projectAgents(ten, storefront, auto);
    expect(b.machineCap).toBe(30);
    expect(machineHolds(b, 64, "devbox", auto)).toBe("devbox runs at most 10 agents at once, then fleetd's computers 20, so this bot runs 30 until an admin raises one of them.");
    expect(holdsLink(b, "devbox", auto)).toEqual({ text: "devbox's max in Workspace › Machines", provider: false });
    // A Linux machine kept to the team's own: the machine alone.
    expect(holdOf(undefined, { ...boat, linux: "ours_only" })).toEqual({ spill: [] });
    expect(projectAgents(ten, storefront, holdOf(undefined, { ...boat, linux: "ours_only" })).machineCap).toBe(10);
  });

  it("names boat.dev's limit, not a machine, for a bot on the hosted sandboxes", () => {
    const hosted = { machineId: "hosted", projectId: "shop" };
    const runner: SlotState = { ...fleet, perMachine: [{ ...devbox, machineId: "hosted", cap: 0, auto: 0, running: 0 }], perProject: [{ projectRef: hosted, maxAgents: 30, own: true, running: 0, queued: 0 }] };
    const hold = holdOf(undefined, { providers: [{ provider: "boat", connected: true, limit: 20 }] });
    const a = projectAgents(runner, hosted, hold);
    expect(machineHolds(a, 30, "hosted", hold)).toBe("fleetd's computers run at most 20 agents at once, so this bot runs 20 until an admin raises their limit.");
    expect(holdsLink(a, "hosted", hold)).toEqual({ text: "the limit of fleetd's computers (20) in Workspace › Machines", provider: true });
    expect(sourceLine(runner, { ...a, own: false }, "hosted", hold)).toBe("Follows the default: the limit of fleetd's computers.");
    // On fleetd's computers (a cloud team after the switch, where the hub has no sandbox_get), the team's plan holds it:
    // no provider named, and the way to more is Billing.
    const planned: SlotState = { ...runner, hosted: [{ provider: "boat", limit: 3, running: 1 }] };
    const plan = providedHold(planned);
    const p = projectAgents(planned, hosted, plan);
    expect(p.machineCap).toBe(3);
    expect(machineHolds(p, 30, "hosted", plan)).toBe("This workspace's plan runs 3 agents at once, so this bot runs 3 until an admin picks a bigger plan in Billing.");
    expect(holdsLink(p, "hosted", plan)).toEqual({ text: "Plans in Billing", provider: true, billing: true });
    expect(sourceLine(planned, { ...p, own: false }, "hosted", plan)).toBe("Follows the default: the workspace's plan.");
    // With no credits and no plan the board has no hosted limit: nothing runs, and Billing says why.
    const none = providedHold(runner);
    expect(machineHolds(projectAgents(runner, hosted, none), 1, "hosted", none)).toBe("No agent runs until the workspace has credits or a plan: an admin adds them in Billing.");
    // A computer with no provider keeps its own words.
    expect(holdsLink(projectAgents(fleet, storefront), "devbox")).toEqual({ text: "devbox's max in Workspace › Machines", provider: false });
    expect(sourceLine(fleet, { ...projectAgents(fleet, storefront), own: false }, "devbox")).toBe("Follows the default: its machine's cap.");
  });

  it("counts every bot's agents on the machine when saying how many queued start", () => {
    // storefront and billing share devbox's 22: 10 and 10 run, so 2 slots are free whatever storefront's max.
    const shared: SlotState = {
      ...fleet,
      used: 20,
      perMachine: [{ ...devbox, running: 20 }],
      perProject: [
        { projectRef: storefront, maxAgents: 10, own: true, running: 10, queued: 8 },
        { projectRef: billing, maxAgents: 22, own: false, running: 10, queued: 0 },
      ],
    };
    const a = projectAgents(shared, storefront);
    expect(a).toMatchObject({ running: 10, free: 2 });
    expect(changeLine(a, 30)).toBe("Up to 30 at once. 2 of the 8 queued can start now; the rest wait for its machine.");
    expect(changeLine(a, 15)).toBe("Up to 15 at once. 2 of the 8 queued can start now; the rest wait for its machine.");
    expect(changeLine(a, 11)).toBe("Up to 11 at once. 1 of the 8 queued can start now.");
    // Full with billing's too: none start.
    const full = projectAgents({ ...shared, used: 22, perMachine: [{ ...devbox, running: 22 }] }, storefront);
    expect(changeLine(full, 30)).toBe("Up to 30 at once, but its machine runs 22 at most: the 8 queued wait for it.");
  });
});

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

  it("takes whether a max is the bot's own from the hub, even at the top of its slider", () => {
    // storefront set to 12 when the fleet was 12; billing busy on the default.
    const hub: SlotState = {
      cap: 12,
      fleetCap: 12,
      used: 8,
      queued: 0,
      perProject: [
        { projectRef: storefront, maxAgents: 12, own: true, running: 6, queued: 0 },
        { projectRef: billing, maxAgents: 12, own: false, running: 2, queued: 0 },
      ],
    };
    const own = projectAgents(hub, storefront);
    expect(own).toMatchObject({ max: 12, cap: 12, own: true });
    expect(sourceLine(hub, own)).toBe("Set for this bot. The default is 12.");
    const follows = projectAgents(hub, billing);
    expect(follows).toMatchObject({ max: 12, own: false });
    expect(sourceLine(hub, follows)).toBe("Follows the default: the workspace's fleet cap.");
    // The fleet raised to 20 on a machine that runs 16: the default is the machine's, and storefront keeps its 12.
    const raised: SlotState = {
      ...hub,
      cap: 20,
      fleetCap: 20,
      perMachine: [{ machineId: "devbox", cap: 16, auto: 16, running: 8, why: "memory 34 GB" }],
      perProject: [...hub.perProject.slice(0, 1), { projectRef: billing, maxAgents: 16, own: false, running: 2, queued: 0 }],
    };
    expect(projectAgents(raised, storefront)).toMatchObject({ running: 6, limit: 12 });
    expect(projectAgents(raised, billing)).toMatchObject({ running: 2, limit: 16 });
    expect(sourceLine(raised, projectAgents(raised, billing))).toBe("Follows the default: its machine's cap.");
    expect(sourceLine(raised, projectAgents(raised, storefront))).toBe("Set for this bot. The default is 16.");
  });

  it("says that lowering below the running count lets them finish and makes new ones wait", () => {
    const a = projectAgents(slots, storefront);
    expect(extrasOver(6, 4)).toBe(2);
    expect(extrasOver(2, 4)).toBe(0);
    expect(changeLine(a, 4)).toBe("6 running now, 2 over the new max: they finish their current work, and new agents wait until fewer than 4 run.");
    expect(changeLine(a, 1)).toMatch(/new agents wait until none is running\.$/u);
    expect(changeLine(a, 9)).toBe("Up to 9 at once. 2 of the 2 queued can start now.");
    expect(changeLine(projectAgents(slots, billing), 6)).toBe("Up to 6 at once. New agents wait while 6 run.");
    expect(pauseLine(2)).toBe("Pause the 2 extras now");
    expect(pauseLine(1)).toBe("Pause the extra one now");
    expect(changeLine(a, 6)).toBe("6 agents running now, 2 queued.");
    expect(changeLine(projectAgents(slots, billing), 12)).toBe("2 agents running now.");
    expect(serialNote(1)).toMatch(/One agent at a time/u);
    expect(serialNote(2)).toBeNull();
  });

  it("keeps a slider value within 1 and the fleet cap", () => {
    expect(clampMax(0, 12)).toBe(1);
    expect(clampMax(40, 12)).toBe(12);
    expect(clampMax(3.6, 12)).toBe(4);
    expect(clampMax(5, 0)).toBe(1);
  });

  it("says what an applied change did, and what the agents over a lowered max do", () => {
    expect(appliedLine("Max agents", 6, 3)).toBe("Max agents: 3, was 6.");
    expect(extrasLine(2, 0)).toBe("2 agents over it finish their current work first.");
    expect(extrasLine(1, 0)).toBe("1 agent over it finishes its current work first.");
    expect(extrasLine(0, 0)).toBeNull();
    // Once paused, the paused count is what matters, even as the running count catches up.
    expect(extrasLine(0, 2)).toBe("2 agents saved their work and wait for room.");
  });

  it("says what the fleet cap does: unset, how high bots go; set, only while it holds the machines back", () => {
    const two: SlotState = {
      cap: 20,
      used: 0,
      queued: 0,
      perProject: [],
      perMachine: [
        { machineId: "devbox", cap: 12, auto: 12, why: "12 of 16 CPUs", running: 0 },
        { machineId: "buildbox", cap: 8, auto: 8, why: "8 of 8 CPUs", running: 0 },
      ],
    };
    expect(fleetCapLine(two)).toBe("Not set: a bot's Max agents goes up to 64, and each machine runs what it fits.");
    expect(fleetCapLine({ ...two, fleetCap: 20 })).toBeNull();
    expect(fleetCapLine({ ...two, cap: 100, fleetCap: 100 })).toBeNull();
    expect(fleetCapLine({ ...two, cap: 10, fleetCap: 10 })).toBe("All bots together run at most 10 agents, below the 20 the machines fit.");
    // The field shows the cap set, else the top a bot's slider has now.
    expect(fleetCapValue(two)).toBe(64);
    expect(fleetCapValue({ ...two, cap: 100, fleetCap: 100 })).toBe(100);
  });

  it("takes a fleet cap typed as a whole number from 1 to the most cap_set takes", () => {
    expect(fleetCapInput(" 120 ")).toBe(120);
    expect(fleetCapInput(`${FLEET_CAP_MAX}`)).toBe(1000);
    for (const bad of ["", "0", "1001", "12.5", "-3", "ten"]) expect(fleetCapInput(bad)).toBeNull();
  });

  it("says at a bot's slider top where the fleet cap is raised, and nothing below it or while its machine holds it", () => {
    // The human's case: a fleet cap of 64 on a machine that fits more, the bot at 64.
    const devbox = { machineId: "devbox", cap: 300, auto: 300, running: 2, why: "300 of 320 CPUs" };
    const at64: SlotState = { cap: 64, fleetCap: 64, used: 2, queued: 0, perMachine: [devbox], perProject: [] };
    const a = projectAgents(at64, storefront);
    expect(a.top).toBe(64);
    expect(topLine(a, 64, true)).toBe("To go past 64, raise the workspace's fleet cap in");
    expect(topLine(a, 64, false)).toBe("To go past 64, an admin raises the workspace's fleet cap in");
    expect(topPlace()).toBe("Workspace › Machines");
    expect(topLine(a, 63, true)).toBeNull();
    // Raised to 200, the slider goes there, and says so again at its new top.
    const raised = projectAgents({ ...at64, cap: 200, fleetCap: 200 }, storefront);
    expect(raised.top).toBe(200);
    expect(topLine(raised, 200, true)).toBe("To go past 200, raise the workspace's fleet cap in");
    // At the most a fleet cap may be there is nowhere to raise it; past its machine's cap, machineHolds speaks.
    expect(topLine(projectAgents({ ...at64, cap: 1000, fleetCap: 1000 }, storefront), 1000, true)).toBeNull();
    expect(topLine(projectAgents({ ...at64, perMachine: [{ ...devbox, cap: 10, auto: 10 }] }, storefront), 64, true)).toBeNull();
  });

  it("lets the sliders reach well past today's cap, and any cap set higher", () => {
    expect(fleetTop(12)).toBe(64);
    expect(fleetTop(200)).toBe(200);
  });
});
