// The lead's calls into chat and requests, as the leads area's dispatcher runs them: each on whichever instance took
// the node's frame, so a call on one instance reads what a call on the other wrote. Two teams' leads of projects with
// the same name see nothing of each other's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatHistoryOutput } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { CAP_ORDER_ENV } from "fleetd/shared/node_link";
import { LEAD_CALLS } from "../../src/chat/lead_calls.ts";
import { add, ensure } from "../../src/chat/messages.ts";
import { ports } from "../../src/chat/ports.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
let p1: { machineId: string; projectId: string };
let w1: string;
let w2: string;

const lead = (projectRef = p1): LeadCaller => ({ projectRef, by: `lead:${projectRef.machineId}/${projectRef.projectId}`, agent: { kind: "lead" }, threadId: "th1" });
const task = (): LeadCaller => ({ ...lead(), agent: { kind: "task", taskId: "T1" } });
/** A lead call on `on`, its result or the hub's refusal. */
async function call(on: Instance, teamId: string, caller: LeadCaller, op: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  try {
    return await (LEAD_CALLS[op] as NonNullable<(typeof LEAD_CALLS)[string]>)(on.service, teamId, caller, fields);
  } catch (error) {
    if (error instanceof ToolError) return { refused: { code: error.code, message: error.message } };
    throw error;
  }
}
/** A lead's reply, landed in its chat as the leads area lands one. */
const reply = (on: Instance, text: string, source: string, createdMs = now) =>
  on.service.db.transaction(a, async (tx) => {
    await ensure(tx, clock, p1, async () => []);
    return (await add(tx, clock, p1, { author: "lead", text, source, createdMs })).message;
  });

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  person = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
  ({ projectRef: p1, workstreamId: w1 } = await project(db, a, "m1", "p1", "Ship it"));
  ({ workstreamId: w2 } = await project(db, a, "m1", "p2", "Another"));
  await project(db, b, "m1", "p1", "Team b's own");
  await db.admin`update projects set data = data || jsonb_build_object('workspaceRoot', '/work/' || project_id) where team_id = ${a}`;
  await db.admin`insert into machines (team_id, machine_id, data) values (${a}, 'm1', ${{ machineId: "m1" }}::jsonb)`;
});
afterAll(() => stopCluster(db, one, two));

test("gated_run opens the approval holding exactly the command, in the project's workspace", async () => {
  const opened = await call(one, a, lead(), "gated_run", { argv: ["deploy", "--prod"], class: "irreversible", reason: "ship it", workstreamId: w1 });
  expect(opened.next).toContain("[reply:card]");
  expect(opened).toEqual({ requestId: "Q1", state: "open", next: expect.stringContaining("carry on with other work") });
  const chat = await person.call<ChatHistoryOutput>("chat_history", { projectRef: p1 });
  expect(chat.messages.at(-1)?.item).toMatchObject({ kind: "command_approval", requestId: "Q1", gated: { argv: ["deploy", "--prod"], cwd: "/work/p1", class: "irreversible", timeoutSec: 1800 } });
  expect((await call(two, a, lead(), "gated_run", { argv: ["x"], class: "fun", reason: "r" })).refused).toEqual({ code: "invalid", message: "The command is not one fleetd can store: class must be one of irreversible, money, credential." });
  expect((await call(two, a, lead(), "gated_run", { argv: ["x"], class: "money", reason: "r", workstreamId: w2 })).refused).toMatchObject({ code: "not_found", message: `There is no workstream ${w2} in your bot.` });
});

test("request_secret opens a secret to enter; a sink on no machine, an order's or a fill: is refused", async () => {
  const chat = ports(two.service);
  const link = chat.link;
  chat.link = { ...link, state: async () => ({ linked: true, linkId: 1, capabilities: [] }) };
  try {
    const opened = await call(two, a, lead(), "request_secret", { key: "stripe.test_key", sink: "env:m1:/work/p1/.env", text: "The Stripe key" });
    expect(opened).toMatchObject({ requestId: "Q2", state: "open", next: expect.stringContaining("[reply:card]") });
  } finally {
    chat.link = link;
  }
  expect((await call(one, a, lead(), "request_secret", { key: "k", sink: "env:m9:/x", text: "t" })).refused).toMatchObject({ code: "not_found", message: "No machine m9." });
  expect((await call(one, a, lead(), "request_secret", { key: "k", sink: `order:m1:${w1}`, text: "t" })).refused).toMatchObject({ code: "invalid" });
  expect((await call(one, a, lead(), "request_secret", { key: "K!", sink: "env:m1:/x", text: "t" })).refused).toMatchObject({ code: "invalid" });
});

test("chat_search and chat_read read back through the lead's own chat only", async () => {
  for (let i = 0; i < 25; i++) await reply(i % 2 === 0 ? one : two, `release note ${i}`, `lead:th1:n${i}`, Date.UTC(2031, 4, 1) + i);
  const hits = await call(one, a, lead(), "chat_search", { words: "Release NOTE" });
  const messages = hits.messages as { messageId: string; text: string }[];
  expect(messages).toHaveLength(20);
  expect(messages[0]?.text).toBe("release note 24");
  expect(hits.more).toBe(true);
  const older = await call(two, a, lead(), "chat_search", { words: "release note", before: messages[19]?.messageId });
  expect((older.messages as { text: string }[]).map((m) => m.text)).toEqual(["release note 4", "release note 3", "release note 2", "release note 1", "release note 0"]);
  const read = await call(two, a, lead(), "chat_read", { messageId: messages[0]?.messageId, before: 2, after: 0 });
  expect((read.messages as { text: string }[]).map((m) => m.text)).toEqual(["release note 22", "release note 23", "release note 24"]);
  expect([read.moreBefore, read.moreAfter]).toEqual([true, false]);
  // Another team's lead of a project with the same name reads its own, empty chat; a task reads none.
  expect((await call(one, b, lead(), "chat_search", { words: "release" })).messages).toEqual([]);
  expect((await call(one, b, lead(), "chat_read", { messageId: messages[0]?.messageId })).refused).toMatchObject({ code: "not_found" });
  expect((await call(one, a, task(), "chat_search", { words: "release" })).refused).toMatchObject({ code: "forbidden" });
});

test("gated_run and request_secret for an order whose starter left the workspace are refused; a present starter's go on", async () => {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_lou', 'Lou', 'member', 1), (${a}, 'p_kit', 'Kit', 'member', 1)`;
  const order = async (personId: string, name: string) => {
    const { workstreamId } = await project(db, a, "m1", "p1", `${name}'s`);
    await db.admin`update workstreams set data = data || ${{ startedBy: { personId, name } }}::jsonb where team_id = ${a} and n = ${Number(workstreamId.slice(1))}`;
    return workstreamId;
  };
  const [lous, kits] = [await order("p_lou", "Lou"), await order("p_kit", "Kit")];
  await db.admin`update people set removed_ms = 2 where team_id = ${a} and person_id = 'p_lou'`;
  const chat = ports(two.service);
  const link = chat.link;
  chat.link = { ...link, state: async () => ({ linked: true, linkId: 1, capabilities: [] }) };
  const run = (workstreamId: string) => call(one, a, lead(), "gated_run", { argv: ["deploy"], class: "irreversible", reason: "ship it", workstreamId });
  const secret = (workstreamId: string) => call(two, a, lead(), "request_secret", { key: `deploy.${workstreamId.toLowerCase()}`, sink: "file:m1:/work/p1/key", text: "The deploy key", workstreamId });
  // The same asked as the order's own variable, which names the order in the sink alone.
  const variable = (workstreamId: string) => call(two, a, lead(), "request_secret", { key: `token.${workstreamId.toLowerCase()}`, sink: `order:m1:${workstreamId}`, text: "The deploy token" });
  await db.admin`insert into machine_links (team_id, machine_id, link_id, capabilities, seen_ms) values (${a}, 'm1', 1, ${JSON.stringify([CAP_ORDER_ENV])}::jsonb, 1)`;
  const requests = async () => (await db.admin`select 1 from requests where team_id = ${a}`).length;
  try {
    const before = await requests();
    const gone = { code: "forbidden", message: "This order's starter is no longer on this workspace, so nothing runs on their account." };
    expect((await run(lous)).refused).toEqual(gone);
    expect((await secret(lous)).refused).toEqual(gone);
    expect((await variable(lous)).refused).toEqual(gone);
    expect(await requests()).toBe(before);
    expect(await run(kits)).toMatchObject({ state: "open" });
    expect(await secret(kits)).toMatchObject({ state: "open" });
    expect(await variable(kits)).toMatchObject({ state: "open" });
    expect(await requests()).toBe(before + 3);
  } finally {
    chat.link = link;
    await db.admin`delete from machine_links where team_id = ${a} and machine_id = 'm1'`;
  }
});
