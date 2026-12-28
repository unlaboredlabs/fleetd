// POST /pair/look: what an invite says before anyone joins by it, spent or not, across two instances. It burns nothing,
// says nothing to a wrong code, and a wrong code counts as one at POST /pair does.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { createKey } from "../../src/keys/index.ts";
import { codeForPerson, INVITE_TTL_MS } from "../../src/pair/codes.ts";
import { MAX_FAILURES } from "../../src/pair/limiter.ts";
import { addPerson } from "../../src/people/store.ts";
import { BASE_DOMAIN, CALLER_HEADER, database, instance, mcpClient, type TestDb, team, stopCluster } from "../harness.ts";

let now = Date.UTC(2031, 2, 3, 10, 5);
const clock = { now: () => now };
let db: TestDb;
let one: Instance;
let two: Instance;

const asTeam = <T>(id: string, work: (tx: Tx) => Promise<T>) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${id}, true)`;
    return await work(tx as unknown as Tx);
  }) as Promise<T>;

async function post(path: string, name: string, body: unknown, address = "203.0.113.9", on = one) {
  const answer = await fetch(`http://127.0.0.1:${on.httpPort}${path}`, {
    method: "POST",
    headers: { Host: `${name}.${BASE_DOMAIN}`, "content-type": "application/json", [CALLER_HEADER]: address },
    body: JSON.stringify(body),
  });
  return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
}

type Made = { code: string; invite: { inviteId: string; person: { personId: string } } };

async function withOwner(name: string) {
  const id = await team(db, name);
  const owner = await asTeam(id, (tx) => addPerson(tx, { name: "Ada", role: "owner", now }));
  const { key } = await asTeam(id, (tx) => createKey(tx, now, { name: "desktop", grants: [{ role: "admin", machines: "*" }], kind: "human", person: owner.personId }));
  return { id, owner, desk: await mcpClient([one.httpPort, two.httpPort], name, key) };
}

beforeAll(async () => {
  db = await database();
  [one, two] = [await instance(db, "one", { clock }), await instance(db, "two", { clock })];
});
afterAll(() => stopCluster(db, one, two));

test("an invite says who sent it, into which workspace and as what, burns nothing, and says once it no longer works", async () => {
  const { id, owner, desk } = await withOwner("acme");
  await db.admin`update teams set title = 'Acme Studio' where team_id = ${id}`;
  const make = (input: Record<string, unknown>) => desk.call<Made>("invite_create", input);
  const said = { kind: "invite", state: "open", person: "Bo", role: "member", own: false, invitedBy: "Ada", workspace: "Acme Studio" };
  const bo = await make({ name: "Bo", role: "member", workspace: "The app's own words" });
  const look = async (code: string, on = one) => (await post("/pair/look", "acme", { code }, undefined, on)).body;
  // Looked at twice, as typed by hand too, and it still pairs.
  expect(await look(bo.code)).toEqual(said);
  expect(await look(bo.code.toLowerCase().replaceAll("-", " "), two)).toEqual(said);
  expect((await post("/pair", "acme", { code: bo.code })).status).toBe(200);
  expect(await look(bo.code)).toEqual({ ...said, state: "used" });

  const cy = await make({ name: "Cy", role: "admin" });
  await desk.call("invite_revoke", { inviteId: cy.invite.inviteId });
  expect(await look(cy.code)).toMatchObject({ state: "revoked", role: "admin" });
  // Its person was removed, or joined with their own account since: POST /pair refuses both, so neither reads open.
  const di = await make({ name: "Di" });
  await asTeam(id, (tx) => tx`update people set removed_ms = ${now} where person_id = ${di.invite.person.personId}`);
  expect(await look(di.code)).toMatchObject({ state: "revoked" });
  const ed = await make({ name: "Ed" });
  await asTeam(id, (tx) => createKey(tx, now, { name: "phone", grants: [{ role: "operate", machines: "*" }], kind: "human", person: ed.invite.person.personId }));
  expect(await look(ed.code)).toMatchObject({ state: "used" });
  expect(await look((await make({ personId: owner.personId })).code)).toMatchObject({ state: "open", person: "Ada", own: true });
  const fy = await make({ name: "Fy" });
  now += INVITE_TTL_MS;
  expect(await look(fy.code)).toMatchObject({ state: "expired" });
  // A plain pairing code tells nothing but that it is one.
  const { code } = await asTeam(id, (tx) => codeForPerson(tx, owner.personId, now));
  expect(await look(code)).toEqual({ kind: "code" });
});

test("a wrong code, another workspace's or none at all tells nothing, and guesses count as at POST /pair", async () => {
  const { desk } = await withOwner("birch");
  const { id: other } = await withOwner("cedar");
  const { code, invite } = await desk.call<Made>("invite_create", { name: "Bo" });
  expect(invite.inviteId).toBeTruthy();
  expect(await post("/pair/look", "cedar", { code })).toMatchObject({ status: 401, body: { code: "pair_code_invalid", message: "This link no longer works." } });
  expect((await post("/pair/look", "birch", {})).status).toBe(400);
  for (const path of ["/pair/look", "/pair"]) expect(await post(path, "birch", { code, more: "x".repeat(4096) })).toMatchObject({ status: 400, body: { code: "invalid", message: expect.stringContaining("the body is over 4096 bytes") } });
  for (let i = 0; i < MAX_FAILURES; i++) expect((await post("/pair/look", "birch", { code: "ZZZZ-ZZZZ" }, "198.51.100.7", i % 2 ? one : two)).status).toBe(401);
  // Past the limit a short code is refused unread, here and at POST /pair; an invite's long one is still answered.
  for (const path of ["/pair/look", "/pair"]) expect(await post(path, "birch", { code: "ZZZZ-ZZZZ" }, "198.51.100.7")).toMatchObject({ status: 429, body: { code: "pair_rate_limited" } });
  expect(await post("/pair/look", "birch", { code }, "198.51.100.7")).toMatchObject({ status: 200, body: { state: "open" } });
  expect(await db.admin`select count from pair_wrong_codes where team_id = ${other}`).toEqual([{ count: 1 }]);
});
