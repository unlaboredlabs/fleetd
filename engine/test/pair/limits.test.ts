// The limits on a team's pairing, across two instances: invites are long codes (80 bits), checked
// before any count, so a right one pairs from any address; short codes keep the per-address block, counted by IPv6
// /48; and wrong codes from every address together stop at a team-wide count per hour that tells the owners,
// answers 429 past it and closes nothing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Person } from "fleetd/contracts";
import type { Tx } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { createKey } from "../../src/keys/index.ts";
import { codeForPerson } from "../../src/pair/codes.ts";
import { TEAM_MAX_FAILURES, TEAM_WINDOW_MS } from "../../src/pair/limiter.ts";
import { addPerson } from "../../src/people/store.ts";
import { BASE_DOMAIN, CALLER_HEADER, mcpClient, type TestDb, team, stopCluster, startPair } from "../harness.ts";

let now = Date.UTC(2031, 2, 3, 10, 5);
const clock = { now: () => now };

let db: TestDb;
let one: Instance;
let two: Instance;

const asTeam = <T>(teamId: string, work: (tx: Tx) => Promise<T>) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    return await work(tx as unknown as Tx);
  }) as Promise<T>;

async function pair(port: number, teamName: string, code: string, address: string) {
  const answer = await fetch(`http://127.0.0.1:${port}/pair`, {
    method: "POST",
    headers: { Host: `${teamName}.${BASE_DOMAIN}`, "content-type": "application/json", [CALLER_HEADER]: address },
    body: JSON.stringify({ code, deviceName: "laptop" }),
  });
  return { status: answer.status, body: (await answer.json()) as { code?: string; message?: string; key?: string } };
}

/** A team with an owner whose desktop can invite. */
async function withOwner(name: string): Promise<{ id: string; owner: Person; desk: Awaited<ReturnType<typeof mcpClient>> }> {
  const id = await team(db, name);
  const owner = await asTeam(id, (tx) => addPerson(tx, { name: "Ada", role: "owner", now }));
  const key = (await asTeam(id, (tx) => createKey(tx, now, { name: "desktop", grants: [{ role: "admin", machines: "*" }], kind: "human", person: owner.personId }))).key;
  const desk = await mcpClient([one.httpPort, two.httpPort], name, key);
  return { id, owner, desk };
}

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(() => stopCluster(db, one, two));

test("past the team's wrong codes for the hour, wrong ones get 429 and the owners are told once; right codes still pair, and no invite closes", async () => {
  const { id, owner, desk } = await withOwner("flood");
  const invite = await desk.call<{ code: string; invite: { inviteId: string } }>("invite_create", { name: "Bo", role: "member" });
  const window = Math.floor(now / TEAM_WINDOW_MS) * TEAM_WINDOW_MS;
  // Strangers sent all but one of the hour's count already.
  await db.admin`insert into pair_wrong_codes (team_id, window_ms, count) values (${id}, ${window}, ${TEAM_MAX_FAILURES - 2})`;
  for (let i = 0; i < 2; i++) expect((await pair(one.httpPort, "flood", "ZZZZ-ZZZZ", `198.51.100.${i}`)).status).toBe(401);
  for (let i = 0; i < 3; i++) {
    expect(await pair(i % 2 ? one.httpPort : two.httpPort, "flood", "ZZZZ-ZZZZ-ZZZZ-ZZZZ", `198.51.100.${10 + i}`)).toMatchObject({
      status: 429,
      body: { code: "pair_rate_limited", message: "too many wrong pairing codes reached this workspace in the last hour" },
    });
  }
  // One row, its count stopped at the cap; one event for the owners.
  expect(await db.admin`select count from pair_wrong_codes where team_id = ${id}`).toEqual([{ count: TEAM_MAX_FAILURES }]);
  const told = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${id} and type = 'pair.wrong_codes'`;
  expect(told.map((e) => e.summary)).toEqual([`${TEAM_MAX_FAILURES} wrong pairing codes reached this workspace within the hour: more are answered "too many" until it ends, and a right code still pairs`]);
  // A right code pairs, short or long: nothing was closed.
  const { code: short } = await asTeam(id, (tx) => codeForPerson(tx, owner.personId, now));
  expect((await pair(two.httpPort, "flood", short, "203.0.113.40")).status).toBe(200);
  expect((await pair(one.httpPort, "flood", invite.code, "203.0.113.41")).status).toBe(200);
  // The next hour starts a fresh count.
  now += TEAM_WINDOW_MS;
  expect((await pair(one.httpPort, "flood", "ZZZZ-ZZZZ", "203.0.113.42")).status).toBe(401);
  expect(await db.admin`select count from pair_wrong_codes where team_id = ${id}`).toEqual([{ count: 1 }]);
});
