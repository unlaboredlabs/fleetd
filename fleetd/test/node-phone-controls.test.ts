// Phone screens' device controls (W804): each control's commands on an iOS simulator and an Android emulator, the
// device state the screen reports, the models a person may start on the agents' Mac, a person ahead in the Mac's
// line, and `mac sim <control>`'s arguments.
import { expect, test } from "bun:test";
import { Queue } from "../src/node/mac_tool/queue.ts";

test("a person goes ahead of every agent in the Mac's line, behind the people already in it (D239)", () => {
  const q = new Queue();
  expect(q.ask("T1", 0)).toBe(1);
  expect(q.ask("T2", 0)).toBe(2);
  expect(q.turn("screen-a", true, 2, 2, 0, true)).toEqual({ now: false, place: 1, full: true });
  expect(q.turn("screen-b", true, 2, 2, 0, true)).toEqual({ now: false, place: 2, full: true });
  expect(q.ask("T3", 0)).toBe(5);
  // A slot frees: the first person takes it, and the line moves up.
  expect(q.turn("screen-a", true, 1, 2, 0, true)).toEqual({ now: true });
  q.leave("screen-a");
  expect(q.turn("T1", true, 1, 2, 0)).toEqual({ now: false, place: 2, full: false });
  // Not waiting, a person is told the place they'd take: behind the people only.
  expect(q.turn("screen-c", false, 2, 2, 0, true)).toEqual({ now: false, place: 2, full: true });
});
