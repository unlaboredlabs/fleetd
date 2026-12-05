// Nightly only (FC_DEEP=1): the delivery property (delivery.test.ts) on the real clock, so its fixed clock hides no
// timing bug: the hub's timers, its loops and the node's answers race as they do in a hub. Interleavings without a
// crash at a write or a wait past a second (realAct), each settled until nothing waits.
import { describe, test } from "bun:test";
import fc from "fast-check";
import { realAct, run } from "./delivery-model.ts";
import { checkAsync, DEEP } from "./fc.ts";

describe.if(DEEP)("delivery on the real clock", () => {
  test("every message reaches exactly one turn, in order, across restarts and relinks", async () => {
    // A nightly run makes DEEP_FACTOR times these: each takes a few real seconds.
    await checkAsync(
      fc.asyncProperty(fc.array(realAct, { minLength: 3, maxLength: 12 }), async (acts) => void (await run(acts, { realTime: true }))),
      { runs: 1, includeErrorInReport: true },
    );
  }, 20 * 60_000);
});
