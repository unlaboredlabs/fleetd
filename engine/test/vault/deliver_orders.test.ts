import { expect, test } from "bun:test";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { LEAD_CALLS } from "../../src/chat/lead_calls.ts";
import { OPS } from "../../src/leads/calls.ts";
import { launch } from "../../src/tasks/executor/sessions.ts";
import { closeOrder } from "../../src/orders/workstreams.ts";
import { erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { readForRun } from "../../src/vault/approved.ts";
import { DELIVER_JOB } from "../../src/vault/deliver.ts";
import { byBot, byPerson, viewing } from "../../src/viewer.ts";
import { limitBot, mcpClient, project } from "../harness.ts";
import { clock, until } from "../link/fixtures.ts";
import { setup, Machine, a, audit, db, deliveries, fileOf, kept, leadOf, one, orderEnv, sweepDue, two, work } from "./deliver_kit.ts";

setup();

type Client = Awaited<ReturnType<typeof mcpClient>>;
/** The team's jobs and leases as the jobs loop left them, for the log of a delivery that didn't happen. */
async function loopState(teamId: string): Promise<string> {
  const jobs = await db.admin`select kind, data, attempts, round(extract(epoch from due_at - now()) * 1000) as due_ms,
      round(extract(epoch from leased_until - now()) * 1000) as leased_ms from jobs where team_id = ${teamId} order by due_at`;
  const leases = await db.admin`select name, holder, round(extract(epoch from expires_at - now()) * 1000) as expires_ms from leases where team_id = ${teamId}`;
  return JSON.stringify({ jobs, leases });
}

test("a rotated variable the node kept, in a step another variable failed, is taken back once its bot is deleted", async () => {
  const { t, owner, forProject, save } = await a("kept-then-refused");
  const theirs = (await project(db, t.id, "devbox-two", "p3")).workstreamId;
  const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
  await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${JSON.stringify(brief)}::jsonb) where team_id = ${t.id}`;
  await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const usedBy = [{ machineId: "devbox-two", projectId: "p3" }];
  const prod = await forProject("PROD_KEY", "prod-made-up-1", { reach: "orders" });
  await owner.call("vault_save", { itemId: prod.itemId, usedBy });
  await OPS.vault_share!(one.service, t.id, leadOf("p3", "devbox-two"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs });
  await work(one);
  // The node keeps the new value of the first variable and refuses the second one.
  other.refuseName = "BIG";
  const big = await forProject("BIG", "big", { reach: "orders" });
  // Made after the first one, so asked for after it (shared variables go oldest first).
  await db.admin`update vault_items set created_ms = created_ms + 1 where team_id = ${t.id} and item_id = ${big.itemId}`;
  await owner.call("vault_save", { itemId: big.itemId, usedBy });
  await OPS.vault_share!(one.service, t.id, leadOf("p3", "devbox-two"), { op: "vault_share", name: "BIG", workstreamId: theirs });
  await save({ itemId: prod.itemId }, "prod-made-up-2");
  await work(two);
  expect(other.file.get("PROD_KEY")).toBe("prod-made-up-2");
  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  other.refuseName = undefined;
  await work(two);
  expect([...other.file.keys()]).toEqual([]);
  expect(await db.admin`select item_id from vault_deliveries where team_id = ${t.id} and machine_id = 'devbox-two'`).toEqual([]);
}, 60_000);

test("a deleted bot's variables are taken back from a repo's checkout another bot still holds, its order's too when the sweep runs before the pass", async () => {
  const { t, order, forProject, forOrder } = await a("gone-checkout");
  for (const p of ["p2", "repo"]) await project(db, t.id, "devbox", p);
  for (const holder of ["p1", "p2"]) {
    await one.service.db.transaction(t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', ${holder}, 'r', 'devbox', 'repo', ${`github.com/a/${holder}`})`);
  }
  const machine = await new Machine(t).link(0);
  await forProject("TOKEN", "tok-of-p1");
  await forOrder("ORDER_TOKEN", "tok-of-order");
  await work(one);
  expect(fileOf(machine, "repo")).toEqual({ TOKEN: "tok-of-p1" });
  expect((await deliveries(t.id)).map((d) => d.target)).toContain(`order:repo/${order}`);

  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, { machineId: "devbox", projectId: "p1" });
    await projectForget(tx, { machineId: "devbox", projectId: "p1" });
  });
  // The sweep first, the machine's pass after it.
  await db.admin`update jobs set due_at = now() + interval '1 hour' where team_id = ${t.id} and kind = ${DELIVER_JOB}`;
  await sweepDue(t.id);
  while ((await one.jobs()) > 0);
  await work(one);
  expect(fileOf(machine, "repo")).toEqual({});
  expect(machine.calls.filter((call) => call.op === "order_env_drop").map((call) => [call.projectId, call.orderId, call.name])).toEqual([["repo", order, "ORDER_TOKEN"]]);
  expect(await deliveries(t.id)).toEqual([]);
});

test("a variable that goes with its removed machine is taken back from the bot on another machine it was shared with; that bot's own stays", async () => {
  const { t, owner, forProject, save } = await a("machine-gone");
  await project(db, t.id, "devbox-two", "p3");
  await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P3 = { machineId: "devbox-two", projectId: "p3" };
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [P3] });
  await save({ kind: "env", scope: "project", ...P3, envName: "MAIL_KEY", secret: true }, "mk-own-of-p3");
  await work(one);
  expect(fileOf(other, "p3")).toEqual({ STRIPE_KEY: "sk-of-payments", MAIL_KEY: "mk-own-of-p3" });

  // devbox no longer has p1, so the bot doesn't move off it: its variable is still the machine's when it is removed.
  await one.service.db.transaction(t.id, (tx) => projectForget(tx, { machineId: "devbox", projectId: "p1" }));
  await owner.call("machine_remove", { machineId: "devbox" });
  await work(two);
  expect(fileOf(other, "p3")).toEqual({ MAIL_KEY: "mk-own-of-p3" });
  expect((await deliveries(t.id)).map((d) => [d.machine_id, d.target])).toEqual([["devbox-two", "project:p3"]]);
  expect(await db.admin`select 1 from vault_items where team_id = ${t.id} and machine_id = 'devbox'`).toHaveLength(0);
});

test("a slow owner's checkout cannot block a shared variable at another bot's linked launch", async () => {
  const { t, forProject } = await a("shared-launch");
  await project(db, t.id, "devbox", "p2");
  const machine = await new Machine(t).link(0);
  machine.slowProject = "p1";
  await forProject("SHARED_TOKEN", crypto.randomUUID());
  const caller = { projectRef: { machineId: "devbox", projectId: "p1" }, by: "lead:devbox/p1", agent: { kind: "lead" }, via: "devbox" } as const;
  await OPS.vault_share!(one.service, t.id, caller, { op: "vault_share", name: "SHARED_TOKEN", bots: ["p2"] });
  const input = { projectId: "p2", prompt: "Check the shared variable", profile: "high", runtimeMode: "full-access", clientRequestId: "recipient" } as const;
  const owner = launch(two.service, t.id, "devbox", { ...input, projectId: "p1", clientRequestId: "owner" }, { isTask: true });
  const resume = await until(() => machine.resumeProject, "the owner's delivery");
  try {
    await launch(one.service, t.id, "devbox", input, { isTask: true });
    expect(machine.launches[0]?.kept).toContain("SHARED_TOKEN");
  } finally {
    machine.slowProject = undefined;
    resume();
    await owner;
  }
  await work(two);
  expect((await deliveries(t.id)).map((row) => row.target)).toEqual(["project:p1", "project:p2"]);
});

test("a repo's checkout two bots of the machine hold gets both bots' variables, the first bot's over the second's", async () => {
  const { t, forProject } = await a("held-checkout");
  for (const p of ["p2", "p3", "repo"]) await project(db, t.id, "devbox", p);
  // p3 holds no checkout here but its own, and p2's of another machine is none of this one's.
  for (const [holder, on, checkout] of [["p1", "devbox", "repo"], ["p2", "devbox", "repo"], ["p2", "elsewhere", "p3"], ["p3", "devbox", "p3"]]) {
    await one.service.db.transaction(t.id, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('devbox', ${holder!}, ${`r-${on}`}, ${on!}, ${checkout!}, ${`github.com/a/${holder}-${on}`})`);
  }
  const machine = await new Machine(t).link(0);
  await forProject("TOKEN", "tok-of-p1");
  await forProject("TOKEN", "tok-of-p2", { projectId: "p2" });
  await forProject("OTHER", "other-of-p2", { projectId: "p2" });
  await launch(one.service, t.id, "devbox", { projectId: "repo", prompt: "Look", profile: "high", runtimeMode: "full-access", clientRequestId: "held" }, { isTask: true });
  await launch(one.service, t.id, "devbox", { projectId: "p3", prompt: "Look", profile: "high", runtimeMode: "full-access", clientRequestId: "own" }, { isTask: true });
  const got = (projectId: string) =>
    Object.fromEntries(machine.calls.filter((c) => c.op === "project_env" && c.projectId === projectId).flatMap((c) => (c.set as { name: string; secret: string }[]).map((v) => [v.name, v.secret])));
  expect(got("repo")).toEqual({ TOKEN: "tok-of-p1", OTHER: "other-of-p2" });
  expect(got("p3")).toEqual({});
});

test("two teams whose machines and orders share their names each get their own, from either instance", async () => {
  const [x, y] = [await a("team-x"), await a("team-y")];
  const [mx, my] = [await new Machine(x.t).link(0), await new Machine(y.t).link(1)];
  expect(x.order).toBe(y.order);
  await x.forOrder("TOKEN", "tok-of-x");
  await y.forOrder("TOKEN", "tok-of-y");
  // One instance runs both teams' passes: x's machine is linked to it, y's to the other.
  await work(one);
  if (my.kept.length === 0) console.error(`team-y's delivery didn't run: ${await loopState(y.t.id)}`);
  expect(mx.kept.map((k) => k.value)).toEqual(["tok-of-x"]);
  expect(my.kept.map((k) => k.value)).toEqual(["tok-of-y"]);
  expect((await deliveries(x.t.id)).map((d) => d.fingerprint)).toEqual([fingerprintOf("tok-of-x")]);
  expect((await deliveries(y.t.id)).map((d) => d.fingerprint)).toEqual([fingerprintOf("tok-of-y")]);
  // Neither sees the other's deliveries in its activity.
  const seen = async (as: Client) => (await as.call<{ entries: { action: string; data: { host?: string } }[] }>("vault_audit", { machineId: "devbox", projectId: "p1" })).entries.filter((e) => e.action === "deliver");
  expect(await seen(x.owner)).toHaveLength(1);
  expect(await seen(y.owner)).toHaveLength(1);
  expect(await kept(x.t.id)).not.toContain("tok-of-");
});
/** One more open order of a bot, with its brief. */
async function anotherOrder(teamId: string, projectId: string, machineId = "devbox"): Promise<string> {
  const { workstreamId } = await project(db, teamId, machineId, projectId);
  const brief = { goal: "Ship it", why: "", pointers: [], constraints: [], doneWhen: ["It ships"] };
  await db.admin`update workstreams set data = jsonb_set(data, '{brief}', ${JSON.stringify(brief)}::jsonb) where team_id = ${teamId} and n = ${Number(workstreamId.slice(1))}`;
  return workstreamId;
}
const ordersOfItem = async (as: Client, itemId: string) => (await as.call<{ item: { meta: { orders?: string[] } } }>("vault_get", { itemId })).item.meta.orders;
const inFile = (m: Machine, projectId: string, name: string) =>
  m.calls.filter((c) => c.op === "project_env" && c.projectId === projectId).reduce((has, c) => ((c.set as { name: string }[]).some((s) => s.name === name) ? true : (c.remove as string[]).includes(name) ? false : has), false);

test("a bot's variable kept for the orders that name it is in no agent's file; the order that names it gets it, and closing the order takes it back", async () => {
  const { t, owner, order, forProject } = await a("named");
  const other = await anotherOrder(t.id, "p1");
  const m = await new Machine(t).link(0);
  await forProject("CI_TOKEN", "ci-made-up-1");
  const prod = await forProject("PROD_KEY", "prod-made-up-1", { reach: "orders" });
  await work(two);
  // The bot's file holds what every agent gets, and nothing else; no order's file holds anything.
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [{ name: "CI_TOKEN", secret: "ci-made-up-1" }], remove: [] }]);
  expect(m.kept).toEqual([]);
  expect(await ordersOfItem(owner, prod.itemId)).toEqual([]);

  // Its lead names it for one order: that order's file gets it, the other order's and the bot's don't.
  const named = await OPS.vault_share!(one.service, t.id, leadOf("p1"), { op: "vault_share", name: "PROD_KEY", workstreamId: order });
  expect(named).toMatchObject({ name: "PROD_KEY", workstreamId: order, orders: [order] });
  await work(one);
  expect(m.kept).toEqual([{ sink: `order:devbox:${order}`, secretKey: "vault.env", envName: "PROD_KEY", projectId: "p1", value: "prod-made-up-1" }]);
  expect(inFile(m, "p1", "PROD_KEY")).toBe(false);
  expect((await deliveries(t.id)).filter((d) => d.item_id === prod.itemId).map((d) => d.target)).toEqual([`order:p1/${order}`]);
  expect((await orderEnv(t.id)).map((x) => [x.workstream_id, x.name])).toEqual([[order, "PROD_KEY"]]);
  expect(JSON.stringify(m.kept)).not.toContain(other);

  // Asked for as the other order's variable, it is named for that order instead: nobody is asked for a value the Vault
  // has. With `anyway` the person is asked, as for any new variable.
  const asked = await LEAD_CALLS.request_secret!(two.service, t.id, leadOf("p1"), { key: "prod.key", envName: "PROD_KEY", sink: `order:devbox:${other}`, text: "The production key" });
  expect(asked).toMatchObject({ name: "PROD_KEY", workstreamId: other, orders: [order, other] });
  expect(String(asked.next)).toStartWith("PROD_KEY is in this bot's Vault already, kept for the orders that name it, so nothing was asked of the person.");
  expect(await db.admin`select 1 from requests where team_id = ${t.id}`).toHaveLength(0);
  await work(two);
  expect(m.kept.map((k) => [k.sink, k.envName])).toEqual([[`order:devbox:${order}`, "PROD_KEY"], [`order:devbox:${other}`, "PROD_KEY"]]);
  expect((await audit(t.id, "named_for_order")).map((x) => [x.workstream_id, x.data.via])).toEqual([[order, "vault_share"], [other, "vault_share"]]);

  // The order closes: its node forgets it, the variable no longer lists the order, and no agent has it.
  m.calls.length = 0;
  expect((await one.service.db.transaction(t.id, (tx) => closeOrder(tx, clock, { machineId: "devbox", projectId: "p1" }, order, "Shipped", "lead:devbox/p1"))).state).toBe("done");
  await until(async () => (await orderEnv(t.id)).every((x) => x.workstream_id === other), "the closed order's variable dropped");
  expect(m.calls).toEqual([{ op: "order_env_drop", projectId: "p1", orderId: order }]);
  await sweepDue(t.id);
  await work(two);
  expect((await deliveries(t.id)).filter((d) => d.item_id === prod.itemId).map((d) => d.target)).toEqual([`order:p1/${other}`]);
  expect(await ordersOfItem(owner, prod.itemId)).toEqual([other]);
  // Opened again, it doesn't get it back by itself.
  await one.service.db.transaction(t.id, (tx) => tx`update workstreams set state = 'open', data = jsonb_set(data, '{state}', '"open"') where n = ${Number(order.slice(1))}`);
  await sweepDue(t.id);
  await work(one);
  expect(m.kept).toHaveLength(2);
  expect(await kept(t.id)).not.toContain("-made-up-");
});

test("a variable a person keeps for named orders leaves the bot's file at the next pass, and comes back when they give it to every agent; a bot with none gets what it always got", async () => {
  const { t, owner, forProject, save } = await a("narrowed");
  const m = await new Machine(t).link(0);
  const token = await forProject("CI_TOKEN", "ci-made-up-2");
  await save({ kind: "env", scope: "project", machineId: "devbox", projectId: "p1", envName: "REGION", secret: false }, "eu-west");
  await work(two);
  // No variable kept for named orders: the bot's file is every variable of the bot, as before.
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [{ name: "CI_TOKEN", secret: "ci-made-up-2" }, { name: "REGION", plain: "eu-west" }], remove: [] }]);
  expect(await ordersOfItem(owner, token.itemId)).toBeUndefined();

  // Narrowed: only who gets it changed, so its version stays, and the line leaves the file.
  m.calls.length = 0;
  const narrowed = await save({ itemId: token.itemId, reach: "orders" });
  expect(narrowed.version).toBe(token.version);
  await work(one);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [], remove: ["CI_TOKEN"] }]);
  expect((await deliveries(t.id)).filter((d) => d.item_id === token.itemId)).toEqual([]);

  // A lead can't give it back to every agent; a person can.
  await expect(OPS.vault_share!(one.service, t.id, leadOf("p1"), { op: "vault_share", name: "CI_TOKEN", ordersOnly: false } as never)).rejects.toThrow("A lead can't give CI_TOKEN to every agent.");
  m.calls.length = 0;
  await save({ itemId: token.itemId, reach: "all" });
  await work(two);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [{ name: "CI_TOKEN", secret: "ci-made-up-2" }], remove: [] }]);
  expect(await ordersOfItem(owner, token.itemId)).toBeUndefined();
  expect((await audit(t.id, "kept_for_orders")).map((x) => x.item_id)).toEqual([token.itemId]);
  expect((await audit(t.id, "for_every_agent")).map((x) => x.item_id)).toEqual([token.itemId]);
});

test("a variable kept for named orders and shared with another bot reaches that bot only through an order of its own that names it", async () => {
  const { t, owner, order, forProject } = await a("named-shared");
  const theirs = (await project(db, t.id, "devbox", "p2")).workstreamId;
  const m = await new Machine(t).link(0);
  const prod = await forProject("PROD_KEY", "prod-made-up-3", { reach: "orders" });
  await owner.call("vault_save", { itemId: prod.itemId, usedBy: [{ machineId: "devbox", projectId: "p2" }] });
  await work(two);
  expect(m.calls.filter((c) => c.op === "project_env" && (c.set as unknown[]).length > 0)).toEqual([]);
  expect(m.kept).toEqual([]);

  // The other bot's lead names it for its own order; it can't name it for an order of the first bot, or narrow or widen it.
  await expect(OPS.vault_share!(one.service, t.id, leadOf("p2"), { op: "vault_share", name: "PROD_KEY", workstreamId: order })).rejects.toThrow(`${order} is no open order of this bot.`);
  await expect(OPS.vault_share!(one.service, t.id, leadOf("p2"), { op: "vault_share", name: "PROD_KEY", ordersOnly: true } as never)).rejects.toThrow("This bot has no variable PROD_KEY of its own.");
  await OPS.vault_share!(one.service, t.id, leadOf("p2"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs });
  await work(one);
  expect(m.kept).toEqual([{ sink: `order:devbox:${theirs}`, secretKey: "vault.env", envName: "PROD_KEY", projectId: "p2", value: "prod-made-up-3" }]);
  expect(await ordersOfItem(owner, prod.itemId)).toEqual([theirs]);
  expect(await kept(t.id)).not.toContain("-made-up-");
});

test("a limited bot's variable kept for named orders and shared with another bot is named by that bot's lead for its own order, and read for its approved command", async () => {
  const { t, owner, order, forProject } = await a("named-limited");
  const [limited, open] = [{ machineId: "devbox", projectId: "p1" }, { machineId: "devbox", projectId: "p2" }];
  const theirs = (await project(db, t.id, "devbox", "p2")).workstreamId;
  const m = await new Machine(t).link(0);
  const prod = await forProject("PROD_KEY", "prod-made-up-4", { reach: "orders" });
  await owner.call("vault_save", { itemId: prod.itemId, usedBy: "all" });
  await OPS.vault_share!(one.service, t.id, leadOf("p1"), { op: "vault_share", name: "PROD_KEY", workstreamId: order });
  await limitBot(db, t.id, limited, ["p-owner"], false);

  // As its lead's own call runs: for that bot, which doesn't see the limited one's rows, nor hears of its orders.
  const name = () => viewing(byBot(open), () => OPS.vault_share!(one.service, t.id, leadOf("p2"), { op: "vault_share", name: "PROD_KEY", workstreamId: theirs }));
  const answers = [await name(), await name()];
  expect(answers.map((x) => x!.orders)).toEqual([[theirs], [theirs]]);
  expect(JSON.stringify(answers)).not.toMatch(new RegExp(`p1|${order}\\b`));
  await work(one);
  expect(m.kept.filter((k) => k.sink === `order:devbox:${theirs}`).map((k) => k.value)).toEqual(["prod-made-up-4"]);
  expect((await ordersOfItem(owner, prod.itemId))?.sort()).toEqual([order, theirs].sort());
  const read = () => one.service.db.transaction(t.id, (tx) => readForRun({ tx, clock, service: one.service }, { project: open, machineId: "devbox" }, "PROD_KEY"));
  expect(await viewing(byPerson("p-stranger"), read)).toBe("prod-made-up-4");
});
