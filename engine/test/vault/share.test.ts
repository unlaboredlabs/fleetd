// Who uses a bot's variable, through two instances on one database: a lead's `vault_share` with another bot of its
// team (its metadata alone, its audit rows, one line in each chat, a person's Undo on either line putting it back),
// a person's `usedBy` in vault_save, what a bot's vault_list shows of variables shared with it and which wins a name,
// and `request_secret` for a variable another bot has. Never another team's bot, never a task's call, never a value
// in a row, an event, the chat or a log line.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";
import { dumpTables } from "./fixtures.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let at = NOW;
const clock = { now: () => at++ };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Item = { itemId: string; kind: string; envName?: string; version: number; machineId?: string; projectId?: string; meta: { usedBy?: unknown }; shadowedBy?: string };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let owner: Client;
let reader: Client;
let hubBox: string;
const P1 = { machineId: "m1", projectId: "p1" };
const P2 = { machineId: "m1", projectId: "p2" };
const P3 = { machineId: "m2", projectId: "p3" };
const VALUE = "made-up-shared-api-token-9c7b4a18365f0e2d";
const said: string[] = [];
const log = { warn: console.warn, log: console.log, error: console.error };

const lead = (projectRef = P1): LeadCaller => ({ projectRef, by: `lead:${projectRef.machineId}/${projectRef.projectId}`, agent: { kind: "lead" }, via: projectRef.machineId });
const task = (projectRef = P1): LeadCaller => ({ ...lead(projectRef), agent: { kind: "task", taskId: "T1" } });

/** A lead call through the dispatch table, on `on`: its answer or the refusal. */
async function call(on: Instance, caller: LeadCaller, op: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    return await (OPS[op as keyof typeof OPS] as NonNullable<(typeof OPS)["vault_share"]>)(on.service, a, caller, { op, ...input } as never);
  } catch (error) {
    if (error instanceof ToolError) return { refused: { code: error.code, message: error.message } };
    throw error;
  }
}
const share = (input: Record<string, unknown>, caller = lead(), on = one) => call(on, caller, "vault_share", input);

const sealed = (value: string) => Buffer.from(sealBox(new Uint8Array(Buffer.from(hubBox, "base64")), new Uint8Array(Buffer.from(JSON.stringify({ value }))))).toString("base64");
async function save(input: Record<string, unknown>, as = owner): Promise<Item> {
  const out = await as.call<{ item: Item; refused?: unknown }>("vault_save", input);
  if (out.refused) throw new Error(JSON.stringify(out.refused));
  return out.item;
}
const usedBy = async (itemId: string) => (await owner.call<{ item: Item }>("vault_get", { itemId })).item.meta.usedBy;
const audit = async (action: string) =>
  (await db.admin<{ item_id: string; data: { to?: string[]; names?: string[] } }[]>`select item_id, data from vault_audit where team_id = ${a} and action = ${action} order by n`).map((x) => [x.data.names, x.data.to]);
const lines = async (projectId: string) => {
  const persistent = await db.admin`select 1 from chat_messages where team_id = ${a} and project_id = ${projectId} and data ->> 'author' = 'system'`;
  expect(persistent).toHaveLength(0);
  return await db.admin<{ id: string; text: string; undone: string | null }[]>`
    select data ->> 'messageId' as id, data ->> 'text' as text, data #>> '{setupChanged,undone}' as undone from chat_activity
    where team_id = ${a} and project_id = ${projectId} and data #>> '{setupChanged,kind}' = 'vault_shared' order by n`;
};
const passes = async () => (await db.admin<{ data: { machineId: string } }[]>`select data from jobs where team_id = ${a} and kind = 'vault.deliver' order by data ->> 'machineId'`).map((x) => x.data.machineId);
const clearPasses = () => db.admin`delete from jobs where team_id = ${a} and kind = 'vault.deliver'`;

/** Everything the database holds of the team outside its sealed items, and every line logged, as text. */
async function kept(): Promise<string> {
  const tables = await dumpTables(db, a, ["vault_audit", "project_env", "jobs", "events", "chat_messages", "chat_activity", "project_setup_changes", "lead_triggers"]);
  const items = await db.admin`select item_id, label, meta, env_name from vault_items where team_id = ${a}`;
  return JSON.stringify([tables, items, said]);
}

let stripe: Item;

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  b = await team(db, "b");
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  console.warn = (...args: unknown[]) => void said.push(args.join(" "));
  console.log = (...args: unknown[]) => void said.push(args.join(" "));
  console.error = (...args: unknown[]) => void said.push(args.join(" "));
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0), (${a}, 'p-reader', 'Cy', 'member', 0)`;
  owner = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "owner", { role: "admin", human: true, person: "p-owner" }));
  reader = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "reader", { role: "read", human: true, person: "p-reader" }));
  for (const [t, m, p, title] of [
    [a, "m1", "p1", "Payments"],
    [a, "m1", "p2", "Site"],
    [a, "m2", "p3", "Docs"],
    // Another team's bot, whose title no lead of team a reaches.
    [b, "m1", "p9", "Faraway"],
  ] as const) {
    await project(db, t, m, p);
    await db.admin`update projects set data = jsonb_set(data, '{title}', to_jsonb(${title}::text)) where team_id = ${t} and project_id = ${p}`;
  }
  // request_secret's sink names a machine of the team.
  await db.admin`insert into machines (team_id, machine_id, data) values (${a}, 'm1', ${{ machineId: "m1", name: "m1" }}::jsonb), (${a}, 'm2', ${{ machineId: "m2", name: "m2" }}::jsonb)`;
  hubBox = (await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  stripe = await save({ kind: "env", scope: "project", ...P1, envName: "STRIPE_KEY", secret: true, sealed: sealed(VALUE) });
});
afterAll(async () => {
  console.warn = log.warn;
  console.log = log.log;
  console.error = log.error;
  await stopCluster(db, one, two);
});

test("only a lead shares, only its own bot's variable, only with bots of its own team", async () => {
  expect((await share({ name: "STRIPE_KEY", bots: ["Site"] }, task())).refused).toMatchObject({ code: "forbidden" });
  expect((await share({ name: "NO_SUCH", bots: ["Site"] })).refused).toMatchObject({ code: "not_found", message: "This bot has no variable NO_SUCH of its own." });
  // Site's lead can't share Payments' variable: it isn't its own.
  expect((await share({ name: "STRIPE_KEY", bots: ["Payments"] }, lead(P2))).refused).toMatchObject({ code: "not_found" });
  expect((await share({ name: "STRIPE_KEY", bots: ["Faraway"] })).refused).toMatchObject({ code: "not_found", message: "No bot Faraway on this workspace." });
  expect((await share({ name: "STRIPE_KEY", bots: ["p9"] })).refused).toMatchObject({ code: "not_found" });
  expect((await share({ name: "STRIPE_KEY", bots: ["Payments"] })).refused).toMatchObject({ code: "invalid", message: "That is this lead's own bot: its variables are its own already." });
  expect((await share({ name: "STRIPE_KEY", bots: [] })).refused).toMatchObject({ code: "invalid" });
  expect((await share({ name: "STRIPE_KEY", bots: ["Site"], all: true })).refused).toMatchObject({ code: "invalid" });
  expect((await share({ name: "STRIPE_KEY" })).refused).toMatchObject({ code: "invalid" });
  expect(await usedBy(stripe.itemId)).toBeUndefined();
  expect(await audit("share")).toEqual([]);
});

test("a lead's share: metadata alone, an audit row, a line in both chats, and the bots' machines asked for a pass", async () => {
  await clearPasses();
  const out = await share({ name: "STRIPE_KEY", bots: ["Site", "p3"] });
  expect(out).toMatchObject({ name: "STRIPE_KEY", usedBy: [P2, P3] });
  expect(String(out.next)).toContain("Site and Docs's agents get STRIPE_KEY at their next turn");
  const item = (await owner.call<{ item: Item }>("vault_get", { itemId: stripe.itemId })).item;
  expect(item.meta.usedBy).toEqual([P2, P3]);
  // Nothing sealed again: the same version, so every bot holding it keeps its copy.
  expect(item.version).toBe(stripe.version);
  expect(await audit("share")).toEqual([[["STRIPE_KEY"], ["m1/p2", "m2/p3"]]]);
  // The lead's change names how it was made.
  expect((await db.admin<{ via: string }[]>`select data ->> 'via' as via from vault_audit where team_id = ${a} and action = 'share'`).map((x) => x.via)).toEqual(["vault_share"]);
  expect(await passes()).toEqual(["m1", "m2"]);
  expect((await lines("p1")).map((l) => l.text)).toEqual(["Shared STRIPE_KEY with Site and Docs"]);
  expect((await lines("p2")).map((l) => l.text)).toEqual(["Payments shared STRIPE_KEY with this bot"]);
  expect((await lines("p3")).map((l) => l.text)).toEqual(["Payments shared STRIPE_KEY with this bot"]);
  // Again: nothing changes, no line.
  expect(String((await share({ name: "STRIPE_KEY", bots: ["Site"] }, lead(), two)).next)).toBe("STRIPE_KEY was already shared with those bots: nothing changed.");
  expect(await lines("p1")).toHaveLength(1);
  expect(await kept()).not.toContain(VALUE);
});

test("a person sets usedBy in vault_save, alone or with a change; one who can't change the variable can't", async () => {
  const before = (await owner.call<{ item: Item }>("vault_get", { itemId: stripe.itemId })).item;
  const set = await save({ itemId: stripe.itemId, usedBy: [P3] });
  expect(set.meta.usedBy).toEqual([P3]);
  expect(set.version).toBe(before.version);
  // A new value keeps who uses it.
  const changed = await save({ itemId: stripe.itemId, sealed: sealed(VALUE) });
  expect(changed.meta.usedBy).toEqual([P3]);
  expect(changed.version).toBe(before.version + 1);
  // Its own bot in the list is left out; [] is this bot alone.
  expect((await save({ itemId: stripe.itemId, usedBy: [P1, P2] })).meta.usedBy).toEqual([P2]);
  expect((await save({ itemId: stripe.itemId, usedBy: [] })).meta.usedBy).toBeUndefined();
  const refused = await reader.call<{ refused?: { code: string } }>("vault_save", { itemId: stripe.itemId, usedBy: "all" });
  expect(refused.refused?.code).toBe("forbidden");
  const unknown = await owner.call<{ refused?: { code: string } }>("vault_save", { itemId: stripe.itemId, usedBy: [{ machineId: "m1", projectId: "p9" }] });
  expect(unknown.refused?.code).toBe("not_found");
  // A person's changes are audited too, with no chat line.
  expect((await audit("share")).at(-1)).toEqual([["STRIPE_KEY"], ["m1/p2"]]);
  expect((await lines("p3")).length).toBe(1);
});

test("a person shares a variable only with bots they operate; bots that have it keep it, and taking one away asks nothing more", async () => {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-m1', 'Bo', 'member', 0)`;
  const m1 = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "m1-operator", { role: "operate", machines: ["m1"], human: true, person: "p-m1" }));
  const set = (u: unknown, as = m1) => as.call<{ item?: Item; refused?: { code: string; message: string } }>("vault_save", { itemId: stripe.itemId, usedBy: u });
  // Operate on the variable's own machine alone: a bot there, never one elsewhere, never every bot.
  expect((await set([P2])).item?.meta.usedBy).toEqual([P2]);
  expect((await set([P2, P3])).refused).toEqual(expect.objectContaining({ code: "forbidden", message: "You can't share STRIPE_KEY with Docs: that needs Operate on its machine." }));
  expect((await set("all")).refused).toEqual(expect.objectContaining({ code: "forbidden", message: "You can't share STRIPE_KEY with all bots: that needs Operate on every machine." }));
  expect(await usedBy(stripe.itemId)).toEqual([P2]);
  // A new variable saved with who uses it is refused whole.
  const fresh = await m1.call<{ refused?: { code: string } }>("vault_save", { kind: "env", scope: "project", ...P1, envName: "WIDE_KEY", secret: true, sealed: sealed(VALUE), usedBy: "all" });
  expect(fresh.refused?.code).toBe("forbidden");
  expect(await db.admin`select 1 from vault_items where team_id = ${a} and env_name = 'WIDE_KEY'`).toEqual([]);
  // What someone who operates both machines shared stays as the first changes the rest, and they take any of it away.
  await save({ itemId: stripe.itemId, usedBy: [P3] });
  expect((await set([P2, P3])).item?.meta.usedBy).toEqual([P2, P3]);
  expect((await set([P3])).item?.meta.usedBy).toEqual([P3]);
  expect((await set([])).item?.meta.usedBy).toBeUndefined();
  // Out of every bot into the bots named: each had it already.
  await save({ itemId: stripe.itemId, usedBy: "all" });
  expect((await set([P3])).item?.meta.usedBy).toEqual([P3]);
  expect((await set([])).item?.meta.usedBy).toBeUndefined();
  // The bot's lead shares its own variable as before, with a bot on another machine and with every bot.
  expect(await share({ name: "STRIPE_KEY", bots: ["Docs"] })).toMatchObject({ usedBy: [P3] });
  expect(await share({ name: "STRIPE_KEY", all: true })).toMatchObject({ usedBy: "all" });
  expect(await share({ name: "STRIPE_KEY", all: true, unshare: true })).toMatchObject({ usedBy: [] });
});

test("a lead keeps its bot's secret variable for the orders that name it and names it for an open order of its own; it never gives one back to every agent", async () => {
  const VALUE2 = "made-up-deploy-key-7f3e2a";
  const deploy = await save({ kind: "env", scope: "project", ...P1, envName: "DEPLOY_KEY", secret: true, sealed: sealed(VALUE2) });
  await save({ kind: "env", scope: "project", ...P1, envName: "REGION", secret: false, sealed: sealed("eu-west") });
  const [first = ""] = (await db.admin<{ w: string }[]>`select 'W' || n as w from workstreams where team_id = ${a} and project_id = 'p1' order by n`).map((x) => x.w);
  const [theirs = ""] = (await db.admin<{ w: string }[]>`select 'W' || n as w from workstreams where team_id = ${a} and project_id = 'p2' order by n`).map((x) => x.w);
  const orders = async () => (await owner.call<{ item: { version: number; meta: { orders?: string[] } } }>("vault_get", { itemId: deploy.itemId })).item;
  const audited = async (action: string) =>
    (await db.admin<{ via: string | null; w: string | null }[]>`select data ->> 'via' as via, workstream_id as w from vault_audit where team_id = ${a} and item_id = ${deploy.itemId} and action = ${action} order by n`).map((x) => [x.via, x.w]);
  const said = async () => (await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_activity where team_id = ${a} and project_id = 'p1' and data ->> 'text' like '%DEPLOY_KEY%' order by n`).map((x) => x.text);

  // Only a lead, only a secret variable of its own bot.
  expect((await share({ name: "DEPLOY_KEY", ordersOnly: true }, task())).refused).toMatchObject({ code: "forbidden" });
  expect((await share({ name: "DEPLOY_KEY", workstreamId: first }, task())).refused).toMatchObject({ code: "forbidden" });
  expect((await share({ name: "DEPLOY_KEY", ordersOnly: true }, lead(P2))).refused).toMatchObject({ code: "not_found" });
  expect((await share({ name: "REGION", ordersOnly: true })).refused).toMatchObject({ code: "invalid", message: "REGION is a plain variable: only a secret one is kept for the orders that name it." });
  expect((await share({ name: "DEPLOY_KEY", ordersOnly: true, bots: ["Site"] })).refused).toMatchObject({ code: "invalid", message: "With ordersOnly, give only name." });
  expect((await orders()).meta.orders).toBeUndefined();
  // One every agent gets needs no naming.
  expect(String((await share({ name: "DEPLOY_KEY", workstreamId: first })).next)).toBe("Every agent of this bot gets DEPLOY_KEY already: nothing changed.");

  // Kept for named orders: its metadata alone, one audit row, one line in the bot's chat, its machine asked for a pass.
  await clearPasses();
  const narrowed = await share({ name: "DEPLOY_KEY", ordersOnly: true });
  expect(narrowed).toMatchObject({ name: "DEPLOY_KEY", orders: [] });
  expect(String(narrowed.next)).toContain("DEPLOY_KEY leaves every agent's variables at their next turn");
  expect(await orders()).toMatchObject({ version: deploy.version, meta: { orders: [] } });
  expect(await audited("kept_for_orders")).toEqual([["vault_share", null]]);
  expect(await passes()).toEqual(["m1"]);
  expect(await said()).toEqual(["Kept DEPLOY_KEY for the orders that name it: no agent gets it until its order names it. A person gives it to every agent again in the bot's Vault."]);
  expect(String((await share({ name: "DEPLOY_KEY", ordersOnly: true }, lead(), two)).next)).toBe("DEPLOY_KEY is kept for the orders that name it already: nothing changed.");

  // Never wider, by any call of a lead's.
  expect((await share({ name: "DEPLOY_KEY", ordersOnly: false })).refused).toMatchObject({ code: "forbidden", message: "A lead can't give DEPLOY_KEY to every agent." });
  expect((await orders()).meta.orders).toEqual([]);

  // Named for an open order of its own bot, and for no other.
  expect((await share({ name: "DEPLOY_KEY", workstreamId: theirs })).refused).toMatchObject({ code: "invalid", message: `${theirs} is no open order of this bot.` });
  expect((await share({ name: "DEPLOY_KEY", workstreamId: "W999" })).refused).toMatchObject({ code: "invalid" });
  expect((await share({ name: "DEPLOY_KEY", workstreamId: first, bots: ["Site"] })).refused).toMatchObject({ code: "invalid", message: "With workstreamId, give only name and workstreamId." });
  expect((await share({ name: "NO_SUCH", workstreamId: first })).refused).toMatchObject({ code: "not_found", message: "No variable NO_SUCH reaches this bot." });
  const named = await share({ name: "DEPLOY_KEY", workstreamId: first }, lead(), two);
  expect(named).toMatchObject({ name: "DEPLOY_KEY", workstreamId: first, orders: [first] });
  expect(await audited("named_for_order")).toEqual([["vault_share", first]]);
  expect((await said()).at(-1)).toBe("Named DEPLOY_KEY for An order: that order's agents get it until the order closes, and no other agent does.");
  expect(String((await share({ name: "DEPLOY_KEY", workstreamId: first })).next)).toBe(`${first} names DEPLOY_KEY already: nothing changed.`);

  // A person gives it to every agent again.
  expect((await reader.call<{ refused?: { code: string } }>("vault_save", { itemId: deploy.itemId, reach: "all" })).refused?.code).toBe("forbidden");
  expect((await save({ itemId: deploy.itemId, reach: "all" })).meta).not.toHaveProperty("orders");
  expect(await audited("for_every_agent")).toEqual([[null, null]]);
  expect(await kept()).not.toContain(VALUE2);
});
