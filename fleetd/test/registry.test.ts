import { expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { type Caller, Registry } from "../src/hub/api/registry.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { systemClock } from "../src/shared/clock.ts";
import type { Role } from "../src/shared/contracts.ts";

const hub = new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, HubDb.memory(), systemClock);
const caller = (role: Role, kind?: "human"): Caller => ({
  keyId: "key_t",
  name: "t",
  prefix: "fld_abcdef",
  grants: [{ role, machines: "*" }],
  createdAt: new Date(0).toISOString(),
  ...(kind ? { kind } : {}),
});

test("a module's handler replaces the stub, behind the tool's role", async () => {
  const tools = new Registry();
  tools.add("hub_info", () => ({ version: "x" }) as never);
  expect(await tools.call(hub, caller("read"), "hub_info", undefined)).toEqual({ output: { version: "x" } });
  // project_add needs operate.
  tools.add("project_add", () => ({}) as never);
  const refused = await tools.call(hub, caller("read"), "project_add", {});
  expect(refused).toEqual({
    error: { kind: "tool", error: expect.objectContaining({ code: "forbidden", message: "This key lacks the operate role." }) },
  });
});
