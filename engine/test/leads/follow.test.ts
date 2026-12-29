// The leads loop on two instances: the events it follows are acted on once, whichever instance runs the follower.
// The write queue and the launch are fakes that record what they were asked (no node, no `claude`).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { check, failedLine, FROZEN_LINE, STALL_RESTARTS_MAX, stalledLine, startsSettled, stuckLine } from "../../src/leads/follow.ts";
import { ensureChat } from "../../src/chat/flow.ts";
import { add, state, tellState } from "../../src/chat/messages.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { instance, project, type TestDb, team, stopCluster, startTeamsPair, asTeam } from "../harness.ts";
import { settleLeadChecks } from "./turn.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
const sent: { team: string; message: string }[] = [];
const launched: { team: string; projectId: string }[] = [];

const as = async (teamId: string, work: (tx: Bun.SQL) => Promise<unknown>): Promise<void> => { await asTeam(db, teamId, work); };

/** An event as the executor or the projects area writes it, at `at` (now, unless given). */
const event = (teamId: string, type: string, fields: { machineId?: string; projectId?: string; threadId?: string; data?: Record<string, unknown> }, at = NOW) =>
  as(teamId, (tx) => tx`insert into events (created_ms, type, machine_id, data) values (${at}, ${type}, ${fields.machineId ?? null}, ${{ at: new Date(at).toISOString(), type, summary: type, ...fields }}::jsonb)`);

/** Both instances hear the team's events, run the follower and what it queued, and flush the wakes; with `retries`,
 * a lead's start again too, whenever it is due. */
const settle = (teamId: string, retries = false) => settleLeadChecks(db, [one, two], teamId, { retries });
const events = (teamId: string) => sent.filter((s) => s.team === teamId).map((s) => s.message.slice(s.message.indexOf("## Events\n") + 10));

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const inst of [one, two]) {
    ports(inst.service).turns = {
      send: async (run, _thread, message) => {
        sent.push({ team: run.team, message });
        return { queued: false };
      },
      usageHold: async () => undefined,
    };
    ports(inst.service).starts = {
      ...STARTS,
      launch: async (_service, teamId, _machineId, input) => {
        launched.push({ team: teamId, projectId: input.projectId });
        return `th-new-${launched.length}`;
      },
    };
  }
  for (const teamId of [a, b]) {
    await project(db, teamId, "m1", "p1", "Ship it");
    await as(teamId, async (tx) => {
      await tx`update projects set data = ${{ machineId: "m1", projectId: "p1", title: "P1", workspaceRoot: "/work/p1", kind: "project" }}::jsonb where project_id = 'p1'`;
      await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '2030-01-01T00:00:00.000Z', 1)`;
    });
  }
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  sent.length = 0;
});

test("a lead's turn cut off by its node wakes it each time; its own turn ending badly, once until a turn completes", async () => {
  const lead = { machineId: "m1", threadId: "th-lead" };
  await event(a, "thread.interrupted", { ...lead, data: { endCause: "node_restarted" } });
  await settle(a);
  await event(a, "thread.interrupted", { ...lead, data: { endCause: "node_stopping" } });
  await settle(a);
  expect(events(a)).toEqual([
    "- Your last turn was cut off: the node on m1 restarted mid-run (a crash, a kill or a power loss), and it is back. Carry on from where you were; a step you were taking may be half done, so check it before you repeat it.",
    "- Your last turn was cut off: the node on m1 stopped, and it is back. Carry on from where you were; a step you were taking may be half done, so check it before you repeat it.",
  ]);
  sent.length = 0;
  await event(a, "thread.failed", { ...lead, data: { endCause: "exited", error: { message: "claude exited" } } });
  await settle(a);
  await event(a, "thread.failed", { ...lead, data: { endCause: "exited", error: { message: "claude exited again" } } });
  await settle(a);
  expect(events(a)).toEqual([
    "- Your last turn was cut off: claude exited. Carry on from where you were; a step you were taking may be half done, so check it before you repeat it, and don't retry a step that hung the same way.",
  ]);
  await event(a, "thread.completed", lead);
  await event(a, "thread.failed", { ...lead, data: { endCause: "exited", error: { message: "claude exited a third time" } } });
  await settle(a);
  expect(events(a)).toHaveLength(2);
  // Another thread's end, and team b, are left alone.
  await event(a, "thread.interrupted", { machineId: "m1", threadId: "th-task", data: { endCause: "node_restarted" } });
  await settle(a);
  await settle(b);
  expect(sent.filter((s) => s.team === b)).toEqual([]);
});

test("a lead's reply that goes on with a turn it made up lands without it, and its lead is told once that the person never wrote it, a wake mid-turn or not", async () => {
  // A turn the lead wrote as if from the person.
  const fake = `Human: I just looked at the help pages - there's still one about the old layout. thought we removed that?`;
  const said = [
    { id: "m-1", role: "user", text: "wake", createdAt: "2031-05-06T07:00:00.000Z" },
    { id: "m-2", role: "assistant", text: "The schema is in; #12 is on the train.", createdAt: "2031-05-06T07:01:00.000Z" },
    { id: "m-3", role: "assistant", text: "(quiet)", createdAt: "2031-05-06T07:02:00.000Z" },
    // Words, then a final QUIET line of the same reply: nothing lands, the words included (fleetd's `unquiet`).
    { id: "m-4", role: "assistant", text: "Still running, the worker gets woken when it ends.\n\n(quiet)\n", createdAt: "2031-05-06T07:03:00.000Z" },
    { id: "m-5", role: "assistant", text: fake, createdAt: "2031-05-06T07:09:00.000Z" },
    { id: "m-6", role: "assistant", text: "No such page.\n\nHuman: thanks!\n\nAssistant: Glad to help.", createdAt: "2031-05-06T07:09:10.000Z" },
  ];
  for (const inst of [one, two]) Object.assign(executors(inst.service).views, { messages: async () => said, runs: async () => [] });
  // A task result woke the lead mid-turn, after both replies and before the turn ended: they are still the turn's to tell.
  await as(a, (tx) => tx`update leads set last_wake_at = '2031-05-06T07:09:30.000Z'`);
  const before = sent.length;
  const lead = { machineId: "m1", threadId: "th-lead" };
  const end = NOW + 2 * 60_000;
  await event(a, "thread.completed", lead, end);
  await settle(a);
  // The next turn's end reads the same replies again: they tell the lead nothing more.
  await event(a, "thread.completed", lead, end + 60_000);
  await settle(a);
  const chat = (teamId: string) => db.admin<{ author: string; text: string; source: string }[]>`
    select data ->> 'author' as author, data ->> 'text' as text, source from chat_messages
    where team_id = ${teamId} and data ->> 'author' = 'lead' order by seq`;
  expect(await chat(a)).toEqual([
    { author: "lead", text: "The schema is in; #12 is on the train.", source: "lead:th-lead:m-2" },
    { author: "lead", text: "No such page.", source: "lead:th-lead:m-6" },
  ]);
  expect(await chat(b)).toEqual([]);
  const told = sent.slice(before).filter((x) => x.team === a).flatMap((x) => x.message.split("\n").filter((l) => l.includes("a turn you wrote as the person's")));
  expect(told).toHaveLength(2);
  expect(told[0]).toContain(fake.slice(0, 80));
  expect(told[1]).toContain("Human: thanks!");
});

test("a lead's turn refused before it replied (a key out of credit) says why in its chat, once per run, and the person's message stops waiting", async () => {
  // Its own project: the tests above leave p1's lead carried on. Its machine has no reply to land.
  for (const inst of [one, two]) Object.assign(executors(inst.service).views, { messages: async () => [], runs: async () => [] });
  const r = { machineId: "m1", projectId: "p-credit" };
  const lead = { machineId: "m1", threadId: "th-credit" };
  await project(db, a, r.machineId, r.projectId);
  await as(a, async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${r.machineId}, ${r.projectId}, ${lead.threadId}, '2030-01-01T00:00:00.000Z', 1)`;
    await ensureChat(tx as never, clock, r);
    await add(tx as never, clock, r, { author: "human", text: "Reply with just the word pong." });
    // As chat_send does: the apps hear the chat's state with the person's message, the lead idle since before it.
    await tellState(tx as never, clock, await state(tx as never, clock, r, false));
  });
  /** What the apps last heard of the lead's end: `chat.waiting`'s leadIdleAt, the only event that carries it. */
  const heard = async () => {
    const [last] = await db.admin<{ idle: string }[]>`select data #>> '{data,leadIdleAt}' as idle from events
      where team_id = ${a} and type = 'chat.waiting' and data #>> '{data,projectRef,projectId}' = ${r.projectId} order by seq desc limit 1`;
    return Date.parse(last?.idle ?? "");
  };
  expect(await heard()).toBeLessThan(NOW);
  // As the node records a 400 from Anthropic a second into the turn.
  const refused = { endCause: "failed", runId: "run-1", error: { class: "invalid_request", message: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}' } };
  await event(a, "thread.failed", { ...lead, data: refused }, NOW + 1_000);
  // The same run's end read twice says it once.
  await event(a, "thread.failed", { ...lead, data: refused }, NOW + 2_000);
  await settle(a);
  const persistent = await db.admin`select 1 from chat_messages where team_id = ${a} and project_id = ${r.projectId} and data ->> 'author' = 'system'`;
  expect(persistent).toHaveLength(0);
  const lines = await db.admin<{ text: string; source: string; ends: string | null }[]>`
    select data ->> 'text' as text, source, data ->> 'endsWait' as ends from chat_activity
    where team_id = ${a} and project_id = ${r.projectId} order by n`;
  expect(lines).toEqual([{ text: failedLine(refused.error.message), source: "lead_failed:run-1", ends: "true" }]);
  expect(lines[0]?.text).toContain("out of credit");
  // Nothing woke the lead: the same request would be refused the same way.
  expect(events(a)).toEqual([]);
  // The app's wait ends on it: the apps heard the lead is idle since after the person's message (a turn refused within
  // a second changed nothing else of the chat's state), and a line ended the wait.
  expect(await heard()).toBeGreaterThanOrEqual(NOW);
  // Another run refused for something else says its own words.
  await event(a, "thread.failed", { ...lead, data: { endCause: "failed", runId: "run-2", error: { class: "invalid_request", message: "model: gpt-x is not a model" } } }, NOW + 3_000);
  await settle(a);
  const [, other] = await db.admin<{ text: string }[]>`
    select data ->> 'text' as text from chat_activity where team_id = ${a} and project_id = ${r.projectId} order by n`;
  expect(other?.text).toBe(failedLine("model: gpt-x is not a model"));
  expect(other?.text).toContain("“model: gpt-x is not a model”");
  // A Codex safety failure is terminal for the lead, not a missing sign-in or a turn to restart.
  const flagged = { endCause: "failed", runId: "run-3", error: { class: "content_safety", message: "OpenAI flagged this turn as a possible security risk." } };
  await event(a, "thread.failed", { ...lead, data: flagged }, NOW + 4_000);
  await settle(a);
  const [reason] = await db.admin`select data ->> 'text' as text, data ->> 'endsWait' as ends from chat_activity
    where team_id = ${a} and project_id = ${r.projectId} and source = 'lead_failed:run-3'`;
  expect(reason).toMatchObject({ text: expect.stringContaining(flagged.error.message), ends: "true" });
  expect(events(a)).toEqual([]);
});

test("a removed project's open orders are stopped and its live agents cancelled, and only that team's", async () => {
  // A queued agent of the project: its cancel runs in a job of its own, with no transaction open.
  const task = { taskId: "T7", kind: "write", state: "queued", title: "Left behind", attempt: 1, projectRef: { machineId: "m1", projectId: "p1" }, workstreamId: "W1" };
  await as(a, (tx) => tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data) values (7, 'm1', 'p1', 'W1', 'queued', ${task}::jsonb)`);
  await as(a, (tx) => tx`delete from projects where project_id = 'p1'`);
  await event(a, "project.removed", { machineId: "m1", projectId: "p1" });
  await settle(a);
  const states = (teamId: string) => db.admin<{ state: string; headline: string | null }[]>`
    select state, data ->> 'headline' as headline from workstreams where team_id = ${teamId} and project_id = 'p1'`;
  expect(await states(a)).toEqual([{ state: "stopped", headline: "Stopped: its bot was removed." }]);
  expect(await states(b)).toEqual([{ state: "open", headline: null }]);
  expect(await db.admin`select state, data -> 'result' ->> 'tail' as tail from tasks where team_id = ${a} and n = 7`).toEqual([{ state: "cancelled", tail: "Cancelled: its bot was removed." }]);
  // Followed once: the follower's cursor is past it, whichever instance ran it.
  await settle(a);
  const [stopped] = await db.admin<{ n: string }[]>`select count(*) as n from events where team_id = ${a} and type = 'workstream.state'`;
  expect(Number(stopped?.n)).toBe(1);
});

test("a stalled lead whose machine never ends the run restarts fresh up to STALL_RESTARTS_MAX times, then posts a plain stuck line", async () => {
  for (const inst of [one, two]) Object.assign(executors(inst.service).views, { messages: async () => [], runs: async () => [] });
  const r = { machineId: "m1", projectId: "p-frozen" };
  const lead = { machineId: "m1", threadId: "th-frozen" };
  await project(db, a, r.machineId, r.projectId);
  await as(a, async (tx) => {
    await tx`update projects set data = ${{ machineId: r.machineId, projectId: r.projectId, title: "Frozen", workspaceRoot: "/work/frozen", kind: "project" }}::jsonb where project_id = ${r.projectId}`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${r.machineId}, ${r.projectId}, ${lead.threadId}, '2030-01-01T00:00:00.000Z', 1)`;
    await ensureChat(tx as never, clock, r);
    const person = { personId: "p_aaaaaaaa", name: "Ada" };
    await tx`insert into people (person_id, name, role, created_ms) values (${person.personId}, ${person.name}, 'owner', 0)`;
    await add(tx as never, clock, r, { author: "human", person, text: "metrics look wrong" });
  });
  const sysLines = async () => {
    // What cut the turn off stays in the chat, in the same words; that it was started again is a status alone.
    const kept = await db.admin<{ text: string; source: string; stop: boolean }[]>`select data ->> 'text' as text, source, (data ->> 'stop')::boolean as stop
      from chat_messages where team_id = ${a} and project_id = ${r.projectId} and data ->> 'author' = 'system' order by n`;
    const cut = await db.admin<{ text: string; source: string; stop: boolean }[]>`select data ->> 'text' as text, source, true as stop
      from chat_activity where team_id = ${a} and project_id = ${r.projectId} and source not like 'lead_restarted:%' order by n`;
    expect(kept).toEqual(cut);
    return await db.admin<{ text: string; source: string; ends: string | null }[]>`
      select data ->> 'text' as text, source, data ->> 'endsWait' as ends from chat_activity
      where team_id = ${a} and project_id = ${r.projectId} order by n`;
  };
  const stallEv = (runId: string, at: number) =>
    event(a, "thread.failed", { ...lead, data: { status: "failed", runId, reason: "stalled", error: { class: "stalled", message: "no progress for 10 min while waiting on a tool prompt, so fleetd interrupted it" } } }, at);

  // First stall on r1: posts stalledLine(true) and wakes lead to carry on.
  await stallEv("r1", NOW + 1_000);
  await settle(a);
  expect(await sysLines()).toEqual([{ text: stalledLine(true), source: "lead_stalled:r1", ends: null }]);

  // Watchdog fires again on r1 because the machine never ended it: restarts fresh and posts FROZEN_LINE once.
  const launchedBefore = launched.filter((l) => l.team === a && l.projectId === r.projectId).length;
  await stallEv("r1", NOW + 2_000);
  await stallEv("r1", NOW + 3_000);
  await settle(a);
  expect((await sysLines()).map((l) => [l.source, l.text])).toEqual([
    ["lead_stalled:r1", stalledLine(true)],
    ["lead_restarted:r1", FROZEN_LINE],
  ]);
  // `leads.switch` ran and relaunched the lead on a fresh thread (keeping track of its new thread id).
  const currentThread = async () =>
    (await db.admin<{ thread_id: string }[]>`select thread_id from leads where team_id = ${a} and project_id = ${r.projectId}`)[0]?.thread_id as string;
  expect(launched.filter((l) => l.team === a && l.projectId === r.projectId).length).toBe(launchedBefore + 1);
  expect(await currentThread()).not.toBe(lead.threadId);

  // Repeat until past STALL_RESTARTS_MAX: posts stuckLine with endsWait=true and stops restarting.
  const stallCurrent = async (runId: string, at: number) =>
    event(
      a,
      "thread.failed",
      {
        machineId: r.machineId,
        threadId: await currentThread(),
        data: { status: "failed", runId, reason: "stalled", error: { class: "stalled", message: "no progress for 10 min while waiting on a tool prompt, so fleetd interrupted it" } },
      },
      at,
    );
  for (let i = 2; i <= STALL_RESTARTS_MAX; i++) {
    await stallCurrent(`r${i}`, NOW + i * 10_000);
    await stallCurrent(`r${i}`, NOW + i * 10_000 + 1_000);
    await settle(a);
  }
  const beforeCap = launched.filter((l) => l.team === a && l.projectId === r.projectId).length;
  expect(beforeCap).toBe(launchedBefore + STALL_RESTARTS_MAX);
  const last = `r${STALL_RESTARTS_MAX + 1}`;
  await stallCurrent(last, NOW + 100_000);
  await stallCurrent(last, NOW + 101_000);
  await settle(a);
  const finalLines = await sysLines();
  expect(finalLines.at(-1)).toEqual({ text: stuckLine("m1"), source: `lead_stuck:${last}`, ends: "true" });
  expect(launched.filter((l) => l.team === a && l.projectId === r.projectId).length).toBe(beforeCap);
});
