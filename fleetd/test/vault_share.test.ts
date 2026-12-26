// Variables shared across bots (W1059; src/hub/vault/share.ts, share_call.ts): "Used by" from a person's device, a
// lead's vault_share with one line in each chat that Undo takes back, the precedence order > own > shared with name
// clashes shown, and request_secret naming the bot that has a variable instead of asking the person again.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { registerLeadCalls as registerRequestCalls } from "../src/hub/approvals/lead_calls.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { registerLeadCalls } from "../src/hub/vault/calls.ts";
import { deliveries } from "../src/hub/vault/deliver.ts";
import type { ChatActivityEventData, ProjectRef } from "../src/shared/contracts.ts";
import { refusal as refused } from "./people-kit.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

const DOCS: ProjectRef = { machineId: M, projectId: "p3" };
const VALUE = "planted-share-value-never-shown";

let k: VaultHub;
let wakes: { r: ProjectRef; t: Trigger }[];
beforeEach(async () => {
  k = vaultHub();
  await k.v.load();
  const at = new Date(k.clock.now()).toISOString();
  store(k.hub).projectsUpsertMany(M, [
    { ...DOCS, title: "Docs", workspaceRoot: "/srv/p3", lastActivityAt: at, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as never,
  ]);
  registerLeadCalls(k.hub);
  registerRequestCalls(k.hub);
  wakes = [];
  leadWakes(k.hub).trigger = (r, t) => void wakes.push({ r, t });
});
afterEach(() => k.done());

const lead = (r: ProjectRef = PROJECT): LeadCaller => ({ projectRef: r, by: `lead:${r.machineId}/${r.projectId}`, agent: { kind: "lead" }, via: M });
const share = async (call: Record<string, unknown>, caller: LeadCaller = lead()) =>
  (await leadCalls(k.hub).handler("vault_share")!(caller, { op: "vault_share", ...call } as never)) as Record<string, unknown>;
const save = (input: Record<string, unknown>) =>
  k.call<{ item: { itemId: string } }>(k.ownerDevice, "vault_save", { kind: "env", scope: "project", ...input }).then((o) => o.item.itemId);
const sync = () => deliveries(k.hub).reconcile(M);
const file = (r: ProjectRef) => Object.fromEntries(k.node.projectFiles.get(r.projectId) ?? []);
const lines = (r: ProjectRef) =>
  events(k.hub)
    .page(0, ["chat.activity"])
    .events.filter((e) => e.machineId === r.machineId && e.projectId === r.projectId)
    .map((e) => e.data as ChatActivityEventData)
    .filter((d) => d.setupId !== undefined);
test("a bot that isn't the workspace's, or an order's variable, is refused", async () => {
  const id = await save({ ...PROJECT, envName: "TOKEN", sealed: k.sealToHub({ value: VALUE }) });
  const e = await refused(k.call(k.ownerDevice, "vault_save", { itemId: id, usedBy: [{ machineId: "elsewhere", projectId: "x" }] }));
  expect(e.code).toBe("not_found");
  expect(k.v.store.get(id)!.meta.usedBy).toBeUndefined();
  k.hub.db.conn
    .query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (5, ?, ?, 'open', ?)")
    .run(M, PROJECT.projectId, JSON.stringify({ workstreamId: "W5", projectRef: PROJECT, state: "open" }));
  const order = await refused(save({ ...PROJECT, scope: "order", workstreamId: "W5", envName: "ORDER_ONLY", sealed: k.sealToHub({ value: VALUE }), usedBy: "all" }));
  expect(order.code).toBe("invalid");
  expect(k.v.store.select("env_name = 'ORDER_ONLY'", [])).toEqual([]);
});

test("precedence: the bot's own over a shared one; two shared ones of a name: the older wins, and the list says which", async () => {
  const docsKey = await save({ ...DOCS, envName: "API_KEY", sealed: k.sealToHub({ value: "from-docs" }), usedBy: "all" });
  k.clock.advance(1000);
  const blogKey = await save({ ...OTHER, envName: "API_KEY", sealed: k.sealToHub({ value: "from-blog" }), usedBy: [PROJECT] });
  await sync();
  // Shop gets Docs's (made first); Blog keeps its own over Docs's.
  expect(file(PROJECT)).toEqual({ API_KEY: "from-docs" });
  expect(file(OTHER)).toEqual({ API_KEY: "from-blog" });

  const listed = await k.call<{ items: { itemId: string; shadowedBy?: string }[] }>(k.ownerDevice, "vault_list", PROJECT);
  expect(listed.items.map((i) => [i.itemId, i.shadowedBy])).toEqual(
    expect.arrayContaining([
      [docsKey, undefined],
      [blogKey, docsKey],
    ]),
  );
  const blogList = await k.call<{ items: { itemId: string; shadowedBy?: string }[] }>(k.ownerDevice, "vault_list", OTHER);
  expect(blogList.items.find((i) => i.itemId === docsKey)?.shadowedBy).toBe(blogKey);

  // Shop's own wins over both.
  await save({ ...PROJECT, envName: "API_KEY", sealed: k.sealToHub({ value: "own" }) });
  await sync();
  expect(file(PROJECT)).toEqual({ API_KEY: "own" });
});

test("a lead unshares, shares with all, and is refused another bot's variable, its own bot, a task's call and unknown bots", async () => {
  await save({ ...PROJECT, envName: "TOKEN", sealed: k.sealToHub({ value: VALUE }) });
  await save({ ...OTHER, envName: "BLOG_ONLY", sealed: k.sealToHub({ value: VALUE }) });
  expect(await share({ name: "TOKEN", all: true })).toMatchObject({ usedBy: "all" });
  expect(chat(k.hub).page(PROJECT, undefined, undefined, 50).messages).toEqual([]);
  expect(lines(PROJECT).map((d) => d.label)).toEqual(["Shared TOKEN with all bots"]);
  // Out of all, a named bot leaves it; every other bot keeps it by name.
  expect(await share({ name: "TOKEN", bots: ["Blog"], unshare: true })).toMatchObject({ usedBy: [DOCS] });
  expect(lines(OTHER).map((d) => d.label)).toEqual(["Shop stopped sharing TOKEN with this bot"]);
  expect(await share({ name: "TOKEN", bots: ["p3"], unshare: true })).toMatchObject({ usedBy: [] });

  expect((await refused(share({ name: "BLOG_ONLY", bots: ["Docs"] }))).code).toBe("not_found");
  expect((await refused(share({ name: "TOKEN", bots: ["Shop"] }))).code).toBe("invalid");
  expect((await refused(share({ name: "TOKEN", bots: ["Nowhere"] }))).code).toBe("not_found");
  expect((await refused(share({ name: "TOKEN" }))).code).toBe("invalid");
  const task: LeadCaller = { ...lead(), agent: { kind: "task", taskId: "T7" } };
  expect((await refused(share({ name: "TOKEN", bots: ["Blog"] }, task))).code).toBe("forbidden");
});

test("a person shares a variable only with bots they operate; bots that have it keep it, and taking one away asks nothing more", async () => {
  const FAR: ProjectRef = { machineId: "m2", projectId: "p9" };
  const at = new Date(k.clock.now()).toISOString();
  store(k.hub).machineUpsert({ machineId: "m2", name: "m2", nodeVersion: "1", status: "online", lastSeenAt: at, boxPubKey: k.node.pub } as never);
  store(k.hub).projectsUpsertMany("m2", [{ ...FAR, title: "Far", workspaceRoot: "/srv/p9", lastActivityAt: at, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as never]);
  // Bo operates the variable's own machine alone.
  const bo = k.device([{ role: "operate", machines: [M] }], k.member.personId, "bo-laptop");
  const id = await save({ ...PROJECT, envName: "TOKEN", sealed: k.sealToHub({ value: VALUE }) });
  const usedBy = () => k.v.store.get(id)!.meta.usedBy;
  const set = (u: unknown, as = bo) => k.call(as, "vault_save", { itemId: id, usedBy: u });
  const no = async (p: Promise<unknown>) => (({ code, message }) => [code, message])(await refused(p));
  const far = ["forbidden", "You can't share TOKEN with Far: that needs Operate on its machine."];
  const every = ["forbidden", "You can't share TOKEN with all bots: that needs Operate on every machine."];

  // A bot on that machine, never one elsewhere, never every bot; alone or with another change.
  await set([OTHER]);
  expect(await no(set([OTHER, FAR]))).toEqual(far);
  expect(await no(set("all"))).toEqual(every);
  expect(await no(k.call(bo, "vault_save", { itemId: id, secret: true, usedBy: [OTHER, FAR] }))).toEqual(far);
  expect(usedBy()).toEqual([OTHER]);
  // A new variable saved with who uses it is refused whole.
  const fresh = k.call(bo, "vault_save", { kind: "env", scope: "project", ...PROJECT, envName: "WIDE", sealed: k.sealToHub({ value: VALUE }), usedBy: "all" });
  expect((await no(fresh))[0]).toBe("forbidden");
  expect(k.v.store.select("env_name = 'WIDE'", [])).toEqual([]);

  // What someone who operates both machines shared stays as Bo changes the rest, and Bo takes any of it away.
  await set([FAR], k.ownerDevice);
  await set([OTHER, FAR]);
  expect(usedBy()).toEqual([OTHER, FAR]);
  await set([FAR]);
  await set([]);
  expect(usedBy()).toBeUndefined();
  // Out of every bot into the bots named: each had it already.
  await set("all", k.ownerDevice);
  await set([FAR]);
  expect(usedBy()).toEqual([FAR]);
  await set([]);

  // The bot's lead shares its own variable with a bot on another machine and with every bot.
  expect(await share({ name: "TOKEN", bots: ["Far"] })).toMatchObject({ usedBy: [FAR] });
  expect(await share({ name: "TOKEN", bots: ["Far"], unshare: true })).toMatchObject({ usedBy: [] });
  expect(await share({ name: "TOKEN", all: true })).toMatchObject({ usedBy: "all" });
  expect(await share({ name: "TOKEN", all: true, unshare: true })).toMatchObject({ usedBy: [] });

  // Undo of the lead's unshare gives the variable back to Far: a person's who operates Far's machine. Undo of its
  // share takes it away, which asks nothing more.
  const [shared, unshared] = lines(PROJECT).filter((d) => d.label?.endsWith("with Far"));
  const undo = (as: typeof bo, messageId: unknown) => k.call(as, "project_setup_undo", { projectRef: PROJECT, messageId });
  expect(await no(undo(bo, unshared!.setupId))).toEqual(far);
  expect(usedBy()).toBeUndefined();
  expect(await undo(k.ownerDevice, unshared!.setupId)).toEqual({ ok: true });
  expect(usedBy()).toEqual([FAR]);
  expect(await undo(bo, shared!.setupId)).toEqual({ ok: true });
  expect(usedBy()).toBeUndefined();
});
