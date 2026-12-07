// The line of agents waiting for one of the Mac's iOS simulators (crates/fleetd/src/node/mac_tool/queue.rs's tests).
import { expect, test } from "bun:test";
import { Queue } from "../src/node/mac_tool/queue.ts";

/** The Mac's side of `mac sim start` (sims.ts) over a pool whose clones come ready at `ready` (seconds): each agent
 * asks from its second, every `every` seconds, waiting, and takes a clone when its turn comes and one is warm. The
 * agents in the order they got one. */
function served(askers: [string, number, number][], ready: number[], budget: number): string[] {
  const start = 1_790_000_000_000;
  const queue = new Queue();
  const got: string[] = [];
  let warm = 0;
  for (let t = 0; t < 600; t++) {
    warm += ready.filter((r) => r === t).length;
    for (const [agent, from, every] of askers) {
      if (t < from || (t - from) % every !== 0 || got.includes(agent)) continue;
      if (queue.turn(agent, true, got.length, budget, start + t * 1000).now && warm > 0) {
        warm -= 1;
        queue.leave(agent);
        got.push(agent);
      }
    }
  }
  return got;
}

test("simulators go to agents in the order they asked, however often each asks", () => {
  // A asked first but asks only every 20 s; C, last, every second. Before the line, C took each clone.
  const askers: [string, number, number][] = [["A", 0, 20], ["B", 1, 7], ["C", 2, 1]];
  expect(served(askers, [30, 60, 90], 3)).toEqual(["A", "B", "C"]);
  // One clone warm at once and room for all: still in order.
  expect(served(askers, [5, 5, 5], 3)).toEqual(["A", "B", "C"]);
});

test("an agent that doesn't wait never joins and never jumps the line", () => {
  const queue = new Queue();
  const now = Date.now();
  // Nobody waiting and room: its turn, as before the line.
  expect(queue.turn("A", false, 0, 2, now)).toEqual({ now: true });
  expect(queue.turn("A", false, 2, 2, now)).toEqual({ now: false, place: 1, full: true });
  expect(queue.ask("B", now)).toBe(1); // A didn't join
  expect(queue.turn("A", false, 0, 2, now)).toEqual({ now: false, place: 2, full: false });
  expect(queue.ask("B", now)).toBe(1);
});
