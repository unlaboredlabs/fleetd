// A machine's link and the other instance: a command asked where the socket isn't, a newer link elsewhere, a
// machine gone silent, an instance that drains (with fleetd's own node behind the team's address) and one
// that is killed.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { FakeNode } from "fleetd/fakes/node";
import type { Instance } from "../../src/instance.ts";
import { links } from "../../src/link/area.ts";
import { instance, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "./fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopTeamsCluster(teams, db, one, two));

async function a(name: string, ports = [one.httpPort, two.httpPort]): Promise<TestTeam> {
  const t = await fresh(db, name, ports, one);
  teams.push(t);
  return t;
}

async function online(t: TestTeam, n: number, machineId = "devbox", options: ConstructorParameters<typeof FakeNode>[1] = {}): Promise<FakeNode> {
  const node = new FakeNode(t.at(n).link, { machineId, ...(options.key ? {} : { enrollToken: await t.code(machineId) }), ...options });
  await until(async () => (await t.machine(machineId))?.status === "online" && (await t.link(machineId))?.runner, `${machineId} online`);
  return node;
}

const PROBE = { t: "node_action", id: "", action: "probe" } as const;

test("a command asked on one instance reaches a machine linked to the other, and its answer, or why none came, comes back", async () => {
  const t = await a("across");
  const node = await online(t, 0);
  expect(await t.holder("devbox")).toBe("one");
  const hub = links(two.service);
  expect(hub.local(t.id, "devbox")).toBeUndefined();

  const asked = hub.request(t.id, "devbox", PROBE);
  const call = await node.next((f) => f.t === "node_action");
  node.send({ t: "node_action_result", id: call.id, ok: true, output: "fine" });
  expect(await asked).toMatchObject({ t: "node_action_result", id: call.id, ok: true, output: "fine" });

  // A frame that wants no answer goes the same way.
  await hub.send(t.id, "devbox", { t: "spans_ack", upTo: 7 } as never);
  expect(await node.tag("spans_ack")).toMatchObject({ upTo: 7 });

  // Sent from inside transactions that hold every connection the test's pooler has (two): who holds the link is
  // read in each one, so neither waits for a connection the other has.
  const holding = Promise.withResolvers<void>();
  let held = 0;
  await Promise.all(
    [1, 2].map((n) =>
      two.service.db.transaction(t.id, async (tx) => {
        await tx`select 1`;
        if (++held === 2) holding.resolve();
        await holding.promise;
        await hub.send(t.id, "devbox", { t: "spans_ack", upTo: 10 + n } as never, { tx });
      }),
    ),
  );
  for (const n of [1, 2]) await node.next((f) => f.t === "spans_ack" && f.upTo === 10 + n);

  // A node that doesn't answer in time, and a frame that is no request.
  await expect(hub.request(t.id, "devbox", { ...PROBE, action: "slow" }, { waitSec: 0.2 })).rejects.toMatchObject({ reason: "no_reply" });
  await expect(hub.request(t.id, "devbox", { t: "hb" } as never)).rejects.toMatchObject({ reason: "invalid" });

  // The link drops while a command runs: lost, as on the hub.
  const dropped = hub.request(t.id, "devbox", { ...PROBE, action: "dropped" }).catch((error: unknown) => error);
  await node.next((f) => f.t === "node_action" && f.action === "dropped");
  node.close();
  expect(await dropped).toMatchObject({ reason: "lost" });
  await until(async () => (await t.link("devbox"))?.connection_id === null);
  await expect(hub.request(t.id, "devbox", PROBE)).rejects.toMatchObject({ reason: "offline" });
  await expect(hub.send(t.id, "devbox", { t: "spans_ack", upTo: 7 } as never)).rejects.toMatchObject({ reason: "offline" });
});

test("a newer link on another instance takes the machine over: the older socket closes as replaced, and commands follow", async () => {
  const t = await a("replaced");
  const capabilities = ["gated_task_run", "gated_resume"];
  const old = await online(t, 0, "devbox", { fingerprint: "original", capabilities });
  const linkId = Number((await t.link("devbox"))?.link_id);
  const offered = async () => (await db.admin`select capabilities from machine_links where team_id = ${t.id} and machine_id = 'devbox'`)[0]?.capabilities;
  expect(await offered()).toContain("gated_task_run");
  const node = await online(t, 1, "devbox", { key: old.key, fingerprint: "different", capabilities });
  expect(await old.closed).toEqual({ code: 4003, reason: "a newer link for this machine took over" });
  expect(await offered()).not.toContain("gated_task_run");
  expect(await t.holder("devbox")).toBe("two");
  // The older link's end took its own row and left the newer one's.
  await until(async () => (await db.admin`select 1 from connections where team_id = ${t.id}`).length === 1, "the older link's row going");
  expect((await t.link("devbox"))?.connection_id).not.toBeNull();
  expect(await t.holder("devbox")).toBe("two");
  expect(await t.events()).toEqual(["machine.claude_login: Claude is logged in on devbox", "machine.online: devbox is online", "machine.linked: devbox's node linked again, on fleetd 0.0.0-test"]);

  // A command bound to the old link goes nowhere, even on the new holder itself.
  for (const hub of [links(one.service), links(two.service)]) {
    await expect(hub.request(t.id, "devbox", PROBE, { linkId })).rejects.toMatchObject({ reason: "offline" });
    await expect(hub.send(t.id, "devbox", { t: "spans_ack", upTo: 4 } as never, { linkId })).rejects.toMatchObject({ reason: "offline" });
  }
  const current = Number((await t.link("devbox"))?.link_id);
  await links(one.service).send(t.id, "devbox", { t: "spans_ack", upTo: 5 } as never, { linkId: current });
  expect(await node.tag("spans_ack")).toMatchObject({ upTo: 5 });
  const asked = links(one.service).request(t.id, "devbox", PROBE, { linkId: current });
  const call = await node.next((f) => f.t === "node_action");
  node.send({ t: "node_action_result", id: call.id, ok: true });
  expect(await asked).toMatchObject({ ok: true });
  node.close();
});
