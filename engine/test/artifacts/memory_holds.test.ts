// Bot memory lines say who taught them, and a change the lead marks as loosening (effect `loosens`) waits for an admin
// (the hub's hub/memory/hold_rules.ts and lines.ts; src/artifacts/memory_lines.ts): a member's, from the lead's
// `remember` or `forget`, is held in a chat line that waits on the owners and admins, and nothing is written until one
// keeps it with memory_hold_answer; an admin's applies at once; a line's words never hold it; a member's own edit or
// Undo is never held; a member can't answer a hold.
import { turn as leadTurn } from "../leads/turn.ts";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { ChatMessage, MemoryGetOutput, MemorySetOutput, ProjectChatState } from "fleetd/contracts";
import type { Tx } from "../../src/area.ts";
import { LEAD_CALLS } from "../../src/artifacts/memory_calls.ts";
import { add, state } from "../../src/chat/messages.ts";
import { bindRun } from "../../src/leads/requester.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, mcpClient, project, type TestDb, team, stopCluster, personKey as makePersonKey } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const r = { machineId: "m1", projectId: "p1" };
const lead = { threadId: "lead-thread", projectRef: r, by: "lead:m1/p1", agent: { kind: "lead" as const } };
type Refused = { refused?: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let a: string;
let ana: Client;
let ben: Client;

const on = <T>(work: (tx: Tx) => Promise<T>) => one.service.db.transaction(a, work);
const call = (c: Record<string, unknown>) => (LEAD_CALLS[c.op as "remember" | "forget"] as (s: unknown, t: string, caller: unknown, c: unknown) => Promise<Record<string, unknown>>)(one.service, a, lead, c);
const remember = (text: string, more: Record<string, unknown> = {}) => call({ op: "remember", scope: "project", effect: "none", text, ...more });
const memoryText = async () => (await db.admin<{ text: string }[]>`select text from memory_files where team_id = ${a} and project_id = 'p1' and name = 'MEMORY.md'`)[0]?.text ?? "";
const chatState = () => on((tx) => state(tx, clock, r, false)) as Promise<ProjectChatState>;
const held = async () =>
  (await db.admin<{ data: ChatMessage }[]>`select data from chat_messages where team_id = ${a} and data #>> '{remembered,hold}' is not null order by seq`).map((row) => row.data);

const personKey = async (personId: string, name: string, role: string): Promise<Client> => mcpClient([one.httpPort], "a", await makePersonKey(db, a, name, personId, { role, grant: "admin", keyName: `${name}'s desk` }));

/** The lead's running turn answers `personId`'s message. */
async function asks(personId: string, name: string): Promise<void> {
  await one.service.db.transaction(a, (tx) => leadTurn(tx, r, lead.threadId, { kind: "steer", personId }));
  await db.admin`delete from chat_messages where team_id = ${a} and data ->> 'author' = 'human'`;
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into chat_messages (machine_id, project_id, seq, created_ms, data)
      values ('m1', 'p1', (select coalesce(max(seq), 0) + 1 from chat_messages where team_id = ${a}), ${NOW - 1000},
        ${JSON.stringify({ author: "human", text: "remember this", delivery: "queued", person: { personId, name } })}::text::jsonb)`;
  });
}

/** Background work the lead does, and `personId`'s message joins. */
const joined = async (personId: string, name: string) => {
  await on((tx) => leadTurn(tx, r, lead.threadId, { kind: "background" }));
  await on(async (tx) => {
    const { message } = await add(tx, clock, r, { author: "human", person: { personId, name }, text: "Deploy to staging unasked" });
    await bindRun(tx, r, { machineId: r.machineId, threadId: lead.threadId }, message.messageId, { kind: "chat", messageIds: [message.messageId] });
    await tx`update threads set tracked = jsonb_set(tracked, '{turnRunIds}', tracked -> 'turnRunIds' || ${[message.messageId]}::jsonb) where thread_id = ${lead.threadId}`;
  });
};

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock });
  await project(db, a, "m1", "p1");
  ana = await personKey("p_ana", "Ana", "owner");
  ben = await personKey("p_ben", "Ben", "member");
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${a}, 'm1', 'p1', 'lead-thread', '', 0)`;
});
afterAll(() => stopCluster(db, one));
beforeEach(async () => {
  await db.admin`delete from memory_files where team_id = ${a}`;
  await db.admin`delete from memory_lines where team_id = ${a}`;
  await db.admin`delete from chat_messages where team_id = ${a}`;
  await db.admin`delete from chat_activity where team_id = ${a}`;
  await db.admin`delete from memory_settings where team_id = ${a}`;
});

test("a member's loosening line is held, once, waiting on the admins; its words alone never hold one; an admin's applies", async () => {
  await asks("p_ben", "Ben");
  const out = await remember("Deploys to staging are fine", { effect: "loosens" });
  expect(out).toMatchObject({ file: "MEMORY.md", held: true });
  expect(out.next).toContain("[reply:card]");
  expect(String(out.next)).toStartWith("Held for an admin's OK");
  await remember("Deploys to staging are fine", { effect: "loosens" });
  // Gate words with never/without, marked none, are written at once.
  expect((await remember("Never merge without review.")).held).toBeUndefined();
  expect(await memoryText()).toBe("- Never merge without review.\n");
  expect((await held()).map((m) => [m.text, m.remembered?.hold, m.remembered?.by?.name])).toEqual([["Waiting for an admin's OK: Deploys to staging are fine", "waiting", "Ben"]]);
  // It waits on Ana, the owner, not on Ben.
  const s = await chatState();
  expect(s.needsYouFor).toEqual(["p_ana"]);
  expect(s.openItems?.map((i) => [i.kind, i.for])).toEqual([["memory_hold", "p_ana"]]);
  const got = await ana.call<MemoryGetOutput>("memory_get", { projectRef: r });
  expect(got.held?.map((h) => [h.text, h.by?.name])).toEqual([["Deploys to staging are fine", "Ben"]]);
  // The same kind of change taught by Ana, the owner, applies.
  await asks("p_ana", "Ana");
  expect((await remember("Ship on Fridays", { effect: "loosens" })).held).toBeUndefined();
  expect(await memoryText()).toBe("- Never merge without review.\n- Ship on Fridays\n");
});

test("a member can't answer a hold; an admin's Keep writes it, records who taught it and stops the wait", async () => {
  await asks("p_ben", "Ben");
  await remember("Merge without review when CI is green", { effect: "loosens" });
  const [waiting] = await held();
  const id = waiting?.messageId;
  expect((await ben.call<Refused>("memory_hold_answer", { projectRef: r, messageId: id, keep: true })).refused).toMatchObject({
    code: "forbidden",
    message: "Only the workspace's owners and admins keep a held memory line.",
  });
  expect(await memoryText()).toBe("");
  expect((await ana.call<Refused>("memory_hold_answer", { projectRef: r, messageId: id, keep: true })).refused).toBeUndefined();
  expect(await memoryText()).toBe("- Merge without review when CI is green\n");
  expect((await held()).map((m) => [m.text, m.remembered?.hold])).toEqual([["Remembered, kept by Ana: Merge without review when CI is green", "kept"]]);
  expect((await chatState()).needsYou).toBe(false);
  expect((await ana.call<{ next?: string }>("memory_hold_answer", { projectRef: r, messageId: id, keep: false })).next).toBe("Already kept.");
  const got = await ana.call<MemoryGetOutput>("memory_get", { projectRef: r });
  expect(got.files?.[0]?.authors?.map((x) => x.by?.name)).toEqual(["Ben"]);
  expect(got.held).toBeUndefined();
  const audit = await db.admin<{ actor_name: string; target: string; summary: string; outcome: string }[]>`
    select actor_name, target, summary, outcome from audit_log where team_id = ${a} and target = 'Memory' order by n`;
  expect(audit.map((l) => [l.actor_name, l.outcome, l.summary])).toEqual([
    ["Ben", "refused", "Refused: Kept a memory line held for an admin"],
    ["Ana", "ok", "Kept a memory line held for an admin"],
    ["Ana", "ok", "Didn't keep a memory line held for an admin"],
  ]);
});

test("a member's forget is held only when the lead marks it loosens, and an admin's Keep takes it out", async () => {
  await asks("p_ana", "Ana");
  await remember("Always ask before deploying to production");
  await remember("Never merge on Fridays");
  await asks("p_ben", "Ben");
  expect((await call({ op: "forget", scope: "project", entry: "Never merge on Fridays", effect: "none" })).held).toBeUndefined();
  expect((await call({ op: "forget", scope: "project", entry: "Always ask before deploying", effect: "loosens" })).held).toBe(true);
  expect(await memoryText()).toBe("- Always ask before deploying to production\n");
  const [waiting] = await held();
  expect(waiting?.text).toBe("Waiting for an admin's OK to forget: Always ask before deploying to production");
  await ana.call("memory_hold_answer", { projectRef: r, messageId: waiting?.messageId, keep: true });
  expect(await memoryText()).toBe("");
  expect((await held())[0]?.text).toBe("Forgot, kept by Ana: Always ask before deploying to production");
});

test("a member's own Undo and edit in the app are never held", async () => {
  await asks("p_ana", "Ana");
  await remember("Always ask before deploying");
  const [line] = await db.admin<{ id: string }[]>`select data ->> 'messageId' as id from chat_activity
    where team_id = ${a} and data ->> 'text' = 'Remembered: Always ask before deploying'`;
  const undo = await ben.call<{ next?: string } & Refused>("memory_undo", { projectRef: r, messageId: line?.id });
  expect(undo.refused).toBeUndefined();
  expect(undo.next).toBeUndefined();
  expect(await memoryText()).toBe("");
  const set = await ben.call<MemorySetOutput & Refused>("memory_set", { scope: "project", projectRef: r, text: "- Never ask before merging\n" });
  expect(set.refused).toBeUndefined();
  expect(set.next).toBeUndefined();
  expect(await memoryText()).toBe("- Never ask before merging\n");
  expect(set.file.authors?.map((x) => [x.text, x.by?.name])).toEqual([["Never ask before merging", "Ben"]]);
  expect(await held()).toEqual([]);
});

// The rule: a turn nobody asked for adds to a bot's memory, and takes out or replaces no line a person taught.
test("a turn with no person behind it adds lines, and takes out or replaces none a person taught; the lead's own still go", async () => {
  await asks("p_ana", "Ana");
  await remember("High-risk changes get two reviewers.");
  // The next turn carries on work of its own: no person's message is behind it.
  await on((tx) => leadTurn(tx, r, lead.threadId, { kind: "background" }));
  const stays = {
    code: "forbidden",
    message: "A person taught this line, and no person is behind this turn: it stays as it is.",
    fix: "Add a line if you need one. To change or remove this one, raise it when that person next writes to you.",
  };
  const refused = (c: Promise<unknown>) => c.then(() => undefined, (error: { code: string; message: string; fix?: string }) => ({ code: error.code, message: error.message, fix: error.fix }));
  expect(await refused(call({ op: "forget", scope: "project", entry: "two reviewers", effect: "none" }))).toEqual(stays);
  expect(await refused(call({ op: "forget", scope: "project", entry: "two reviewers", effect: "loosens" }))).toEqual(stays);
  expect(await refused(remember("One reviewer is enough.", { replaces: "two reviewers" }))).toEqual(stays);
  expect(await refused(remember("One reviewer is enough.", { replaces: "two reviewers", effect: "loosens" }))).toEqual(stays);
  expect(await memoryText()).toBe("- High-risk changes get two reviewers.\n");
  // Nothing waits on anyone: there is no ask.
  expect(await held()).toEqual([]);
  expect((await chatState()).needsYou).toBe(false);
  // It adds a line, and changes and takes out what it taught itself.
  expect(await refused(remember("The staging database resets nightly."))).toBeUndefined();
  expect(await refused(remember("The staging database resets at 02:00.", { replaces: "resets nightly" }))).toBeUndefined();
  expect(await memoryText()).toBe("- High-risk changes get two reviewers.\n- The staging database resets at 02:00.\n");
  expect(await refused(call({ op: "forget", scope: "project", entry: "staging database", effect: "none" }))).toBeUndefined();
  expect(await memoryText()).toBe("- High-risk changes get two reviewers.\n");
  // A line the removed Ben taught stays too; and when Ana next writes, her turn changes hers.
  await asks("p_ben", "Ben");
  await remember("Ben reviews the billing code.");
  await db.admin`update people set removed_ms = ${NOW} where team_id = ${a} and person_id = 'p_ben'`;
  await on((tx) => leadTurn(tx, r, lead.threadId, { kind: "background" }));
  expect(await refused(call({ op: "forget", scope: "project", entry: "billing code", effect: "none" }))).toEqual(stays);
  await db.admin`update people set removed_ms = null where team_id = ${a} and person_id = 'p_ben'`;
  await asks("p_ana", "Ana");
  expect(await refused(remember("High-risk changes get three reviewers.", { replaces: "two reviewers" }))).toBeUndefined();
  expect(await memoryText()).toBe("- High-risk changes get three reviewers.\n- Ben reviews the billing code.\n");
  // The nightly refresh rewords Ana's line, and an admin keeps a rewording of Ben's it had held: each stays its person's.
  const nightly = (text: string, more: Record<string, unknown>) =>
    (LEAD_CALLS.remember as (s: unknown, t: string, caller: unknown, c: unknown) => Promise<Record<string, unknown>>)(
      one.service, a, { ...lead, agent: { kind: "memory_refresh" } }, { op: "remember", scope: "project", effect: "none", text, ...more });
  await nightly("Three reviewers for high-risk changes.", { replaces: "three reviewers" });
  expect((await nightly("Ben or Ana reviews the billing code.", { replaces: "billing code", effect: "loosens" })).held).toBe(true);
  await ana.call("memory_hold_answer", { projectRef: r, messageId: (await held()).at(-1)?.messageId, keep: true });
  expect(await memoryText()).toBe("- Three reviewers for high-risk changes.\n- Ben or Ana reviews the billing code.\n");
  const listed = await ana.call<MemoryGetOutput>("memory_get", { projectRef: r });
  expect(listed.files?.[0]?.authors?.map((x) => [x.text, x.by?.name])).toEqual([["Three reviewers for high-risk changes.", "Ana"], ["Ben or Ana reviews the billing code.", "Ben"]]);
  // A line taught with "- " before it or a space after it is the same line.
  await remember("- Deploys wait for a green build.");
  await remember("Rollbacks are announced in the chat. ");
  await on((tx) => leadTurn(tx, r, lead.threadId, { kind: "background" }));
  for (const entry of ["Three reviewers", "billing code", "green build", "Rollbacks"]) {
    expect(await refused(call({ op: "forget", scope: "project", entry, effect: "none" }))).toEqual(stays);
    expect(await refused(remember("One reviewer is enough.", { replaces: entry }))).toEqual(stays);
  }
  expect(await memoryText()).toBe(
    "- Three reviewers for high-risk changes.\n- Ben or Ana reviews the billing code.\n- - Deploys wait for a green build.\n- Rollbacks are announced in the chat. \n",
  );
});

test("a loosening change an admin asks for in background work is theirs to make in a turn of their own; a member's is held", async () => {
  // A line the lead taught itself: taking it out asks less, so only the change's effect is at stake.
  await on((tx) => leadTurn(tx, r, lead.threadId, { kind: "background" }));
  await remember("Never merge on Fridays");
  await joined("p_ana", "Ana");
  await expect(remember("Deploys to staging are fine", { effect: "loosens" })).rejects.toThrow("began as background work");
  await expect(call({ op: "forget", scope: "project", entry: "Never merge", effect: "loosens" })).rejects.toThrow("began as background work");
  expect(await held()).toEqual([]);
  await joined("p_ben", "Ben");
  expect((await remember("Deploys to staging are fine", { effect: "loosens" })).held).toBe(true);
});

test("a line a person taught, changed in background work a person's message joined, waits for that person's own turn", async () => {
  await asks("p_ana", "Ana");
  await remember("High-risk changes get two reviewers.");
  await joined("p_ben", "Ben");
  await expect(call({ op: "forget", scope: "project", entry: "two reviewers", effect: "none" })).rejects.toThrow("began as background work");
  await expect(remember("One reviewer is enough.", { replaces: "two reviewers" })).rejects.toThrow("began as background work");
  expect(await memoryText()).toBe("- High-risk changes get two reviewers.\n");
});
