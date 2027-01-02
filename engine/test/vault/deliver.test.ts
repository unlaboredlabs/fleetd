import { expect, spyOn, test } from "bun:test";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { links } from "../../src/link/area.ts";
import { toHosted } from "../../src/mcp_servers/hosted.ts";
import { DELIVER_JOB, reachingOf, reconcileNow } from "../../src/vault/deliver.ts";
import { byBot, viewing } from "../../src/viewer.ts";
import { limitBot, project } from "../harness.ts";
import { until } from "../link/fixtures.ts";
import { setup, Machine, a, audit, db, deliveries, fileOf, kept, one, orderEnv, sweepDue, two, work } from "./deliver_kit.ts";

setup();

const queued = async (teamId: string, kind: string) => (await db.admin<{ data: Record<string, unknown> }[]>`select data from jobs where team_id = ${teamId} and kind = ${kind} order by due_at`).map((x) => x.data);

test("an order's variable reaches its machine through the instance that doesn't hold its link, and what the node kept is on record", async () => {
  const { t, order, forOrder, save } = await a("across");
  const m = await new Machine(t).link(0);
  expect(await t.holder("devbox")).toBe("one");
  await work(two);

  const item = await forOrder("DEPLOY_TOKEN", "tok-of-the-order-1");
  expect(await queued(t.id, DELIVER_JOB)).toEqual([{ machineId: "devbox" }]);
  expect(m.kept).toEqual([]);

  // Instance two runs the pass; the node's answer arrives at instance one, which holds the socket.
  await work(two);
  expect(m.kept).toEqual([{ sink: `order:devbox:${order}`, secretKey: "vault.env", envName: "DEPLOY_TOKEN", projectId: "p1", value: "tok-of-the-order-1" }]);
  const print = fingerprintOf("tok-of-the-order-1");
  expect(await deliveries(t.id)).toEqual([{ item_id: item.itemId, machine_id: "devbox", target: `order:p1/${order}`, version: "1", fingerprint: print, error: null }]);
  expect(await orderEnv(t.id)).toEqual([{ workstream_id: order, name: "DEPLOY_TOKEN", fingerprint: print, request_id: item.itemId }]);
  expect(await audit(t.id, "deliver")).toEqual([
    { item_id: item.itemId, machine_id: "devbox", project_id: "p1", workstream_id: order, thread_id: null, data: { label: "DEPLOY_TOKEN", kind: "env", names: ["DEPLOY_TOKEN"], host: "devbox" } },
  ]);
  expect(await queued(t.id, DELIVER_JOB)).toEqual([]);

  // A pass with nothing new asks the node nothing.
  await sweepDue(t.id);
  await work(one);
  expect(m.asked).toBe(1);

  // A new value is a new version: sent again, by whichever instance.
  await save({ itemId: item.itemId }, "tok-of-the-order-2");
  await work(one);
  expect(m.kept.at(-1)).toMatchObject({ envName: "DEPLOY_TOKEN", value: "tok-of-the-order-2" });
  expect(await deliveries(t.id)).toMatchObject([{ version: "2", fingerprint: fingerprintOf("tok-of-the-order-2"), error: null }]);

  const text = await kept(t.id);
  expect(text).not.toContain("tok-of-the-order");
  expect(text).toContain("DEPLOY_TOKEN");
});

test("a variable set aside at the upgrade reaches no order, not the one its owner started, until they move it to the project", async () => {
  const { t, owner, order, forOrder, setAside } = await a("starter");
  const m = await new Machine(t).link(0);
  await db.admin`update workstreams set data = data || '{"startedBy": {"personId": "p-owner", "name": "Ada"}}'::jsonb where team_id = ${t.id}`;
  const mine = await setAside("GH_TOKEN", "ghp-of-ada");
  await setAside("NPM_TOKEN", "npm-of-ada");
  await forOrder("NPM_TOKEN", "npm-of-the-order");
  await work(two);
  expect(m.kept.map((k) => [k.sink, k.envName, k.value])).toEqual([[`order:devbox:${order}`, "NPM_TOKEN", "npm-of-the-order"]]);
  expect((await orderEnv(t.id)).map((x) => x.name)).toEqual(["NPM_TOKEN"]);
  expect(m.calls).toEqual([]);

  // Moved, it is the project's variable: its node writes it to the project's file.
  expect(await owner.call("vault_move", { itemId: mine.itemId, machineId: "devbox", projectId: "p1" })).toMatchObject({ item: { scope: "project", envName: "GH_TOKEN", version: 2 } });
  await work(one);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p1", set: [{ name: "GH_TOKEN", secret: "ghp-of-ada" }], remove: [] }]);
  expect((await orderEnv(t.id)).map((x) => x.name)).toEqual(["NPM_TOKEN"]);
  expect(await kept(t.id)).not.toContain("-of-ada");
});

test("a bot moved to fleetd's computers with its machine still gets the variables other bots share with it, their next value too", async () => {
  const { t, owner, forProject, save } = await a("moved");
  await project(db, t.id, "devbox-two", "p3");
  await new Machine(t).link(0);
  await new Machine(t, "devbox-two").link(1);
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [{ machineId: "devbox-two", projectId: "p3" }] });
  await work(one);
  await owner.call("machine_remove", { machineId: "devbox-two" });
  const moved = { machineId: RUNNER_ID, projectId: "p3" };
  expect(await db.admin`select machine_id from projects where team_id = ${t.id} and project_id = 'p3'`).toEqual([{ machine_id: RUNNER_ID }]);
  /** What reaches the bot where it is now, as a launch there reads it: each name with its item and version. */
  const reaching = async () => [...(await one.service.db.transaction(t.id, (tx) => reachingOf(tx, moved)))].map(([name, row]) => [name, row.itemId, row.version]);
  expect(await reaching()).toEqual([["STRIPE_KEY", shared.itemId, shared.version]]);
  const next = await save({ itemId: shared.itemId }, "sk-rotated");
  expect(next.version).toBeGreaterThan(shared.version);
  expect(await reaching()).toEqual([["STRIPE_KEY", shared.itemId, next.version]]);
  // Its Used by names the bot where it is.
  expect(await db.admin`select meta::jsonb -> 'usedBy' as used_by from vault_items where team_id = ${t.id} and item_id = ${shared.itemId}`).toEqual([{ used_by: [moved] }]);
});

test("a variable shared with other bots reaches them, on another machine too, after their own; it goes when unshared", async () => {
  const { t, owner, forProject, save } = await a("shared");
  await project(db, t.id, "devbox", "p2");
  await project(db, t.id, "devbox-two", "p3");
  const m = await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  // p2 has one of its own under the name: its own wins.
  const own = await save({ kind: "env", scope: "project", machineId: "devbox", projectId: "p2", envName: "STRIPE_KEY", secret: true }, "sk-own-of-p2");
  await work(two);
  m.calls.length = 0;
  const P2 = { machineId: "devbox", projectId: "p2" };
  const P3 = { machineId: "devbox-two", projectId: "p3" };
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [P2, P3] });
  await work(one);
  expect(m.calls).toEqual([]);
  expect(other.calls).toEqual([{ op: "project_env", projectId: "p3", set: [{ name: "STRIPE_KEY", secret: "sk-of-payments" }], remove: [] }]);
  // Its own gone, p2 gets the shared one under the name.
  await owner.call("vault_delete", { itemId: own.itemId });
  await work(two);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p2", set: [{ name: "STRIPE_KEY", secret: "sk-of-payments" }], remove: [] }]);
  expect((await deliveries(t.id)).filter((d) => d.item_id === shared.itemId).map((d) => [d.machine_id, d.target])).toEqual([
    ["devbox", "project:p1"],
    ["devbox", "project:p2"],
    ["devbox-two", "project:p3"],
  ]);
  // Unshared: taken back from both, kept by its own bot.
  m.calls.length = 0;
  other.calls.length = 0;
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [] });
  await work(one);
  expect(m.calls).toEqual([{ op: "project_env", projectId: "p2", set: [], remove: ["STRIPE_KEY"] }]);
  expect(other.calls).toEqual([{ op: "project_env", projectId: "p3", set: [], remove: ["STRIPE_KEY"] }]);
  expect((await deliveries(t.id)).filter((d) => d.item_id === shared.itemId).map((d) => d.target)).toEqual(["project:p1"]);
  const text = await kept(t.id);
  for (const value of ["sk-of-payments", "sk-own-of-p2"]) expect(text).not.toContain(value);
});

test("a variable deleted with its bot is taken back from the bots it was shared with, on another machine too; one of their own under its name stays", async () => {
  const { t, owner, forProject, save } = await a("gone");
  await project(db, t.id, "devbox", "p2");
  await project(db, t.id, "devbox-two", "p3");
  const m = await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const P2 = { machineId: "devbox", projectId: "p2" };
  const P3 = { machineId: "devbox-two", projectId: "p3" };
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  const second = await forProject("MAIL_KEY", "mk-of-payments");
  for (const item of [shared, second]) await owner.call("vault_save", { itemId: item.itemId, usedBy: [P2, P3] });
  // p3 has a MAIL_KEY of its own: its own wins, and stays.
  await save({ kind: "env", scope: "project", ...P3, envName: "MAIL_KEY", secret: true }, "mk-own-of-p3");
  await work(one);
  expect(fileOf(m, "p2")).toEqual({ STRIPE_KEY: "sk-of-payments", MAIL_KEY: "mk-of-payments" });
  expect(fileOf(other, "p3")).toEqual({ STRIPE_KEY: "sk-of-payments", MAIL_KEY: "mk-own-of-p3" });

  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  await work(two);
  expect(fileOf(m, "p2")).toEqual({});
  expect(fileOf(other, "p3")).toEqual({ MAIL_KEY: "mk-own-of-p3" });
  expect((await deliveries(t.id)).map((d) => [d.machine_id, d.target])).toEqual([["devbox-two", "project:p3"]]);
  expect(await db.admin`select 1 from vault_items where team_id = ${t.id} and machine_id = 'devbox' and project_id = 'p1'`).toHaveLength(0);
  const text = await kept(t.id);
  for (const value of ["sk-of-payments", "mk-of-payments", "mk-own-of-p3"]) expect(text).not.toContain(value);
});

test("a variable deleted with its bot while a pass sends it to another bot is taken back by the next pass", async () => {
  const { t, owner, forProject } = await a("gone-meanwhile");
  await project(db, t.id, "devbox-two", "p3");
  await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  await work(one);
  // The pass has asked p3's node and waits for its answer when the bot is deleted.
  other.slowProject = "p3";
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [{ machineId: "devbox-two", projectId: "p3" }] });
  const passing = work(two);
  const resume = await until(() => other.resumeProject, "the delivery to p3");
  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  other.slowProject = undefined;
  resume();
  await passing;
  await work(two);
  expect(other.calls.map((call) => [call.set, call.remove])).toEqual([
    [[{ name: "STRIPE_KEY", secret: "sk-of-payments" }], []],
    [[], ["STRIPE_KEY"]],
  ]);
  expect(await deliveries(t.id)).toEqual([]);
});

test("a variable deleted with its bot while a pass that fails sends it to another bot is taken back by the next pass", async () => {
  const { t, owner, forProject } = await a("gone-failing");
  await project(db, t.id, "devbox-two", "p3");
  await new Machine(t).link(0);
  const other = await new Machine(t, "devbox-two").link(1);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const shared = await forProject("STRIPE_KEY", "sk-of-payments");
  await work(one);
  // The pass has asked p3's node, which keeps the variable and then answers with an error, when the bot is deleted.
  other.slowProject = "p3";
  other.failProject = "p3";
  await owner.call("vault_save", { itemId: shared.itemId, usedBy: [{ machineId: "devbox-two", projectId: "p3" }] });
  const passing = work(two);
  const resume = await until(() => other.resumeProject, "the delivery to p3");
  await one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  other.slowProject = undefined;
  resume();
  await passing;
  await work(two);
  expect(other.calls.map((call) => [call.set, call.remove])).toEqual([
    [[{ name: "STRIPE_KEY", secret: "sk-of-payments" }], []],
    [[], ["STRIPE_KEY"]],
  ]);
  expect(await deliveries(t.id)).toEqual([]);
});

test("an order's variable sent while its bot is deleted: the delete ends, and the next pass takes the variable back", async () => {
  const { t, forOrder, save } = await a("gone-order");
  const m = await new Machine(t).link(0);
  const P1 = { machineId: "devbox", projectId: "p1" };
  const item = await forOrder("DEPLOY_TOKEN", "tok-of-the-order-1");
  await work(two);
  expect(await orderEnv(t.id)).toHaveLength(1);
  // A new value: the pass has asked the node and waits for its answer.
  m.slowTake = true;
  await save({ itemId: item.itemId }, "tok-of-the-order-2");
  const passing = work(two);
  const resume = await until(() => m.resumeTake, "the delivery of the order's variable");
  // The bot's delete has taken the order's rows and waits before its items: another transaction holds its orders.
  const [held, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const holder = db.admin.begin(async (tx) => {
    await tx`select 1 from workstreams where team_id = ${t.id} and machine_id = 'devbox' and project_id = 'p1' for update`;
    held.resolve();
    await release.promise;
  });
  await held.promise;
  const erasing = one.service.db.transaction(t.id, async (tx) => {
    await erase(tx, STAND_INS.erasing, P1);
    await projectForget(tx, P1);
  });
  const waiting = (n: number) => until(async () => (await db.admin`
    select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length >= n, `${n} transactions waiting on locks`);
  try {
    await waiting(1);
    // The node answers: the pass records what it kept, waiting for the delete where their rows meet.
    m.slowTake = false;
    resume();
    await waiting(2);
  } finally {
    release.resolve();
  }
  await Promise.all([holder, erasing, passing]);
  await work(two);
  expect(m.calls.filter((call) => call.op === "order_env_drop").map((call) => call.name)).toEqual(["DEPLOY_TOKEN"]);
  expect(await orderEnv(t.id)).toEqual([]);
  expect(await deliveries(t.id)).toEqual([]);
}, 20_000);

test("a limited bot's variable shared with an open bot stays on record through that bot's launches, and is taken back when no longer shared", async () => {
  const { t, owner, save } = await a("limitedshare");
  const [open, limited] = [{ machineId: "devbox", projectId: "p1" }, { machineId: "devbox", projectId: "p2" }];
  await project(db, t.id, "devbox", "p2");
  const m = await new Machine(t).link(0);
  const { itemId } = await save({ kind: "env", scope: "project", ...limited, envName: "SHARED", secret: true }, "made-up-shared-value");
  await owner.call("vault_save", { itemId, usedBy: [open] });
  await work(one);
  expect(fileOf(m, "p1")).toEqual({ SHARED: "made-up-shared-value" });
  await limitBot(db, t.id, limited, ["p-owner"], false);
  const before = await deliveries(t.id);
  const calls = m.calls.length;
  // As a launch of the open bot's agent does it: for that bot, which doesn't see the limited one's rows.
  await viewing(byBot(open), () => reconcileNow({ service: one.service, team: t.id, clock: one.service.clock } as never, open, 5));
  expect(await deliveries(t.id)).toEqual(before);
  expect(m.calls.length).toBe(calls);
  await owner.call("vault_save", { itemId, usedBy: [] });
  await work(one);
  expect(fileOf(m, "p1")).toEqual({});
});

test("a workspace server's key stays on fleetd's computers for a limited bot's agent there while another bot's agent starts", async () => {
  const { t } = await a("limitedkey");
  const limited = { machineId: "devbox", projectId: "p2" };
  const { workstreamId } = await project(db, t.id, limited.machineId, limited.projectId);
  const asked: unknown[] = [];
  const node = spyOn(links(one.service), "request").mockImplementation((async (_team: string, machineId: string, frame: { call?: unknown }) => {
    // Only the keys: the bot's lead may start meanwhile.
    if ((frame.call as { op?: string } | undefined)?.op === "mcp_secrets") asked.push([machineId, frame.call]);
    return { result: { ok: { kind: "mcp_secrets", secrets: [] } } };
  }) as never);
  const print = fingerprintOf("made-up-key");
  const sealedOn = ["devbox", RUNNER_ID].map((machineId) => ({ machineId, fingerprint: print }));
  const scope = { kind: "global" };
  const server = { scope, name: "crm", roles: { lead: true, writers: true, reviewers: true }, projects: [limited], enabled: true, transport: { type: "http", url: "https://crm.example/mcp" }, headers: [{ name: "X-Key", kind: "secret", sealedOn }], updatedAt: "2031-05-06T07:08:09.000Z" };
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`insert into mcp_servers (machine_id, project_id, name, data) values ('', '', 'crm', ${server}::jsonb)`;
    await tx`insert into vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms) values ('key/crm/header/X-Key', ${RUNNER_ID}, 'carried:devbox/p1', 0, ${print}, 1)`;
    const threadRef = { machineId: RUNNER_ID, threadId: "th-limited" };
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values (${limited.machineId}, ${limited.projectId}, ${workstreamId}, 'running', ${threadRef.threadId}, ${{ taskId: "T1", workstreamId, projectRef: limited, kind: "write", state: "running", title: "its agent", threadRef }}::jsonb)`;
  });
  await limitBot(db, t.id, limited, ["p-owner"], false);
  await viewing(byBot({ machineId: "devbox", projectId: "p1" }), () => toHosted(one.service, t.id));
  expect(asked).toEqual([]);
  expect((await deliveries(t.id)).map((d) => d.item_id)).toEqual(["key/crm/header/X-Key"]);
  // Its agent over, the key goes, whoever starts next.
  await db.admin`update tasks set state = 'done' where team_id = ${t.id}`;
  await viewing(byBot({ machineId: "devbox", projectId: "p1" }), () => toHosted(one.service, t.id));
  expect(asked).toEqual([[RUNNER_ID, { op: "mcp_secrets", scope, server: "crm", set: [], keep: [] }]]);
  expect(await deliveries(t.id)).toEqual([]);
  node.mockRestore();
});
