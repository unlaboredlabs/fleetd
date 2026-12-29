// A deploy restarts the instances one at a time: the one holding a machine's link drains (1012), and the node dials
// again to another before it is ever taken for offline. A person's message sent in between waits for it and reaches
// the lead once the node is back: a new bot's first message starts its lead, a running lead's next one goes into its
// session. The lead's launch and the write queue's sender are fakes that record what they were asked (no `claude`).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ChatSendOutput } from "fleetd/contracts";
import { FakeNode } from "fleetd/fakes/node";
import { check as chatCheck } from "../../src/chat/follow.ts";
import type { Instance } from "../../src/instance.ts";
import { machineLink } from "../../src/link/rows.ts";
import { check as leadsCheck } from "../../src/leads/follow.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { sender } from "../../src/tasks/queue/queue.ts";
import { database, instance, key, mcpClient, project, type TestDb } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

let db: TestDb;
let first: Instance;
let second: Instance;
let t: TestTeam;
/** The instances up: the deploy takes the first one down. */
const up = () => (firstDown ? [second] : [first, second]);
let firstDown = false;
const sent: string[] = [];
const launched: { projectId: string; prompt: string }[] = [];

beforeAll(async () => {
  db = await database();
  first = await instance(db, "deploy-a", { clock });
  second = await instance(db, "deploy-b", { clock });
  for (const inst of [first, second]) {
    sender(inst.service).send = async (_service, _team, _r, message, clientRequestId) => {
      sent.push(message);
      return { runId: `run-${clientRequestId}` };
    };
    ports(inst.service).starts = {
      ...STARTS,
      // The machine away: the real launch, which refuses it as the executor does. Linked: recorded.
      launch: async (service, team, machineId, input, role) => {
        const link = await service.db.transaction(team, (tx) => machineLink(tx, machineId));
        if (!link?.linked) return await STARTS.launch(service, team, machineId, input, role);
        launched.push({ projectId: input.projectId, prompt: input.prompt });
        return `th-${input.projectId}`;
      },
    };
  }
  t = await fresh(db, "deploy", [first.httpPort, second.httpPort], first);
});
beforeEach(async () => {
  clock.at = NOW;
  await Promise.all(up().map((i) => i.beat()));
});
afterAll(async () => {
  await t.stop();
  await Promise.all([first.stop(), second.stop()]);
  await db.drop();
});

/** The followers and the jobs of the instances still up, a few rounds. */
async function settle(): Promise<void> {
  for (let round = 0; round < 4; round++) {
    await Promise.all(up().flatMap((i) => [chatCheck(i.service, t.id), leadsCheck(i.service, t.id)]));
    await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t.id}`;
    await Promise.all(up().map((i) => i.jobs()));
  }
}

const chatRow = async (text: string) =>
  (await db.admin<{ held: string; delivery: string | null }[]>`
    select held, data ->> 'delivery' as delivery from chat_messages where team_id = ${t.id} and data ->> 'text' = ${text}`)[0];

test("a message sent while the deploy restarts the instance holding the machine reaches the lead once the node is back", async () => {
  const node = new FakeNode(t.at(0).link, { machineId: "devbox", enrollToken: await t.code("devbox") });
  await node.tag("welcome");
  await until(async () => (await t.machine("devbox"))?.status === "online", "devbox online");
  await project(db, t.id, "devbox", "running", "running");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t.id}, true)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox', 'running', 'th-running', '2031-01-01T00:00:00.000Z', 1)`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('devbox', 'th-running', 'running', '', ${{ status: "idle" }}::jsonb)`;
  });
  await settle();
  sent.length = 0;
  launched.length = 0;

  // The deploy restarts the instance holding the link: the node is cut off and not back yet.
  firstDown = true;
  await first.stop();
  expect(await node.closed).toEqual({ code: 1012, reason: "workspace restarting" });
  // A bot made meanwhile, with no lead yet.
  await project(db, t.id, "devbox", "email-client", "email-client");
  // The person's app reconnected to the instance still up, and sends the bot's first message, and another bot's next.
  const person = await mcpClient([second.httpPort], t.name, await key(db, t.id, "desk", { role: "admin", human: true }));
  const firstMessage = await person.call<ChatSendOutput>("chat_send", { projectRef: { machineId: "devbox", projectId: "email-client" }, text: "Design an email client.", clientRequestId: "c-1" });
  const nextMessage = await person.call<ChatSendOutput>("chat_send", { projectRef: { machineId: "devbox", projectId: "running" }, text: "And the docs.", clientRequestId: "c-2" });
  expect(firstMessage.message.text).toBe("Design an email client.");
  expect(nextMessage.message.text).toBe("And the docs.");
  await settle();
  expect(launched).toEqual([]);
  expect(sent).toEqual([]);

  // The node dials again, to the instance still up, within its heartbeat: linked again, never taken for offline.
  const back = new FakeNode(t.at(1).link, { key: node.key });
  await back.tag("welcome");
  await until(async () => (await t.link("devbox"))?.runner, "the runner check");
  await until(async () => {
    await settle();
    return launched.length > 0 && sent.length > 0;
  }, "both messages delivered");
  expect((await t.events()).filter((e) => e.startsWith("machine.offline"))).toEqual([]);
  expect(launched.map((l) => l.projectId)).toEqual(["email-client"]);
  expect(launched[0]?.prompt).toContain("Design an email client.");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("And the docs.");
  // In the new lead's session, waiting for its first turn to take it (src/chat/follow.ts).
  expect(await chatRow("Design an email client.")).toEqual({ held: "0", delivery: "queued" });
  expect((await chatRow("And the docs."))?.held).toBe("0");
  back.close();
}, 30_000);
