// A workspace's installation of fleetd's app on a host, as its owner tests it, over Origin's stand-in (./app_standin.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { GITCAFE } from "fleetd/hub/host_apps/gitcafe";
import { ORIGIN } from "fleetd/hub/host_apps/origin";
import { hostsArea } from "../../src/hosts/area.ts";
import type { Instance } from "../../src/instance.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { database, instance, limitBot, mcpClient, personKey, project, stopWith, type TestDb, team, whole } from "../harness.ts";
import { OriginStandIn } from "./app_standin.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

let db: TestDb;
let one: Instance;
let origin: OriginStandIn;

beforeAll(async () => {
  db = await database();
  origin = new OriginStandIn(clock.now);
  one = await instance(db, "one", { clock, areas: [hostsArea({ apps: { origin: origin.app }, endpoints: { gitcafe: GITCAFE.endpoints, origin: { api: origin.url, web: origin.url } }, sealing: { seal, open } })] });
});
afterAll(() => stopWith(() => origin.stop(), db, one));

test("a test that finds the installation gone takes its token from a limited bot's order too, whoever tests", async () => {
  const t = await team(db, "a");
  const ada = await mcpClient([one.httpPort], "a", await personKey(db, t, "Ada", "p_adaadaada"));
  const installed = origin.install("acme", ["web"], ORIGIN.scopes.app);
  const { workstreamId } = await project(db, t, "m1", "pay");
  await limitBot(db, t, { machineId: "m1", projectId: "pay" }, [], false);
  const tokens = () => whole(one.service.db, t, (tx) => tx`select project_id from host_order_tokens`);
  await whole(one.service.db, t, async (tx) => {
    await tx`insert into host_installations (host, installation_id, app_id, account, bound_by, bound_ms) values ('origin', ${installed.id}, ${installed.appId}, 'acme', 'p_adaadaada', 1)`;
    await tx`insert into host_order_tokens (machine_id, project_id, workstream_id, checkout_machine_id, checkout_project_id, host, expires_ms, margin_ms)
      values ('m1', 'pay', ${workstreamId}, 'm1', 'pay', 'origin', ${clock.now() + 1000}, 1)`;
  });
  expect(await tokens()).toHaveLength(1);
  origin.uninstall(installed.id);
  const said = await ada.call("host_app_test", { host: "origin" });
  expect(said).toMatchObject({ refused: { code: "not_found" } });
  expect(JSON.stringify(said)).not.toContain("pay");
  expect(await tokens()).toHaveLength(0);
});
