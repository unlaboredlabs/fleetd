// A bot's agent at work is seen from the moment it is started: in the chat's header, and under its order on a Simple
// bot's page, with a usual time only once one was measured.
import { expect, it } from "vitest";
import { chatStatus } from "../../chatStatus";
import type { AgentRow, OrderCard } from "../../desktop";
import { orderNow } from "./model";

const AT = "2026-10-19T10:00:00.000Z";
const NOW = Date.parse(AT) + 5_000;
const starting = { kind: "starting", text: "Starting its computer", startedAt: AT } as const;
const agent = (laneId: string, patch: Partial<AgentRow> = {}): AgentRow => ({
  laneId, title: laneId, role: "implementer", status: "starting", projectRef: { machineId: "devbox", projectId: "shop" }, projectTitle: "Shop",
  live: { laneId, status: "starting", activity: { activity: starting, since: AT } }, ...patch,
});
const order = (...ids: string[]): Pick<OrderCard, "lanes"> => ({ lanes: ids.map((id) => agent(id)) });

it("says under an order what its agent does, its computer's start first", () => {
  expect(orderNow(order("T1"), [agent("T1")], NOW)).toBe("Starting its computer");
  const measured = agent("T1", { live: { laneId: "T1", status: "starting", activity: { activity: { ...starting, usualMs: 40_000 }, since: AT } } });
  expect(orderNow(order("T1"), [measured], NOW)).toBe("Starting its computer, usually about 40 seconds");
  expect(orderNow(order("T1", "T2", "T3"), [agent("T1"), agent("T2"), agent("T3")], NOW)).toBe("Starting its computer, and 2 more agents");
});

it("says nothing of another order's agent, one that ended, or the bot's own lead", () => {
  expect(orderNow(order("T1"), [agent("T2")], NOW)).toBeUndefined();
  expect(orderNow(order("T1"), [agent("T1", { status: "done" })], NOW)).toBeUndefined();
  expect(orderNow(order("T1"), [agent("T1", { role: "lead" })], NOW)).toBeUndefined();
});

it("counts the agents at work in the chat's header while the bot itself isn't", () => {
  const idle = { link: undefined, linkWord: undefined, working: false, machineOffline: false, waitsOnMe: false, quiet: undefined } as const;
  expect(chatStatus({ ...idle, agents: 1 })).toEqual({ text: "1 agent working", busy: false });
  expect(chatStatus({ ...idle, agents: 3 }).text).toBe("3 agents working");
  expect(chatStatus(idle).text).toBeUndefined();
  expect(chatStatus({ ...idle, agents: 1, waitsOnMe: true }).text).toBe("Waiting for you");
});
