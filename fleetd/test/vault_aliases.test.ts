// The old APIs as aliases of the vault for one release: project_env_set, request_secret's env:/file:/order: sinks
// and a project's card, which a purchase claim now carries sealed to the hosting node.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { leadWakes } from "../src/hub/api/leads.ts";
import { approvals } from "../src/hub/approvals/index.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { answer, start as startPurchases } from "../src/hub/project_lead/purchases.ts";
import { deliveries } from "../src/hub/vault/deliver.ts";
import { start as startVault } from "../src/hub/vault/loops.ts";
import { seal } from "../src/shared/sealed_box.ts";
import { M, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";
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
