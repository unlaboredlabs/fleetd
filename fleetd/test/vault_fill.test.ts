// `vault_fill` and `vault_filled` (src/hub/vault/calls.ts): who a fill is for comes from the browser session's own
// record; only usable items, only on their own sites, cards never; the value sealed to the hosting node; every fill
// and refusal audited; rate limits.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { decodeLeadCall } from "../src/hub/api/decode.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { events } from "../src/hub/store/events.ts";
import { onSite, registerLeadCalls } from "../src/hub/vault/calls.ts";
import { totpCode } from "../src/hub/vault/fields.ts";
import { ToolError } from "../src/shared/errors.ts";
import { browserSession, M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

let k: VaultHub;
const S = "B0123456789abcdef0123456789abcdef";
const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "t-lead", via: M };
const SEED = "JBSWY3DPEHPK3PXP";

beforeEach(async () => {
  k = vaultHub();
  await k.v.load();
  registerLeadCalls(k.hub);
  browserSession(k, S);
});
afterEach(() => k.done());

const save = (input: Record<string, unknown>, caller = k.ownerDevice) => k.call<{ item: { itemId: string } }>(caller, "vault_save", input).then((o) => o.item.itemId);
const fill = async (call: Record<string, unknown>, caller: LeadCaller = lead) =>
  (await leadCalls(k.hub).handler("vault_fill")!(caller, { op: "vault_fill", sessionId: S, ...call } as never)) as { itemId: string; label: string; auditId: number; sealed: string };
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};
const audit = () => k.hub.db.all<{ action: string; outcome: string; item_id: string; data: string }>("SELECT action, outcome, item_id, data FROM vault_audit WHERE action LIKE 'fill%' ORDER BY n");

async function shopLogin() {
  return save({ kind: "login", label: "Shop", sites: ["shop.example"], sealed: k.sealToHub({ username: "ada", password: "planted-pw-77", totp: SEED }) });
}

test("the site rule: the host or a subdomain; never a look-alike, a dotless site or a shared-hosting neighbour", () => {
  expect(onSite("shop.example", "shop.example")).toBe(true);
  expect(onSite("www.shop.example", "shop.example")).toBe(true);
  expect(onSite("shop.example.evil.test", "shop.example")).toBe(false);
  expect(onSite("evilshop.example", "shop.example")).toBe(false);
  expect(onSite("localhost", "localhost")).toBe(false);
  expect(onSite("ada.github.io", "github.io")).toBe(false);
  expect(onSite("ada.github.io", "ada.github.io")).toBe(true);
  expect(onSite("x.ada.github.io", "ada.github.io")).toBe(false);
});

test("a login fills on its site and subdomains, sealed to the hosting node; vault_filled closes its audit row once", async () => {
  const id = await shopLogin();
  const out = await fill({ item: "Shop", field: "password", page: "https://www.shop.example/signin" });
  expect(out.itemId).toBe(id);
  expect(out.label).toBe("Shop");
  expect(JSON.stringify(out)).not.toContain("planted-pw-77");
  expect(JSON.parse(k.open(out.sealed))).toEqual({ value: "planted-pw-77", sites: ["shop.example"] });
  const otp = await fill({ item: id, field: "otp", page: "https://shop.example/2fa" });
  expect(JSON.parse(k.open(otp.sealed)).value).toBe(totpCode(SEED, k.clock.now()));
  const filled = leadCalls(k.hub).handler("vault_filled")!;
  await filled(lead, { op: "vault_filled", auditId: out.auditId, ok: true, typed: true } as never);
  const again = await refused((async () => filled({ ...lead, via: "elsewhere" }, { op: "vault_filled", auditId: otp.auditId, ok: true, typed: true } as never))());
  expect(again.code).toBe("forbidden");
  const rows = audit();
  expect(rows.map((r) => [r.action, r.outcome])).toEqual([
    ["fill", "ok"],
    ["fill", "pending"],
  ]);
  expect(JSON.parse(rows[0]!.data)).toMatchObject({ label: "Shop", fields: ["password"], site: "www.shop.example", host: M, sessionId: S, typed: true });
  for (const r of rows) expect(r.data).not.toContain("planted-pw-77");
});

test("variable fills use only the browser agent's environment, in order, bot, shared precedence", async () => {
  const ask = { name: "API_KEY", field: "value", page: "https://panel.example" };
  expect(decodeLeadCall({ op: "vault_fill", sessionId: S, ...ask })).toMatchObject(ask);
  const variable = (value: string, extra: Record<string, unknown> = {}) =>
    save({ kind: "env", scope: "project", ...PROJECT, envName: ask.name, sealed: k.sealToHub({ value }), ...extra });
  await variable("private-canary", OTHER);
  expect((await refused(fill(ask))).code).toBe("not_found");
  const shared = await variable("shared-canary", { ...OTHER, envName: "SHARED", usedBy: [PROJECT] });
  expect((await fill({ ...ask, name: "SHARED" })).itemId).toBe(shared);
  await variable("own-canary", { envName: "SHARED" });
  expect(JSON.parse(k.open((await fill({ ...ask, name: "SHARED" })).sealed)).value).toBe("own-canary");
  k.hub.db.conn.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (8, ?, ?, 'open', ?)")
    .run(M, PROJECT.projectId, JSON.stringify({ workstreamId: "W8", projectRef: PROJECT, state: "open" }));
  const order = await variable("order-canary", { scope: "order", workstreamId: "W8", envName: "SHARED" });
  const sessionId = `B${"a".repeat(32)}`;
  browserSession(k, sessionId, PROJECT, { threadId: "th-task", taskId: "T8" });
  k.v.orderOfTask = (taskId) => taskId === "T8" ? "W8" : undefined;
  const request = { ...ask, name: "SHARED", sessionId };
  expect((await refused(fill(request))).code).toBe("forbidden");
  const result = await fill(request, { ...lead, threadId: "th-task", agent: { kind: "task", taskId: "T8" } });
  expect(result.itemId).toBe(order);
  expect(JSON.parse(k.open(result.sealed)).value).toBe("order-canary");
  expect(k.v.audit.get(result.auditId)).toMatchObject({ taskId: "T8", threadId: "th-task", data: { label: "SHARED", site: "panel.example", kind: "env" } });
  expect(JSON.stringify([result, audit(), events(k.hub).page(0, ["chat.activity"])])).not.toContain("-canary");
});

test("variable fills never resolve names as login labels, item ids or non-exported service tokens", async () => {
  const id = await shopLogin();
  await save({ kind: "env", scope: "project", ...PROJECT, envName: "OP_SERVICE_ACCOUNT_TOKEN", sealed: k.sealToHub({ value: "service-canary" }) });
  for (const name of ["Shop", id, "OP_SERVICE_ACCOUNT_TOKEN"]) {
    expect((await refused(fill({ name, field: "value", page: "https://shop.example" }))).code).toBe("not_found");
  }
});

test("refused: off its site, over http, a card, an unknown session, another bot's session, another machine", async () => {
  const wakes: Trigger[] = [];
  leadWakes(k.hub).trigger = (_r, t) => void wakes.push(t);
  await shopLogin();
  await save({ kind: "card", label: "Visa", sealed: k.sealToHub({ number: "4242424242424242" }) });
  expect((await refused(fill({ item: "Shop", field: "password", page: "https://shop.example.evil.test/" }))).code).toBe("forbidden");
  expect((await refused(fill({ item: "Shop", field: "password", page: "https://shop.example/", frame: "https://evil.test/frame" }))).code).toBe("forbidden");
  expect((await refused(fill({ item: "Shop", field: "password", page: "http://shop.example/" }))).code).toBe("forbidden");
  expect((await refused(fill({ item: "Visa", field: "password", page: "https://shop.example/" }))).message).toContain("purchase");
  expect((await refused(fill({ item: "Shop", field: "password", page: "https://shop.example/", sessionId: "B0123456789abcdef0123456789abcdee" }))).code).toBe("not_found");
  // The team vault fills in any project's session, but only in a session of the calling project.
  expect((await refused(fill({ item: "Shop", field: "password", page: "https://shop.example/" }, { ...lead, projectRef: OTHER }))).code).toBe("not_found");
  expect((await refused(fill({ item: "Shop", field: "password", page: "https://shop.example/" }, { ...lead, via: "builder-1" }))).code).toBe("forbidden");
  // Refusals are audited, never with a value; the third in ten minutes records Activity and wakes the lead so it tells the person itself.
  const rows = audit();
  expect(rows.filter((r) => r.action === "fill_refused").length).toBeGreaterThanOrEqual(3);
  expect(chat(k.hub).page(PROJECT, undefined, undefined, 50).messages).toEqual([]);
  const activity = events(k.hub)
    .page(0, ["chat.activity"])
    .events.map((e) => (e.data as { label: string }).label);
  expect(activity.filter((t) => t.startsWith("An agent tried to fill")).length).toBe(1);
  expect(wakes.filter((w) => w.kind === "line" && w.line === "event" && w.text.includes("tried repeatedly to fill")).length).toBe(1);
});

test("a locked vault refuses fills", async () => {
  await shopLogin();
  k.v.problem = undefined;
  (k.v.keys as unknown as { keys: unknown[] }).keys = [];
  const e = await refused(fill({ item: "Shop", field: "password", page: "https://shop.example/" }));
  expect(["vault_key_missing", "vault_locked"]).toContain(e.reason ?? "");
});
