// Delivery exactly once across restarts: any interleaving of a person's messages, agents' messages to each other,
// wakes (once and repeating), the agent's own Monitor wakes, turns starting, joining at a boundary, ending and being
// cut (a box move), a slow node, link drops and relinks, and hub restarts (between steps, or a crash at any write), run
// against the hub's real write queue, wakes, steers and executor on its fake clock, and a stand-in node
// (delivery-model.ts says what is checked; delivery-world.ts and delivery-node.ts are the hub and the node).
//
// Counterexamples it found stay as plain tests in delivery-regressions.test.ts.
import { expect, test } from "bun:test";
import fc from "fast-check";
import { act, type Reached, run } from "./delivery-model.ts";
import { checkAsync, DEEP } from "./fc.ts";

// A PR run skips it (2 s in CI); the nightly deep property run (mac.yml, FC_DEEP=1) runs it.
test.if(DEEP)("every message reaches exactly one turn, in order, across restarts, relinks and box moves", async () => {
  const reached: Reached[] = [];
  await checkAsync(
    fc.asyncProperty(fc.array(act, { minLength: 3, maxLength: 18 }), async (acts) => {
      reached.push(await run(acts));
    }),
    { runs: 100, includeErrorInReport: true },
  );
  // The runs went where the bugs were: a property that never restarts the hub or lets a write expire proves nothing.
  // Not for a replay of one case.
  if (process.env.FC_SEED || process.env.FC_PATH) return;
  const total = (k: keyof Reached) => reached.reduce((sum, r) => sum + r[k], 0);
  for (const k of ["restarts", "crashes", "delivered", "expired", "wakesFired", "steersTaken", "steersCut", "steersLost", "joined"] as const)
    expect({ [k]: total(k) > 0 }).toEqual({ [k]: true });
}, 120_000);
