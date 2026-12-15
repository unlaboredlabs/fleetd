// The old APIs as aliases of the vault for one release: project_env_set, request_secret's env:/file:/order: sinks
// and a project's card, which a purchase claim now carries sealed to the hosting node.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { leadWakes } from "../src/hub/api/leads.ts";
import { approvals } from "../src/hub/approvals/index.ts";
import { registerLeadCalls } from "../src/hub/approvals/lead_calls.ts";
import { chatItem } from "../src/hub/approvals/outcome.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { nodePort } from "../src/hub/link/node_port.ts";
import { answer, start as startPurchases } from "../src/hub/project_lead/purchases.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { deliveries } from "../src/hub/vault/deliver.ts";
import { dropClosed, start as startVault } from "../src/hub/vault/loops.ts";
import { seal } from "../src/shared/sealed_box.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";
import { refusal } from "./people-kit.ts";

let k: VaultHub;
beforeEach(async () => {
  k = vaultHub();
  startVault(k.hub);
  await k.v.load();
});
afterEach(() => k.done());

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const items = () => k.v.store.select("1 = 1", []);
const openOrder = (n: number, r = PROJECT) =>
  k.hub.db.conn.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (?, ?, ?, 'open', ?)")
    .run(n, r.machineId, r.projectId, JSON.stringify({ workstreamId: `W${n}`, projectRef: r, state: "open" }));

test("request_secret refuses file and env sinks outside the machine's roots before opening a form", async () => {
  const requests = approvals(k.hub);
  k.node.caps.add("secret_sink_check");
  nodePort(k.hub).request = async (machine, frame) => {
    expect(machine).toBe(M);
    expect(frame).toMatchObject({ t: "node_action", action: "secret_sink_check" });
    expect(frame).not.toHaveProperty("sealed");
    return { ok: false, message: "Outside the directories this node writes secrets in (/home/dev)." };
  };
  for (const kind of ["env", "file"]) {
    const error = await refusal(requests.requestSecret(PROJECT, { key: "service.key", sink: `${kind}:${M}:/home/other/.cache/token`, text: "Key" }));
    expect(error.code).toBe("invalid");
    expect(error.message).toContain("/home/dev");
  }
  expect(requests.listQuiet({ kind: "secret" })).toEqual([]);
  k.node.caps.delete("secret_sink_check");
  expect((await requests.requestSecret(PROJECT, { key: "service.key", sink: `file:${M}:/srv/p1/token`, text: "Key" })).state).toBe("open");
});

test("an offline machine takes no new file or env request until its path can be checked", async () => {
  const requests = approvals(k.hub);
  k.node.online = false;
  for (const kind of ["env", "file"]) {
    const error = await refusal(requests.requestSecret(PROJECT, { key: "service.key", sink: `${kind}:${M}:/work/token`, text: "Key" }));
    expect(error.code).toBe("machine_offline");
    expect(error.message).toBe(`${M} is offline, so this path can't be checked: ask again once it's back, or use an order variable.`);
  }
  expect(requests.listQuiet({ kind: "secret" })).toEqual([]);
});

test("an answer kept while offline can move before the first delivery receipt", async () => {
  const requests = approvals(k.hub);
  requests.deps.hooks.orderRefusal = async () => undefined;
  const ask = { key: "service.key", text: "Key" };
  const original = await requests.requestSecret(PROJECT, { ...ask, sink: `file:${M}:/srv/p1/token` });
  k.node.online = false;
  await k.call(k.ownerDevice, "secret_submit", { requestId: original.requestId, sealed: b64(seal(k.hubPub(), Buffer.from("planted-offline"))) });
  expect(k.hub.db.all("SELECT 1 FROM vault_deliveries")).toHaveLength(0);
  k.hub.db.conn.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (8, ?, ?, 'open', ?)")
    .run(M, PROJECT.projectId, JSON.stringify({ workstreamId: "W8", projectRef: PROJECT, state: "open" }));
  k.node.online = true;
  const retry = await requests.requestSecret(PROJECT, { ...ask, sink: `order:${M}:W8` });
  expect(retry).toMatchObject({ requestId: original.requestId, state: "stored", workstreamId: "W8" });
  await deliveries(k.hub).reconcile(M);
  expect(k.node.orderFiles.get("p1/W8")?.get("SERVICE_KEY")).toBe("planted-offline");
  expect(k.node.sinks.size).toBe(0);
});

test("an agents' Mac takes no file or env sink even without the check capability", async () => {
  store(k.hub).machineUpsert({ ...store(k.hub).machineGet(M)!, agentsMac: true });
  const requests = approvals(k.hub);
  for (const kind of ["env", "file"]) {
    const error = await refusal(requests.requestSecret(PROJECT, { key: "service.key", sink: `${kind}:${M}:/work/token`, text: "Key" }));
    expect(error.message).toContain("Mac");
  }
  expect(requests.listQuiet({ kind: "secret" })).toEqual([]);
});

test("an env sink whose key cannot name a variable needs an explicit envName before a form opens", async () => {
  const requests = approvals(k.hub);
  const ask = { key: "1password.token", sink: `env:${M}:/srv/p1/.env`, text: "Key" };
  expect((await refusal(requests.requestSecret(PROJECT, ask))).fix).toContain("envName");
  expect(requests.listQuiet({ kind: "secret" })).toEqual([]);
  expect((await requests.requestSecret(PROJECT, { ...ask, envName: "SERVICE_TOKEN" })).state).toBe("open");
});

test("only the requesting bot can move a refused answer to its open order without another form", async () => {
  const requests = approvals(k.hub);
  requests.deps.hooks.orderRefusal = async () => undefined;
  const ask = { key: "service.key", text: "Key" };
  const original = await requests.requestSecret(PROJECT, { ...ask, sink: `file:${M}:/srv/p1/token` });
  k.node.refuseSinks = "outside cmdRoots";
  await k.call(k.ownerDevice, "secret_submit", { requestId: original.requestId, sealed: b64(seal(k.hubPub(), Buffer.from("planted-reroute"))) });
  const retry = { ...ask, sink: `order:${M}:W8`, envName: "BUILDS_TOKEN" };
  expect((await requests.requestSecret(OTHER, retry)).state).toBe("open");
  expect((await refusal(requests.requestSecret(PROJECT, { ...retry, envName: "BASH_ENV" }))).code).toBe("invalid");
  k.hub.db.conn.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (8, ?, ?, 'open', ?)")
    .run(M, PROJECT.projectId, JSON.stringify({ workstreamId: "W8", projectRef: PROJECT, state: "open" }));
  registerLeadCalls(k.hub);
  const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "t", via: M };
  const result = await leadCalls(k.hub).handler("request_secret")!(lead, { op: "request_secret", ...retry });
  expect(result).toEqual({ requestId: original.requestId, state: "stored", next: expect.stringContaining("no new entry") });
  expect(requests.listQuiet({ kind: "secret", projectRef: PROJECT })).toHaveLength(1);
  const moved = requests.get(original.requestId)!;
  expect(moved).toMatchObject({ workstreamId: "W8", secret: { sink: retry.sink, envName: retry.envName } });
  expect(chatItem(moved)).not.toHaveProperty("note");
  let command;
  requests.deps.nodes.runGated = async (_machine, input) => {
    command = input;
    return { exitCode: 0, outputTail: "", timedOut: false };
  };
  const gated = await requests.gatedRun(PROJECT, { argv: ["true"], workstreamId: "W8", class: "credential", reason: "check", timeoutSec: 5, secretEnv: [{ name: "K", secretKey: ask.key }] });
  await requests.runApproved(requests.changeFrom(gated.requestId, "open", (request) => { request.state = "approved"; request.answeredBy = "human:Ada"; }));
  expect(command).toMatchObject({ secretEnv: [{ name: "K", secretKey: ask.key, envName: retry.envName }] });
  k.node.refuseSinks = undefined;
  await deliveries(k.hub).reconcile(M);
  expect(k.node.orderFiles.get("p1/W8")?.get("BUILDS_TOKEN")).toBe("planted-reroute");
  expect(k.node.sinks.size).toBe(0);
  expect(items()).toMatchObject([{ scope: "order", workstreamId: "W8", envName: "BUILDS_TOKEN" }]);
  const log = k.hub.db.all("SELECT data FROM vault_audit WHERE action = 'move' AND workstream_id = 'W8'");
  expect(log).toMatchObject([{ data: expect.stringContaining("request_secret") }]);
  expect(JSON.stringify([log, result])).not.toContain("planted-reroute");
});

test("project_env_set: plain values and secrets sealed to the hub become vault variables and reach the node", async () => {
  const sealedToHub = b64(seal(k.hubPub(), Buffer.from("planted-alias-1")));
  const out = await k.call<{ env: { name: string; kind: string; value?: string }[] }>(k.ownerDevice, "project_env_set", {
    ...PROJECT,
    set: [
      { kind: "plain", name: "REGION", value: "eu" },
      { kind: "secret", name: "API_KEY", sealed: sealedToHub },
    ],
  });
  expect(out.env.map((v) => [v.name, v.kind, v.value])).toEqual([
    ["API_KEY", "secret", undefined],
    ["REGION", "plain", "eu"],
  ]);
  expect(items().map((r) => [r.envName, r.meta.secret])).toEqual([
    ["API_KEY", true],
    ["REGION", false],
  ]);
  await deliveries(k.hub).reconcile(M);
  expect(Object.fromEntries(k.node.projectFiles.get("p1")!)).toEqual({ API_KEY: "planted-alias-1", REGION: "eu" });
  // Removing one through the old API takes it out of the vault and the node.
  await k.call(k.ownerDevice, "project_env_set", { ...PROJECT, remove: ["REGION"] });
  await deliveries(k.hub).reconcile(M);
  expect(Object.fromEntries(k.node.projectFiles.get("p1")!)).toEqual({ API_KEY: "planted-alias-1" });
  expect(items().map((r) => r.envName)).toEqual(["API_KEY"]);
});

test("request_secret names the hub's key; a value sealed to it is kept in the vault and delivered to its sink", async () => {
  const a = approvals(k.hub);
  const env = await a.requestSecret(PROJECT, { key: "stripe.key", sink: `env:${M}:/srv/p1/.env`, text: "The Stripe key" });
  expect(env.secret?.sealTo).toBe(b64(k.hubPub()));
  const out = await k.call<{ fingerprint: string }>(k.ownerDevice, "secret_submit", { requestId: env.requestId, sealed: b64(seal(k.hubPub(), Buffer.from("planted-sink-1"))) });
  expect(out.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  expect(k.node.sinks.get(`env:${M}:/srv/p1/.env`)).toBe("planted-sink-1");
  const row = items()[0]!;
  expect(row.meta.sink).toMatchObject({ kind: "env", machineId: M, path: "/srv/p1/.env", secretKey: "stripe.key" });
  expect(a.get(env.requestId)?.state).toBe("stored");
  // Asked for an order of the same bot later: the vault gives it the value, and the file keeps its own.
  a.deps.hooks.orderRefusal = async () => undefined;
  openOrder(8);
  const again = await a.requestSecret(PROJECT, { key: "stripe.key", sink: `order:${M}:W8`, text: "The Stripe key" });
  expect(again).toMatchObject({ requestId: env.requestId, state: "stored", workstreamId: "W8", secret: { sink: `order:${M}:W8`, fingerprint: out.fingerprint } });
  await deliveries(k.hub).reconcile(M);
  expect(k.node.orderFiles.get("p1/W8")?.get("STRIPE_KEY")).toBe("planted-sink-1");
  expect(k.node.sinks.get(`env:${M}:/srv/p1/.env`)).toBe("planted-sink-1");
});

test("a key answered for one order goes to the bot's next order with no new form, after the first closed; another bot is asked", async () => {
  const a = approvals(k.hub);
  // An order takes a variable while it is open, as the hub's own check says (projects/order_env.ts `refusal`).
  a.deps.hooks.orderRefusal = async (_project, order) =>
    k.hub.db.conn.query("SELECT 1 FROM workstreams WHERE 'W' || n = ? AND state = 'open'").get(order) ? undefined : `${order} is closed: its agents are done.`;
  registerLeadCalls(k.hub);
  const lead = (projectRef = PROJECT): LeadCaller => ({ projectRef, by: `lead:${M}/${projectRef.projectId}`, agent: { kind: "lead" }, threadId: "t", via: M });
  const ask = (caller: LeadCaller, call: Record<string, unknown>) =>
    leadCalls(k.hub).handler("request_secret")!(caller, { op: "request_secret", key: "cloud.api_token", text: "The builds token", ...call }) as Promise<{ requestId: string; state: string; next: string }>;
  const secrets = (r = PROJECT) => a.listQuiet({ kind: "secret", projectRef: r });
  openOrder(8);
  const first = await ask(lead(), { sink: `order:${M}:W8` });
  expect(first.state).toBe("open");
  const { fingerprint } = await k.call<{ fingerprint: string }>(k.ownerDevice, "secret_submit", { requestId: first.requestId, sealed: b64(seal(k.hubPub(), Buffer.from("planted-reuse-1"))) });
  expect(k.node.orderFiles.get("p1/W8")?.get("CLOUD_API_TOKEN")).toBe("planted-reuse-1");

  // The order closes: its node file and its deliveries go, and the vault keeps the answer, delivered nowhere.
  k.hub.db.conn.query("UPDATE workstreams SET state = 'done' WHERE n = 8").run();
  dropClosed(k.hub);
  await deliveries(k.hub).reconcile(M);
  expect(items()).toMatchObject([{ scope: "order", workstreamId: "W8", envName: "CLOUD_API_TOKEN", meta: { fingerprint } }]);
  expect(k.hub.db.all("SELECT 1 FROM vault_deliveries")).toHaveLength(0);
  expect((await refusal(ask(lead(), { sink: `order:${M}:W8` }))).message).toContain("W8 is closed");

  // Another bot's lead asks for the same key: it was never given it, so the person is asked.
  openOrder(7, OTHER);
  const other = await ask(lead(OTHER), { sink: `order:${M}:W7`, envName: "CLOUD_BUILDS_TOKEN" });
  expect(other.state).toBe("open");
  expect(secrets(OTHER)).toMatchObject([{ state: "open", secret: { sink: `order:${M}:W7` } }]);
  expect(k.node.orderFiles.get("p2/W7")).toBeUndefined();

  // The same bot's next order, under a name of its own: delivered from the vault, no form. The other bot having a
  // variable of that name changes nothing: the bot's own kept answer comes first, and only a key it was never given
  // gets the hint to have the other bot share its variable.
  await k.call(k.ownerDevice, "vault_save", { kind: "env", scope: "project", ...OTHER, envName: "CLOUD_BUILDS_TOKEN", secret: true, sealed: k.sealToHub({ value: "planted-reuse-4" }) });
  openOrder(9);
  expect(await ask(lead(), { key: "cloud.other_token", sink: `order:${M}:W9`, envName: "CLOUD_BUILDS_TOKEN" })).toMatchObject({ elsewhere: [OTHER], next: expect.stringContaining("vault_share") });
  const next = await ask(lead(), { sink: `order:${M}:W9`, envName: "CLOUD_BUILDS_TOKEN" });
  expect(next).toEqual({ requestId: first.requestId, state: "stored", next: expect.stringContaining("nothing is entered again") });
  expect(secrets()).toHaveLength(1);
  expect(secrets()[0]).toMatchObject({ state: "stored", workstreamId: "W9", secret: { sink: `order:${M}:W9`, envName: "CLOUD_BUILDS_TOKEN", fingerprint } });
  await deliveries(k.hub).reconcile(M);
  expect(k.node.orderFiles.get("p1/W9")?.get("CLOUD_BUILDS_TOKEN")).toBe("planted-reuse-1");
  const log = k.hub.db.all("SELECT data FROM vault_audit WHERE action = 'create' AND workstream_id = 'W9'");
  expect(log).toMatchObject([{ data: expect.stringContaining("request_secret") }]);
  expect(JSON.stringify([log, next, secrets()])).not.toContain("planted-reuse-1");

  // The closed order's copy has done its work: the newest answer is the open order's now.
  dropClosed(k.hub);
  expect(items().filter((row) => row.scope === "order").map((row) => [row.workstreamId, row.envName])).toEqual([["W9", "CLOUD_BUILDS_TOKEN"]]);

  // A third order while the second is open gets it too; `anyway` asks the person for a new value instead.
  openOrder(10);
  expect((await ask(lead(), { sink: `order:${M}:W10`, anyway: true })).state).toBe("open");
  expect((await ask(lead(), { sink: `order:${M}:W10` })).state).toBe("stored");
  await deliveries(k.hub).reconcile(M);
  expect(k.node.orderFiles.get("p1/W10")?.get("CLOUD_API_TOKEN")).toBe("planted-reuse-1");
  expect(k.node.orderFiles.get("p1/W9")?.get("CLOUD_BUILDS_TOKEN")).toBe("planted-reuse-1");
});

test("a kept answer the person deleted is asked for again; an order variable nobody asked for still goes with its order", async () => {
  const a = approvals(k.hub);
  a.deps.hooks.orderRefusal = async () => undefined;
  openOrder(8);
  const asked = await a.requestSecret(PROJECT, { key: "npm.token", sink: `order:${M}:W8`, text: "npm" });
  await k.call(k.ownerDevice, "secret_submit", { requestId: asked.requestId, sealed: b64(seal(k.hubPub(), Buffer.from("planted-reuse-2"))) });
  await k.call(k.ownerDevice, "vault_save", { kind: "env", scope: "order", ...PROJECT, workstreamId: "W8", envName: "BY_HAND", secret: true, sealed: k.sealToHub({ value: "planted-reuse-3" }) });
  k.hub.db.conn.query("UPDATE workstreams SET state = 'done' WHERE n = 8").run();
  dropClosed(k.hub);
  expect(items().map((row) => row.envName)).toEqual(["NPM_TOKEN"]);
  // The person takes it out of the bot's Vault: the next order's request opens a form.
  await k.call(k.ownerDevice, "vault_delete", { itemId: items()[0]!.itemId });
  dropClosed(k.hub);
  expect(k.hub.db.all("SELECT 1 FROM vault_items")).toHaveLength(0);
  openOrder(9);
  expect((await a.requestSecret(PROJECT, { key: "npm.token", sink: `order:${M}:W9`, text: "npm" })).state).toBe("open");
  expect(k.node.orderFiles.get("p1/W9")).toBeUndefined();
});

test("a sink delivery the node refuses: the lead hears why, never 'stored'; it is retried, and the lead hears when it lands", async () => {
  const wakes: string[] = [];
  leadWakes(k.hub).trigger = (_r, t) => void wakes.push(t.kind === "line" ? t.text : t.kind);
  const a = approvals(k.hub);
  const sink = `env:${M}:/srv/p1/.config/orvo/production.env`;
  const asked = await a.requestSecret(PROJECT, { key: "orvo.key", sink, text: "Orvo's key" });
  const why = "/srv/p1/.config/orvo does not exist on this machine";
  k.node.refuseSinks = why;
  const out = await k.call<{ next: string }>(k.ownerDevice, "secret_submit", { requestId: asked.requestId, sealed: b64(seal(k.hubPub(), Buffer.from("planted-orvo-1"))) });
  expect(k.node.sinks.has(sink)).toBe(false);
  expect(out.next).toContain(why);
  expect(out.next).not.toContain("delivered to its machine");
  expect(a.get(asked.requestId)?.state).toBe("stored");
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(`not delivered to ${M}: ${why}`);
  expect(wakes[0]).not.toContain("use it from its sink");

  // An approved command reading it hears the delivery failed and why, not to ask the person again.
  a.deps.nodes.runGated = async () => ({
    outputTail: "",
    timedOut: false,
    error: `secret orvo.key was never delivered to ${M}: ask the person for it once with request_secret, to sink order:${M}:<this command's order>`,
  });
  const gated = await a.gatedRun(PROJECT, { argv: ["deploy"], class: "credential", reason: "ship", timeoutSec: 60, secretEnv: [{ name: "K", secretKey: "orvo.key" }] });
  const approved = a.changeFrom(gated.requestId, "open", (r) => {
    r.state = "approved";
    r.answeredBy = "human:Ada";
  });
  await a.runApproved(approved);
  const failed = a.get(gated.requestId)!;
  expect(failed.state).toBe("failed");
  expect(failed.evidence).toContain(`delivery to ${M} failed: ${why}`);
  expect(failed.evidence).not.toContain("ask the person for it once");

  // The same refusal again is no news; once the node takes it, the lead hears it is stored.
  wakes.length = 0;
  await deliveries(k.hub).reconcile(M);
  expect(wakes).toEqual([]);
  k.node.refuseSinks = undefined;
  await deliveries(k.hub).reconcile(M);
  expect(k.node.sinks.get(sink)).toBe("planted-orvo-1");
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(`stored on ${M}`);
  expect(wakes[0]).toContain("use it from its sink");
});

test("a vault card: picked for the bot, claimed once, sealed to the hosting node; its fill closes the audit row", async () => {
  startPurchases(k.hub);
  const card = await k.call<{ item: { itemId: string } }>(k.ownerDevice, "vault_save", {
    kind: "card",
    label: "Visa (Personal)",
    sealed: k.sealToHub({ number: "4242424242424242", month: "04", year: "2031", cvc: "123", name: "Ada" }),
  });
  const ref = `vault:${card.item.itemId}`;
  // A card set aside at the upgrade can't be picked: only the team vault's cards pay.
  const bos = k.v.store.insert({ kind: "card", scope: "person", personId: k.member.personId, label: "Bo", meta: { brand: "visa", last4: "4242", source: { kind: "typed" } } }, { number: "4242424242424242" }, k.member.personId, k.clock.now());
  expect((await refusal(k.call(k.ownerDevice, "project_card_set", { ...PROJECT, card: `vault:${bos.itemId}` }))).code).toBe("invalid");
  const set = await k.call<{ card: { ref: string; label?: string } }>(k.ownerDevice, "project_card_set", { ...PROJECT, card: ref });
  expect(set.card).toMatchObject({ ref, label: "Visa (Personal) ••4242" });
  const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "t", via: M };
  const S = "B0123456789abcdef0123456789abcdef";
  const opened = (await answer(k.hub, lead, {
    op: "purchase_open",
    sessionId: S,
    page: "https://shop.example/checkout",
    purchase: { shop: { name: "Shop", domain: "shop.example" }, total: { amount: "10.00", currency: "EUR" }, items: [] },
  } as never)) as { requestId: string };
  // This test's node isn't on a link, so the hub asks rather than recording with no ask: approve it.
  await k.call(k.ownerDevice, "approval_answer", { requestId: opened.requestId, decision: "approve" });
  const claimed = (await answer(k.hub, lead, { op: "purchase_claim", requestId: opened.requestId, sessionId: S } as never)) as { sealedCard: string; card: string };
  expect(claimed.card).toBe(ref);
  expect(JSON.parse(k.open(claimed.sealedCard))).toEqual({ number: "4242424242424242", month: "04", year: "2031", cvc: "123", name: "Ada" });
  await answer(k.hub, lead, { op: "purchase_filled", requestId: opened.requestId, ok: true, typed: true, message: "filled" } as never);
  const rows = k.hub.db.all<{ action: string; outcome: string; data: string }>("SELECT action, outcome, data FROM vault_audit WHERE action = 'purchase'");
  expect(rows.map((r) => r.outcome)).toEqual(["ok"]);
  expect(JSON.parse(rows[0]!.data)).toMatchObject({ purchaseId: opened.requestId, host: M });
  // A node without the vault fill capability is refused a vault card, so it never gets one it can't fill.
  k.node.caps.delete("vault_fill");
  const again = (await answer(k.hub, lead, {
    op: "purchase_open",
    sessionId: S,
    page: "https://shop.example/checkout",
    purchase: { shop: { name: "Shop", domain: "shop.example" }, total: { amount: "5.00", currency: "EUR" }, items: [] },
  } as never)) as { requestId: string };
  await k.call(k.ownerDevice, "approval_answer", { requestId: again.requestId, decision: "approve" });
  expect((await refusal((async () => answer(k.hub, lead, { op: "purchase_claim", requestId: again.requestId, sessionId: S } as never))())).message).toContain("Update fleetd");
  expect(leadCalls(k.hub).handler("vault_fill")).toBeDefined();
});
