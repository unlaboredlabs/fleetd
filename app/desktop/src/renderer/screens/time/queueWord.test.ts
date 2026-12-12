import { describe, expect, it } from "vitest";
import { queuedWords } from "../live/waits";
import { barCard } from "./cards";
import { KIND_WORD, NO_NAMES, fmtDur, listedMs, spanTitle, waitWords } from "./format";
import { bars, buildModel } from "./model";
import type { Span } from "./types";

// The hub's two kinds of catch-all queue wait, in its own words: a review held for its computer's fleetd update
// (fleetd/src/hub/tasks/index.ts), and a task held for a free slot (the slot board, fleetd/src/hub/slots/board.ts).
// Both arrive as `queue.slot` with the hub's reason in `extra`.
const UPDATE = "Waiting for a node update on lab-a to run the assigned reviewer. Run fleetd update there; review resumes automatically.";
const SLOT = "machine cap: 1 of 1 running on factory-a (set)";
// What the agents list shows for the same task (live/waits.ts).
const SLOT_WORDS = "waiting for a free slot on factory-a (1 of 1 busy)";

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
  it("is called a wait to start, not an agent limit, and its card says what it waits for as Agents does, with the hub's reason", () => {
    expect(queuedWords(SLOT).words).toBe(SLOT_WORDS);
    const m = buildModel([wait(1, 0, UPDATE), wait(2, 10_000, SLOT)], undefined, undefined, NO_NAMES, 0);
    const cards = m.rows.map((_, row) => {
      const [bar] = bars(m, m.rows[row]?.from ?? 0, m.rows[row]?.to ?? 0, 0, 20_000, 200, () => false);
      if (bar === undefined) throw new Error(`row ${String(row)} drew no bar`);
      return barCard(m, row, bar, NO_NAMES, 20_000);
    });
    expect(cards.map((c) => [c.title, c.lines.includes(`waiting to start: ${UPDATE}`), c.lines.includes(SLOT_WORDS), c.lines.includes(SLOT)]).sort()).toEqual([
      ["waiting to start", false, true, true],
      ["waiting to start", true, false, false],
    ]);
  });
});

// What the Queue drill-down lists (Sheets.tsx's LinkedSheet), as a user saw it: the hub counted two open waits begun
// within the screen's minute to its own now (breakdown "waiting to start 23s"), while the list measured them to the
// screen's minute, before they began (0 ms), and showed only the kind's word, with no reason and no card to open.
describe("the Queue drill-down's rows", () => {
  const minute = 60_000 * 29_000_000; // The screen's now, a whole minute.
  const answered = minute + 43_000; // When the hub's time_spans answer came.
  const open = (id: number, startMs: number, reason: string): Span => {
    const { endMs: _end, ...rest } = wait(id, startMs, reason);
    return rest;
  };
  const slot = open(1, minute + 31_000, SLOT);
  const update = open(2, minute + 32_000, UPDATE);
  const lead: Span = { id: 3, kind: "wake.debounce", cat: "queue", lane: "thread:devbox/s-1", startMs: minute - 9_000, endMs: minute - 4_000, status: "ok" };

  it("measure an open wait to when the hub answered, as the breakdown counts it, not to before it began", () => {
    expect([slot, update].map((x) => fmtDur(listedMs(x, Math.max(minute, answered))))).toEqual(["12s", "11s"]);
    expect(listedMs(slot, minute)).toBe(0); // the old measure, to the screen's minute
    expect(fmtDur(listedMs(lead, answered))).toBe("5.0s"); // a closed span keeps its own end
  });

  it("say what each wait waits for in the agents list's words, and nothing for a step without a reason", () => {
    expect([slot, update, lead].map((x) => [spanTitle(x), waitWords(x)])).toEqual([
      ["waiting to start", SLOT_WORDS],
      ["waiting to start", `waiting to start: ${UPDATE}`],
      [KIND_WORD["wake.debounce"], undefined],
    ]);
  });
});
