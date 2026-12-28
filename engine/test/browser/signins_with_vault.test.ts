// A bot's saved browser sign-ins where the service keeps them under the team's vault key (`config.signinsKey`,
// src/browser/signins.ts), with a master key that can be shut as a self-hosted workspace's behind a passphrase is:
// a save lands under the vault key, never the `seal` key; with the vault locked a session is told its sign-ins are
// held and a save changes nothing; a set kept before under the `seal` key still opens, and `keepWithVault` puts it
// under the vault key, stopped anywhere each set opening with exactly one of the two; a vault key rotation takes the
// sets with it. Without the setting a set is under the `seal` key, as it was.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { locked } from "fleetd/hub/vault/item";
import { ToolError } from "fleetd/shared/errors";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { SavedCookie, SavedSignins } from "fleetd/shared/signins";
import type { Service } from "../../src/area.ts";
import { HELD, keepAllWithVault, keepWithVault } from "../../src/browser/signins.ts";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { MasterKey } from "../../src/vault/master_key.ts";
import { open, openWithVault } from "../../src/vault/team_keys.ts";
import { database, instance, key, limitBot, mcpClient, project, type TestDb, team, stopCluster, waitUntil } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

/** A master key that, while `shut`, refuses a team's vault key as one behind a passphrase does, and gives the rest. */
class Shuttable extends MasterKey {
  shut = false;
  #refuse(aad: Uint8Array): void {
    if (this.shut && Buffer.from(aad).toString("utf8").split("|")[2] === "vault") throw locked();
  }
  override wrap(k: Uint8Array, aad: Uint8Array): Uint8Array {
    this.#refuse(aad);
    return super.wrap(k, aad);
  }
  override unwrap(wrapped: Uint8Array, aad: Uint8Array): Uint8Array | null {
    this.#refuse(aad);
    return super.unwrap(wrapped, aad);
  }
}

const master = new Shuttable(new Uint8Array(randomBytes(32)));
let db: TestDb;
/** Keeps sets under the vault key. */
let withVault: Instance;
/** The same database and master key, without the setting: sets under the `seal` key. */
let plain: Instance;
let a: string;
let owner: Awaited<ReturnType<typeof mcpClient>>;
let hubBox: string;
const own = new Uint8Array(randomBytes(32));
const P1 = { machineId: "m1", projectId: "p1" };
const P2 = { machineId: "m1", projectId: "p2" };
const P3 = { machineId: "m1", projectId: "p3" };
const P4 = { machineId: "m1", projectId: "p4" };
// Made-up values, long and distinctive enough that finding one anywhere is a leak.
const SID = "made-up-session-cookie-51c0aa3e97d4";
const OLD = "made-up-cookie-kept-before-8b2f6610ce";
const LATER = "made-up-cookie-saved-later-0d4e7a19f3";
const said: string[] = [];
const log = { warn: console.warn, log: console.log, error: console.error };

const caller = (projectRef = P1): LeadCaller => ({ projectRef, by: `lead:${projectRef.machineId}/${projectRef.projectId}`, agent: { kind: "lead" } as LeadCaller["agent"], via: projectRef.machineId });
const cookie = (name: string, value: string, at: number): SavedCookie => ({ name, value, domain: ".app.example", path: "/", expires: -1, httpOnly: true, secure: true, at });
const set = (cookies: SavedCookie[]): SavedSignins => ({ v: 1, cookies, gone: [], origins: [] });
const sealedTo = (box: string, v: unknown) => Buffer.from(sealBox(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(Buffer.from(JSON.stringify(v))))).toString("base64");

async function call(on: Instance, op: "browser_signins_get" | "browser_signins_put", who: LeadCaller, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  try {
    return await OPS[op]!(on.service, a, who, { op, ...fields });
  } catch (error) {
    if (error instanceof ToolError) return { refused: { code: error.code, message: error.message } };
    throw error;
  }
}
const put = (on: Instance, who: LeadCaller, cookies: SavedCookie[], epoch = 0) => call(on, "browser_signins_put", who, { epoch, sealed: sealedTo(hubBox, set(cookies)) });
/** What the machine's node opens from a get: its cookies, or undefined when no set was sent. */
function values(got: Record<string, unknown>): string[] | undefined {
  if (got.sealed === undefined) return undefined;
  const bytes = openSealed(own, new Uint8Array(Buffer.from(String(got.sealed), "base64")));
  return bytes ? (JSON.parse(Buffer.from(bytes).toString("utf8")) as SavedSignins).cookies.map((c) => `${c.name}=${c.value}`).sort() : undefined;
}
const bytesOf = async (p: typeof P1) =>
  Buffer.from((await db.admin<{ sealed: Uint8Array }[]>`select sealed from browser_signins where team_id = ${a} and machine_id = ${p.machineId} and project_id = ${p.projectId}`)[0]!.sealed);
/** Which of the team's two keys opens the bot's set at rest, straight from its row. */
async function under(service: Service, p: typeof P1): Promise<("vault" | "seal")[]> {
  const sealed = new Uint8Array(await bytesOf(p));
  return service.db.transaction(a, async (tx) => {
    const at = { tx, service };
    return [...((await openWithVault(at, "browser-signins", sealed)) ? (["vault"] as const) : []), ...((await open(at, sealed)) ? (["seal"] as const) : [])];
  });
}

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  withVault = await instance(db, "one", { clock, config: { masterKey: master, signinsKey: "vault" } });
  plain = await instance(db, "two", { clock, config: { masterKey: master } });
  console.warn = (...args: unknown[]) => void said.push(args.join(" "));
  console.log = (...args: unknown[]) => void said.push(args.join(" "));
  console.error = (...args: unknown[]) => void said.push(args.join(" "));
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0)`;
  owner = await mcpClient([withVault.httpPort], "a", await key(db, a, "owner", { role: "admin", human: true, person: "p-owner" }));
  for (const p of [P1, P2, P3, P4]) await project(db, a, p.machineId, p.projectId, p.projectId);
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into machines (machine_id, data) values ('m1', ${{ machineId: "m1", boxPubKey: Buffer.from(publicKeyOf(own)).toString("base64") }}::jsonb)`;
  });
  hubBox = (await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
});
afterAll(async () => {
  Object.assign(console, log);
  await stopCluster(db, withVault, plain);
});

test("a save lands under the team's vault key and the next session gets it; without the setting it is under the seal key, as before", async () => {
  expect(await put(withVault, caller(P1), [cookie("sid", SID, NOW - 1000)])).toEqual({ saved: true, cookies: 1 });
  expect(await under(withVault.service, P1)).toEqual(["vault"]);
  expect(values(await call(withVault, "browser_signins_get", caller(P1)))).toEqual([`sid=${SID}`]);
  // The service that wasn't told to: the team's seal key, and nothing of the vault key.
  expect(await put(plain, caller(P2), [cookie("old", OLD, NOW - 1000)])).toEqual({ saved: true, cookies: 1 });
  expect(await under(plain.service, P2)).toEqual(["seal"]);
  expect(values(await call(plain, "browser_signins_get", caller(P2)))).toEqual([`old=${OLD}`]);
});

test("with the vault locked a session is told its sign-ins are held, a save changes nothing, and both work again once it is open", async () => {
  const before = await bytesOf(P1);
  master.shut = true;
  try {
    // What to seal a save to is still answered: only the set waits.
    expect(await call(withVault, "browser_signins_get", caller(P1))).toEqual({ sealTo: hubBox, epoch: 0, held: HELD });
    expect(HELD).toBe("the workspace's vault is locked");
    // A set kept before under the seal key is held too: locked is locked.
    expect(await call(withVault, "browser_signins_get", caller(P2))).toEqual({ sealTo: hubBox, epoch: 0, held: HELD });
    // A bot with none is told none, not that they are held.
    expect(await call(withVault, "browser_signins_get", caller(P3))).toEqual({ sealTo: hubBox, epoch: 0 });
    expect(await put(withVault, caller(P1), [cookie("later", LATER, NOW)])).toEqual({ saved: false, cookies: 0 });
    expect(await put(withVault, caller(P3), [cookie("later", LATER, NOW)])).toEqual({ saved: false, cookies: 0 });
    expect((await bytesOf(P1)).equals(before)).toBe(true);
    expect(await db.admin`select 1 from browser_signins where team_id = ${a} and project_id = 'p3'`).toEqual([]);
    // Nothing moves while it is locked, and nothing is lost.
    expect(await keepAllWithVault(withVault.service)).toEqual({ moved: 0, left: 2 });
    expect((await bytesOf(P1)).equals(before)).toBe(true);
  } finally {
    master.shut = false;
  }
  expect(values(await call(withVault, "browser_signins_get", caller(P1)))).toEqual([`sid=${SID}`]);
  expect(await put(withVault, caller(P1), [cookie("later", LATER, NOW)])).toEqual({ saved: true, cookies: 2 });
  expect(values(await call(withVault, "browser_signins_get", caller(P1)))).toEqual([`later=${LATER}`, `sid=${SID}`]);
});

test("a set kept before under the seal key still opens, and goes under the vault key: stopped before it commits, it is under the seal key whole; run twice, the same", async () => {
  // Read where it is, before anything moved it.
  expect(values(await call(withVault, "browser_signins_get", caller(P2)))).toEqual([`old=${OLD}`]);
  expect(await under(withVault.service, P2)).toEqual(["seal"]);
  const row = async () => (await db.admin`select version::integer as version, epoch::integer as epoch, cookies::integer as cookies, bytes::integer as bytes from browser_signins where team_id = ${a} and project_id = 'p2'`)[0];
  const kept = await row();
  // Stopped after its rows were written and before the transaction ends: nothing of it is there.
  await expect(
    withVault.service.db.transaction(a, async (tx) => {
      expect(await keepWithVault({ tx, service: withVault.service })).toEqual({ moved: 1, left: 0 });
      throw new Error("stopped here");
    }),
  ).rejects.toThrow("stopped here");
  expect(await under(withVault.service, P2)).toEqual(["seal"]);
  expect(await under(withVault.service, P1)).toEqual(["vault"]);
  // Whole: each set opens with exactly one key, the vault's.
  expect(await keepAllWithVault(withVault.service)).toEqual({ moved: 1, left: 0 });
  expect(await under(withVault.service, P2)).toEqual(["vault"]);
  expect(await under(withVault.service, P1)).toEqual(["vault"]);
  // Only the sealing changed.
  expect(await row()).toEqual(kept);
  expect(values(await call(withVault, "browser_signins_get", caller(P2)))).toEqual([`old=${OLD}`]);
  expect(await keepAllWithVault(withVault.service)).toEqual({ moved: 0, left: 0 });
  // The service that keeps them under the seal key moves nothing, whatever it is asked.
  expect(await keepAllWithVault(plain.service)).toEqual({ moved: 0, left: 0 });
});

test("a vault key rotation takes the sets with it, one still under the seal key too, and they open after", async () => {
  expect(await put(plain, caller(P3), [cookie("old", OLD, NOW - 500)])).toEqual({ saved: true, cookies: 1 });
  expect(await under(withVault.service, P3)).toEqual(["seal"]);
  const before = await bytesOf(P1);
  const rotated = await owner.call<{ keyId: string; rewrapped: number }>("vault_rotate");
  expect(rotated).toEqual({ keyId: "k2", rewrapped: 0 });
  expect((await bytesOf(P1)).equals(before)).toBe(false);
  for (const p of [P1, P2, P3]) expect(await under(withVault.service, p)).toEqual(["vault"]);
  expect(values(await call(withVault, "browser_signins_get", caller(P1)))).toEqual([`later=${LATER}`, `sid=${SID}`]);
  expect(values(await call(withVault, "browser_signins_get", caller(P2)))).toEqual([`old=${OLD}`]);
  expect(values(await call(withVault, "browser_signins_get", caller(P3)))).toEqual([`old=${OLD}`]);
});

test("the set of a bot limited to some people goes under the vault key too, though the move runs as nobody's work", async () => {
  expect(await put(plain, caller(P4), [cookie("old", OLD, NOW - 400)])).toEqual({ saved: true, cookies: 1 });
  await limitBot(db, a, P4, ["p-owner"]);
  expect(await under(withVault.service, P4)).toEqual(["seal"]);
  expect(await keepAllWithVault(withVault.service)).toEqual({ moved: 1, left: 0 });
  expect(await under(withVault.service, P4)).toEqual(["vault"]);
  await limitBot(db, a, P4);
  expect(values(await call(withVault, "browser_signins_get", caller(P4)))).toEqual([`old=${OLD}`]);
});

test("a session that starts while the vault key is rotated gets its bot's set: it reads the row under the key it has", async () => {
  const stuck = (on: string) =>
    waitUntil(async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike ${`%${on}%`}`).length > 0, `a call to wait for a lock on ${on}`);
  // The bot's row is held, so the rotation, which has the vault key by then, waits for it.
  let release = (): void => {};
  let holds = (): void => {};
  const held = new Promise<void>((done) => (holds = done));
  const holder = db.admin.begin(async (tx) => {
    await tx`select 1 from browser_signins where team_id = ${a} and machine_id = ${P1.machineId} and project_id = ${P1.projectId} for update`;
    holds();
    await new Promise<void>((done) => (release = done));
  });
  await held;
  const rotation = owner.call<{ keyId: string }>("vault_rotate");
  await stuck("browser_signins");
  // A session starts meanwhile: it waits for the vault key.
  const got = call(withVault, "browser_signins_get", caller(P1));
  await stuck("vault_team_keys");
  release();
  await holder;
  expect((await rotation).keyId).toBe("k3");
  expect(values(await got)).toEqual([`later=${LATER}`, `sid=${SID}`]);
  expect(values(await call(withVault, "browser_signins_get", caller(P1)))).toEqual([`later=${LATER}`, `sid=${SID}`]);
});

test("no value is in a row in the clear, an event, an answer's words or a log line", async () => {
  const rows = JSON.stringify([
    (await db.admin<{ sealed: Uint8Array | null }[]>`select sealed from browser_signins where team_id = ${a}`).map((r) => (r.sealed ? Buffer.from(r.sealed).toString("latin1") : null)),
    await db.admin`select data from events where team_id = ${a}`,
    await db.admin`select data from jobs`,
  ]);
  for (const value of [SID, OLD, LATER]) {
    expect(rows.includes(value)).toBe(false);
    expect(said.join("\n").includes(value)).toBe(false);
  }
});
