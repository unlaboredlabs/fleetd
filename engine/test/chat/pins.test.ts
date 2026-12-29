// A chat's pinned messages, the same for everyone in it: a person pins on one instance and an app connected to the
// other hears `chat.message_pins` and reads the same list; a pinned message that is gone is left out; another team
// can never read or pin in this team's chat.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatMessage, ChatMessagePinsOutput } from "fleetd/contracts";
import { add, ensure } from "../../src/chat/messages.ts";
import { CHAT_PINS_MAX } from "../../src/chat/pins.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, mcpClient, project, streaming, type TestDb, team, stopCluster, startTeamsPair, personKey as makePersonKey } from "../harness.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;
const ADA = "p_adaaaaaa";
const SAM = "p_samaaaaa";

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let adaKey: string;
let ada: Client;
let agent: Client;
let reader: Client;
let other: Client;
let p1: { machineId: string; projectId: string };
let messages: ChatMessage[];

const personKey = (teamId: string, name: string, personId: string, role: "admin" | "read" = "admin") => makePersonKey(db, teamId, name, personId, { grant: role });

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  adaKey = await personKey(a, "ada-desk", ADA);
  ada = await mcpClient(ports, "a", adaKey);
  await personKey(a, "sam-phone", SAM);
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  reader = await mcpClient(ports, "a", await personKey(a, "reader", "p_readaaaa", "read"));
  other = await mcpClient(ports, "b", await personKey(b, "desk", ADA));
  p1 = (await project(db, a, "m1", "p1", "Ship")).projectRef;
  await project(db, b, "m1", "p1", "Team b's own");
  messages = await one.service.db.transaction(a, async (tx) => {
    await ensure(tx, clock, p1, async () => []);
    const out: ChatMessage[] = [];
    for (let i = 0; i < CHAT_PINS_MAX + 3; i++) out.push((await add(tx, clock, p1, { author: i % 2 ? "lead" : "human", text: `\n  Message ${i}\nsecond line` })).message);
    return out;
  });
});
afterAll(() => stopCluster(db, one, two));

const pin = (client: Client, messageId: string, pinned = true) => client.call<ChatMessagePinsOutput & Refused>("chat_message_pin", { projectRef: p1, messageId, pinned });
const list = (client: Client) => client.call<ChatMessagePinsOutput & Refused>("chat_message_pins", { projectRef: p1 });
const m = (i: number) => (messages[i] as ChatMessage).messageId;

test("only a person's own device with operate pins: an agent's key and a reader are refused", async () => {
  expect((await pin(agent, m(2))).refused).toMatchObject({ code: "forbidden", message: "Only a person pins a chat's messages, from one of their own devices." });
  expect((await pin(reader, m(2))).refused).toMatchObject({ code: "forbidden" });
  expect((await pin(ada, "m999999")).refused).toEqual({ code: "not_found", message: "m999999 is not a message of this chat." });
});

test("another team never reads or pins this team's chat, and hears nothing of it", async () => {
  const theirs = await streaming(one.httpPort, "b", await personKey(b, "b-app", "p_bbbbbbbb"));
  expect((await list(other)).pins).toEqual([]);
  // Their chat of the same name has no such message.
  expect((await pin(other, m(40))).refused).toMatchObject({ code: "not_found" });
  await pin(ada, m(1));
  expect((await list(other)).pins).toEqual([]);
  const [heard] = await db.admin<{ n: string }[]>`select count(*) as n from events where team_id = ${b} and type = 'chat.message_pins'`;
  expect(Number(heard?.n)).toBe(0);
  theirs.ws.close();
  await theirs.ws.closed;
});
