import { afterEach, beforeEach, expect, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { requestOutcome } from "../src/hub/approvals/outcome.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { putToken } from "../src/hub/onepassword/index.ts";
import { start as startVault } from "../src/hub/vault/loops.ts";
import { totpCode } from "../src/hub/vault/fields.ts";
import { ToolError } from "../src/shared/errors.ts";
import { seal } from "../src/shared/sealed_box.ts";
import { browserSession, M, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

let k: VaultHub;
const S = "B0123456789abcdef0123456789abcdef";
/** Another browser session of the same lead: a fresh browser. */
const S2 = "B1123456789abcdef0123456789abcdef";
const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "t-lead", via: M };
const SITE = { domain: "shop.example", name: "Shop" };
const USER = "ada@shop.example";
const PASSWORD = "planted-signin-pw-41";
const CODE = "730214";
/** A login's authenticator secret as a site shows it: base32 in groups, and as its QR code's otpauth:// link. */
const SECRET = "jbsw y3dp ehpk 3pxp";
/** What the fake node got for each fill: the opened box. */
let delivered: { sink: string; requestId: string; plain: Record<string, string> }[];
/** The requests the hub woke their lead with. */
let woken: string[];

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

beforeEach(async () => {
  k = vaultHub();
  startVault(k.hub);
  await k.v.load();
  browserSession(k, S);
  browserSession(k, S2);
  delivered = [];
  woken = [];
  approvals(k.hub).deps.hub.wakeRequest = async (r) => {
    woken.push(r.requestId);
  };
  approvals(k.hub).deps.nodes.deliverSecret = async (_m, input) => {
    const plain = k.open(String(input.sealed));
    delivered.push({ sink: String(input.sink), requestId: String(input.requestId), plain: JSON.parse(plain) });
    return { fingerprint: "0badf00d" };
  };
});
afterEach(() => k.done());

const open = async (input: Record<string, unknown>, sessionId = S, caller: LeadCaller = lead) =>
  (await leadCalls(k.hub).handler("sign_in_open")!(caller, { op: "sign_in_open", sessionId, input: { site: SITE, why: "upload the build", ...input } } as never)) as {
    requestId?: string;
    state?: string;
    vault?: { itemId: string; label: string };
  };
const submit = (requestId: string, fields: Record<string, string>, save = true) =>
  k.call<{ fingerprint: string; next: string }>(k.ownerDevice, "secret_submit", { requestId, sealed: b64(seal(k.hubPub(), Buffer.from(JSON.stringify(fields)))), save });
const logins = () => k.v.store.select("kind = 'login'", []);
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ToolError || (e as { message?: string }).message) return e as Error;
    throw e;
  }
  throw new Error("expected a refusal");
};

test("no vault login: the form opens as a request sealed to the hub's key, once per session and fields", async () => {
  const opened = await open({ username: "#email", password: "#pw" });
  expect(opened.vault).toBeUndefined();
  const r = approvals(k.hub).get(opened.requestId!)!;
  expect(r.kind).toBe("secret");
  expect(r.state).toBe("open");
  expect(r.secret).toMatchObject({ key: "browser.sign_in", sink: `fill:${M}:${S}`, sealTo: b64(k.hubPub()) });
  expect(r.secureInput).toMatchObject({ label: "Sign in to Shop", site: SITE, target: "#email", sessionId: S, signIn: { fields: ["username", "password"] } });
  expect(r.text).toBe("Sign in to Shop (shop.example): upload the build");
  // Asked again while it is open: the same card.
  expect((await open({ username: "#email", password: "#pw" })).requestId).toBe(opened.requestId!);
  // No field: refused before anything opens.
  expect((await refused(open({}))).message).toContain("at least one field");
});

test("a page of a service fleetd connects opens no form: the lead hears of its Connect button, a task tells its lead", async () => {
  const google = { site: { domain: "accounts.google.com", name: "Google" }, username: "#identifierId" };
  const forLead = (await refused(open(google))) as ToolError;
  expect(forLead.message).toContain("no password");
  expect(forLead.fix).toContain('"kind":"ask","connect":"google"');
  const forTask = (await refused(open({ ...google, site: { domain: "www.notion.so", name: "Notion" } }, S, { ...lead, agent: { kind: "task" } as never }))) as ToolError;
  expect(forTask.fix).toContain("ask_lead");
  expect(forTask.fix).toContain("Connect Notion");
  mcpServers(k.hub).put({ scope: { kind: "global" }, name: "google", enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: "https://workspace.google.com/" }, provider: "composio", oauth: { status: "connected", issuer: "https://accounts.google.com" }, updatedAt: new Date(0).toISOString() } as never);
  expect(((await refused(open(google))) as ToolError).fix).toContain("mcp__google__*");
  expect(approvals(k.hub).list({ projectRef: PROJECT, limit: 100 })).toEqual([]);
  // Another site of a connected company's has no connection, and keeps its form.
  expect((await open({ site: { domain: "ads.google.com", name: "Google Ads" }, username: "#u" })).state).toBe("open");
});

async function importLogin(domain = SITE.domain, secret?: string) {
  const ref = "op://Fleet/Shop";
  putToken(k.hub.db, k.owner.personId, { sealedOn: [{ machineId: M, fingerprint: "abcd1234" }], savedAt: new Date(0).toISOString() });
  k.node.onepassword = {
    items: [{ ref, title: "Shop", kind: "login", vault: "Fleet", sites: [domain] }],
    read: { [ref]: { title: "Shop", sites: [`https://${domain}/login`], login: { username: USER, password: PASSWORD, totp: secret } } },
  };
  const found = await k.call<{ items: { ref: string }[] }>(k.ownerDevice, "vault_import_search", { query: SITE.domain, kinds: ["login"] });
  const imported = await k.call<{ items: { itemId: string }[] }>(k.ownerDevice, "vault_import", { refs: [found.items[0]!.ref] });
  expect(JSON.stringify({ found, imported })).not.toContain(PASSWORD);
  return imported.items[0]!.itemId;
}

test("a pick only fills requested fields, with the login’s code or a supplied code", async () => {
  const first = await open({ password: "#pw", otp: "#code" });
  const second = await open({ password: "#pw", otp: "#code" }, S2);
  const onePasswordItemId = await importLogin(SITE.domain, "JBSWY3DPEHPK3PXP");
  await submit(first.requestId!, { onePasswordItemId }, false);
  expect(delivered[0]!.plain).toEqual({ password: PASSWORD, otp: totpCode("JBSWY3DPEHPK3PXP", k.clock.now()) });
  await submit(second.requestId!, { onePasswordItemId, otp: CODE }, false);
  expect(delivered[1]!.plain).toEqual({ password: PASSWORD, otp: CODE });
});

test("a login imported for another site cannot answer a sign-in", async () => {
  const { requestId } = await open({ password: "#pw" });
  const onePasswordItemId = await importLogin("other.example");
  await expect(submit(requestId!, { onePasswordItemId }, false)).rejects.toThrow("can't fill");
  expect(delivered).toHaveLength(0);
  expect(approvals(k.hub).get(requestId!)!.state).toBe("open");
});

test("submitted with Save: filled on the node, saved as the site's login, and the next sign-in fills with no form", async () => {
  const opened = await open({ username: "#email", password: "#pw" });
  const out = await submit(opened.requestId!, { username: USER, password: PASSWORD });
  expect(out.next).toBe("Filled on shop.example; saved to the vault as Shop. The agent never sees it.");
  expect(delivered).toEqual([{ sink: `fill:${M}:${S}`, requestId: opened.requestId!, plain: { username: USER, password: PASSWORD } }]);
  const [row] = logins();
  expect(row).toMatchObject({ label: "Shop", scope: "hub", meta: { sites: ["shop.example"], fields: ["username", "password"] } });
  expect(k.v.store.open(row!)).toEqual({ username: USER, password: PASSWORD });
  const r = approvals(k.hub).get(opened.requestId!)!;
  expect(r.state).toBe("stored");
  expect(r.secureInput?.signIn?.saved).toEqual({ itemId: row!.itemId, label: "Shop" });
  expect(requestOutcome(r).outcome).toContain("saved it to the vault as Shop: the next sign-in there fills by itself");
  // Its use is logged as the person's.
  const audit = k.hub.db.all<{ action: string; person_id: string | null }>("SELECT action, person_id FROM vault_audit WHERE item_id = ?", [row!.itemId]);
  expect(audit).toEqual([{ action: "create", person_id: k.owner.personId }]);
  // The next sign-in on that site, in a fresh browser: the vault's login, no request.
  expect(await open({ username: "#email", password: "#pw" }, S2)).toEqual({ vault: { itemId: row!.itemId, label: "Shop" } });
  const opens = approvals(k.hub).list({ projectRef: PROJECT, limit: 100 }).length;
  expect(opens).toBe(1);
});

test("a code's form given the authenticator secret: the code is made from it, the secret stays on the workspace, Save adds it to the site's login, and the next code fills with no ask", async () => {
  const login = await open({ username: "#email", password: "#pw" });
  await submit(login.requestId!, { username: USER, password: PASSWORD });
  const id = logins()[0]!.itemId;
  // No secret in the vault yet: the code needs the person (the fallback).
  const code = await open({ otp: "#code" });
  expect(code.vault).toBeUndefined();
  // They leave the code blank and paste the secret instead.
  const out = await submit(code.requestId!, { otp: "", totp: SECRET });
  expect(out.next).toBe("Filled on shop.example; saved to the vault as Shop. The agent never sees it.");
  expect(delivered.at(-1)!.plain).toEqual({ otp: totpCode("JBSWY3DPEHPK3PXP", k.clock.now()) });
  // Added to the login just saved, not a second one; never the code.
  expect(logins()).toHaveLength(1);
  expect(k.v.store.open(logins()[0]!)).toEqual({ username: USER, password: PASSWORD, totp: "jbswy3dpehpk3pxp" });
  expect(logins()[0]!.meta.fields).toEqual(["username", "password", "totp"]);
  expect(requestOutcome(approvals(k.hub).get(code.requestId!)!).outcome).toContain("saved its authenticator secret to the vault in Shop: the next code there fills by itself");
  // The next code, in a fresh browser: the vault's login answers, no form.
  expect(await open({ otp: "#code" }, S2)).toEqual({ vault: { itemId: id, label: "Shop" } });
  expect(approvals(k.hub).list({ projectRef: PROJECT, states: ["open"], limit: 100 })).toHaveLength(0);
});

test("two accounts on one site: a code's secret goes into the login this session signed in with, never the other; a session that used neither saves nothing", async () => {
  const save = (label: string, username: string) =>
    k.call<{ item: { itemId: string } }>(k.ownerDevice, "vault_save", { kind: "login", label, sites: ["shop.example"], sealed: k.sealToHub({ username, password: PASSWORD }) }).then((o) => o.item.itemId);
  const ada = await save("Shop (Ada)", "ada");
  k.clock.advance(1000);
  const bo = await save("Shop (Bo)", "bo");
  // A session that signed in with neither: the code fills, but which account's secret it is can't be told.
  const blind = await open({ otp: "#code" }, S2);
  const out = await submit(blind.requestId!, { totp: SECRET });
  expect(out.next).toBe(
    "Filled on shop.example; not saved to the vault: the vault has 2 logins for shop.example and this sign-in used none of them; add the secret to the right one in the vault. The agent never sees it.",
  );
  expect(delivered.at(-1)!.plain).toEqual({ otp: totpCode("JBSWY3DPEHPK3PXP", k.clock.now()) });
  expect(logins().map((row) => row.meta.fields)).toEqual([["username", "password"], ["username", "password"]]);
  // This session filled Ada's, the older login, from the vault: her login gets the secret, Bo's stays as it was.
  await leadCalls(k.hub).handler("vault_fill")!(lead, { op: "vault_fill", sessionId: S, item: ada, field: "password", page: "https://shop.example/signin" } as never);
  const code = await open({ otp: "#code" });
  await submit(code.requestId!, { totp: SECRET });
  const byId = new Map(logins().map((row) => [row.itemId, k.v.store.open(row)]));
  expect(byId.get(ada)).toEqual({ username: "ada", password: PASSWORD, totp: "jbswy3dpehpk3pxp" });
  expect(byId.get(bo)).toEqual({ username: "bo", password: PASSWORD });
});

test("a code the node took but could not type in: stored as held, its agent told to have it filled, the person told nothing is left to do", async () => {
  const opened = await open({ otp: "#code" });
  const why = "the page shows no field for the one-time code";
  const frames: Record<string, unknown>[] = [];
  approvals(k.hub).deps.nodes.deliverSecret = async (_m, input) => (frames.push(input), { fingerprint: "0badf00d", held: why });
  const out = await submit(opened.requestId!, { otp: CODE }, false);
  // The node holds a form only for a workspace that says it reads `held`.
  expect(frames.map((f) => f.hold)).toEqual([true]);
  // Never "try again" or "tell the agent in the chat": the code is with the agent already.
  expect(out.next).toBe("The code is with the agent: shop.example's page wasn't ready for it, so fleetd kept it sealed and woke the agent to fill it in. Nothing more to do; the agent never sees it.");
  const r = approvals(k.hub).get(opened.requestId!)!;
  expect(r.state).toBe("stored");
  expect(r.secureInput?.signIn?.held).toBe(why);
  expect(woken).toEqual([opened.requestId!]);
  expect(requestOutcome(r).outcome).toBe(
    `The person entered the code for shop.example, but fleetd did not fill it: ${why}. fleetd holds it, sealed, for 10 minutes. ` +
      "Open the page that asks for it, then call request_sign_in again with the same site and fields: it is filled at once, and the person is not asked again. " +
      "You never see it; don't ask for it in the chat.",
  );
  const seen = JSON.stringify([out, r, requestOutcome(r), k.hub.db.all("SELECT * FROM events"), k.hub.db.all("SELECT data FROM vault_audit")]);
  expect(seen).not.toContain(CODE);
  // A form that did fill reads as before.
  const filled = await open({ otp: "#code" }, S2);
  approvals(k.hub).deps.nodes.deliverSecret = async () => ({ fingerprint: "0badf00d" });
  expect((await submit(filled.requestId!, { otp: CODE }, false)).next).toBe("Filled on shop.example. The agent never sees it.");
  expect(approvals(k.hub).get(filled.requestId!)!.secureInput?.signIn?.held).toBeUndefined();
});

test("no value shows in the request, its events or the lead's wake", async () => {
  const opened = await open({ username: "#email", password: "#pw" });
  await submit(opened.requestId!, { username: USER, password: PASSWORD });
  const code = await open({ otp: "#code" });
  await submit(code.requestId!, { otp: CODE });
  const seen = JSON.stringify([
    approvals(k.hub).list({ projectRef: PROJECT, limit: 100 }),
    k.hub.db.all("SELECT * FROM events"),
    k.hub.db.all("SELECT data FROM vault_audit"),
    approvals(k.hub).list({ projectRef: PROJECT, limit: 100 }).map(requestOutcome),
  ]);
  const secret = await open({ otp: "#code" }, S2);
  await submit(secret.requestId!, { totp: SECRET });
  const seen2 = JSON.stringify([approvals(k.hub).list({ projectRef: PROJECT, limit: 100 }), k.hub.db.all("SELECT * FROM events"), k.hub.db.all("SELECT data FROM vault_audit")]);
  for (const v of [USER, PASSWORD, CODE]) expect(seen).not.toContain(v);
  for (const v of ["JBSWY3DPEHPK3PXP", SECRET, totpCode("JBSWY3DPEHPK3PXP", k.clock.now())]) expect(seen2.toLowerCase()).not.toContain(v.toLowerCase());
});
