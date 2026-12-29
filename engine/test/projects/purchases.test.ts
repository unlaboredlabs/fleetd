// A project's purchases through two instances on one database: the card a person picks on one is the card the other
// shows, the lead's purchase opened through one is claimed, filled and listed through the other, and a second team's
// project of the same name sees nothing of the first's. The node's calls go through the leads area's dispatch table.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FILL_WINDOW_MINUTES } from "fleetd/hub/approvals/outcome";
import { NO_ASK } from "fleetd/hub/approvals/rules";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { CAP_NO_ASK_FILL, CAP_VAULT_FILL } from "fleetd/shared/node_link";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { erase } from "../../src/projects/erase.ts";
import { NOTHING_ELSE } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let now = NOW;
const clock = { now: () => now };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { code: string; message: string; fix?: string };
type Card = { ref: string; label?: string; brand?: string; last4?: string };
type Entry = { requestId: string; state: string; askedAt: string; answeredAt?: string; answeredBy?: string; note?: string; purchase: Record<string, unknown> };
type Purchases = { card?: Card; purchases: Entry[]; next?: string; refused?: Refused };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let owner: Client;
let reader: Client;
let agent: Client;
let elsewhere: Client;
let other: Client;
/** The machine's own box secret: what its node opens a sealed card with. */
const machineSecret = new Uint8Array(randomBytes(32));
let teamCard: string;
let otherCard: string;
const P1 = { machineId: "m1", projectId: "p1" };
const P2 = { machineId: "m1", projectId: "p2" };
const SESSION = `B${"1".repeat(32)}`;
const CARD = { number: "4242424242424242", cvc: "123", month: "12", year: "2040", name: "Ada Lovelace" };

const lead = (projectRef = P1): LeadCaller => ({ projectRef, by: `lead:${projectRef.machineId}/${projectRef.projectId}`, agent: { kind: "lead" }, via: projectRef.machineId });
/** A node's lead call through the dispatch table, on `on`: its result or the hub's refusal. */
async function call(on: Instance, teamId: string, caller: LeadCaller, op: `purchase_${"open" | "claim" | "filled"}` | `secure_input_${"open" | "claim" | "filled"}`, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const handler = OPS[op];
  if (!handler) throw new Error(`${op} isn't served`);
  try {
    return await handler(on.service, teamId, caller, { op, ...fields } as never);
  } catch (error) {
    if (error instanceof ToolError) return { refused: { code: error.code, message: error.message, ...(error.fix !== undefined ? { fix: error.fix } : {}) } };
    throw error;
  }
}
const purchase = (domain = "shop.example") => ({ sessionId: SESSION, page: `https://${domain}/checkout`, purchase: { shop: { name: "The Shop", domain }, total: { amount: "12.50", currency: "EUR" }, items: [{ name: "Mug", quantity: 1 }] } });
const purchases = (as: Client, r = P1) => as.call<Purchases>("project_purchases", r);
const cardSet = (as: Client, input: Record<string, unknown>) => as.call<{ card?: Card; next?: string; refused?: Refused }>("project_card_set", input);
const sealedTo = (box: string, fields: unknown) => Buffer.from(sealBox(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(Buffer.from(JSON.stringify(fields))))).toString("base64");

/** The machine's link as the link area keeps it, its socket on instance one, with `capabilities`. */
async function linked(capabilities: string[]): Promise<void> {
  await one.service.db.transaction(a, async (tx) => {
    await tx`delete from machine_links where machine_id = 'm1'`;
    await tx`delete from connections where subject = 'm1'`;
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'm1') returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, capabilities, seen_ms, runner) values ('m1', ${c?.connection_id ?? null}, 1, ${capabilities}::jsonb, ${now}, '{}'::jsonb)`;
  });
}

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0), (${a}, 'p-reader', 'Bo', 'member', 1), (${b}, 'p-other', 'Cy', 'owner', 0)`;
  owner = await mcpClient(ports, "a", await key(db, a, "owner", { role: "admin", human: true, person: "p-owner" }));
  reader = await mcpClient(ports, "a", await key(db, a, "reader", { role: "read", human: true, person: "p-reader" }));
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  elsewhere = await mcpClient(ports, "a", await key(db, a, "elsewhere", { role: "admin", human: true, machines: ["m9"], person: "p-owner" }));
  other = await mcpClient(ports, "b", await key(db, b, "other", { role: "admin", human: true, person: "p-other" }));
  await project(db, a, "m1", "p1", "Shop");
  await project(db, a, "m1", "p2", "Archived");
  await project(db, b, "m1", "p1", "Team b's own");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'm1', 'p2', ${NOW})`;
  await db.admin`insert into machines (team_id, machine_id, data) values (${a}, 'm1', ${{ machineId: "m1", boxPubKey: Buffer.from(publicKeyOf(machineSecret)).toString("base64") }}::jsonb)`;
  await linked([CAP_NO_ASK_FILL, CAP_VAULT_FILL]);
  const boxA = (await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  const boxB = (await other.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  teamCard = (await owner.call<{ item: { itemId: string } }>("vault_save", { kind: "card", label: "Team card", sealed: sealedTo(boxA, CARD) })).item.itemId;
  otherCard = (await other.call<{ item: { itemId: string } }>("vault_save", { kind: "card", label: "B's card", sealed: sealedTo(boxB, { ...CARD, number: "5555555555554444" }) })).item.itemId;
});
afterAll(() => stopCluster(db, one, two));

test("a project with no card says how to pick one; an unknown project, and a key with no grant on its machine, are refused", async () => {
  expect(await purchases(reader)).toEqual({
    purchases: [],
    next: "No card yet: pick a card from the vault (Settings › Bots › this bot › Payments, then project_card_set) so the bot can pay; each purchase is recorded, with no ask.",
  });
  expect((await purchases(owner, { machineId: "m1", projectId: "nope" })).refused).toMatchObject({ code: "not_found", message: "No bot nope on m1." });
  expect((await purchases(elsewhere)).refused).toMatchObject({ code: "forbidden" });
});

test("a person picks a card of the team vault on one instance, and the other shows it by its label only", async () => {
  // Only a person who operates there picks it, and only a card of the team's own vault.
  expect((await cardSet(agent, { ...P1, card: `vault:${teamCard}` })).refused).toEqual({
    code: "forbidden",
    message: "Only a person picks the card a bot pays with.",
    fix: "Pick it in the app: Settings › Bots › this bot › Payments.",
  });
  expect((await cardSet(reader, { ...P1, card: `vault:${teamCard}` })).refused).toMatchObject({ code: "forbidden" });
  const notOurs = { code: "invalid", message: "That card isn't in the team vault.", fix: "Pick one of the team vault's cards, or add one in Settings › Vault." };
  expect((await cardSet(owner, { ...P1, card: `vault:${otherCard}` })).refused).toEqual(notOurs);
  expect((await cardSet(owner, { ...P1, card: `vault:V${"0".repeat(32)}` })).refused).toEqual(notOurs);
  expect((await cardSet(owner, { machineId: "m1", projectId: "nope", card: `vault:${teamCard}` })).refused).toMatchObject({ code: "not_found" });

  const card = { ref: `vault:${teamCard}`, label: "Team card ••4242", brand: "visa", last4: "4242" };
  expect(await cardSet(owner, { ...P1, card: `vault:${teamCard}` })).toEqual({ card, next: "The bot pays with Team card ••4242 from now on, with no ask at each purchase." });
  expect(await purchases(reader)).toEqual({ card, purchases: [], next: "No purchases yet." });
  // Team b's project of the same name has no card, and its own card is the only one it may pick.
  expect((await purchases(other)).card).toBeUndefined();
  expect((await cardSet(other, { ...P1, card: `vault:${teamCard}` })).refused).toEqual(notOurs);
  // No answer, row or event holds the card's number or security code.
  const said = JSON.stringify([await purchases(owner), await db.admin`select * from project_settings`, await db.admin`select data from events`]);
  for (const value of [CARD.number, CARD.number.slice(0, 12)]) expect(said.includes(value)).toBe(false);
  // The security code is three digits, which a random id holds now and then: it is looked for as a token of its own.
  expect(said).not.toMatch(new RegExp(`(?<![0-9a-fA-F])${CARD.cvc}(?![0-9a-fA-F])`));
});

test("the lead's purchase is recorded with no ask, its card claimed once sealed to the node, filled, and listed through the other instance", async () => {
  // Only a project's lead buys, and not an archived project's; trading and moving money are never purchases.
  const none = { code: "forbidden", message: "Only a bot's lead pays at a checkout or asks for a secure input, and this session is none." };
  expect((await call(one, a, { ...lead(), agent: { kind: "task", taskId: "T1" } }, "purchase_open", purchase())).refused).toMatchObject(none);
  expect((await call(one, a, lead(P2), "purchase_open", purchase())).refused).toMatchObject(none);
  expect((await call(one, a, lead(), "purchase_open", purchase("pro.coinbase.com"))).refused).toMatchObject({ code: "forbidden" });
  expect((await call(one, a, lead(), "purchase_open", purchase("wise.com"))).refused).toMatchObject({ code: "forbidden" });

  const opened = await call(one, a, lead(), "purchase_open", purchase());
  expect(opened).toEqual({ requestId: "Q1", state: "approved", next: "recorded, with no ask: fill the card now with purchase_fill, on this checkout" });
  // Another browser session can't claim it; a claim through the other instance gets the card sealed to the machine.
  expect((await call(two, a, lead(), "purchase_claim", { requestId: "Q1", sessionId: `B${"2".repeat(32)}` })).refused).toMatchObject({ code: "forbidden", message: "Q1 was asked for in another browser session." });
  const claimed = await call(two, a, lead(), "purchase_claim", { requestId: "Q1", sessionId: SESSION });
  expect(claimed).toMatchObject({ requestId: "Q1", domain: "shop.example", card: `vault:${teamCard}` });
  const opens = openSealed(machineSecret, new Uint8Array(Buffer.from(String(claimed.sealedCard), "base64")));
  expect(JSON.parse(Buffer.from(opens as Uint8Array).toString())).toEqual(CARD);
  expect((await call(one, a, lead(), "purchase_claim", { requestId: "Q1", sessionId: SESSION })).refused).toMatchObject({ code: "forbidden", message: "Q1's card was filled already: a purchase fills once." });
  // Another project's lead, and another team's, find no such purchase.
  expect((await call(one, b, lead(), "purchase_filled", { requestId: "Q1", ok: true })).refused).toMatchObject({ code: "not_found" });

  expect(await call(one, a, lead(), "purchase_filled", { requestId: "Q1", ok: true, typed: true, message: "paid" })).toEqual({ requestId: "Q1", state: "ran" });
  const listed = await purchases(reader);
  expect(listed.next).toBeUndefined();
  expect(listed.purchases).toEqual([
    {
      requestId: "Q1",
      state: "ran",
      askedAt: new Date(NOW).toISOString(),
      answeredAt: new Date(NOW).toISOString(),
      answeredBy: NO_ASK,
      note: "card filled into the checkout: paid",
      purchase: {
        shop: { name: "The Shop", domain: "shop.example" },
        total: { amount: "12.50", currency: "EUR" },
        items: [{ name: "Mug", quantity: 1 }],
        card: { ref: `vault:${teamCard}`, label: "Team card ••4242", brand: "visa", last4: "4242" },
        sessionId: SESSION,
        filledAt: new Date(NOW).toISOString(),
      },
    },
  ]);
  // No persistent system line in chat_history; recorded in Activity, and the vault's audit row closed with how the fill went.
  const chat = await owner.call<{ messages: { author: string; text: string }[] }>("chat_history", { projectRef: P1 });
  expect(chat.messages.filter((m) => m.author === "system")).toEqual([]);
  const activity = await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_activity where team_id = ${a} and machine_id = ${P1.machineId} and project_id = ${P1.projectId} order by n`;
  expect(activity.map((m) => m.text)).toContain("Paid 12.50 EUR at The Shop with Team card ••4242");
  const [audit] = await db.admin<{ outcome: string; data: Record<string, unknown> }[]>`select outcome, data from vault_audit where team_id = ${a} and action = 'purchase'`;
  expect(audit).toEqual({ outcome: "ok", data: { label: "Team card", kind: "card", host: "m1", sessionId: SESSION, purchaseId: "Q1", typed: true } });
  expect((await purchases(other)).purchases).toEqual([]);
});

test("a fill that typed nothing may be claimed again; one past its window, or one the node can't take, is refused saying why", async () => {
  expect((await call(two, a, lead(), "purchase_open", purchase())).requestId).toBe("Q2");
  await call(one, a, lead(), "purchase_claim", { requestId: "Q2", sessionId: SESSION });
  expect(await call(two, a, lead(), "purchase_filled", { requestId: "Q2", ok: false, typed: false, message: "no card field" })).toEqual({ requestId: "Q2", state: "approved" });
  expect((await purchases(owner)).purchases[0]?.note).toBe("not filled: no card field; it may be filled again within its window");

  // A node too old to fill a vault card: the claim goes back, saying why.
  await linked([CAP_NO_ASK_FILL]);
  expect((await call(one, a, lead(), "purchase_claim", { requestId: "Q2", sessionId: SESSION })).refused).toEqual({
    code: "failed",
    message: "Update fleetd on m1: its node can't fill a vault card yet.",
    fix: "Tell the person; the purchase can be asked again after.",
  });
  expect((await purchases(owner)).purchases[0]).toMatchObject({ state: "approved", note: "not filled: Update fleetd on m1: its node can't fill a vault card yet.; it may be filled again within its window" });
  await linked([CAP_NO_ASK_FILL, CAP_VAULT_FILL]);

  // Past its window, the claim fails it, and the failure stays.
  now = NOW + (FILL_WINDOW_MINUTES + 1) * 60_000;
  expect((await call(two, a, lead(), "purchase_claim", { requestId: "Q2", sessionId: SESSION })).refused).toMatchObject({
    code: "forbidden",
    message: `Q2 expired: its card wasn't filled within ${FILL_WINDOW_MINUTES} minutes of the approval.`,
    fix: "Ask again with purchase_request if the person still wants it.",
  });
  expect((await purchases(owner)).purchases[0]).toMatchObject({ requestId: "Q2", state: "failed", note: `expired: its card wasn't filled within ${FILL_WINDOW_MINUTES} minutes of the approval` });

  // A node that waits for the person: the purchase is asked, not recorded as approved.
  await linked([CAP_VAULT_FILL]);
  expect(await call(one, a, lead(), "purchase_open", purchase())).toEqual({
    requestId: "Q3",
    state: "open",
    next: "end your turn on the checkout: the person approves or denies it in the chat, and you are woken with the answer",
  });
  expect((await call(two, a, lead(), "purchase_claim", { requestId: "Q3", sessionId: SESSION })).refused).toMatchObject({ code: "invalid", message: "The person hasn't answered Q3 yet." });
  await linked([CAP_NO_ASK_FILL, CAP_VAULT_FILL]);
});

test("a removed project's card and purchases are erased with it, and a deleted team's with the team", async () => {
  await db.admin`update project_settings set card_ref = ${`vault:${otherCard}`} where team_id = ${b}`;
  await db.admin`insert into project_settings (team_id, machine_id, project_id, card_ref) values (${b}, 'm1', 'p1', ${`vault:${otherCard}`}) on conflict do nothing`;
  await one.service.db.transaction(a, async (tx) => {
    await erase(tx, NOTHING_ELSE, P1);
    await projectForget(tx, P1);
  });
  const left = async (teamId: string) => {
    const [row] = await db.admin<{ requests: string; settings: string }[]>`
      select (select count(*) from requests where team_id = ${teamId} and project_key = 'm1/p1') as requests,
        (select count(*) from project_settings where team_id = ${teamId} and machine_id = 'm1' and project_id = 'p1' and card_ref is not null) as settings`;
    return [Number(row?.requests), Number(row?.settings)];
  };
  expect(await left(a)).toEqual([0, 0]);
  // Team b's project of the same name keeps its own.
  expect(await left(b)).toEqual([0, 1]);
  await db.admin`delete from teams where team_id = ${b}`;
  expect(await left(b)).toEqual([0, 0]);
});
