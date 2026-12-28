// Memory through `/mcp` of two instances: every call goes to the next instance in turn, writes to one file from both
// at once keep every entry, a person's own memory is theirs, and two teams never see each other's. The chat lines
// memory_undo marks are the chat area's, written as a lead's remember and the nightly refresh write them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { ChatMessage, MemoryGetOutput, MemoryRefreshed, MemoryUndoOutput, RememberedItem } from "fleetd/contracts";
import { Memory } from "../../src/artifacts/memory.ts";
import { add, byId, ensureChat } from "../../src/chat/area.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair, personKey as makePersonKey } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const AT = "2031-05-06T07:08:09.000Z";
const clock = { now: () => NOW };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let ana: Client;
let ben: Client;
let agent: Client;
let other: Client;
let r: { machineId: string; projectId: string };
/** A system line in the project's chat, as the chat area writes one; its id. */
const line = (inst: Instance, more: { text: string; remembered?: RememberedItem; memoryRefreshed?: MemoryRefreshed }) =>
  inst.service.db.transaction(a, async (tx) => {
    await ensureChat(tx, clock, r);
    return (await add(tx, clock, r, { author: "system", ...more })).message.messageId;
  });
const message = (id: string) => one.service.db.transaction(a, (tx) => byId(tx, id)) as Promise<ChatMessage>;

/** A person of the team and a device key of theirs, as the hub keeps them. */
const personKey = (db: TestDb, teamId: string, personId: string, name: string, role: string) => makePersonKey(db, teamId, name, personId, { role, grant: "admin", keyName: `${name}'s desk` });

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  ana = await mcpClient(ports, "a", await personKey(db, a, "p_anaanaan", "Ana", "owner"));
  ben = await mcpClient(ports, "a", await personKey(db, a, "p_benbenbe", "Ben", "member"));
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "admin" }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  ({ projectRef: r } = await project(db, a, "m1", "p1"));
  await project(db, b, "m1", "p1");
  await ana.call("memory_set", { scope: "project", projectRef: r, text: "- Ship on Fridays\n" });
});
afterAll(() => stopCluster(db, one, two));

const remember = (inst: Instance, text: string, more: { topic?: string; replaces?: string; scope?: "project" | "user"; person?: string } = {}) =>
  inst.service.db.transaction(a, async (tx) => (await Memory.of(tx, a, clock)).remember(r, more.person, { scope: more.scope ?? "project", text, ...more }));

test("remembering from both instances at once into one file keeps every entry", async () => {
  await Promise.all(Array.from({ length: 8 }, (_, i) => remember(i % 2 ? one : two, `entry ${i}`, { topic: "busy" })));
  const got = await ana.call<MemoryGetOutput>("memory_get", { projectRef: r });
  const busy = got.files?.find((f) => f.topic === "busy");
  expect(busy?.text.split("\n").filter(Boolean).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `- entry ${i}`));
  expect(got.files?.[0]?.text).toBe("- Ship on Fridays\n- [busy](busy.md)\n");
});

test("caps and secrets are refused, nothing written", async () => {
  await db.admin`insert into memory_settings (team_id, key, value) values (${a}, 'topic', 1000)`;
  const big = await ana.call<Refused>("memory_set", { scope: "project", projectRef: r, topic: "big", text: `- ${"x".repeat(1000)}\n` });
  expect(big.refused.message).toBe("big.md would be 1003 characters, past its cap of 1000. Nothing was written.");
  const secret = await ana.call<Refused>("memory_set", { scope: "project", projectRef: r, text: `- token ghp_${"a".repeat(36)}\n` });
  expect(secret.refused.message).toBe("That looks like a secret, and memory never holds one.");
  expect((await agent.call<Refused>("memory_set", { scope: "project", projectRef: r, text: "x" })).refused.message).toBe("memory_set speaks for the human, and this is an agent key.");
});

test("a person's own memory is theirs: Ben neither reads nor edits Ana's", async () => {
  await ana.call("memory_set", { scope: "user", text: "- Ana likes short replies\n" });
  expect((await ana.call<MemoryGetOutput>("memory_get", {})).user.text).toBe("- Ana likes short replies\n");
  expect((await ben.call<MemoryGetOutput>("memory_get", {})).user.text).toBe("");
  const refused = await ben.call<Refused>("memory_set", { scope: "user", personId: "p_anaanaan", text: "- mine now\n" });
  expect(refused.refused).toMatchObject({ code: "forbidden", message: "Ana's memory is theirs: only they read and edit it." });
});

test("memory_undo takes back a remembered line, and the one it replaced comes back", async () => {
  const { item } = await remember(one, "Deploy at noon", { replaces: "Fridays" });
  expect(item).toEqual({ scope: "project", text: "Deploy at noon", replaced: "Ship on Fridays" });
  const m1 = await line(two, { text: "Remembered", remembered: item });
  const got = await ana.call<MemoryGetOutput>("memory_get", { projectRef: r });
  expect(got.files?.[0]?.notes).toEqual([{ text: "Deploy at noon", at: AT, projectRef: r, messageId: m1 }]);
  expect(await ana.call<MemoryUndoOutput>("memory_undo", { projectRef: r, messageId: m1 })).toEqual({ ok: true });
  expect((await message(m1)).remembered?.undone).toBe(true);
  expect((await ana.call<MemoryGetOutput>("memory_get", { projectRef: r })).files?.[0]?.text).toBe("- Ship on Fridays\n- [busy](busy.md)\n");
  expect(await ana.call<MemoryUndoOutput>("memory_undo", { projectRef: r, messageId: m1 })).toEqual({ ok: true, next: "Already undone." });
  expect((await ana.call<Refused>("memory_undo", { projectRef: r, messageId: "m999" })).refused.message).toBe("No remembered line m999 in this chat.");
  // Another team's line of the same number isn't this team's.
  expect((await other.call<Refused>("memory_undo", { projectRef: r, messageId: m1 })).refused.message).toBe(`No remembered line ${m1} in this chat.`);
});

test("another team's memory doesn't exist for a team, though the project's ids are the same", async () => {
  const theirs = await other.call<MemoryGetOutput>("memory_get", { projectRef: r });
  expect(theirs.files?.map((f) => f.text)).toEqual([""]);
  await other.call("memory_set", { scope: "project", projectRef: r, text: "- Team b's\n" });
  expect((await ana.call<MemoryGetOutput>("memory_get", { projectRef: r })).files?.[0]?.text).toBe("- Ship on Fridays\n- [busy](busy.md)\n");
  expect((await other.call<MemoryGetOutput>("memory_get", { projectRef: r })).files?.[0]?.text).toBe("- Team b's\n");
  expect((await other.call<MemoryGetOutput>("memory_get", { projectRef: r })).caps?.topic).toBe(32_000);
});
