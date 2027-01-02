// The vault's item tools through two instances on one database, as a person's devices call them: each call goes
// to the other instance than the one before, a second team sees nothing of the first's, and no value is in a row,
// an answer that isn't a reveal, an audit entry or an event.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { REVEALS_PER_HOUR } from "../../src/vault/tools.ts";
import { database, instance, key, limitBot, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let now = NOW;
const clock = { now: () => now };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Item = { itemId: string; kind: string; scope: string; label: string; meta: Record<string, unknown>; envName?: string; value?: string; version: number; deletedMs?: number; canEdit: boolean; canReveal: boolean };
type Refused = { refused: { code: string; message: string; fix?: string; reason?: string } };
type Entry = { n: number; atMs: number; itemId: string; action: string; outcome: string; personId?: string; deviceId?: string; machineId?: string; projectId?: string; data: Record<string, unknown> };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
/** Team a's owner (an admin), a member who operates, and an agent's key; team b's owner. */
let owner: Client;
let member: Client;
let agent: Client;
let other: Client;
let boxA: string;
let boxB: string;
const P1 = { machineId: "m1", projectId: "p1" };
/** An item id nobody has. */
const NONE = `V${"0".repeat(32)}`;

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  for (const [teamId, people] of [
    [a, ["p-owner", "p-member"]],
    [b, ["p-other"]],
  ] as const) {
    for (const [i, personId] of people.entries()) {
      await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, ${personId}, ${personId}, ${i === 0 ? "owner" : "member"}, ${i})`;
    }
  }
  owner = await mcpClient(ports, "a", await key(db, a, "owner", { role: "admin", human: true, person: "p-owner" }));
  member = await mcpClient(ports, "a", await key(db, a, "member", { role: "operate", human: true, person: "p-member" }));
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "admin" }));
  other = await mcpClient(ports, "b", await key(db, b, "other", { role: "admin", human: true, person: "p-other" }));
  await project(db, a, "m1", "p1");
  await project(db, b, "m1", "p1");
  boxA = (await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  boxB = (await other.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
});
afterAll(() => stopCluster(db, one, two));

/** `fields` as an app seals them to a team's box key. */
const sealed = (fields: unknown, to = boxA) => Buffer.from(sealBox(new Uint8Array(Buffer.from(to, "base64")), new Uint8Array(Buffer.from(JSON.stringify(fields))))).toString("base64");

/** The fields a reveal answers, opened with the one-time key the app made for it. */
async function reveal(as: Client, itemId: string, fields: string[]): Promise<Record<string, string> | Refused["refused"]> {
  const secret = new Uint8Array(randomBytes(32));
  const answer = await as.call<{ sealed: string } & Partial<Refused>>("vault_reveal", { itemId, fields, replyKey: Buffer.from(publicKeyOf(secret)).toString("base64") });
  if (answer.refused) return answer.refused;
  const plain = openSealed(secret, new Uint8Array(Buffer.from(answer.sealed, "base64")));
  return JSON.parse(Buffer.from(plain as Uint8Array).toString("utf8")) as Record<string, string>;
}

const save = async (as: Client, input: Record<string, unknown>) => (await as.call<{ item: Item } & Partial<Refused>>("vault_save", input)) as { item: Item; refused?: Refused["refused"] };
const list = async (as: Client, input: Record<string, unknown> = {}) => (await as.call<{ items: Item[] }>("vault_list", input)).items;
const audit = async (as: Client, input: Record<string, unknown> = {}) => await as.call<{ entries: Entry[]; more: boolean }>("vault_audit", input);
const variable = (envName: string, value: string, more: Record<string, unknown> = {}) => ({ kind: "env", scope: "project", ...P1, envName, sealed: sealed({ value }), ...more });
const events = (teamId: string) => db.admin<{ type: string; machine_id: string | null; data: Record<string, unknown> }[]>`
  select type, machine_id, data from events where team_id = ${teamId} and type like 'vault.%' order by seq`;
/** Everything the database and the log hold of a team's vault, as text: where a value must never be. */
async function kept(teamId: string): Promise<string> {
  const items = await db.admin`select item_id, label, meta, env_name, encode(sealed, 'escape') as sealed from vault_items where team_id = ${teamId}`;
  const rows = await db.admin`select data::text from vault_audit where team_id = ${teamId}`;
  return JSON.stringify([items, rows, await events(teamId)]);
}

test("an agent's key is refused by every tool, whatever its role", async () => {
  const refusal = { code: "forbidden", message: "The vault is a person's: only their own devices list and change it.", fix: "Agents fill and get variables through their nodes." };
  for (const [name, input] of [
    ["vault_status", {}],
    ["vault_list", {}],
    ["vault_get", { itemId: NONE }],
    ["vault_save", { kind: "login", label: "x", sealed: sealed({ password: "x" }) }],
    ["vault_delete", { itemId: NONE }],
    ["vault_restore", { itemId: NONE }],
    ["vault_move", { itemId: NONE }],
    ["vault_reveal", { itemId: NONE, fields: ["password"], replyKey: Buffer.alloc(32).toString("base64") }],
    ["vault_audit", {}],
    ["vault_unlock", { sealed: sealed({ passphrase: "x" }) }],
    ["vault_rotate", {}],
  ] as const) {
    expect(await agent.call<Refused>(name, input), name).toEqual({ refused: refusal });
  }
  expect((await db.admin`select 1 from vault_items where team_id = ${a}`).length).toBe(0);
});

test("a login saved on one instance is the team's on the other: everyone on it lists it, its creator changes and reveals it, and no other team has it", async () => {
  const { item } = await save(owner, { kind: "login", label: "  Mail  ", sites: ["mail.example.com"], sealed: sealed({ username: "ada", password: "hunter2-of-team-a" }) });
  expect(item).toMatchObject({ kind: "login", scope: "hub", label: "Mail", personId: "p-owner", version: 1, createdMs: NOW, updatedBy: "p-owner", canEdit: true, canReveal: true });
  expect(item.meta).toMatchObject({ sites: ["mail.example.com"], source: { kind: "typed" } });
  expect(JSON.stringify(item)).not.toContain("hunter2");

  // The next call is the other instance's.
  expect((await list(owner)).map((x) => x.itemId)).toEqual([item.itemId]);
  expect(await list(owner, { query: "mail.ex" })).toHaveLength(1);
  expect(await list(owner, { kind: "card" })).toHaveLength(0);
  const got = await owner.call<{ item: Item; activity: Entry[] }>("vault_get", { itemId: item.itemId });
  expect(got.item).toEqual(item);
  expect(got.activity).toMatchObject([{ itemId: item.itemId, action: "create", outcome: "ok", atMs: NOW, personId: "p-owner", data: { label: "Mail", kind: "login" } }]);
  expect(await reveal(owner, item.itemId, ["password", "totp"])).toEqual({ password: "hunter2-of-team-a" });
  expect(await reveal(owner, item.itemId, ["username"])).toEqual({ username: "ada" });

  // A change keeps the fields it doesn't name, under a new version.
  const changed = await save(owner, { itemId: item.itemId, label: "Mail, work", sealed: sealed({ password: "hunter3-of-team-a" }) });
  expect(changed.item).toMatchObject({ label: "Mail, work", version: 2 });
  expect(await reveal(owner, item.itemId, ["username", "password"])).toEqual({ username: "ada", password: "hunter3-of-team-a" });

  // The member of the same team lists and reads it, and its log; changing, deleting and revealing it are its
  // creator's or an admin's.
  expect((await list(member)).map((x) => [x.itemId, x.canEdit, x.canReveal])).toEqual([[item.itemId, false, false]]);
  expect((await member.call<{ item: Item }>("vault_get", { itemId: item.itemId })).item).toMatchObject({ label: "Mail, work", personId: "p-owner", canEdit: false, canReveal: false });
  expect((await audit(member, { itemId: item.itemId })).entries.map((e) => e.action)).toContain("create");
  expect((await save(member, { itemId: item.itemId, label: "Mine now" })).refused).toEqual({ code: "forbidden", message: "You can't change Mail, work.", fix: "Ask its creator or an admin." });
  expect(await member.call<Refused>("vault_delete", { itemId: item.itemId })).toEqual({ refused: { code: "forbidden", message: "You can't delete Mail, work.", fix: "Ask its creator or an admin." } });
  expect(await reveal(member, item.itemId, ["password"])).toEqual({ code: "forbidden", message: "You can't reveal Mail, work.", fix: "Its creator or an admin can." });
  // The refused reveal stays in the item's activity, with who tried; it counts as none of the hour's reveals.
  expect((await audit(owner, { itemId: item.itemId })).entries.filter((e) => e.outcome === "refused")).toMatchObject([
    { action: "reveal", personId: "p-member", data: { label: "Mail, work", message: "only its creator or an admin can show it" } },
  ]);
  // Nothing in the team vault moves: only what the upgrade set aside does.
  expect(await owner.call<Refused>("vault_move", { itemId: item.itemId })).toEqual({
    refused: { code: "invalid", message: "Mail, work isn't set aside.", fix: "Only an item set aside at the upgrade moves." },
  });
  expect((await list(member))[0]).toMatchObject({ label: "Mail, work", version: 2 });

  // Not the other team's: the id tells nothing.
  const gone = { refused: { code: "not_found", message: `No vault item ${item.itemId}.`, fix: "List them with vault_list." } };
  expect(await list(other)).toEqual([]);
  expect(await other.call<Refused>("vault_get", { itemId: item.itemId })).toEqual(gone);
  expect(await other.call<Refused>("vault_save", { itemId: item.itemId, label: "Mine now" })).toEqual(gone);
  expect(await other.call<Refused>("vault_delete", { itemId: item.itemId })).toEqual(gone);
  expect(await other.call<Refused>("vault_delete", { itemId: item.itemId, purge: true })).toEqual(gone);
  expect(await other.call<Refused>("vault_restore", { itemId: item.itemId })).toEqual(gone);
  expect(await other.call<Refused>("vault_move", { itemId: item.itemId })).toEqual(gone);
  expect(await other.call<Refused>("vault_audit", { itemId: item.itemId })).toEqual(gone);
  expect(await reveal(other, item.itemId, ["password"])).toEqual(gone.refused);
  expect((await audit(other)).entries).toEqual([]);

  // A value sealed to another team's box key isn't opened, nor is one that isn't a box or isn't JSON.
  const notOurs = { refused: { code: "invalid", message: "The value wasn't sealed to this workspace's key.", fix: "Seal it to hubBoxKey from vault_status and try again." } };
  expect(await owner.call<Refused>("vault_save", { kind: "login", label: "Theirs", sealed: sealed({ password: "x" }, boxB) })).toEqual(notOurs);
  expect(await owner.call<Refused>("vault_save", { kind: "login", label: "Theirs", sealed: Buffer.from("no box at all, only some bytes that are long enough to be one").toString("base64") })).toEqual(notOurs);
  const text = Buffer.from(sealBox(new Uint8Array(Buffer.from(boxA, "base64")), new Uint8Array(Buffer.from("not json")))).toString("base64");
  expect(await owner.call<Refused>("vault_save", { kind: "login", label: "Text", sealed: text })).toEqual({ refused: { code: "invalid", message: "The sealed value isn't JSON." } });

  // Nothing kept holds a value, and the other team's tables hold nothing at all.
  const all = await kept(a);
  expect(all).toContain(item.itemId);
  expect(all).not.toContain("hunter");
  expect(await kept(b)).toBe("[[],[],[]]");
  const [row] = await db.admin<{ key_id: string; created_by: string; n: number }[]>`select key_id, created_by, length(sealed) as n from vault_items where item_id = ${item.itemId}`;
  expect(row).toMatchObject({ key_id: "k1", created_by: "p-owner" });
});

test("a person reveals thirty values an hour, counted over both instances", async () => {
  const { item } = await save(other, { kind: "login", label: "Bank", sealed: sealed({ password: "pw-of-team-b" }, boxB) });
  // Half on each instance, four at a time.
  for (let i = 0; i < REVEALS_PER_HOUR; i += 5) {
    const answers = await Promise.all([0, 1, 2, 3, 4].map(() => reveal(other, item.itemId, ["password"])));
    expect(answers).toEqual(Array(5).fill({ password: "pw-of-team-b" }));
  }
  const limited = { code: "failed", message: "You revealed 30 values this hour.", fix: "Wait a little, then try again.", reason: "vault_rate_limited" };
  expect(await reveal(other, item.itemId, ["password"])).toEqual(limited);
  expect(await reveal(other, item.itemId, ["password"])).toEqual(limited);
  // Another team's person is not counted with them.
  const [first] = await list(owner, { kind: "login" });
  expect(await reveal(owner, (first as Item).itemId, ["username"])).toEqual({ username: "ada" });
  // An hour after the first ones, there is room again.
  now += 3600_000;
  expect(await reveal(other, item.itemId, ["password"])).toEqual({ password: "pw-of-team-b" });
  const log = await audit(other, { itemId: item.itemId, limit: 500 });
  expect(log.entries.filter((e) => e.action === "reveal")).toHaveLength(REVEALS_PER_HOUR + 1);
  expect(log.entries[0]).toMatchObject({ action: "reveal", atMs: now, personId: "p-other", data: { label: "Bank", kind: "login", fields: ["password"] } });
});

test("a rotation puts every item of the team, the trash too, under a fresh key while saves go on, and leaves the other team's", async () => {
  expect(await member.call<Refused>("vault_rotate")).toMatchObject({ refused: { code: "forbidden", message: "This key lacks the admin role." } });
  const trashed = await save(owner, { kind: "login", label: "Old", sealed: sealed({ password: "in-the-trash" }) });
  await owner.call("vault_delete", { itemId: trashed.item.itemId });
  await save(member, variable("API_BASE", "https://api.example.com", { secret: false }));
  const before =await db.admin<{ item_id: string; sealed: Uint8Array }[]>`select item_id, sealed from vault_items where team_id = ${a} order by item_id`;
  const theirs = await db.admin<{ item_id: string; sealed: Uint8Array; key_id: string }[]>`select item_id, sealed, key_id from vault_items where team_id = ${b} order by item_id`;

  // Saves racing it on both instances: each is sealed under the key before or the one after, never lost between.
  const [rotated, ...saves] = await Promise.all([
    owner.call<{ keyId: string; rewrapped: number }>("vault_rotate"),
    ...[1, 2, 3, 4, 5, 6].map((i) => save(member, variable(`RACE_${i}`, `raced ${i}`, { secret: false }))),
  ]);
  expect(rotated.keyId).toBe("k2");
  expect(rotated.rewrapped).toBeGreaterThanOrEqual(before.length);
  expect(saves.map((s) => s.refused)).toEqual(Array(6).fill(undefined));
  const after = await db.admin<{ item_id: string; sealed: Uint8Array; key_id: string }[]>`select item_id, sealed, key_id from vault_items where team_id = ${a} order by item_id`;
  expect(after).toHaveLength(before.length + 6);
  expect(after.every((x) => x.key_id === "k2")).toBe(true);
  for (const was of before) expect(Buffer.from(after.find((x) => x.item_id === was.item_id)?.sealed as Uint8Array).equals(Buffer.from(was.sealed))).toBe(false);
  expect(await db.admin`select item_id, sealed, key_id from vault_items where team_id = ${b} order by item_id`).toEqual(theirs as never);
  expect(theirs.every((x) => x.key_id === "k1")).toBe(true);
  expect(await db.admin`select key_id from vault_team_keys where team_id = ${a} and purpose = 'vault'`).toEqual([{ key_id: "k2" }] as never);

  // Everything still opens, on either instance: plain values in the list, a reveal, and what was in the trash.
  expect((await owner.call<{ keyId: string }>("vault_status")).keyId).toBe("k2");
  const variables = await list(member, { ...P1 });
  expect(variables.filter((x) => x.envName?.startsWith("RACE_")).map((x) => x.value)).toEqual([1, 2, 3, 4, 5, 6].map((i) => `raced ${i}`));
  expect(variables.find((x) => x.envName === "API_BASE")?.value).toBe("https://api.example.com");
  await owner.call("vault_restore", { itemId: trashed.item.itemId });
  expect(await reveal(owner, trashed.item.itemId, ["password"])).toEqual({ password: "in-the-trash" });
  const changed = await save(owner, { itemId: trashed.item.itemId, sealed: sealed({ username: "new" }) });
  expect(changed.item.version).toBe(2);
  expect(await reveal(owner, trashed.item.itemId, ["username", "password"])).toEqual({ username: "new", password: "in-the-trash" });
  const [row] = await db.admin<{ data: { count: number } }[]>`select data from vault_audit where team_id = ${a} and action = 'rotate'`;
  expect(row?.data.count).toBe(rotated.rewrapped);

  // A second one, and an item damaged outside fleetd: it says which, and the key stays.
  expect(await owner.call("vault_rotate")).toMatchObject({ keyId: "k3" });
  await db.admin`update vault_items set version = version + 1 where team_id = ${a} and item_id = ${trashed.item.itemId}`;
  expect(await owner.call<Refused>("vault_rotate")).toEqual({
    refused: { code: "failed", message: `The vault item ${trashed.item.itemId} doesn't open: it was changed outside fleetd.`, fix: "Delete it and save it again." },
  });
  expect((await owner.call<{ keyId: string }>("vault_status")).keyId).toBe("k3");
  expect(await reveal(owner, trashed.item.itemId, ["password"])).toMatchObject({ code: "failed", message: expect.stringContaining("doesn't open") });
  expect(await owner.call("vault_delete", { itemId: trashed.item.itemId })).toMatchObject({ itemId: trashed.item.itemId });
});

test("an item's uses are shown where the key reads: those on its machines and those on none", async () => {
  const desk = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "desk", { role: "operate", machines: ["m1"], human: true, person: "p-member" }));
  const { item } = await save(owner, { kind: "login", label: "Shop", sites: ["shop.example.com"], sealed: sealed({ username: "ada", password: "pw" }) });
  for (const [machineId, projectId] of [["m1", "p1"], ["m2", "p9"]]) {
    await one.service.db.transaction(a, (tx) => tx`insert into vault_audit (at_ms, item_id, action, outcome, machine_id, project_id, data) values (${NOW}, ${item.itemId}, 'fill', 'ok', ${machineId!}, ${projectId!}, '{}')`);
  }
  const uses = (entries: Entry[]) => entries.filter((e) => e.itemId === item.itemId).map((e) => [e.action, e.machineId ?? null]);
  const all = [["fill", "m2"], ["fill", "m1"], ["create", null]];
  const mine = [["fill", "m1"], ["create", null]];
  const got = (as: Client) => as.call<{ activity: Entry[] }>("vault_get", { itemId: item.itemId });
  expect(uses((await got(desk)).activity)).toEqual(mine);
  expect(uses((await audit(desk, { itemId: item.itemId })).entries)).toEqual(mine);
  expect(uses((await audit(desk)).entries)).toEqual(mine);
  // A page is of what the key reads, and says whether more follows.
  expect(await audit(desk, { itemId: item.itemId, limit: 1 })).toMatchObject({ entries: [{ action: "fill", machineId: "m1" }], more: true });
  // A key that reads every machine sees them all, as before.
  expect(uses((await got(owner)).activity)).toEqual(all);
  expect(uses((await audit(owner, { itemId: item.itemId })).entries)).toEqual(all);
  expect(uses((await audit(owner)).entries)).toEqual(all);
});

test("an item of a limited bot can't be deleted by someone who isn't on it: the answer is a missing item's", async () => {
  const { item } = await owner.call<{ item: Item }>("vault_save", variable("LIMITED", "synthetic"));
  const outsider = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "second", { role: "admin", human: true, person: "p-member" }));
  await db.admin`insert into bot_limits (team_id, machine_id, project_id, limited_by, limited_ms) values (${a}, 'm1', 'p1', 'p-owner', 1)`;
  await db.admin`insert into bot_people (team_id, machine_id, project_id, person_id, added_by, added_ms) values (${a}, 'm1', 'p1', 'p-owner', 'p-owner', 1)`;
  for (const purge of [false, true]) {
    expect(await outsider.call<Refused>("vault_delete", { itemId: item.itemId, purge })).toEqual({
      refused: { code: "not_found", message: `No vault item ${item.itemId}.`, fix: "List them with vault_list." },
    });
  }
  // An agent's key hears the same of it as of an item that was never there.
  expect(await agent.call<Refused>("vault_delete", { itemId: item.itemId })).toEqual(await agent.call<Refused>("vault_delete", { itemId: `V${"0".repeat(32)}` }));
  expect((await owner.call<{ item: Item }>("vault_get", { itemId: item.itemId })).item).not.toHaveProperty("deletedMs");
  expect((await owner.call<{ deletedMs?: number }>("vault_delete", { itemId: item.itemId })).deletedMs).toBe(now);
});

test("a rotation by an admin who isn't on a limited bot takes its items along: they open under the new key", async () => {
  const limited = { machineId: "m1", projectId: "payroll" };
  await project(db, a, "m1", "payroll");
  const { item } = await save(owner, { kind: "env", scope: "project", ...limited, envName: "PAYROLL", sealed: sealed({ value: "wages" }) });
  // The item the rotation above left damaged is out of the way.
  await db.admin`delete from vault_items where team_id = ${a} and item_id != ${item.itemId}`;
  await limitBot(db, a, limited, ["p-owner"]);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-admin', 'p-admin', 'admin', 3)`;
  const outsider = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "rotator", { role: "admin", human: true, person: "p-admin" }));
  expect(await outsider.call<Refused>("vault_get", { itemId: item.itemId })).toMatchObject({ refused: { code: "not_found" } });
  const { keyId, rewrapped } = await outsider.call<{ keyId: string; rewrapped: number }>("vault_rotate");
  expect(rewrapped).toBe(1);
  expect(await db.admin`select key_id from vault_items where item_id = ${item.itemId}`).toEqual([{ key_id: keyId }] as never);
  expect(await reveal(owner, item.itemId, ["value"])).toEqual({ value: "wages" });
});

test("the values a person revealed this hour are counted over every bot, those they were taken off since too", async () => {
  const hers = { machineId: "m1", projectId: "left" };
  await project(db, a, "m1", "left");
  await limitBot(db, a, hers, ["p-member"]);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-moved', 'p-moved', 'admin', 4)`;
  const moved = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "moved", { role: "admin", human: true, person: "p-moved" }));
  const { item } = await save(moved, { kind: "login", label: "Door", sites: ["door.example.com"], sealed: sealed({ username: "ada", password: "x" }) });
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into vault_audit (at_ms, item_id, action, outcome, person_id, machine_id, project_id, data)
      select ${now}, ${NONE}, 'reveal', 'ok', 'p-moved', 'm1', 'left', '{}'::jsonb from generate_series(1, ${REVEALS_PER_HOUR})`;
  });
  const said = await reveal(moved, item.itemId, ["password"]);
  expect(said).toMatchObject({ message: `You revealed ${REVEALS_PER_HOUR} values this hour.` });
  expect(JSON.stringify(said)).not.toContain("left");
});
