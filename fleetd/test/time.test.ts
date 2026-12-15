import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { caller, testHub } from "./hub-helpers.ts";

test("thread_window needs read on the machine, and says why it can't reach an offline one", async () => {
  const { hub, done } = testHub();
  const tools = new Registry();
  registerAll(tools);
  const input = { machineId: "lab-a", threadId: "t1", itemId: "i1" };
  const none = { ...caller("read"), grants: [{ role: "read" as const, machines: ["lab-b"] }] };
  const refused = (await tools.call(hub, none, "thread_window", input)) as { error?: { kind: string; error?: { code: string } } };
  expect(refused.error?.error?.code).toBe("forbidden");
  const offline = (await tools.call(hub, caller("read"), "thread_window", input)) as { error?: { kind: string; error?: { code: string } } };
  expect(offline.error?.kind).toBe("tool");
  expect(offline.error?.error?.code).not.toBe("failed");
  done();
});
