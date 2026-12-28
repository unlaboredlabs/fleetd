import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeNode } from "fleetd/fakes/node";
import type { Instance } from "../../src/instance.ts";
import { ports } from "../../src/mcp_servers/ports.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { instance, project, type TestDb, startPair, stopCluster } from "../harness.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let t: TestTeam;
let other: TestTeam;
let node: FakeNode;

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
  await Promise.all([one.beat(), two.beat()]);
  t = await fresh(db, "wired", [one.httpPort, two.httpPort], one);
  other = await fresh(db, "elsewhere", [one.httpPort, two.httpPort], one);
  await project(db, t.id, "m1", "p1");
  // Linked to the first instance only.
  node = new FakeNode(t.at(0).link, { machineId: "m1", enrollToken: await t.code("m1"), capabilities: ["mcp_servers"] });
  await node.tag("welcome");
  await until(async () => (await t.machine("m1"))?.status === "online", "m1 online");
});
afterAll(async () => {
  node.close();
  await Promise.all([t.stop(), other.stop()]);
  await stopCluster(db, one, two);
});

test("a machine of another team is offline to this one", async () => {
  const theirs = ports(one.service).machines;
  expect(await theirs.linked(t.id, "m1")).toBe(true);
  expect(await theirs.linked(other.id, "m1")).toBe(false);
  await expect(theirs.sessionCall(other.id, "m1", { op: "mcp_test" })).rejects.toMatchObject({ code: "machine_offline" });
});
