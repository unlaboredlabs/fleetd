// What a bot's Agents at once says of what holds it, on fleetd cloud and on a team's own machines.
import { expect, it } from "vitest";
import type { SandboxState, SlotState } from "../../../shared/contracts";
import { RUNNER_ID } from "../../../shared/providers";
import { holdOf, holdsLink, machineHolds, projectAgents, sourceLine } from "./agentsModel";

type Boxes = Pick<SandboxState, "providers" | "linux" | "provided">;
/** sandbox_get on fleetd cloud, whose provider reads as connected while the plan holds it too. */
const cloud = (limit: number): Boxes => ({ provided: true, linux: "ours_first", providers: [{ provider: "boat", connected: true, limit }] });

const said = (machineId: string, boxes: Boxes, slots: Partial<SlotState>, value: number) => {
  const all: SlotState = { cap: 0, used: 0, queued: 0, perProject: [], perMachine: [], ...slots };
  const hold = holdOf(boxes, all, machineId);
  const a = projectAgents(all, { machineId, projectId: "p1" }, hold);
  return { line: machineHolds(a, value, machineId, hold), link: holdsLink(a, machineId, hold, true).text, source: sourceLine(all, a, machineId, hold) };
};

it("a workspace with no plan says so, and leads to Billing, not to a limit an admin could raise", () => {
  expect(said(RUNNER_ID, cloud(0), { hosted: [] }, 1)).toEqual({
    line: "No agent runs until the workspace has credits or a plan: an admin adds them in Billing.",
    link: "Plans in Billing",
    source: "Uses the default: the workspace's plan.",
  });
});

it("a workspace with a plan says what the plan runs, and doesn't ask for one while fleetd's computers take none", () => {
  const held = (limit: number) => said(RUNNER_ID, cloud(limit), { cap: limit, hosted: [{ provider: "boat", limit, running: 0 }] }, 9).line;
  expect(held(5)).toBe("This workspace's plan runs 5 agents at once, so this bot runs 5 until an admin picks a bigger plan in Billing.");
  expect(held(0)).toBe("fleetd's computers take no new agents right now. Agents waiting start by themselves once they do.");
});

it("a cloud bot on a machine of the team's own is held by that machine, then by fleetd's computers", () => {
  const devbox = { machineId: "devbox", cap: 4, auto: 4, running: 0, why: "memory 16 GB" } as unknown as NonNullable<SlotState["perMachine"]>[number];
  expect(said("devbox", cloud(5), { cap: 9, hosted: [{ provider: "boat", limit: 5, running: 0 }], perMachine: [devbox] }, 12).line).toBe(
    "devbox runs at most 4 agents at once, then fleetd's computers 5, so this bot runs 9 until an admin raises one of them.",
  );
});
