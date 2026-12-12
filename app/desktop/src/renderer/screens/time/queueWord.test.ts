import { describe, expect, it } from "vitest";
import { barCard } from "./cards";
import { NO_NAMES } from "./format";
import { bars, buildModel } from "./model";
import type { Span } from "./types";

// The hub's two kinds of catch-all queue wait (fleetd/src/hub/tasks/index.ts): a review held for its computer's
// fleetd update, and a task held for a free slot. Both arrive as `queue.slot` with the hub's reason in `extra`.
const UPDATE = "Waiting for a node update on lab-a to run the assigned reviewer. Run fleetd update there; review resumes automatically.";
const SLOT = "waiting for a free slot on factory-a (1 of 1 busy)";

const wait = (id: number, startMs: number, reason: string): Span => ({
  id,
  kind: "queue.slot",
  cat: "queue",
  lane: `task:T${String(id)}`,
  taskId: `T${String(id)}`,
  startMs,
  endMs: startMs + 5_000,
  status: "ok",
  extra: { reason },
});

describe("a catch-all queue wait", () => {
  it("is called a wait to start, not an agent limit, and its card keeps the hub's own reason", () => {
    const m = buildModel([wait(1, 0, UPDATE), wait(2, 10_000, SLOT)], undefined, undefined, NO_NAMES, 0);
    const cards = m.rows.map((_, row) => {
      const [bar] = bars(m, m.rows[row]?.from ?? 0, m.rows[row]?.to ?? 0, 0, 20_000, 200, () => false);
      if (bar === undefined) throw new Error(`row ${String(row)} drew no bar`);
      return barCard(m, row, bar, NO_NAMES, 20_000);
    });
    expect(cards.map((c) => [c.title, c.lines.includes(UPDATE), c.lines.includes(SLOT)]).sort()).toEqual([
      ["waiting to start", false, true],
      ["waiting to start", true, false],
    ]);
  });
});
