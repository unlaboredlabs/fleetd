// A bot's secret variable reaches every agent of the bot, or only the agents of the orders that name it
// (src/hub/vault/share.ts, deliver.ts): what each agent's files hold, what closing an order takes back, what a person
// and a lead may change, what an agent that lacks one is told, and that a bot with no such variable gets what it got.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { registerLeadCalls as registerRequestCalls } from "../src/hub/approvals/lead_calls.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { events } from "../src/hub/store/events.ts";
import { registerLeadCalls } from "../src/hub/vault/calls.ts";
import { deliveries, envRows, orderSet, projectSet, reaching } from "../src/hub/vault/deliver.ts";
import { dropClosed } from "../src/hub/vault/loops.ts";
import type { ChatActivityEventData, ProjectRef } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";
import { workstream } from "./work-kit.ts";

const VALUE = "planted-reach-value-never-shown";

let k: VaultHub;
beforeEach(async () => {
  k = vaultHub();
  await k.v.load();
  registerLeadCalls(k.hub);
  registerRequestCalls(k.hub);
});
afterEach(() => k.done());

const lead = (r: ProjectRef = PROJECT): LeadCaller => ({ projectRef: r, by: `lead:${r.machineId}/${r.projectId}`, agent: { kind: "lead" }, via: M });
const agent = (taskId: string, r: ProjectRef = PROJECT): LeadCaller => ({ projectRef: r, by: `task:${taskId}`, agent: { kind: "task", taskId }, via: M });
const call = async (op: string, input: Record<string, unknown>, caller: LeadCaller = lead()) =>
  (await leadCalls(k.hub).handler(op)!(caller, { op, ...input } as never)) as Record<string, unknown>;
const share = (input: Record<string, unknown>, caller: LeadCaller = lead()) => call("vault_share", input, caller);
const save = (input: Record<string, unknown>) =>
  k.call<{ item: { itemId: string } }>(k.ownerDevice, "vault_save", { kind: "env", scope: "project", ...input }).then((o) => o.item.itemId);
const secret = (envName: string, r: ProjectRef = PROJECT, extra: Record<string, unknown> = {}, value = VALUE) =>
  save({ ...r, envName, sealed: k.sealToHub({ value }), ...extra });
const sync = () => deliveries(k.hub).reconcile(M);
const file = (r: ProjectRef = PROJECT) => Object.fromEntries(k.node.projectFiles.get(r.projectId) ?? []);
const orderFile = (order: string, r: ProjectRef = PROJECT) => Object.fromEntries(k.node.orderFiles.get(`${r.projectId}/${order}`) ?? []);
const names = (r: ProjectRef, order?: string) => envRows(k.hub, r, order).map((row) => row.envName);
const close = (order: string) => k.hub.db.conn.query("UPDATE workstreams SET state = 'done' WHERE n = ?").run(Number(order.slice(1)));
const task = (n: number, order: string, r: ProjectRef = PROJECT) =>
  k.hub.db.conn
    .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (?, ?, ?, ?, 'running', ?, '{}')")
    .run(n, r.machineId, r.projectId, order, `thread-${n}`);
const lines = (r: ProjectRef = PROJECT) =>
  events(k.hub)
    .page(0, ["chat.activity"])
    .events.filter((e) => e.machineId === r.machineId && e.projectId === r.projectId)
    .map((e) => (e.data as ChatActivityEventData).label);
const audit = () => k.v.audit.list("1 = 1", [], undefined, 200);
const audited = (itemId: string) => audit().filter((e) => e.itemId === itemId).map((e) => e.action);
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};

test("an agent of an order that doesn't name it starts without it, one that names it has it, and closing the order takes it back", async () => {
  const id = await secret("PROD_KEY", PROJECT, { reach: "orders" });
  await secret("CI_TOKEN");
  const named = workstream(k.hub, PROJECT, "Ship the checkout").workstreamId;
  const other = workstream(k.hub, PROJECT, "Fix the footer").workstreamId;
  await sync();
  // No agent has it: not the bot's file, which every session and every computer image starts from, nor an order's.
  expect(file()).toEqual({ CI_TOKEN: VALUE });
  expect([orderFile(named), orderFile(other)]).toEqual([{}, {}]);
  expect([names(PROJECT, named), names(PROJECT, other), names(PROJECT)]).toEqual([["CI_TOKEN"], ["CI_TOKEN"], ["CI_TOKEN"]]);

  expect(await share({ name: "PROD_KEY", workstreamId: named })).toMatchObject({ name: "PROD_KEY", orders: [named] });
  await sync();
  expect(orderFile(named)).toEqual({ PROD_KEY: VALUE });
  expect(orderFile(other)).toEqual({});
  expect(file()).toEqual({ CI_TOKEN: VALUE });
  expect([names(PROJECT, named), names(PROJECT, other)]).toEqual([["CI_TOKEN", "PROD_KEY"], ["CI_TOKEN"]]);
  expect(lines()).toEqual(["Named PROD_KEY for Ship the checkout"]);

  close(named);
  await sync();
  dropClosed(k.hub);
  expect(orderFile(named)).toEqual({});
  expect(names(PROJECT, named)).toEqual(["CI_TOKEN"]);
  expect(k.v.store.get(id)!.meta.orders).toEqual([]);
  // Opened again, the order doesn't get it back by itself.
  k.hub.db.conn.query("UPDATE workstreams SET state = 'open' WHERE n = ?").run(Number(named.slice(1)));
  await sync();
  expect(orderFile(named)).toEqual({});
  expect(audited(id)).toEqual(expect.arrayContaining(["kept_for_orders", "named_for_order"]));
  expect(JSON.stringify([lines(), audit()])).not.toContain(VALUE);
});

test("a bot with no such variable gets exactly what it got: its own, the shared ones, and its orders' own", async () => {
  await secret("API_KEY", PROJECT, {}, "own");
  await save({ ...PROJECT, envName: "REGION", secret: false, sealed: k.sealToHub({ value: "eu" }) });
  await secret("SHARED", OTHER, { usedBy: [PROJECT] }, "from-blog");
  const order = workstream(k.hub, PROJECT, "Ship the checkout").workstreamId;
  await save({ ...PROJECT, scope: "order", workstreamId: order, envName: "ORDER_ONLY", sealed: k.sealToHub({ value: "for-the-order" }) });
  await sync();
  expect(file()).toEqual({ API_KEY: "own", REGION: "eu", SHARED: "from-blog" });
  expect(file(OTHER)).toEqual({ SHARED: "from-blog" });
  expect(orderFile(order)).toEqual({ ORDER_ONLY: "for-the-order" });
  // Every variable that reaches the bot is in its file: nothing is held back, and no row carries the new field.
  expect([...projectSet(k.hub, PROJECT).keys()]).toEqual([...reaching(k.hub, PROJECT).keys()]);
  expect([...orderSet(k.hub, PROJECT, order).keys()]).toEqual(["ORDER_ONLY"]);
  expect(k.v.store.select("kind = 'env'", []).every((row) => row.meta.orders === undefined)).toBe(true);
  expect(k.node.calls.filter((c) => c.op === "secret_deliver").map((c) => c.input)).toEqual([{ sink: `order:${M}:${order}`, envName: "ORDER_ONLY" }]);
  expect(await call("vault_items", { kind: "env" })).toEqual({ items: expect.any(Array) });
});

test("a variable a person keeps for named orders leaves the bot's file at the next pass, and comes back when they widen it", async () => {
  const id = await secret("PROD_KEY");
  await sync();
  expect(file()).toEqual({ PROD_KEY: VALUE });
  const version = k.v.store.get(id)!.version;
  await k.call(k.ownerDevice, "vault_save", { itemId: id, reach: "orders" });
  await sync();
  expect(file()).toEqual({});
  expect(k.node.calls.at(-1)).toEqual({ op: "project_env", input: { projectId: "p1", names: [], remove: ["PROD_KEY"] } });
  // The value didn't change, so it isn't sealed again.
  expect(k.v.store.get(id)!.version).toBe(version);
  const listed = await k.call<{ items: { itemId: string; meta: { orders?: string[] } }[] }>(k.ownerDevice, "vault_list", PROJECT);
  expect(listed.items.find((i) => i.itemId === id)!.meta.orders).toEqual([]);

  await k.call(k.ownerDevice, "vault_save", { itemId: id, reach: "all" });
  await sync();
  expect(file()).toEqual({ PROD_KEY: VALUE });
  expect(k.v.store.get(id)!.meta.orders).toBeUndefined();
  expect(audited(id)).toEqual(expect.arrayContaining(["kept_for_orders", "for_every_agent"]));
});

test("only a bot's own secret variable is kept for named orders", async () => {
  const order = workstream(k.hub, PROJECT, "Ship the checkout").workstreamId;
  const plain = await refused(save({ ...PROJECT, envName: "REGION", secret: false, sealed: k.sealToHub({ value: "eu" }), reach: "orders" }));
  expect(plain.code).toBe("invalid");
  const ofOrder = await refused(save({ ...PROJECT, scope: "order", workstreamId: order, envName: "X", sealed: k.sealToHub({ value: VALUE }), reach: "orders" }));
  expect(ofOrder.code).toBe("invalid");
  expect(k.v.store.select("kind = 'env'", [])).toEqual([]);
  // One kept for named orders can't be made plain, unless the same save gives it to every agent.
  const id = await secret("PROD_KEY", PROJECT, { reach: "orders" });
  expect((await refused(k.call(k.ownerDevice, "vault_save", { itemId: id, secret: false }))).code).toBe("invalid");
  expect(k.v.store.get(id)!.meta).toMatchObject({ secret: true, orders: [] });
  await expect(k.call(k.ownerDevice, "vault_save", { itemId: id, reach: "some" })).rejects.toThrow("expected one of `all`, `orders`");
});

test("a lead narrows its bot's variable and names it for its open orders, and never widens it", async () => {
  const id = await secret("PROD_KEY");
  await save({ ...PROJECT, envName: "REGION", secret: false, sealed: k.sealToHub({ value: "eu" }) });
  await secret("BLOG_KEY", OTHER);
  const order = workstream(k.hub, PROJECT, "Ship the checkout").workstreamId;
  const theirs = workstream(k.hub, OTHER, "Write the post").workstreamId;
  const done = workstream(k.hub, PROJECT, "Old work", "done").workstreamId;
  await sync();

  // Naming one every agent gets changes nothing.
  expect(await share({ name: "PROD_KEY", workstreamId: order })).toMatchObject({ next: expect.stringContaining("nothing changed") });
  expect(k.v.store.get(id)!.meta.orders).toBeUndefined();

  expect(await share({ name: "PROD_KEY", ordersOnly: true })).toMatchObject({ name: "PROD_KEY", orders: [] });
  await sync();
  expect(file()).toEqual({ REGION: "eu" });
  expect(lines()).toEqual(["Kept PROD_KEY for the orders that name it"]);
  expect(await share({ name: "PROD_KEY", ordersOnly: true })).toMatchObject({ next: expect.stringContaining("nothing changed") });

  const widen = await refused(share({ name: "PROD_KEY", ordersOnly: false }));
  expect([widen.code, widen.fix]).toEqual(["forbidden", expect.stringContaining("A person gives it to every agent again")]);
  expect(k.v.store.get(id)!.meta.orders).toEqual([]);

  expect((await refused(share({ name: "REGION", ordersOnly: true }))).code).toBe("invalid");
  expect((await refused(share({ name: "BLOG_KEY", ordersOnly: true }))).code).toBe("not_found");
  expect((await refused(share({ name: "PROD_KEY", workstreamId: theirs }))).code).toBe("invalid");
  expect((await refused(share({ name: "PROD_KEY", workstreamId: done }))).code).toBe("invalid");
  expect((await refused(share({ name: "PROD_KEY", workstreamId: "W999" }))).code).toBe("invalid");
  expect((await refused(share({ name: "BLOG_KEY", workstreamId: order }))).code).toBe("not_found");
  expect((await refused(share({ name: "PROD_KEY", workstreamId: order, ordersOnly: true }))).code).toBe("invalid");
  task(7, order);
  expect((await refused(share({ name: "PROD_KEY", workstreamId: order }, agent("T7")))).code).toBe("forbidden");
  expect(k.v.store.get(id)!.meta.orders).toEqual([]);

  expect(await share({ name: "PROD_KEY", workstreamId: order })).toMatchObject({ orders: [order] });
  expect(await share({ name: "PROD_KEY", workstreamId: order })).toMatchObject({ orders: [order], next: expect.stringContaining("nothing changed") });
  await sync();
  expect(orderFile(order)).toEqual({ PROD_KEY: VALUE });
  expect(orderFile(theirs, OTHER)).toEqual({});
});

test("one shared with another bot: an order of that bot may name it, and nothing else of that bot gets it", async () => {
  const id = await secret("PROD_KEY", PROJECT, { reach: "orders", usedBy: [OTHER] });
  const mine = workstream(k.hub, PROJECT, "Ship the checkout").workstreamId;
  const theirs = workstream(k.hub, OTHER, "Write the post").workstreamId;
  await sync();
  expect([file(), file(OTHER)]).toEqual([{}, {}]);
  // Its name is still taken for the other bot: no third variable of that name slips in under it.
  expect(reaching(k.hub, OTHER).get("PROD_KEY")?.itemId).toBe(id);

  expect(await share({ name: "PROD_KEY", workstreamId: theirs }, lead(OTHER))).toMatchObject({ orders: [theirs] });
  // Its own bot's lead can't name it for the other bot's order, and the other bot's lead can't narrow or widen it.
  expect((await refused(share({ name: "PROD_KEY", workstreamId: theirs }))).code).toBe("invalid");
  expect((await refused(share({ name: "PROD_KEY", ordersOnly: true }, lead(OTHER)))).code).toBe("not_found");
  await sync();
  expect(orderFile(theirs, OTHER)).toEqual({ PROD_KEY: VALUE });
  expect(orderFile(mine)).toEqual({});
  expect([file(), file(OTHER)]).toEqual([{}, {}]);
  // Unshared, the other bot's order loses it at the next pass.
  await k.call(k.ownerDevice, "vault_save", { itemId: id, usedBy: [] });
  await sync();
  expect(orderFile(theirs, OTHER)).toEqual({});
});

test("an agent that lacks one is told its name and to ask its lead; a lead is told how to name it", async () => {
  await secret("PROD_KEY", PROJECT, { reach: "orders" });
  await secret("CI_TOKEN");
  const named = workstream(k.hub, PROJECT, "Ship the checkout").workstreamId;
  const other = workstream(k.hub, PROJECT, "Fix the footer").workstreamId;
  task(7, named);
  task(8, other);
  await share({ name: "PROD_KEY", workstreamId: named });

  const has = await call("vault_items", { kind: "env" }, agent("T7"));
  expect((has.items as { envName: string }[]).map((i) => i.envName)).toEqual(["CI_TOKEN", "PROD_KEY"]);
  expect(has.orderOnly).toBeUndefined();

  const lacks = await call("vault_items", { kind: "env" }, agent("T8"));
  expect((lacks.items as { envName: string }[]).map((i) => i.envName)).toEqual(["CI_TOKEN"]);
  expect(lacks.orderOnly).toEqual(["PROD_KEY"]);
  expect(lacks.next).toContain("tell your lead with ask_lead, by name");

  const forLead = await call("vault_items", { kind: "env" });
  expect(forLead.orderOnly).toEqual(["PROD_KEY"]);
  expect(forLead.next).toContain("vault_share with name and workstreamId");
  // Another bot's sessions aren't told of it at all.
  expect(await call("vault_items", { kind: "env" }, lead(OTHER))).toEqual({ items: [] });
  expect(JSON.stringify([has, lacks, forLead])).not.toContain(VALUE);
});

test("a lead that asks for one as an order's secret names it for that order, and the person is asked nothing", async () => {
  const id = await secret("PROD_KEY", PROJECT, { reach: "orders" });
  await secret("CI_TOKEN");
  const order = workstream(k.hub, PROJECT, "Ship the checkout").workstreamId;
  const ask = (envName: string, extra: Record<string, unknown> = {}) =>
    call("request_secret", { key: envName.toLowerCase().replace("_", "."), sink: `order:${M}:${order}`, envName, text: "for the deploy", ...extra });
  approvals(k.hub).deps.hooks.orderRefusal = async () => undefined;
  const open = () => approvals(k.hub).list({ projectRef: PROJECT, states: ["open"], limit: 50 }).length;

  const named = await ask("PROD_KEY");
  expect(named).toMatchObject({ name: "PROD_KEY", workstreamId: order, orders: [order] });
  expect(named.next).toContain("nothing was asked of the person");
  expect(open()).toBe(0);
  expect(audited(id)).toContain("named_for_order");
  await sync();
  expect(orderFile(order)).toEqual({ PROD_KEY: VALUE });
  expect(file()).toEqual({ CI_TOKEN: VALUE });

  // Any other name is asked of the person as before, and so is this one when the lead says anyway.
  expect(await ask("NEW_KEY")).toMatchObject({ state: "open" });
  expect(await ask("PROD_KEY", { key: "prod.other", anyway: true })).toMatchObject({ state: "open" });
  expect(open()).toBe(2);
  expect(JSON.stringify(named)).not.toContain(VALUE);
});
