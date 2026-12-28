// What the automations' and direct looks' plugs answer while no one fills them, as on a self-hosted team: no
// look or check goes straight to the Messages API, no team is known for a connected mail account, and ending a mail
// watch does nothing.
import { expect, test } from "bun:test";
import type * as Plugs from "../../src/plugs/train.ts";

test("automations and direct-look plugs answer their defaults while no one fills them", async () => {
  const file = "../../src/plugs/train.ts?unfilled";
  const plugs = (await import(file)) as typeof Plugs;
  const unused = {} as never;
  const ref = { machineId: "hosted", projectId: "p1" };

  expect(plugs.directLookAsk.filled()).toBe(false);
  expect(await plugs.directLookAsk(unused, ref, { kind: "hub" }, "check mail", {}, [])).toBeUndefined();

  expect(plugs.directLook.filled()).toBe(false);
  await expect(
    plugs.directLook(unused, "t1", { prompt: "hi", model: "claude-haiku-5-5", effort: "medium", web: false, tools: [], servers: [] }),
  ).rejects.toThrow("Direct looks are unavailable self-hosted.");

  expect(plugs.directLookStop.filled()).toBe(false);
  expect(plugs.directLookStop(new Error("boom"))).toBeUndefined();

  expect(plugs.directCheck.filled()).toBe(false);
  expect(await plugs.directCheck(unused, "t1", { machineId: "hosted", options: { claudeAccount: { kind: "hub" } } }, { prompt: "check", limitMs: 1000 })).toBeUndefined();

  expect(plugs.googleAccountTeam.filled()).toBe(false);
  expect(await plugs.googleAccountTeam(unused, "acct_1")).toBeUndefined();

  expect(plugs.endMailWatch.filled()).toBe(false);
  expect(await plugs.endMailWatch(unused, "trig_1", "acct_1")).toBeUndefined();
});
