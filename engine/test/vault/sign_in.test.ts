// A sign-in form (request_sign_in) through two instances on one database: a node's `sign_in_open` with no vault login
// for the site opens one form, the person's box sealed to the team's key goes to the node hosting the page sealed to
// that node alone, "Save to Vault" keeps the login in the team vault for that site, and the next sign-in there fills
// from the vault with no form. A one-time code is a form of its own and is never kept. A task's form tells the task; a
// lead's wakes the lead. A form the node took but could not type in is stored as held, and its agent told to have it
// filled. No value is in a row, an event, an answer or a log line.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { HumanRequest, SecretSubmitOutput } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { totpCode } from "fleetd/hub/vault/fields";
import { ToolError } from "fleetd/shared/errors";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import { add, needsYou } from "../../src/chat/messages.ts";
import { ports as chatPorts } from "../../src/chat/ports.ts";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { links } from "../../src/link/area.ts";
import { chatVault } from "../../src/vault/chat.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, startTeamPair, stopCluster } from "../harness.ts";
import { older } from "./fixtures.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let now = NOW;
const clock = { now: () => now };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { refused: { code: string; message: string; fix?: string } };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let owner: Client;
let hubBox: string;
/** The machine's own box secret: what its node opens the form's fields with. */
const machineSecret = new Uint8Array(randomBytes(32));
const P1 = { machineId: "m1", projectId: "p1" };
const P2 = { machineId: "m1", projectId: "p2" };
const TASK_SESSION = `B${"1".repeat(32)}`;
const LEAD_SESSION = `B${"2".repeat(32)}`;
const TWO_PAGE_SESSION = `B${"3".repeat(32)}`;
/** Sessions of two accounts on one site, and one that signed in to neither. */
const FIRST_ACCOUNT = `B${"4".repeat(32)}`;
const SECOND_ACCOUNT = `B${"5".repeat(32)}`;
const NEITHER = `B${"6".repeat(32)}`;
// Made-up values, long and distinctive enough that finding one anywhere is a leak.
const USERNAME = "made-up-user-4e1b@app.example";
const PASSWORD = "made-up-app-password-91c3f07d5a2e";
const NEW_PASSWORD = "made-up-app-password-again-0b7a3c19";
const CODE = "740213";
/** A made-up authenticator secret (base32), as a site prints it, in groups. */
const TOTP = "MADE UPAU THSE CRET QZXW VK7M NB4G HJ2L";
/** What each node was handed: its machine and the frame's fields, the fields opened with the machine's own key. */
const delivered: { machine: string; input: Record<string, unknown>; fields: unknown }[] = [];
/** What the service logged and warned of, where a value must never be. */
const said: string[] = [];
const log = { warn: console.warn, log: console.log };

const lead = (projectRef = P1): LeadCaller => ({ projectRef, by: `lead:${projectRef.machineId}/${projectRef.projectId}`, agent: { kind: "lead" }, via: projectRef.machineId });
const task = (projectRef = P1): LeadCaller => ({ projectRef, by: `lead:${projectRef.machineId}/${projectRef.projectId}`, agent: { kind: "task", taskId: "T1" }, via: projectRef.machineId });
const site = { domain: "app.example", name: "App" };
const form = (sessionId: string, fields: Record<string, string>) => ({ sessionId, input: { site, why: "to deploy the build", ...fields } });

/** A node's `sign_in_open` through the dispatch table, on `on`: its answer or the refusal. */
async function signIn(on: Instance, caller: LeadCaller, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    return await (OPS.sign_in_open as NonNullable<(typeof OPS)["sign_in_open"]>)(on.service, a, caller, { op: "sign_in_open", ...fields } as never);
  } catch (error) {
    if (error instanceof ToolError) return { refused: { code: error.code, message: error.message } };
    throw error;
  }
}
const sealedTo = (box: string, fields: unknown) => Buffer.from(sealBox(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(Buffer.from(JSON.stringify(fields))))).toString("base64");
const request = async (id: string) => (await db.admin<{ data: HumanRequest }[]>`select data from requests where team_id = ${a} and n = ${Number(id.slice(1))}`)[0]?.data;
const logins = async () =>
  (await owner.call<{ items: { itemId: string; kind: string; label: string; meta: { sites?: string[]; fields?: string[] } }[] }>("vault_list", {})).items.filter((i) => i.kind === "login");
const wakes = () => db.admin<{ data: { text: string } }[]>`select data from jobs where kind = 'leads.wake' and data -> 'projectRef' ->> 'projectId' = 'p1'`;
const steers = () => db.admin<{ task_id: string; message: string | null; data: { text?: string } }[]>`select task_id, message, data from steers where team_id = ${a} order by n`;

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  // The node takes the frame and opens it with its own key, as fleetd's does; nothing else is handed a value.
  for (const inst of [one, two]) {
    chatPorts(inst.service).vault = {
      ...chatVault,
      async deliver(_service, _team, machine, input) {
        const bytes = openSealed(machineSecret, new Uint8Array(Buffer.from(String(input.sealed), "base64")));
        delivered.push({ machine, input, fields: bytes ? JSON.parse(Buffer.from(bytes).toString("utf8")) : null });
        return { fingerprint: "ab12cd34" };
      },
    };
  }
  console.warn = (...args: unknown[]) => void said.push(args.join(" "));
  console.log = (...args: unknown[]) => void said.push(args.join(" "));
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0)`;
  owner = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "owner", { role: "admin", human: true, person: "p-owner" }));
  await project(db, a, "m1", "p1", "App");
  await project(db, a, "m1", "p2", "Archived");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'm1', 'p2', ${NOW})`;
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into machines (machine_id, data) values ('m1', ${{ machineId: "m1", boxPubKey: Buffer.from(publicKeyOf(machineSecret)).toString("base64") }}::jsonb)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '', 1)`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
      values ('m1', 'p1', 'W1', 'running', 'th-task', ${{ taskId: "T1", workstreamId: "W1", projectRef: P1, state: "running", threadRef: { machineId: "m1", threadId: "th-task" } }}::jsonb)`;
    for (const [id, taskId] of [
      [TASK_SESSION, "T1"],
      [LEAD_SESSION, undefined],
      [TWO_PAGE_SESSION, undefined],
      [FIRST_ACCOUNT, undefined],
      [SECOND_ACCOUNT, undefined],
      [NEITHER, undefined],
    ] as const) {
      const s = { sessionId: id, projectRef: P1, threadId: taskId ? "th-task" : "th-lead", ...(taskId ? { taskId } : {}), state: "live", control: "agent", startedAt: new Date(NOW).toISOString() };
      await tx`insert into browser_sessions (session_id, machine_id, project_id, started_ms, state, data) values (${id}, 'm1', 'p1', ${NOW}, 'live', ${s}::jsonb)`;
    }
  });
  hubBox = (await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
});
afterAll(async () => {
  console.warn = log.warn;
  console.log = log.log;
  await stopCluster(db, one, two);
});

test("who may ask, and what: a lead or a task of a live bot, with at least one field, in a session of its own", async () => {
  expect((await signIn(one, lead(P2), form(TASK_SESSION, { password: "#pw" }))).refused).toEqual({
    code: "forbidden",
    message: "Only a bot's lead or its agents ask for a sign-in, and this session is none.",
  });
  const person: LeadCaller = { ...lead(), agent: { kind: "person" } };
  expect((await signIn(one, person, form(TASK_SESSION, { password: "#pw" }))).refused).toMatchObject({ code: "forbidden" });
  expect((await signIn(one, lead(), form(TASK_SESSION, {}))).refused).toEqual({ code: "invalid", message: "Give the selector of at least one field: username, password or otp." });
  expect((await signIn(one, lead(), form(`B${"9".repeat(32)}`, { password: "#pw" }))).refused).toMatchObject({ code: "not_found" });
  expect((await signIn(one, { ...lead(), via: "m9" }, form(TASK_SESSION, { password: "#pw" }))).refused).toMatchObject({ code: "forbidden" });
});

test("a sign-in with no vault login is one form; the person's box fills the page sealed to its node, saves the login, and the next sign-in fills with no form", async () => {
  const opened = await signIn(one, task(), form(TASK_SESSION, { username: "#email", password: "#pw" }));
  expect(opened).toMatchObject({ state: "open" });
  const id = String(opened.requestId);
  // Asked again while it is open, on the other instance: the same card.
  expect(await signIn(two, task(), form(TASK_SESSION, { username: "#email", password: "#pw" }))).toEqual({ requestId: id, state: "open" });
  const r = await request(id);
  expect(r).toMatchObject({
    kind: "secret",
    workstreamId: "W1",
    text: "Sign in to App (app.example): to deploy the build",
    secret: { key: "browser.sign_in", sink: `fill:m1:${TASK_SESSION}`, sealTo: hubBox },
    secureInput: { site, target: "#email", label: "Sign in to App", sessionId: TASK_SESSION, signIn: { fields: ["username", "password"] } },
  });

  await one.service.db.transaction(a, (tx) => add(tx, clock, P1, { author: "lead", text: "[reply:card] Can you sign in?" }));
  // A box missing an asked field is refused, and the form stays open.
  const short = await owner.call<Refused>("secret_submit", { requestId: id, sealed: sealedTo(hubBox, { username: USERNAME }), save: true });
  expect(short.refused).toMatchObject({ code: "invalid", message: "The sign-in form needs the password." });
  expect((await request(id))?.state).toBe("open");
  expect(delivered).toEqual([]);
  expect(await two.service.db.transaction(a, (tx) => needsYou(tx, clock, P1))).toBe(true);

  const out = await owner.call<SecretSubmitOutput>("secret_submit", { requestId: id, sealed: sealedTo(hubBox, { username: USERNAME, password: PASSWORD }), save: true });
  expect(out).toEqual({ requestId: id, fingerprint: "ab12cd34", next: "Filled on app.example; saved to the vault as App. The agent never sees it." });
  expect(await two.service.db.transaction(a, (tx) => needsYou(tx, clock, P1))).toBe(false);
  // The node got the fields sealed to its own key, for this form.
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({ machine: "m1", input: { sink: `fill:m1:${TASK_SESSION}`, secretKey: "browser.sign_in", requestId: id }, fields: { username: USERNAME, password: PASSWORD } });
  const saved = await logins();
  expect(saved.map((i) => [i.label, i.meta.sites, i.meta.fields])).toEqual([["App", ["app.example"], ["username", "password"]]]);
  const itemId = saved[0]?.itemId ?? "";
  expect((await request(id))?.secureInput?.signIn?.saved).toEqual({ itemId, label: "App" });
  expect((await request(id))?.state).toBe("stored");
  // The save is the person's own write, audited.
  expect(await db.admin`select action, outcome, person_id from vault_audit where team_id = ${a} and item_id = ${itemId}`).toEqual([{ action: "create", outcome: "ok", person_id: "p-owner" }]);
  // A task's form tells the task at once, not its lead.
  const told = await steers();
  expect(told).toHaveLength(1);
  expect(told[0]?.task_id).toBe("T1");
  expect(JSON.stringify(told[0])).toContain(`${id}: The person entered the sign-in for app.example; fleetd filled it and submitted the form and saved it to the vault as App`);
  expect(await wakes()).toEqual([]);

  // The next sign-in on the site fills from the vault: no form.
  await one.service.db.transaction(a, async (tx) => {
    const data = { sessionId: LEAD_SESSION + "other", site: site.domain, fields: ["password"] };
    await tx`insert into vault_audit (at_ms, item_id, action, outcome, data) values (1, 'V0', 'fill', 'ok', ${data}::jsonb)`;
  });
  expect(await signIn(two, lead(), form(LEAD_SESSION, { username: "#email", password: "#pw" }))).toEqual({ vault: { itemId, label: "App" } });
  expect((await db.admin`select 1 from requests where team_id = ${a}`).length).toBe(1);

  // The node fills it (vault_fill), and the site asks again: it refused that login, so the person types it, and the
  // save updates the same login rather than refilling the wrong one for ever.
  const filled = await (OPS.vault_fill as NonNullable<(typeof OPS)["vault_fill"]>)(one.service, a, lead(), { op: "vault_fill", sessionId: LEAD_SESSION, item: itemId, field: "password", page: "https://app.example/login" } as never);
  expect(filled).toMatchObject({ itemId, label: "App" });
  const retry = await signIn(two, lead(), form(LEAD_SESSION, { username: "#email", password: "#pw" }));
  expect(retry).toMatchObject({ state: "open" });
  const fixed = await owner.call<SecretSubmitOutput>("secret_submit", { requestId: String(retry.requestId), sealed: sealedTo(hubBox, { username: USERNAME, password: NEW_PASSWORD }), save: true });
  expect(fixed.next).toBe("Filled on app.example; saved to the vault as App. The agent never sees it.");
  expect((await logins()).map((i) => i.itemId)).toEqual([itemId]);
  // The task's session was given this login by its own form: asked again there, the form opens too.
  expect(await signIn(one, task(), form(TASK_SESSION, { username: "#email", password: "#pw" }))).toMatchObject({ state: "open" });

  // A two-page sign-in: the username filled from the vault on its page, the password's page still fills from it.
  const vaultFill = (field: string) =>
    (OPS.vault_fill as NonNullable<(typeof OPS)["vault_fill"]>)(one.service, a, lead(), { op: "vault_fill", sessionId: TWO_PAGE_SESSION, item: itemId, field, page: "https://app.example/login" } as never);
  expect(await signIn(one, lead(), form(TWO_PAGE_SESSION, { username: "#email" }))).toEqual({ vault: { itemId, label: "App" } });
  await vaultFill("username");
  expect(await signIn(one, lead(), form(TWO_PAGE_SESSION, { password: "#pw" }))).toEqual({ vault: { itemId, label: "App" } });
  await vaultFill("password");
  // The password asked for again there: refused, so the person types it.
  expect(await signIn(one, lead(), form(TWO_PAGE_SESSION, { password: "#pw" }))).toMatchObject({ state: "open" });
});

test("a code's form may take the login's authenticator secret: the node gets a code made from it, never the secret, and the save puts it in the site's login, so the next code fills with no form", async () => {
  delivered.length = 0;
  const app = (await logins()).find((i) => i.label === "App");
  const opened = await signIn(one, lead(), form(LEAD_SESSION, { otp: "#code" }));
  const id = String(opened.requestId);
  expect(opened).toMatchObject({ state: "open" });
  // A secret that makes no codes is refused, and the form stays open.
  const bad = await owner.call<Refused>("secret_submit", { requestId: id, sealed: sealedTo(hubBox, { totp: "not base32 at all!" }), save: true });
  expect(bad.refused).toMatchObject({ code: "invalid" });
  expect((await request(id))?.state).toBe("open");
  const out = await owner.call<SecretSubmitOutput>("secret_submit", { requestId: id, sealed: sealedTo(hubBox, { totp: TOTP }), save: true });
  expect(out.next).toContain("Filled on app.example");
  // The node got the code made from the secret now, and nothing else.
  expect(delivered).toHaveLength(1);
  expect(delivered[0]?.fields).toEqual({ otp: totpCode(TOTP.replaceAll(" ", ""), NOW) });
  // Saved into the site's login, which keeps its username and password.
  const after = await logins();
  expect(after.filter((i) => i.label === "App").map((i) => [i.itemId, i.meta.fields])).toEqual([[app?.itemId, ["username", "password", "totp"]]]);
  expect((await request(id))?.secureInput?.signIn?.saved).toEqual({ itemId: app!.itemId, label: "App" });
  // The next code on the site fills from the vault, with no form.
  expect(await signIn(two, lead(), form(LEAD_SESSION, { otp: "#code" }))).toEqual({ vault: { itemId: app?.itemId, label: "App" } });
});

test("a code form's secret goes into the login that session signed in with, never another account's on the site; with several and none used, nothing is saved", async () => {
  const two_ = { domain: "two.example", name: "Two" };
  const open = async (sessionId: string, fields: Record<string, string>) => String((await signIn(one, lead(), { sessionId, input: { site: two_, why: "x", ...fields } })).requestId);
  const submit = (requestId: string, box: Record<string, string>) => owner.call<SecretSubmitOutput>("secret_submit", { requestId, sealed: sealedTo(hubBox, box), save: true });
  // Two accounts on one site, each signed in from a session of its own and saved.
  await submit(await open(FIRST_ACCOUNT, { username: "#u", password: "#p" }), { username: USERNAME, password: PASSWORD });
  const onTwo = async () => (await logins()).filter((i) => i.meta.sites?.includes("two.example"));
  const [first] = await onTwo();
  // The other session gets the first account from the vault, the site refuses it, and a minute later the person signs
  // in there with the second account.
  expect(await signIn(one, lead(), { sessionId: SECOND_ACCOUNT, input: { site: two_, why: "x", username: "#u", password: "#p" } })).toEqual({ vault: { itemId: first?.itemId, label: "Two" } });
  for (const field of ["username", "password"]) {
    await (OPS.vault_fill as NonNullable<(typeof OPS)["vault_fill"]>)(one.service, a, lead(), { op: "vault_fill", sessionId: SECOND_ACCOUNT, item: first?.itemId, field, page: "https://two.example/login" } as never);
  }
  now = NOW + 60_000;
  await submit(await open(SECOND_ACCOUNT, { username: "#u", password: "#p" }), { username: `second-${USERNAME}`, password: NEW_PASSWORD });
  const second = (await onTwo()).find((i) => i.itemId !== first?.itemId);
  expect([first?.meta.fields, second?.meta.fields]).toEqual([
    ["username", "password"],
    ["username", "password"],
  ]);
  // A session that signed in with neither: which account the secret is for can't be told, so it isn't saved.
  const neither = await open(NEITHER, { otp: "#code" });
  expect((await submit(neither, { totp: TOTP })).next).toContain("Filled on two.example");
  expect((await request(neither))?.secureInput?.signIn?.saved).toBeUndefined();
  expect((await onTwo()).map((i) => i.meta.fields)).toEqual([
    ["username", "password"],
    ["username", "password"],
  ]);
  // The second account's session: its login gets the secret, the first's doesn't.
  const code = await open(SECOND_ACCOUNT, { otp: "#code" });
  await submit(code, { totp: TOTP });
  expect((await request(code))?.secureInput?.signIn?.saved).toEqual({ itemId: second!.itemId, label: "Two" });
  expect(Object.fromEntries((await onTwo()).map((i) => [i.itemId, i.meta.fields]))).toEqual({
    [first!.itemId]: ["username", "password"],
    [second!.itemId]: ["username", "password", "totp"],
  });
  now = NOW;
});

test("a sealed 1Password pick fills only the requested field and reuses the imported login, including for a later code", async () => {
  delivered.length = 0;
  const shop = { domain: "shop.example", name: "Shop" };
  const password = { site: shop, why: "to see the order", password: "#pw" };
  const { requestId } = await signIn(one, lead(), { sessionId: LEAD_SESSION, input: password });
  expect((await request(String(requestId)))?.secureInput?.signIn?.fields).toEqual(["password"]);
  const fields = { username: USERNAME, password: PASSWORD, totp: TOTP.replaceAll(" ", "") };
  const source = { kind: "1password", ref: "op://Private/Shop", importedMs: NOW } as const;
  const item = { kind: "login" as const, scope: "hub" as const, label: "Shop login", meta: { sites: [shop.domain], source } };
  const pick = (onePasswordItemId: string) => owner.call<SecretSubmitOutput & Refused>("secret_submit", { requestId, sealed: sealedTo(hubBox, { onePasswordItemId }), save: false });
  const elsewhere = await older(two, a, { ...item, meta: { sites: ["elsewhere.example"], source } }, fields);
  const personal = await older(two, a, { ...item, scope: "person", personId: "p-owner" }, fields);
  const typed = await older(two, a, { ...item, meta: { sites: [shop.domain] } }, fields);
  for (const login of [elsewhere, personal, typed]) expect((await pick(login.itemId)).refused).toBeDefined();
  expect(delivered).toHaveLength(0);
  expect((await request(String(requestId)))?.state).toBe("open");

  const imported = await older(two, a, item, fields, { at: NOW });
  const saved = { itemId: imported.itemId, label: imported.label };
  const result = await pick(imported.itemId);
  expect(result.next).toContain("Filled on shop.example");
  expect(delivered.map((delivery) => delivery.fields)).toEqual([{ password: PASSWORD }]);
  expect((await request(String(requestId)))?.secureInput?.signIn?.saved).toEqual(saved);
  expect(await db.admin`select version::int from vault_items where team_id = ${a} and item_id = ${imported.itemId}`).toEqual([{ version: 1 }]);
  expect(await signIn(two, lead(), { sessionId: LEAD_SESSION, input: { site: shop, why: "to see the order", otp: "#code" } })).toEqual({ vault: saved });
  expect(await signIn(two, lead(), { sessionId: TWO_PAGE_SESSION, input: password })).toEqual({ vault: saved });
});

test("a picked login without an authenticator needs the requested code in the sealed form, and never saves it", async () => {
  delivered.length = 0;
  const site = { domain: "orders.example", name: "Orders" };
  const input = { site, why: "to see the order", password: "#pw", otp: "#code" };
  const { requestId } = await signIn(one, lead(), { sessionId: LEAD_SESSION, input });
  const source = { kind: "1password", ref: "op://Private/Orders", importedMs: NOW } as const;
  const login = await older(two, a, { kind: "login", scope: "hub", label: site.name, meta: { sites: [site.domain], source } }, { password: PASSWORD });
  const pick = (otp?: string) => owner.call<SecretSubmitOutput & Refused>("secret_submit", { requestId, sealed: sealedTo(hubBox, { onePasswordItemId: login.itemId, otp }), save: false });
  expect((await pick()).refused).toMatchObject({ code: "invalid" });
  expect(delivered).toHaveLength(0);
  expect((await pick(CODE)).next).toContain("Filled on orders.example");
  expect(delivered.map((delivery) => delivery.fields)).toEqual([{ password: PASSWORD, otp: CODE }]);
  expect(await signIn(two, lead(), { sessionId: TWO_PAGE_SESSION, input })).toMatchObject({ state: "open" });
});

test("a code the node took but could not type in: stored as held, its agent told to have it filled, the person told nothing is left to do", async () => {
  delivered.length = 0;
  const site = { domain: "id.example", name: "ID" };
  const why = "the page shows no field for the one-time code";
  // The node's own answer over its link, as fleetd's gives it (`secret_result` with `held` beside the fingerprint):
  // the vault's real delivery reads it, on whichever instance takes the person's submit.
  const real = [one, two].map((inst) => ({ inst, vault: chatPorts(inst.service).vault, request: links(inst.service).request }));
  let reason = why;
  for (const { inst } of real) {
    chatPorts(inst.service).vault = chatVault;
    links(inst.service).request = (async (_team: string, machine: string, frame: Record<string, unknown>) => {
      const bytes = openSealed(machineSecret, new Uint8Array(Buffer.from(String(frame.sealed), "base64")));
      delivered.push({ machine, input: frame, fields: bytes ? JSON.parse(Buffer.from(bytes).toString("utf8")) : null });
      // It holds only for a hub that says it reads `held` (`hold`); any other is refused, as before.
      return frame.hold === true ? { id: "", fingerprint: "0badf00d", held: reason } : { id: "", error: "not filled: the sign-in page wasn't showing these fields" };
    }) as never;
  }
  try {
    // A task's form: the task is told, at once, to have the held code filled.
    const opened = await signIn(one, task(), { sessionId: TASK_SESSION, input: { site, why: "to sign the build", otp: "#code" } });
    expect(opened).toMatchObject({ state: "open" });
    const id = String(opened.requestId);
    const out = await owner.call<SecretSubmitOutput>("secret_submit", { requestId: id, sealed: sealedTo(hubBox, { otp: CODE }), save: false });
    // Never "Filled on", "try again" or "tell the agent in the chat": the code is with the agent already.
    expect(out).toEqual({
      requestId: id,
      fingerprint: "0badf00d",
      next: "The code is with the agent: id.example's page wasn't ready for it, so fleetd kept it sealed and woke the agent to fill it in. Nothing more to do; the agent never sees it.",
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ machine: "m1", input: { t: "secret_deliver", sink: `fill:m1:${TASK_SESSION}`, requestId: id, hold: true }, fields: { otp: CODE } });
    const r = await request(id);
    expect(r?.state).toBe("stored");
    expect(r?.secureInput?.signIn).toEqual({ fields: ["otp"], held: why });
    const told = (await steers()).filter((x) => JSON.stringify(x).includes(`${id}: `));
    expect(told).toHaveLength(1);
    expect(told[0]?.task_id).toBe("T1");
    expect(JSON.stringify(told[0])).toContain(
      `${id}: The person entered the code for id.example, but fleetd did not fill it: ${why}. fleetd holds it, sealed, for 10 minutes. ` +
        "Open the page that asks for it, then call request_sign_in again with the same site and fields: it is filled at once, and the person is not asked again. " +
        "You never see it; don't ask for it in the chat.",
    );

    // A lead's form: its lead is woken with the same words, and a long reason of the node's is cut to 300.
    reason = "the page moved on ".repeat(40);
    const asked = await signIn(two, lead(), { sessionId: LEAD_SESSION, input: { site, why: "to sign the build", otp: "#code" } });
    const leadId = String(asked.requestId);
    const again = await owner.call<SecretSubmitOutput>("secret_submit", { requestId: leadId, sealed: sealedTo(hubBox, { otp: CODE }), save: false });
    expect(again.next).toStartWith("The code is with the agent: id.example's page wasn't ready for it");
    const kept = (await request(leadId))?.secureInput?.signIn?.held ?? "";
    expect([...kept]).toHaveLength(300);
    expect(reason.startsWith(kept.slice(0, -1))).toBe(true);
    const woken = (await wakes()).map((w) => w.data.text).filter((text) => text.includes(leadId));
    expect(woken).toHaveLength(1);
    expect(woken[0]).toContain("The person entered the code for id.example, but fleetd did not fill it: the page moved on");
    expect(woken[0]).toContain("fleetd holds it, sealed, for 10 minutes.");
  } finally {
    for (const { inst, vault, request } of real) {
      chatPorts(inst.service).vault = vault;
      links(inst.service).request = request;
    }
  }
  // A form that did fill reads as before, and holds nothing.
  const filled = await signIn(one, lead(), { sessionId: TWO_PAGE_SESSION, input: { site, why: "to sign the build", otp: "#code" } });
  const fine = await owner.call<SecretSubmitOutput>("secret_submit", { requestId: String(filled.requestId), sealed: sealedTo(hubBox, { otp: CODE }), save: false });
  expect(fine.next).toBe("Filled on id.example. The agent never sees it.");
  expect((await request(String(filled.requestId)))?.secureInput?.signIn?.held).toBeUndefined();
});

test("no value is in a row, an event, an answer or a log line", async () => {
  const rows = JSON.stringify([
    await db.admin`select data from requests where team_id = ${a}`,
    await db.admin`select data from events where team_id = ${a}`,
    await db.admin`select data from vault_audit where team_id = ${a}`,
    await db.admin`select data, message from steers where team_id = ${a}`,
    await db.admin`select data from jobs`,
    await db.admin`select data from chat_messages where team_id = ${a}`,
  ]);
  for (const value of [USERNAME, PASSWORD, NEW_PASSWORD, TOTP.replaceAll(" ", ""), TOTP]) {
    expect(rows.includes(value)).toBe(false);
    expect(said.join("\n").includes(value)).toBe(false);
  }
  expect(rows).not.toMatch(new RegExp(`(?<![0-9a-fA-F])${CODE}(?![0-9a-fA-F])`));
});
