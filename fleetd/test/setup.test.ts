import { expect, test } from "bun:test";



test("the setup tools are an admin's: admin on every machine", async () => {
  const { Hub } = await import("../src/hub/api/hub.ts");
  const { Registry } = await import("../src/hub/api/registry.ts");
  const { registerAll } = await import("../src/hub/serve/areas.ts");
  const { HubDb } = await import("../src/hub/store/db.ts");
  const hub = new Hub({ home: "", listen: { host: "127.0.0.1", port: 4790 } }, HubDb.memory(), { now: () => 0 });
  const tools = new Registry();
  registerAll(tools);
  const caller = { keyId: "k", name: "k", prefix: "fld_x", grants: [{ role: "admin" as const, machines: ["devbox"] }], createdAt: "x" };
  for (const tool of ["setup_list", "setup_test"]) {
    const out = await tools.call(hub, caller, tool, tool === "setup_test" ? { step: "address" } : {});
    expect(out).toMatchObject({
      error: { kind: "tool", error: { code: "forbidden", message: "The workspace's setup is for its owners and admins: a key with admin on every machine." } },
    });
  }
});
