// A lead started again reads the person's unanswered messages in its first turn and may answer them there mid-turn,
// also one whose own send never showed as taken. A message still on its way to the model stays refused.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { WAIT_HINT_MS } from "fleetd/hub/chat/answers";
import { add } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { answer, leadOps } from "../../src/leads/calls.ts";
import { reply } from "../../src/leads/reply.ts";
import { bindRun } from "../../src/leads/requester.ts";
import { restart } from "../../src/leads/start.ts";
import { asTeam, project, startTeamPair, stopCluster, type TestDb } from "../harness.ts";
import { caughtUp } from "./turn.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const R = { machineId: "m1", projectId: "p1" };

let db: TestDb;
let a: string;
let one: Instance;
let two: Instance;
/** What the lead's new session was started with. */
let opening = "";

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  for (const inst of [one, two]) {
    ports(inst.service).starts = { ...STARTS, launch: async (_service, _team, _machine, input) => ((opening = input.prompt), "th-new") };
  }
});
afterAll(() => stopCluster(db, one, two));

/** The person writes `text`, sent to `threadId`, which never showed it taken. */
const queued = (threadId: string, text: string) =>
  asTeam(db, a, async (tx) => {
    const { messageId } = (await add(tx as never, clock, R, { author: "human", text, delivery: "queued" })).message;
    await bindRun(tx as never, R, { machineId: "m1", threadId }, `send-${messageId}`, { kind: "chat", messageIds: [messageId] });
    await tx`update chat_messages set delivery_run_id = ${`send-${messageId}`} where data ->> 'messageId' = ${messageId}`;
    return messageId;
  });
const say = (text: string) =>
  reply(one.service, a, { projectRef: R, by: "lead:m1/p1", agent: { kind: "lead" } as never, threadId: "th-new", via: "m1" }, { op: "reply", text } as never);

test("a lead started again answers mid-turn what its first turn lists as unanswered, though it still shows queued", async () => {
  await project(db, a, "m1", "p1", "Ship it");
  await asTeam(db, a, async (tx) => {
    await caughtUp(tx as never, "m1");
    await tx`update projects set data = ${{ ...R, title: "P1", workspaceRoot: "/work/p1", kind: "project" }}::jsonb where project_id = 'p1'`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-old', '2030-01-01T00:00:00.000Z', 1)`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-old', 'p1', '', ${{ status: "running" }}::jsonb)`;
  });
  const first = await queued("th-old", "Why is it stuck?");
  const second = await queued("th-old", "Are you there?");
  await restart(one.service, a, R);
  expect(opening).toContain("Why is it stuck?");
  expect(opening).toContain("Are you there?");
  await asTeam(db, a, async (tx) => {
    const [run] = await tx<{ id: string }[]>`select run_id as id from lead_run_inputs where thread_id = 'th-new'`;
    const tracked = { runId: run!.id, activeRunId: run!.id, activeRunStarting: false, turnRunIds: [run!.id], turnInputsComplete: true };
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data, tracked) values ('m1', 'th-new', 'p1', '', ${{ status: "running" }}::jsonb, ${tracked}::jsonb)
      on conflict (team_id, machine_id, thread_id) do update set data = excluded.data, tracked = excluded.tracked`;
  });
  // A tool result says who waits once, when they have waited a while.
  leadOps(one.service).set("checklist", async () => ({ items: [] }));
  const tool = async () => ((await answer(one.service, a, "m1", { id: "t", cwd: "/work/p1", threadId: "th-new", call: { op: "checklist" } } as never)) as { result: Record<string, unknown> }).result;
  now += WAIT_HINT_MS - 1;
  expect(await tool()).toEqual({ op: "checklist", items: [] });
  now += 1;
  expect((await tool()).personWaiting).toContain(`[${first}] [${second}].`);
  expect(await tool()).toEqual({ op: "checklist", items: [] });
  const later = await queued("th-new", "And the price?");
  // However many wait behind them.
  for (let n = 0; n < 49; n++) await queued("th-new", `Waiting ${n}`);
  await expect(say(`[${later}] Ten.`)).rejects.toMatchObject({ reason: "not_waiting" });
  await say(`[${first}] [${second}] Yes, it runs again.`);
  now += WAIT_HINT_MS;
  expect(await tool()).toEqual({ op: "checklist", items: [] });
  const answers = await asTeam(db, a, (tx) => tx<{ ids: string[] }[]>`select data -> 'addressed' as ids from chat_messages where data ->> 'author' = 'lead'`);
  expect(answers.map(({ ids }) => ids)).toEqual([[first, second]]);
});
