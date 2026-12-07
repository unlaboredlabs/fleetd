// hub_restart (Settings › Hubs & devices › Restart hub): who may ask, the restart handed to the service manager, and the leads
// whose profile changed since they started: marked as the hub goes down, started again on the current profile by the
// hub that comes up. Fake ports throughout: no service manager, no node.
import { afterEach, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { restartPorts } from "../src/hub/update/restart.ts";
import { ToolError } from "../src/shared/errors.ts";
import type { HubRestartOutput } from "../src/shared/contracts.ts";
import type { Service } from "../src/update/service.ts";
import { caller, testHub } from "./hub-helpers.ts";

const SERVICE: Service = { name: "fleetd-hub.service", unit: "hub" };
const ADMIN = caller("admin", true, { personId: "p_ada", name: "Ada" });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

/** A hub with a service to restart, whose restarts are counted, and tools to call. */
function hubWithService(t: { hub: Hub }) {
  const tools = new Registry();
  registerAll(tools);
  const restarts: Service[] = [];
  Object.assign(restartPorts(t.hub), { service: () => SERVICE, restart: (s: Service) => void restarts.push(s) });
  const restart = async (as = ADMIN) => {
    const out = await tools.call(t.hub, as, "hub_restart", {});
    return "output" in out ? (out.output as HubRestartOutput) : (out as { error: { error: ToolError } }).error.error;
  };
  return { restarts, restart };
}

test("only a person's key with Admin on every machine restarts the workspace", async () => {
  const t = testHub();
  cleanups.push(t.done);
  const { restarts, restart } = hubWithService(t);
  for (const refused of [caller("operate", true, { personId: "p_bo", name: "Bo" }), caller("admin"), { ...ADMIN, grants: [{ role: "admin" as const, machines: ["lab-a"] }] }]) {
    expect(await restart(refused)).toMatchObject({ code: "forbidden" });
  }
  expect(restarts).toEqual([]);
  expect(await restart()).toEqual({ leads: 0, next: "The workspace restarts now: the connection drops for about a second. Agents carry on." });
  expect(restarts).toEqual([SERVICE]);
});

