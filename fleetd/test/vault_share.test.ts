// Variables shared across bots (W1059; src/hub/vault/share.ts, share_call.ts): "Used by" from a person's device, a
// lead's vault_share with one line in each chat that Undo takes back, the precedence order > own > shared with name
// clashes shown, and request_secret naming the bot that has a variable instead of asking the person again.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { registerLeadCalls as registerRequestCalls } from "../src/hub/approvals/lead_calls.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import * as repos from "../src/hub/repos/store.ts";
import { registerLeadCalls } from "../src/hub/vault/calls.ts";
import { deliveries } from "../src/hub/vault/deliver.ts";
import { holders, holdersHint, layered, sharedLayer, usedByOf } from "../src/hub/vault/share.ts";
import type { ItemRow } from "../src/hub/vault/store.ts";
import type { ChatMessage, ProjectRef } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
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
const lines = (r: ProjectRef) => chat(k.hub).page(r, undefined, undefined, 50).messages.filter((m: ChatMessage) => m.setupChanged !== undefined);
const audit = (itemId: string) =>
  k.hub.db.all<{ action: string; data: string }>("SELECT action, data FROM vault_audit WHERE item_id = ? AND action IN ('share', 'unshare') ORDER BY n", [itemId]);
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};

test("Used by from a person's device: picked bots, then all bots, get the variable; back to this bot takes it away", async () => {
  const id = await save({ ...PROJECT, envName: "STRIPE_KEY", sealed: k.sealToHub({ value: VALUE }) });
  await sync();
  expect([file(PROJECT), file(OTHER), file(DOCS)]).toEqual([{ STRIPE_KEY: VALUE }, {}, {}]);

  const out = await k.call<{ item: { meta: { usedBy?: unknown }; version: number } }>(k.ownerDevice, "vault_save", { itemId: id, usedBy: [OTHER] });
  expect(out.item.meta.usedBy).toEqual([OTHER]);
  // Who uses it, alone, leaves its value, version and activity as they were: no "update" row.
  expect(out.item.version).toBe(1);
  expect(k.hub.db.all("SELECT 1 FROM vault_audit WHERE item_id = ? AND action = 'update'", [id])).toEqual([]);
  await sync();
  expect([file(OTHER), file(DOCS)]).toEqual([{ STRIPE_KEY: VALUE }, {}]);

  await k.call(k.ownerDevice, "vault_save", { itemId: id, usedBy: "all" });
  await sync();
  expect([file(PROJECT), file(OTHER), file(DOCS)]).toEqual([{ STRIPE_KEY: VALUE }, { STRIPE_KEY: VALUE }, { STRIPE_KEY: VALUE }]);

  // A value change keeps who uses it.
  await k.call(k.ownerDevice, "vault_save", { itemId: id, sealed: k.sealToHub({ value: "v2" }) });
  expect(k.v.store.get(id)!.meta.usedBy).toBe("all");
  await sync();
  expect(file(DOCS)).toEqual({ STRIPE_KEY: "v2" });

  await k.call(k.ownerDevice, "vault_save", { itemId: id, usedBy: [] });
  expect(k.v.store.get(id)!.meta.usedBy).toBeUndefined();
  await sync();
  expect([file(PROJECT), file(OTHER), file(DOCS)]).toEqual([{ STRIPE_KEY: "v2" }, {}, {}]);

  // Each change is in the audit: the bots it gained or lost, never the value.
  const rows = audit(id);
  expect(rows.map((r) => [r.action, JSON.parse(r.data).to])).toEqual([
    ["share", ["devbox/p2"]],
    ["share", ["*"]],
    ["unshare", ["devbox/p2"]],
    ["unshare", ["*"]],
  ]);
  for (const r of k.hub.db.all<{ data: string }>("SELECT data FROM vault_audit")) expect(r.data).not.toContain(VALUE);
});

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

test("a lead shares its own variable: both chats say so, the audit has it, the other lead is told; Undo takes it back", async () => {
  const id = await save({ ...PROJECT, envName: "STRIPE_KEY", sealed: k.sealToHub({ value: VALUE }) });
  const out = await share({ name: "STRIPE_KEY", bots: ["Blog"] });
  expect(out).toMatchObject({ name: "STRIPE_KEY", usedBy: [OTHER] });
  expect(JSON.stringify(out)).not.toContain(VALUE);
  await sync();
  expect(file(OTHER)).toEqual({ STRIPE_KEY: VALUE });

  expect(lines(PROJECT).map((m) => [m.text, m.setupChanged])).toEqual([["Shared STRIPE_KEY with Blog", { kind: "vault_shared", names: ["STRIPE_KEY"] }]]);
  expect(lines(OTHER).map((m) => m.text)).toEqual(["Shop shared STRIPE_KEY with this bot"]);
  expect(lines(DOCS)).toEqual([]);
  expect(wakes.map((w) => [w.r.projectId, (w.t as { text: string }).text])).toEqual([["p2", "Shop's lead shared STRIPE_KEY with this bot: your agents get it at their next turn."]]);
  const rows = audit(id);
  expect(rows.map((r) => [r.action, JSON.parse(r.data)])).toEqual([["share", expect.objectContaining({ to: ["devbox/p2"], via: "vault_share" })]]);

  // Undo in the other bot's chat takes it back, and marks both lines.
  const theirs = lines(OTHER)[0]!;
  expect(await k.call(k.ownerDevice, "project_setup_undo", { projectRef: OTHER, messageId: theirs.messageId })).toEqual({ ok: true });
  expect(k.v.store.get(id)!.meta.usedBy).toBeUndefined();
  expect([lines(PROJECT)[0]!.setupChanged?.undone, lines(OTHER)[0]!.setupChanged?.undone]).toEqual([true, true]);
  expect(await k.call(k.ownerDevice, "project_setup_undo", { projectRef: PROJECT, messageId: lines(PROJECT)[0]!.messageId })).toEqual({ ok: true, next: "Already undone." });
  await sync();
  expect(file(OTHER)).toEqual({});
  expect(audit(id).map((r) => r.action)).toEqual(["share", "unshare"]);
});

test("a bot's agents in its other repos get what is shared to the bot, after the checkout's own and what is shared to it", async () => {
  // Blog (p2) is the checkout of Shop's (p1) second repo: Shop's agents there read Blog's file.
  repos.attach(k.hub.db.conn, PROJECT, "cloud", OTHER);
  await save({ ...DOCS, envName: "SHARED_KEY", sealed: k.sealToHub({ value: VALUE }), usedBy: [PROJECT] });
  await save({ ...OTHER, envName: "OWN_KEY", sealed: k.sealToHub({ value: "own" }) });
  await sync();
  expect(file(OTHER)).toEqual({ OWN_KEY: "own", SHARED_KEY: VALUE });
  // Shared with all, then unshared from one other bot: Shop stays shared by name, so its checkout keeps it too.
  const at = new Date(k.clock.now()).toISOString();
  store(k.hub).projectsUpsertMany(M, [
    { machineId: M, projectId: "p4", title: "Mail", workspaceRoot: "/srv/p4", lastActivityAt: at, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as never,
  ]);
  await save({ ...DOCS, envName: "TOKEN", sealed: k.sealToHub({ value: "t" }), usedBy: "all" });
  expect(await share({ name: "TOKEN", bots: ["Mail"], unshare: true }, lead(DOCS))).toMatchObject({ usedBy: [PROJECT] });
  await sync();
  expect(file(PROJECT).TOKEN).toBe("t");
  expect(file(OTHER).TOKEN).toBe("t");
  expect(file({ machineId: M, projectId: "p4" }).TOKEN).toBeUndefined();
});

test("a lead unshares, shares with all, and is refused another bot's variable, its own bot, a task's call and unknown bots", async () => {
  await save({ ...PROJECT, envName: "TOKEN", sealed: k.sealToHub({ value: VALUE }) });
  await save({ ...OTHER, envName: "BLOG_ONLY", sealed: k.sealToHub({ value: VALUE }) });
  expect(await share({ name: "TOKEN", all: true })).toMatchObject({ usedBy: "all" });
  expect(lines(PROJECT).map((m) => m.text)).toEqual(["Shared TOKEN with all bots"]);
  // Out of all, a named bot leaves it; every other bot keeps it by name.
  expect(await share({ name: "TOKEN", bots: ["Blog"], unshare: true })).toMatchObject({ usedBy: [DOCS] });
  expect(lines(OTHER).map((m) => m.text)).toEqual(["Shop stopped sharing TOKEN with this bot"]);
  expect(await share({ name: "TOKEN", bots: ["p3"], unshare: true })).toMatchObject({ usedBy: [] });

  expect((await refused(share({ name: "BLOG_ONLY", bots: ["Docs"] }))).code).toBe("not_found");
  expect((await refused(share({ name: "TOKEN", bots: ["Shop"] }))).code).toBe("invalid");
  expect((await refused(share({ name: "TOKEN", bots: ["Nowhere"] }))).code).toBe("not_found");
  expect((await refused(share({ name: "TOKEN" }))).code).toBe("invalid");
  const task: LeadCaller = { ...lead(), agent: { kind: "task", taskId: "T7" } };
  expect((await refused(share({ name: "TOKEN", bots: ["Blog"] }, task))).code).toBe("forbidden");
});

test("request_secret for a variable another bot has asks nobody and names that bot; anyway: true asks", async () => {
  await save({ ...OTHER, envName: "STRIPE_KEY", sealed: k.sealToHub({ value: VALUE }) });
  const ask = (extra: Record<string, unknown> = {}) =>
    leadCalls(k.hub).handler("request_secret")!(lead(), { op: "request_secret", key: "stripe.key", sink: "order:devbox:W1", envName: "STRIPE_KEY", text: "to test payments", ...extra } as never);
  const out = (await ask()) as Record<string, unknown>;
  expect(out.elsewhere).toEqual([{ ...OTHER, title: "Blog" }]);
  expect(out.next).toBe(holdersHint("STRIPE_KEY", ["Blog"]));
  expect(out.requestId).toBeUndefined();
  // Once Blog shares it with Shop, nothing is elsewhere: Shop has it.
  await share({ name: "STRIPE_KEY", bots: ["Shop"] }, lead(OTHER));
  expect(holders(k.v.store.select("kind = 'env'", []), "STRIPE_KEY", PROJECT)).toEqual([]);
});

test("share.ts on rows alone: usedBy cleaned, the shared layer ordered oldest first, own over shared", () => {
  const row = (itemId: string, r: ProjectRef, createdMs: number, usedBy?: unknown): ItemRow =>
    ({ itemId, kind: "env", scope: "project", ...r, envName: "K", label: "K", meta: { secret: true, source: { kind: "typed" }, ...(usedBy !== undefined ? { usedBy } : {}) }, createdMs }) as ItemRow;
  expect(usedByOf({ usedBy: [OTHER, OTHER, { machineId: 1 } as never] })).toEqual([OTHER]);
  expect(usedByOf({})).toEqual([]);
  const a = row("Vb", OTHER, 5, "all");
  const b = row("Va", DOCS, 5, [PROJECT]);
  const c = row("Vc", DOCS, 1, [OTHER]);
  expect(sharedLayer([a, b, c], PROJECT).map((x) => x.itemId)).toEqual(["Va", "Vb"]);
  const own = row("Vown", PROJECT, 9);
  expect(layered([own], sharedLayer([a, b], PROJECT)).get("K")?.itemId).toBe("Vown");
  expect(holdersHint("K", ["Blog", "Docs"])).toContain("Blog and Docs have K");
});
