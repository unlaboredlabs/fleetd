// A sign-in form (request_sign_in) nobody fills: the person dismisses it for good (`sign_in_dismiss`), and the task
// that asked is told so at once, a lead's woken; and one whose browser session ended is withdrawn by itself, telling
// no one, on the session's end and on an instance's first follow of the team, so the bot's count of sign-ins follows.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { HumanRequest, SignInDismissOutput } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { add, needsYou } from "../../src/chat/messages.ts";
import { closeEndedSignIns } from "../../src/chat/requests.ts";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { refused: { code: string; message: string; fix?: string } };

let db: TestDb;
let one: Instance;
let a: string;
let owner: Client;
let agent: Client;
const P1 = { machineId: "m1", projectId: "p1" };
const TASK_SESSION = `B${"1".repeat(32)}`;
const LEAD_SESSION = `B${"2".repeat(32)}`;
const ENDING_SESSION = `B${"3".repeat(32)}`;
/** A session that had ended before this instance followed the team. */
const OLD_SESSION = `B${"4".repeat(32)}`;
const STARTED = new Date(NOW).toISOString();

const task: LeadCaller = { projectRef: P1, by: "lead:m1/p1", agent: { kind: "task", taskId: "T1" }, via: "m1" };
const site = { domain: "app.example", name: "App" };

async function op(caller: LeadCaller, name: "sign_in_open" | "secure_input_open" | "browser_session", call: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await (OPS[name] as NonNullable<(typeof OPS)[typeof name]>)(one.service, a, caller, { op: name, ...call } as never);
}
const signIn = async (caller: LeadCaller, sessionId: string) =>
  String((await op(caller, "sign_in_open", { sessionId, input: { site, why: "to deploy the build", password: "#pw" } })).requestId);
const request = async (id: string) => (await db.admin<{ data: HumanRequest }[]>`select data from requests where team_id = ${a} and n = ${Number(id.slice(1))}`)[0]?.data;
const wakes = async () => (await db.admin<{ data: { text: string } }[]>`select data from jobs where kind = 'leads.wake' and data -> 'projectRef' ->> 'projectId' = 'p1'`).map((w) => w.data.text);
const steers = async () => (await db.admin<{ task_id: string; data: { text?: string } }[]>`select task_id, data from steers where team_id = ${a} order by n`).map((s) => ({ task: s.task_id, text: s.data.text ?? "" }));
const dismiss = (as: Client, requestId: string) => as.call<SignInDismissOutput & Refused>("sign_in_dismiss", { requestId });

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock });
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0)`;
  owner = await mcpClient([one.httpPort], "a", await key(db, a, "Ada", { role: "admin", human: true, person: "p-owner" }));
  agent = await mcpClient([one.httpPort], "a", await key(db, a, "agent", { role: "admin" }));
  await project(db, a, "m1", "p1", "App");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into machines (machine_id, data) values ('m1', ${{ machineId: "m1", boxPubKey: Buffer.alloc(32, 7).toString("base64") }}::jsonb)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '', 1)`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
      values ('m1', 'p1', 'W1', 'running', 'th-task', ${{ taskId: "T1", workstreamId: "W1", projectRef: P1, state: "running", threadRef: { machineId: "m1", threadId: "th-task" } }}::jsonb)`;
    for (const [id, taskId] of [
      [TASK_SESSION, "T1"],
      [LEAD_SESSION, undefined],
      [ENDING_SESSION, "T1"],
      [OLD_SESSION, "T1"],
    ] as const) {
      const s = { sessionId: id, projectRef: P1, threadId: taskId ? "th-task" : "th-lead", ...(taskId ? { taskId } : {}), purpose: "deploy", state: "live", control: "agent", startedAt: STARTED };
      await tx`insert into browser_sessions (session_id, machine_id, project_id, started_ms, state, data) values (${id}, 'm1', 'p1', ${NOW}, 'live', ${s}::jsonb)`;
    }
  });
});
afterAll(() => stopCluster(db, one));

test("a person dismisses a sign-in form: it ends for good, and the task that asked is told at once", async () => {
  const id = await signIn(task, TASK_SESSION);
  await one.service.db.transaction(a, (tx) => add(tx, clock, P1, { author: "lead", text: "[reply:card] Can you sign in?" }));
  const before = (await steers()).length;
  // Only a person, and only a sign-in form.
  expect((await dismiss(agent, id)).refused).toMatchObject({ code: "forbidden" });
  expect((await dismiss(owner, "Q999")).refused).toMatchObject({ code: "not_found" });

  const out = await dismiss(owner, id);
  expect(await one.service.db.transaction(a, (tx) => needsYou(tx, clock, P1))).toBe(false);
  expect(out.request).toMatchObject({ requestId: id, state: "withdrawn", evidence: "dismissed by Ada", answeredBy: "human:Ada", answeredByPerson: { personId: "p-owner" } });
  expect(await request(id)).toMatchObject({ state: "withdrawn", evidence: "dismissed by Ada" });
  const told = (await steers()).slice(before);
  expect(told).toHaveLength(1);
  expect(told[0]?.task).toBe("T1");
  expect(told[0]?.text).toContain(`${id}: dismissed by Ada: nothing was filled. Don't ask for it again`);
  expect(await wakes()).toEqual([]);
  // Settled: a second dismissal, or filling it now, is refused.
  expect((await dismiss(owner, id)).refused).toMatchObject({ code: "invalid", message: `${id} is already withdrawn.` });
  // Audited as the person's answer.
  expect(await db.admin`select kind, actor_name, summary from audit_log where team_id = ${a} and data ->> 'requestId' = ${id} and outcome = 'ok'`).toEqual([
    { kind: "approval.answered", actor_name: "Ada", summary: "Dismissed: Sign in to App (app.example): to deploy the build" },
  ]);
});

test("a person skips a secure input: the lead that asked is told in its next turn", async () => {
  const input = { site, target: "#token", label: "API token", why: "to connect the build" };
  const opened = await op({ ...task, agent: { kind: "lead" } }, "secure_input_open", { sessionId: LEAD_SESSION, input });
  const id = String(opened.requestId);
  expect((await dismiss(owner, id)).request).toMatchObject({ requestId: id, state: "withdrawn", evidence: "skipped by Ada", answeredBy: "human:Ada" });
  const told = (await wakes()).filter((text) => text.includes(id));
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("skipped by Ada: they chose not to give it. Don't ask for it again");
  expect((await dismiss(owner, id)).refused).toMatchObject({ code: "invalid", message: `${id} is already withdrawn.` });
});

test("the browser session ending withdraws the form and ends the wait on its prompt", async () => {
  const id = await signIn(task, ENDING_SESSION);
  await one.service.db.transaction(a, async (tx) => {
    await add(tx, clock, P1, { author: "lead", text: "[reply:card] Can you sign in?" });
    expect(await needsYou(tx, clock, P1)).toBe(true);
    await tx`update browser_sessions set state = 'ended' where session_id = ${ENDING_SESSION}`;
    expect(await closeEndedSignIns(tx, clock, one.service)).toBe(1);
    expect(await needsYou(tx, clock, P1)).toBe(false);
  });
  expect((await request(id))?.state).toBe("withdrawn");
});
