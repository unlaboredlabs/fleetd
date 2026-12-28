// Self-hosted defaults of the outside-agent plugs: before the host service fills them, none of the seven reports an
// outside agent, alters an ask or touches the database.
import { expect, test } from "bun:test";
import type * as Plugs from "../../src/plugs.ts";

test("outside-agent plugs default to no connections before the host service fills them", async () => {
  const file = "../../node_modules/fleetd/engine/src/plugs.ts?unfilled";
  const plugs = (await import(file)) as typeof Plugs;
  const unused = {} as never;
  const ref = { machineId: "m1", projectId: "p1" };

  expect(plugs.outsideMachine.filled()).toBe(false);
  expect(plugs.outsideMachine()).toBeUndefined();

  expect(plugs.outsideTarget.filled()).toBe(false);
  expect(await plugs.outsideTarget(unused, "Claude")).toBeUndefined();

  expect(plugs.outsideReply.filled()).toBe(false);
  expect(
    await plugs.outsideReply(unused, unused, ref, { handle: "N1", from: { machineId: "", projectId: "con_1" }, to: ref }, "hi", {
      title: async () => "Bot",
      noteSent: async () => {},
    }),
  ).toBeUndefined();

  expect(plugs.outsideOrderNews.filled()).toBe(false);
  expect(
    await plugs.outsideOrderNews(
      unused,
      { handle: "N1", from: { machineId: "", projectId: "con_1" }, to: ref },
      { type: "workstream.done", data: { workstreamId: "W1" } },
      "order W1 is done",
      async () => "Bot",
    ),
  ).toBe(false);

  expect(plugs.outsideMessageFooter.filled()).toBe(false);
  expect(plugs.outsideMessageFooter("Claude", "connection:N1")).toBeUndefined();

  expect(plugs.outsideBotsMoved.filled()).toBe(false);
  expect(await plugs.outsideBotsMoved(unused, "m1", "m2", ["p1"])).toBeUndefined();

  expect(plugs.outsideBotErased.filled()).toBe(false);
  expect(await plugs.outsideBotErased(unused, ref)).toBeUndefined();
});
