// Self-hosted defaults of the spending plugs: while no one fills them, nothing is known of what was spent and
// no bot is stopped by a monthly spend limit.
import { expect, test } from "bun:test";
import type * as Plugs from "../../src/plugs/train.ts";

test("the spending plugs answer nothing while no one fills them", async () => {
  const file = "../../src/plugs/train.ts?unfilled";
  const plugs = (await import(file)) as typeof Plugs;
  const unused = {} as never;

  expect(plugs.usageSpend.filled()).toBe(false);
  expect(await plugs.usageSpend(unused, [[0, 86_400_000]])).toBeUndefined();

  expect(plugs.stoppedBots.filled()).toBe(false);
  const stopped = await plugs.stoppedBots(unused);
  expect(stopped.size).toBe(0);
  // No job brings sessions' use from elsewhere, so no total waits for one; and every tool is served.
  expect(plugs.computerUsageJob()).toBeUndefined();
  expect(plugs.leftOutTools()).toEqual([]);
});
