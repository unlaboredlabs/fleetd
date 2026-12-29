// A real machine's lead calls over the real link: fleetd's fake node, joined with a code and linked to one
// instance, sends `lead_call` frames, and the leads area's dispatcher answers each with the owning area's handler, down
// the same link as `lead_result`.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { FakeNode } from "fleetd/fakes/node";
import type { Instance } from "../../src/instance.ts";
import { check } from "../../src/leads/follow.ts";
import { send } from "../../src/tasks/queue/index.ts";
import { sender } from "../../src/tasks/queue/queue.ts";
import { instance, type TestDb, stopTeamsCluster, startPair, whole } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopTeamsCluster(teams, db, one, two));

test("a write queued while a node redials goes out when it links again, before it is ever taken for offline", async () => {
  const t = await fresh(db, "redial", [one.httpPort, two.httpPort], one);
  teams.push(t);
  const sent: string[] = [];
  for (const inst of [one, two]) {
    sender(inst.service).send = async (_service, _team, _r, message, clientRequestId) => {
      sent.push(message);
      return { runId: `run-${clientRequestId}` };
    };
  }
  const first = new FakeNode(t.at(0).link, { machineId: "devbox", enrollToken: await t.code("devbox") });
  await first.tag("welcome");
  await until(async () => (await t.machine("devbox"))?.status === "online", "devbox online");
  // Its coming online is followed now, before the node drops: only the redial can flush what is queued later.
  const settle = async () => {
    await Promise.all([check(one.service, t.id), check(two.service, t.id)]);
    await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t.id}`;
    await Promise.all([one.jobs(), two.jobs()]);
  };
  await settle();
  await settle();
  first.close();
  await until(async () => (await t.link("devbox"))?.connection_id === null, "the link ended");
  const queued = await whole(two.service.db, t.id, (tx) => send({ tx, clock }, { machineId: "devbox", threadId: "th-lead" }, "while it redials", "c-redial"));
  expect(queued.queued).toBe(true);
  // The flush finds it away and ends.
  await Promise.all([one.jobs(), two.jobs()]);
  expect(sent).toEqual([]);
  // The node comes back on the other instance within its heartbeat: no machine.online, only machine.linked.
  const again = new FakeNode(t.at(1).link, { key: first.key });
  await again.tag("welcome");
  await until(async () => {
    await settle();
    return sent.length > 0;
  }, "the queued write delivered");
  expect(sent).toEqual(["while it redials"]);
  again.close();
});
