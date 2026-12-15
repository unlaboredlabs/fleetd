// A sign-in form (request_sign_in; src/hub/vault/sign_in.ts, approvals/sign_in_rules.ts): a vault login for the site
// answers with no ask; else the form opens as a request sealed to the hub's own key; the person's box goes on to the
// node sealed to it; "Save to Vault" keeps the login for that site so the next sign-in fills by itself; a code alone is
// never kept; no value ever shows in the request, its events or the lead's wake; the person may dismiss a form, and one
// whose browser session ended goes by itself.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { requestOutcome } from "../src/hub/approvals/outcome.ts";
import { send, showRequest } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start as startLeads } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { putToken } from "../src/hub/onepassword/index.ts";
import { answer, found } from "../src/hub/project_lead/bridge.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { steerTasks } from "../src/hub/steer/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { start as startVault } from "../src/hub/vault/loops.ts";
import { totpCode } from "../src/hub/vault/fields.ts";
import { ToolError } from "../src/shared/errors.ts";
import { seal } from "../src/shared/sealed_box.ts";
import { browserSession, M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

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

test("a picked login fills from the sealed import, stays in the vault, and a later code gets its own request", async () => {
  const { requestId } = await open({ username: "#email", password: "#pw" });
  const onePasswordItemId = await importLogin();
  const result = await submit(requestId!, { onePasswordItemId }, false);
  expect(delivered[0]!.plain).toEqual({ username: USER, password: PASSWORD });
  expect(logins()).toHaveLength(1);
  const request = approvals(k.hub).get(requestId!)!;
  expect(request.secureInput!.signIn!.saved?.itemId).toBe(onePasswordItemId);
  const visible = JSON.stringify({ result, request, outcome: requestOutcome(request), woken });
  for (const value of [USER, PASSWORD]) expect(visible).not.toContain(value);
  expect((await open({ password: "#pw" }, S2)).vault?.itemId).toBe(onePasswordItemId);
  const later = await open({ otp: "#code" });
  expect(approvals(k.hub).get(later.requestId!)!.secureInput!.signIn!.fields).toEqual(["otp"]);
  await submit(later.requestId!, { otp: CODE }, false);
  expect(delivered[1]!.plain).toEqual({ otp: CODE });
});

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

async function taskForm() {
  const { hub } = k;
  startLeads(hub);
  const launches: string[] = [];
  Object.assign(leadWiring(hub).ports, {
    isOnline: () => true,
    launch: async (_machine: string, input: { prompt: string }) => {
      launches.push(input.prompt);
      return `shop-lead-${launches.length}`;
    },
  });
  const { threadId } = await leads(hub).start(PROJECT);
  const at = new Date(hub.clock.now()).toISOString();
  store(hub).threadUpsert({
    thread: { ...PROJECT, threadId, title: "Lead", status: "idle", lastProgressAt: at, asOf: at, headline: "", latestMessageTail: "", stale: false },
  });
  const { taskId } = TaskRecords.create(hub.db.conn, {
    projectRef: PROJECT, taskId: "", workstreamId: "W1", title: "Upload", kind: "write", state: "running", attempt: 1,
    prompt: "Upload", createdAt: at, threadRef: { machineId: M, threadId: "writer" },
  });
  const taskMessages: string[] = [];
  steerTasks(hub).message = async (_caller, _id, text) => { taskMessages.push(text); };

  const session = `B${"2".repeat(32)}`;
  const agent = { kind: "task", taskId } as const;
  browserSession(k, session, PROJECT, { taskId: agent.taskId });
  const { requestId } = await open({ username: "#email", password: "#pw" }, session, { ...lead, agent });
  return { launches, taskMessages, requestId: requestId! };
}

test.each(["filled", "dismissed"])("a warm lead gets the task's %s sign-in with the immediate human follow-up", async (result) => {
  const { hub } = k;
  const { launches, taskMessages, requestId } = await taskForm();
  const messages: string[] = [];
  writeQueue(hub).send = async (_thread, text) => {
    messages.push(text);
    return { queued: false };
  };
  if (result === "filled") await submit(requestId, { username: USER, password: PASSWORD });
  else await k.call(k.ownerDevice, "sign_in_dismiss", { requestId });
  expect(taskMessages).toHaveLength(1);
  expect(woken).toEqual([]);
  k.clock.advance(1);
  await send(hub, k.ownerDevice, { projectRef: PROJECT, text: "Is the sign-in done?", clientRequestId: "confirm" });
  expect(launches).toHaveLength(1);
  expect(messages[0]).toContain("Is the sign-in done?");
  expect(messages[0]).toContain(result === "filled" ? "The person filled the sign-in form for shop.example" : "The sign-in form for shop.example was withdrawn");
  expect(messages[0]).not.toContain(USER);
  expect(messages[0]).not.toContain(PASSWORD);
  await send(hub, k.ownerDevice, { projectRef: PROJECT, text: "Thanks", clientRequestId: "thanks" });
  expect(messages[1]).not.toContain("shop.example");
});

test("a quiet mirrored @bot reply does not consume a warm lead's sign-in update", async () => {
  const { hub, clock, ownerDevice } = k;
  const { requestId } = await taskForm();
  const messages: string[] = [];
  writeQueue(hub).send = async (_thread, text) => {
    messages.push(text);
    return { queued: false };
  };
  await send(hub, ownerDevice, { projectRef: PROJECT, text: "@Blog status?", mentions: [{ kind: "bot", ...OTHER }], clientRequestId: "blog" });
  clock.advance(1000);
  await submit(requestId, { username: USER, password: PASSWORD });
  clock.advance(1000);
  chat(hub).add(OTHER, { author: "lead", text: "Blog ready." });
  expect(chat(hub).page(PROJECT, undefined, undefined, 10).messages.at(-1)?.mentionFrom?.projectId).toBe(OTHER.projectId);
  clock.advance(1000);
  await send(hub, ownerDevice, { projectRef: PROJECT, text: "Is the sign-in done?", clientRequestId: "confirm" });
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain("The person filled the sign-in form for shop.example");
});

test("another bot wakes the lead after a task's sign-in: the form is gone and the recap says it was filled", async () => {
  const { hub } = k;
  delete found.sendAsAgent;
  delete found.noteSent;
  const { launches, requestId } = await taskForm();
  await showRequest(hub, requestId!);
  const history = () => chat(hub).page(PROJECT, undefined, undefined, 50).messages;
  expect(chat(hub).state(PROJECT, false).needsYou).toBe(true);
  expect(history()[0]?.item).toMatchObject({ requestId, state: "open", secureInput: { signIn: { fields: ["username", "password"] } } });

  await submit(requestId!, { username: USER, password: PASSWORD });
  await showRequest(hub, requestId!);
  expect(woken).toEqual([]);
  expect(chat(hub).state(PROJECT, false).needsYou).toBe(false);
  expect(history()).toEqual([]);

  using cold = spyOn(leads(hub), "cold").mockReturnValue(true);
  const sent = await answer(hub, OTHER, { op: "project_message", project: "Shop", text: "Please finish the upload." });
  expect(sent).not.toHaveProperty("leadWaiting");
  expect(launches[1]).toContain("Please finish the upload.");
  expect(launches[1]).toContain("The person filled the sign-in form for shop.example");
  expect(launches[1]).toContain("saved to the vault");
  expect(launches[1]).not.toContain("secret browser.sign_in");
  expect(launches[1]).not.toContain(USER);
  expect(launches[1]).not.toContain(PASSWORD);
  expect(chat(hub).state(PROJECT, false).needsYou).toBe(false);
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
