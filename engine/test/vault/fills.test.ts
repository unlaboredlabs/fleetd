// A browser session's vault calls through two instances and two teams: a node's `vault_items`, `vault_fill` and
// `vault_filled` frames, taken off its link by whichever instance holds it and answered through the leads area's
// dispatch as the hub answers them. A fill is for the session's own project and the person who started its order,
// on the item's own sites only; a value leaves sealed to the node hosting the session; every use leaves one audit row.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { LeadCallFrame, LeadCaller, LeadResultFrame } from "fleetd/hub/lead_calls/types";
import { totpCode } from "fleetd/hub/vault/fields";
import { FILLS_PER_HOST_HOUR, FILLS_PER_ITEM_HOUR } from "fleetd/hub/vault/fill";
import { ToolError } from "fleetd/shared/errors";
import { openSealed, publicKeyOf } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { area as leads } from "../../src/leads/area.ts";
import { drainCalls, OPS } from "../../src/leads/calls.ts";
import { ports } from "../../src/leads/ports.ts";
import { instance, limitBot, project, type TestDb, team, stopCluster, startTeamsPair, whole } from "../harness.ts";
import { older } from "./fixtures.ts";
import { until } from "../link/fixtures.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let now = 0;
const clock = { now: () => now };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
/** The machines' own box secrets: what each node opens a sealed value with. */
const boxA = new Uint8Array(randomBytes(32));
const boxB = new Uint8Array(randomBytes(32));
const boxHosted = new Uint8Array(randomBytes(32));
const SESSION = `B${"1".repeat(32)}`;
const ENDED = `B${"2".repeat(32)}`;
const OTHER_PROJECT = `B${"3".repeat(32)}`;
// Made-up values, long and distinctive enough that finding one anywhere is a leak.
const PASSWORD = "made-up-shop-password-7d1c94e2b05f";
const B_PASSWORD = "made-up-team-b-password-a83f6e10c2";
const OWN_PASSWORD = "made-up-owners-own-password-5be2097d";
const VARIABLE = "made-up-variable-value-0c4f19e7aa62";
const TOTP = "JBSWY3DPEHPK3PXP";
const P1 = { machineId: "m1", projectId: "p1" };

let shop: string;
let address: string;
let card: string;
let own: string;
let mine: string;
let ordered: string;
let elsewhere: string;
let theirs: string;

/** What went down each team's links. */
const down: { team: string; frame: { t: string } & LeadResultFrame }[] = [];
let ids = 0;

/** A node's lead call from m1's task session in /work/p1, as `on` takes it off the team's link: its result or refusal. */
async function node(on: Instance, teamId: string, op: string, fields: Record<string, unknown> = {}, from = { machine: "m1", threadId: "th-task", cwd: "/work/p1" }): Promise<Record<string, unknown>> {
  const id = `v${++ids}`;
  const frame: LeadCallFrame = { id, cwd: from.cwd, threadId: from.threadId, call: { op, ...fields } as never };
  await leads.node?.lead_call?.({ team: teamId, machine: from.machine }, { t: "lead_call", ...frame }, on.service);
  await drainCalls(on.service);
  const sent = down.find((d) => d.frame.id === id && d.team === teamId);
  if (!sent) throw new Error(`nothing went back for ${id}`);
  const r = sent.frame as { error?: unknown; result?: unknown };
  return r.error ? { refused: r.error } : (r.result as Record<string, unknown>);
}

/** A call straight through the dispatch table, as from `caller`. */
async function direct(on: Instance, teamId: string, caller: LeadCaller, op: "vault_fill" | "vault_filled", fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    return await (OPS[op] as NonNullable<(typeof OPS)[typeof op]>)(on.service, teamId, caller, { op, ...fields } as never);
  } catch (error) {
    if (error instanceof ToolError) return { refused: { code: error.code, message: error.message } };
    throw error;
  }
}

const opened = (secret: Uint8Array, sealed: unknown) => {
  const bytes = openSealed(secret, new Uint8Array(Buffer.from(String(sealed), "base64")));
  return bytes ? JSON.parse(Buffer.from(bytes).toString("utf8")) : null;
};
const fill = (on: Instance, teamId: string, item: string, field = "password", page = "https://www.shop.example/login", more: Record<string, unknown> = {}) =>
  node(on, teamId, "vault_fill", { sessionId: SESSION, item, field, page, ...more });
type Audit = { n: string; item_id: string; action: string; outcome: string; person_id: string | null; task_id: string | null; workstream_id: string | null; data: Record<string, unknown> };
const audit = (teamId: string) => db.admin<Audit[]>`select n, item_id, action, outcome, person_id, task_id, workstream_id, data from vault_audit where team_id = ${teamId} order by n`;

async function seed(teamId: string, box: Uint8Array): Promise<void> {
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await tx`insert into machines (machine_id, data) values ('m1', ${{ machineId: "m1", boxPubKey: Buffer.from(publicKeyOf(box)).toString("base64") }}::jsonb)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '', 1)`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
      values ('m1', 'p1', 'W1', 'running', 'th-task', ${{ taskId: "T1", projectRef: P1 }}::jsonb)`;
    for (const [id, projectId, state] of [
      [SESSION, "p1", "live"],
      [ENDED, "p1", "recorded"],
      [OTHER_PROJECT, "p2", "live"],
    ] as const) {
      const s = { sessionId: id, projectRef: { machineId: "m1", projectId }, threadId: "th-task", taskId: "T1", state, control: "agent", startedAt: new Date(NOW).toISOString() };
      await tx`insert into browser_sessions (session_id, machine_id, project_id, started_ms, state, data) values (${id}, 'm1', ${projectId}, ${NOW}, ${state}, ${s}::jsonb)`;
    }
  });
}

beforeAll(async () => {
  now = NOW;
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const inst of [one, two]) {
    ports(inst.service).link = {
      send: async (_service, teamId, _machine, frame) => {
        down.push({ team: teamId, frame: frame as never });
      },
    };
  }
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0), (${a}, 'p-member', 'Bo', 'member', 1), (${b}, 'p-other', 'Cy', 'owner', 0)`;
  // Team a: W1 in p1, started by Bo, and W2 in p2; team b: its own p1 of the same names.
  await project(db, a, "m1", "p1");
  await project(db, a, "m1", "p2");
  await project(db, b, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ startedBy: { personId: "p-member" } }}::jsonb where team_id = ${a} and n = 1`;
  await seed(a, boxA);
  await seed(b, boxB);
  const login = { username: "bo@shop.example", password: PASSWORD, totp: TOTP };
  shop = (await older(one, a, { kind: "login", scope: "hub", label: "Shop", meta: { sites: ["shop.example"] } }, login)).itemId;
  address = (await older(one, a, { kind: "address", scope: "hub", label: "Home" }, { name: "Bo Example", line1: "1 Made-up Street", city: "Nowhere", country: "DE" })).itemId;
  card = (await older(one, a, { kind: "card", scope: "hub", label: "Team card" }, { number: "4242424242424242", month: "12", year: "2040", cvc: "123", name: "Bo Example" })).itemId;
  // Set aside by the one-team-vault upgrade: Ada's own, and Ada didn't start the work.
  own = (await older(one, a, { kind: "login", scope: "person", personId: "p-owner", label: "Ada's shop", meta: { sites: ["shop.example"] } }, { username: "ada", password: OWN_PASSWORD })).itemId;
  mine = (await older(one, a, { kind: "env", scope: "project", machineId: "m1", projectId: "p1", envName: "MY_VAR", meta: { secret: true } }, { value: VARIABLE })).itemId;
  ordered = (await older(one, a, { kind: "env", scope: "order", machineId: "m1", projectId: "p1", workstreamId: "W1", envName: "ORDER_VAR", meta: { secret: true } }, { value: VARIABLE })).itemId;
  elsewhere = (await older(one, a, { kind: "env", scope: "project", machineId: "m1", projectId: "p2", envName: "OTHER_VAR", meta: { secret: true } }, { value: VARIABLE })).itemId;
  theirs = (await older(two, b, { kind: "login", scope: "hub", label: "Shop", meta: { sites: ["shop.example"] } }, { username: "cy", password: B_PASSWORD })).itemId;
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  down.length = 0;
});

test("vault_items lists what the session may use, on either instance and never a value: its team vault and its own variables", async () => {
  const listed = {
    items: [
      { itemId: address, kind: "address", label: "Home" },
      { itemId: card, kind: "card", label: "Team card" },
      { itemId: shop, kind: "login", label: "Shop", sites: ["shop.example"], fields: ["username", "password", "totp"] },
      { itemId: mine, kind: "env", label: "MY_VAR", envName: "MY_VAR" },
      { itemId: ordered, kind: "env", label: "ORDER_VAR", envName: "ORDER_VAR" },
    ],
    op: "vault_items",
  };
  expect(await node(one, a, "vault_items")).toEqual(listed);
  expect(await node(two, a, "vault_items")).toEqual(listed);
  // For a site: its logins only; a look-alike gets none.
  expect(await node(two, a, "vault_items", { site: "https://www.shop.example/cart" })).toEqual({ items: [listed.items[2]], op: "vault_items" });
  expect(await node(one, a, "vault_items", { site: "shop.example.evil.test" })).toEqual({ items: [], op: "vault_items" });
  expect(await node(one, a, "vault_items", { kind: "env" })).toEqual({ items: listed.items.slice(3), op: "vault_items" });
  // Team b's session of the same names lists its own team vault alone.
  expect(await node(two, b, "vault_items")).toEqual({ items: [{ itemId: theirs, kind: "login", label: "Shop", sites: ["shop.example"], fields: ["username", "password"] }], op: "vault_items" });
  const said = JSON.stringify(down);
  for (const value of [PASSWORD, B_PASSWORD, OWN_PASSWORD, VARIABLE, TOTP, "4242424242424242"]) expect(said.includes(value)).toBe(false);
});

test("a fill through either instance is sealed to the node hosting the session, opens with its key alone, and leaves one audit row", async () => {
  const filled = await fill(two, a, "Shop");
  expect(filled).toEqual({ itemId: shop, label: "Shop", auditId: expect.any(Number), sealed: expect.any(String), op: "vault_fill" });
  expect(opened(boxA, filled.sealed)).toEqual({ value: PASSWORD, sites: ["shop.example"] });
  expect(opened(boxB, filled.sealed)).toBeNull();
  expect(opened(new Uint8Array(randomBytes(32)), filled.sealed)).toBeNull();
  // A one-time code is made fresh for the node; the item's id names it as well as its label.
  const otp = await fill(one, a, shop, "otp", "https://shop.example/2fa");
  expect(opened(boxA, otp.sealed)).toEqual({ value: totpCode(TOTP, NOW), sites: ["shop.example"] });
  // An address fills on a site the team vault has a login for.
  const home = await fill(one, a, "Home", "address", "https://shop.example/checkout");
  expect(opened(boxA, home.sealed)).toEqual({ name: "Bo Example", line1: "1 Made-up Street", city: "Nowhere", country: "DE", sites: [] });

  const rows = await audit(a);
  expect(rows.map((r) => [Number(r.n), r.item_id, r.action, r.outcome, r.person_id, r.task_id, r.workstream_id])).toEqual([
    [Number(filled.auditId), shop, "fill", "pending", "p-member", "T1", "W1"],
    [Number(otp.auditId), shop, "fill", "pending", "p-member", "T1", "W1"],
    [Number(home.auditId), address, "fill", "pending", "p-member", "T1", "W1"],
  ]);
  expect(rows[0]?.data).toEqual({ fields: ["password"], site: "www.shop.example", host: "m1", sessionId: SESSION, label: "Shop", kind: "login" });
  expect(await audit(b)).toEqual([]);
});

test("another team's item, another project's, a person's who didn't start the work and a site not the item's own are refused, each logged", async () => {
  const before = (await audit(a)).length;
  const noItem = (item: string) => ({ code: "not_found", message: `No vault item ${item} this session may use.`, fix: "List them with vault_items." });
  expect((await fill(one, a, theirs)).refused).toEqual(noItem(theirs));
  expect((await fill(two, a, elsewhere)).refused).toEqual(noItem(elsewhere));
  expect((await fill(one, a, own)).refused).toEqual(noItem(own));
  expect((await fill(two, a, "Ada's shop")).refused).toEqual(noItem("Ada's shop"));
  expect((await fill(one, a, "Shop", "password", "https://shop.example.evil.test/login")).refused).toEqual({
    code: "forbidden",
    message: "Shop is for shop.example, not shop.example.evil.test.",
    fix: "Fill it only on its own site; check the address bar for a look-alike.",
  });
  expect((await fill(two, a, "Shop", "password", "https://www.shop.example/", { frame: "https://pay.evil.test/" })).refused).toMatchObject({ code: "forbidden", message: "Shop is for shop.example, not pay.evil.test." });
  expect((await fill(one, a, "Home", "address", "https://nowhere.test/")).refused).toMatchObject({ code: "forbidden" });
  expect((await fill(one, a, "Team card", "password")).refused).toMatchObject({ code: "forbidden", message: "Team card is a card: cards fill only into a recorded purchase." });
  // Refused before anything is looked up, as on the hub: not https, an ended session, another project's session.
  expect((await fill(two, a, "Shop", "password", "http://shop.example/")).refused).toMatchObject({ code: "forbidden", message: "page isn't https: fleetd fills only over https." });
  expect((await node(one, a, "vault_fill", { sessionId: ENDED, item: "Shop", field: "password", page: "https://shop.example/" })).refused).toMatchObject({ code: "forbidden" });
  expect((await node(two, a, "vault_fill", { sessionId: OTHER_PROJECT, item: "Shop", field: "password", page: "https://shop.example/" })).refused).toMatchObject({ code: "not_found" });

  const refused = (await audit(a)).slice(before);
  expect(refused.map((r) => [r.item_id, r.action, r.outcome, r.data.site, r.data.label ?? null])).toEqual([
    ["", "fill_refused", "refused", "www.shop.example", null],
    ["", "fill_refused", "refused", "www.shop.example", null],
    ["", "fill_refused", "refused", "www.shop.example", null],
    ["", "fill_refused", "refused", "www.shop.example", null],
    [shop, "fill_refused", "refused", "shop.example.evil.test", "Shop"],
    [shop, "fill_refused", "refused", "www.shop.example", "Shop"],
    [address, "fill_refused", "refused", "nowhere.test", "Home"],
    [card, "fill_refused", "refused", "www.shop.example", "Team card"],
  ]);
  // The third refusal of the session within ten minutes records an activity line and wakes the lead (no persistent system chat row).
  const persistent = await db.admin`select 1 from chat_messages where team_id = ${a} and data ->> 'author' = 'system'`;
  expect(persistent).toHaveLength(0);
  const lines = await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_activity where team_id = ${a} order by n`;
  expect(lines.map((l) => l.text)).toEqual(["An agent tried to fill a vault item on www.shop.example; refused"]);
  const wakes = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a} order by n`;
  expect(wakes.map((w) => w.text)).toEqual([expect.stringContaining("www.shop.example")]);
  // Team b's own item fills for team b, sealed to its own node.
  const b1 = await fill(one, b, "Shop", "username");
  expect(opened(boxB, b1.sealed)).toEqual({ value: "cy", sites: ["shop.example"] });
  expect(opened(boxA, b1.sealed)).toBeNull();
  const said = JSON.stringify([down, await db.admin`select data from vault_audit`, await db.admin`select data from events`, await db.admin`select data from chat_messages`, await db.admin`select data from chat_activity`]);
  for (const value of [PASSWORD, B_PASSWORD, OWN_PASSWORD, VARIABLE]) expect(said.includes(value)).toBe(false);
});

test("two fills at once on two instances, room for one left in the item's hour: one fills, the other is refused", async () => {
  const at = now;
  now = at + 2 * 86_400_000;
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    for (let i = 0; i < FILLS_PER_ITEM_HOUR - 1; i++) {
      await tx`insert into vault_audit (at_ms, item_id, action, outcome, machine_id, project_id, data) values (${now}, ${shop}, 'fill', 'ok', 'm1', 'p1', ${{ host: "m1" }}::jsonb)`;
    }
  });
  // Both fills reach the point where they would write their row before either may: each counts what it can.
  const lock = await db.admin.reserve();
  try {
    await lock`begin`;
    await lock`lock table vault_audit in share mode`;
    const both = Promise.all([fill(one, a, "Shop"), fill(two, a, "Shop")]);
    await until(async () => (await db.admin`select 1 from pg_locks where not granted`).length >= 2, "both fills waiting");
    await lock`commit`;
    const outs = await both;
    expect(outs.filter((o) => o.sealed !== undefined).length).toBe(1);
    expect(outs.find((o) => o.refused)?.refused).toMatchObject({ code: "failed", reason: "vault_rate_limited" });
  } finally {
    lock.release();
    // Its rows go: the tests after it count fills at the earlier time.
    await db.admin`delete from vault_audit where team_id = ${a} and at_ms > ${at}`;
    now = at;
  }
});

test("only the machine hosting the session fills in it and reports the fill; a report retried on both instances settles it once", async () => {
  const lead = (via: string): LeadCaller => ({ projectRef: P1, by: "lead:m1/p1", agent: { kind: "task", taskId: "T1" }, via, threadId: "th-task" });
  expect((await direct(one, a, lead("m2"), "vault_fill", { sessionId: SESSION, item: "Shop", field: "password", page: "https://shop.example/" })).refused).toEqual({
    code: "forbidden",
    message: "Only the machine hosting a browser session fills in it.",
  });
  const { auditId } = await fill(one, a, "Shop", "username");
  expect((await direct(two, a, lead("m2"), "vault_filled", { auditId, ok: true })).refused).toEqual({ code: "forbidden", message: "Only the machine that filled reports the fill." });
  expect((await node(one, b, "vault_filled", { auditId, ok: true, typed: true })).refused).toMatchObject({ code: "not_found" });

  const answers = await Promise.all([node(one, a, "vault_filled", { auditId, ok: true, typed: true, message: "typed" }), node(two, a, "vault_filled", { auditId, ok: false, typed: false, message: "again" })]);
  expect(answers).toEqual([
    { auditId, op: "vault_filled" },
    { auditId, op: "vault_filled" },
  ]);
  const [row] = await db.admin<Audit[]>`select outcome, data from vault_audit where team_id = ${a} and n = ${Number(auditId)}`;
  expect([row?.outcome, row?.data.typed]).toEqual(row?.outcome === "ok" ? ["ok", true] : ["failed", false]);
  const settled = await db.admin`select 1 from events where team_id = ${a} and type = 'vault.used' and data #>> '{data,n}' = ${String(auditId)} and data #>> '{data,outcome}' <> 'pending'`;
  expect(settled.length).toBe(1);
  // One row for the fill, however often its outcome was reported.
  expect((await db.admin`select 1 from vault_audit where team_id = ${a} and n = ${Number(auditId)}`).length).toBe(1);
});

test("an item past its hourly fills is refused, logged, and fills again an hour later", async () => {
  const at = now;
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    for (let i = 0; i < FILLS_PER_ITEM_HOUR; i++) {
      await tx`insert into vault_audit (at_ms, item_id, action, outcome, machine_id, project_id, data) values (${at}, ${shop}, 'fill', 'ok', 'm1', 'p1', ${{ host: "m1" }}::jsonb)`;
    }
  });
  expect((await fill(two, a, "Shop")).refused).toEqual({ code: "failed", message: `Shop filled ${FILLS_PER_ITEM_HOUR} times this hour.`, fix: "Wait, then try again; say so in your result.", reason: "vault_rate_limited" });
  const [last] = (await audit(a)).slice(-1);
  expect([last?.action, last?.outcome]).toEqual(["fill_refused", "refused"]);
  now = at + 3_600_001;
  expect(opened(boxA, (await fill(one, a, "Shop")).sealed)).toEqual({ value: PASSWORD, sites: ["shop.example"] });
});

test("a computer's hourly fills are counted over every bot on it: a limited bot's too, and the refusal doesn't say whose", async () => {
  const at = now;
  now = at + 2 * 86_400_000;
  await limitBot(db, a, { machineId: "m1", projectId: "p2" }, [], false);
  try {
    await whole(one.service.db, a, (tx) => tx`insert into vault_audit (at_ms, item_id, action, outcome, machine_id, project_id, data)
      select ${now}, ${elsewhere}, 'fill', 'ok', 'm1', 'p2', ${{ host: "m1", label: "OTHER_VAR" }}::jsonb from generate_series(1, ${FILLS_PER_HOST_HOUR}::int)`);
    expect((await fill(two, a, "Shop")).refused).toEqual({ code: "failed", message: `m1 filled ${FILLS_PER_HOST_HOUR} values this hour.`, fix: "Wait, then try again.", reason: "vault_rate_limited" });
    const [last] = (await audit(a)).slice(-1);
    expect(last).toMatchObject({ action: "fill_refused", outcome: "refused" });
    expect(JSON.stringify(last)).not.toMatch(/p2|OTHER_VAR/);
  } finally {
    await limitBot(db, a, { machineId: "m1", projectId: "p2" }, undefined, false);
    // Its rows go: the tests after it count fills at the earlier time.
    await db.admin`delete from vault_audit where team_id = ${a} and at_ms > ${at}`;
    now = at;
  }
});

test("a task on fleetd's computers for a bot on another machine: the node it runs on fills in its session; its bot's machine and any other are refused", async () => {
  const BOXED = `B${"4".repeat(32)}`;
  // T2 of m1's bot runs on fleetd's computers (`hosted`), in a worktree outside every workspace there.
  const box = { machine: "hosted", threadId: "th-box", cwd: "/home/fleetd/work/th-box" };
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into machines (machine_id, data) values ('hosted', ${{ machineId: "hosted", boxPubKey: Buffer.from(publicKeyOf(boxHosted)).toString("base64") }}::jsonb)`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
      values ('m1', 'p1', 'W1', 'running', 'th-box', ${{ taskId: "T2", projectRef: P1, threadRef: { machineId: "hosted", threadId: "th-box" } }}::jsonb)`;
  });
  const report = { sessionId: BOXED, threadId: "th-box", purpose: "sign in", state: "live", control: "agent", startedAt: new Date(now).toISOString() };
  expect(await node(one, a, "browser_session", report, box)).toMatchObject({ sessionId: BOXED, state: "live" });
  const fillIn = (from: typeof box | undefined, on = one) =>
    node(on, a, "vault_fill", { sessionId: BOXED, item: "Shop", field: "password", page: "https://www.shop.example/login" }, from);
  const refused = { code: "forbidden", message: "Only the machine hosting a browser session fills in it.", fix: "Fill from the session's own node." };

  // Its own node: sealed to that node's key alone.
  const filled = await fillIn(box, two);
  expect(opened(boxHosted, filled.sealed)).toEqual({ value: PASSWORD, sites: ["shop.example"] });
  expect(opened(boxA, filled.sealed)).toBeNull();
  // The bot's own machine, and any other, are refused.
  expect((await fillIn(undefined)).refused).toEqual(refused);
  const lead = (via: string): LeadCaller => ({ projectRef: P1, by: "lead:m1/p1", agent: { kind: "task", taskId: "T2" }, via, threadId: "th-box" });
  expect((await direct(one, a, lead("m2"), "vault_fill", { sessionId: BOXED, item: "Shop", field: "password", page: "https://shop.example/" })).refused).toEqual({ code: refused.code, message: refused.message });
  const variable = (name: string) => node(two, a, "vault_fill", { sessionId: BOXED, name, field: "value", page: "https://panel.example" }, box);
  for (const [name, id] of [["MY_VAR", mine], ["ORDER_VAR", ordered]] as const) {
    const result = await variable(name);
    expect(result.refused).toBeUndefined();
    expect(result.itemId).toBe(id);
    expect(opened(boxHosted, result.sealed)).toEqual({ value: VARIABLE, sites: [] });
    expect(opened(boxA, result.sealed)).toBeNull();
    const row = (await audit(a)).find((entry) => Number(entry.n) === result.auditId);
    expect(row).toMatchObject({ task_id: "T2", workstream_id: "W1", data: { label: name, kind: "env", site: "panel.example", host: "hosted" } });
  }
  expect((await variable("OTHER_VAR")).refused).toMatchObject({ code: "not_found" });
  expect((await variable(mine)).refused).toMatchObject({ code: "not_found" });
  expect(JSON.stringify([down, await audit(a)])).not.toContain(VARIABLE);
  // A later report from another machine of the bot doesn't move where it runs.
  expect(await node(one, a, "browser_session", { ...report, threadId: "th-task" })).toMatchObject({ sessionId: BOXED });
  expect((await fillIn(undefined, two)).refused).toEqual(refused);
  expect(opened(boxHosted, (await fillIn(box)).sealed)).toEqual({ value: PASSWORD, sites: ["shop.example"] });
  expect((await variable("MY_VAR")).refused).toMatchObject({ code: "forbidden" });
});

test("a variable kept for the orders that name it: a session whose order doesn't name it is told so by name, and has it once its lead names the order", async () => {
  const kept = (await older(one, a, { kind: "env", scope: "project", machineId: "m1", projectId: "p1", envName: "PROD_KEY", meta: { secret: true, orders: [] } }, { value: VARIABLE })).itemId;
  const env = (from?: { machine: string; threadId: string; cwd: string }) => node(one, a, "vault_items", { kind: "env" }, from);
  const mineAndOrdered = [
    { itemId: mine, kind: "env", label: "MY_VAR", envName: "MY_VAR" },
    { itemId: ordered, kind: "env", label: "ORDER_VAR", envName: "ORDER_VAR" },
  ];
  // The agent says so to its lead, by name; the lead is told how to name it for an order.
  expect(await env()).toEqual({
    items: mineAndOrdered,
    orderOnly: ["PROD_KEY"],
    next: "PROD_KEY is kept for the orders that name it, and yours doesn't. If your task needs it, tell your lead with ask_lead, by name.",
    op: "vault_items",
  });
  const lead = await env({ machine: "m1", threadId: "th-lead", cwd: "/work/p1" });
  expect(lead).toMatchObject({ items: [mineAndOrdered[0]], orderOnly: ["PROD_KEY"] });
  expect(String(lead.next)).toStartWith("PROD_KEY is kept for the orders that name it: no agent gets it until you name it for its order (vault_share with name and workstreamId).");
  const value = () => node(two, a, "vault_fill", { sessionId: SESSION, field: "value", name: "PROD_KEY", page: "https://www.shop.example/login", target: "#token" });
  expect(await value()).toEqual({
    refused: { code: "not_found", message: "No vault variable PROD_KEY this session may use.", fix: "PROD_KEY is kept for the orders that name it, and yours doesn't. If your task needs it, tell your lead with ask_lead, by name." },
  });

  // Named for the session's order: listed as any of its variables, and filled.
  await OPS.vault_share!(one.service, a, { projectRef: P1, by: "lead:m1/p1", agent: { kind: "lead" }, via: "m1" }, { op: "vault_share", name: "PROD_KEY", workstreamId: "W1" });
  expect(await env()).toEqual({ items: [mineAndOrdered[0], mineAndOrdered[1], { itemId: kept, kind: "env", label: "PROD_KEY", envName: "PROD_KEY" }], op: "vault_items" });
  expect(await value()).not.toHaveProperty("refused");
  expect(JSON.stringify(down)).not.toContain(VARIABLE);
});
