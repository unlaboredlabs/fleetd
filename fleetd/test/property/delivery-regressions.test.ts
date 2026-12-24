// The delivery property's counterexamples, kept as plain tests: each is an interleaving it found
// that broke delivery, run through the same model (delivery-model.ts). Each failed before the fix named beside it.
import { describe, test } from "bun:test";
import { type Act, run } from "./delivery-model.ts";

const cases: { name: string; acts: Act[] }[] = [
  {
    // A crash between a steer's insert and its data's update left its row '{}', and the sweep threw on it every round.
    name: "a steer whose insert a crash cut leaves no half-written row",
    acts: [{ k: "crash", at: 2 }, { k: "peer" }, { k: "boundary", t: "task-b" }],
  },
  {
    name: "a steer whose first send a crash cut reaches a turn once",
    acts: [{ k: "crash", at: 3 }, { k: "peer" }, { k: "boundary", t: "lead-1" }, { k: "slow" }, { k: "wait", ms: 1000 }],
  },
  {
    // The retried request of a steer whose first send a crash cut got the stored steer back, never sent: the sweep then
    // failed it as lost by the node.
    name: "a steer retried after a crash cut its send is sent",
    acts: [{ k: "crash", at: 3 }, { k: "peer" }, { k: "say", t: "lead-1" }, { k: "wake", t: "lead-1", inSec: 1, every: false }],
  },
  {
    // Invariants report item 4: a send that timed out was queued, the node had it, and the TTL marked it expired.
    name: "a message the node took after its send timed out is not expired by the queue's TTL",
    acts: [{ k: "slow" }, { k: "say", t: "lead-1" }, { k: "wait", ms: 660_000 }, { k: "wait", ms: 1000 }],
  },
  {
    name: "a steer the node took after its send timed out is not expired, across a crash",
    acts: [{ k: "slow" }, { k: "peer" }, { k: "wait", ms: 660_000 }, { k: "peer" }, { k: "crash", at: 1 }, { k: "boundary", t: "lead-1" }],
  },
  {
    // A restarted hub's first subscribe is a snapshot, which carries no receipts: a steer delivered while it was down
    // never showed delivered, and the sweep failed it.
    name: "a steer's receipts from while the hub was down reach the restarted hub",
    acts: [{ k: "peer" }, { k: "peer" }, { k: "slow" }, { k: "restart" }, { k: "boundary", t: "task-b" }, { k: "move", t: "task-b" }],
  },
  {
    name: "a steer's receipts from while the link was down reach the restarted hub",
    acts: [{ k: "peer" }, { k: "peer" }, { k: "drop" }, { k: "boundary", t: "task-b" }, { k: "restart" }, { k: "slow" }, { k: "boundary", t: "lead-1" }],
  },
  {
    // A queued write's row went and its final event didn't: a crash between them lost the event.
    name: "a queued write's final event survives a crash as its row goes",
    acts: [
      { k: "slow" },
      { k: "say", t: "lead-1" },
      { k: "crash", at: 1 },
      { k: "monitor", t: "lead-1" },
      { k: "crash", at: 2 },
      { k: "wait", ms: 1000 },
      { k: "wait", ms: 660_000 },
      { k: "slow" },
    ],
  },
  {
    name: "an expired write's final event survives a crash as its row goes",
    acts: [
      { k: "drop" },
      { k: "peer" },
      { k: "crash", at: 2 },
      { k: "wait", ms: 660_000 },
      { k: "wake", t: "lead-1", inSec: 1, every: false },
      { k: "boundary", t: "lead-1" },
      { k: "say", t: "lead-1" },
    ],
  },
  {
    name: "a write queued behind a dropped link ends in one final event across a crash",
    acts: [
      { k: "crash", at: 11 },
      { k: "drop" },
      { k: "say", t: "lead-1" },
      { k: "peer" },
      { k: "wait", ms: 660_000 },
      { k: "say", t: "lead-1" },
      { k: "boundary", t: "lead-1" },
      { k: "wait", ms: 1000 },
    ],
  },
  {
    // A steer's send that timed out put back the copy it read before sending, over the receipts that came meanwhile.
    name: "a steer's receipts that come while its send waits are kept",
    acts: [
      { k: "slow" },
      { k: "peer" },
      { k: "boundary", t: "lead-1" },
      { k: "slow" },
      { k: "crash", at: 5 },
      { k: "boundary", t: "lead-1" },
      { k: "wait", ms: 5000 },
      { k: "boundary", t: "lead-1" },
      { k: "peer" },
      { k: "crash", at: 1 },
    ],
  },
  {
    // The receipt's write was given up on, and the node's next event moved the cursor past it.
    name: "a steer's receipts that come while the disk is full are stored once there is room",
    acts: [{ k: "peer" }, { k: "peer" }, { k: "full" }, { k: "boundary", t: "task-b" }, { k: "end", t: "task-b" }, { k: "wait", ms: 20_000 }],
  },
  {
    // The refused write ended the scheduler, and every wake with it, until the hub was started again.
    name: "a wake due while the disk is full fires once there is room",
    acts: [{ k: "wake", t: "lead-1", inSec: 5, every: false }, { k: "full" }, { k: "wait", ms: 20_000 }],
  },
  {
    // The flusher started itself again at once, over and over, and the hub did nothing else.
    name: "a queued write that can go while the disk is full goes once there is room",
    acts: [{ k: "drop" }, { k: "say", t: "lead-1" }, { k: "full" }, { k: "relink" }, { k: "wait", ms: 20_000 }],
  },
];

describe("delivery counterexamples", () => {
  for (const c of cases) test(c.name, async () => void (await run(c.acts)), 30_000);
});
