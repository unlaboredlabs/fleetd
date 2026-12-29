// A host that just started reads the status and the board of the teams with open apps on its kept connections, before
// an app comes to it (src/app/opened.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { FRONT_MAX } from "../../src/db.ts";
import { database, instance, key, socket, team, type TestDb } from "../harness.ts";
import { until } from "../link/fixtures.ts";

let db: TestDb;
beforeAll(async () => {
  db = await database();
});
afterAll(() => db.drop());

test("a new host reads status and board as someone with an app open, on each kept connection once, and for no other team", async () => {
  const one = await instance(db, "one");
  const [open, shut, revoked] = [await team(db, "open"), await team(db, "shut"), await team(db, "revoked")];
  await db.admin`insert into team_awake (team_id, until) select team_id, now() + interval '1 hour' from teams on conflict (team_id) do update set until = excluded.until`;
  const secret = await key(db, open, "app", { role: "read", machines: ["devbox"], human: true });
  const apps = [await socket(one.httpPort, "/app", "open", secret), await socket(one.httpPort, "/app", "revoked", await key(db, revoked, "gone", { role: "admin", human: true }))];
  await until(async () => (await db.admin`select 1 from connections where kind = 'app'`).length === apps.length);
  await db.admin`update agent_keys set revoked_ms = 1 where team_id = ${revoked}`;

  const two = await instance(db, "two");
  const reads: { team: string; tool: string; as: string; grants: unknown }[] = [];
  const call = two.service.call;
  (two.service as { call: typeof call }).call = (asTeam, caller, tool, input, options) => {
    if (options === undefined || tool === "fleetd_status") reads.push({ team: asTeam, tool, as: caller.name, grants: caller.grants });
    return call(asTeam, caller, tool, input, options);
  };
  await two.beat();
  await until(() => reads.length === 3 * FRONT_MAX);
  await two.beat();
  // An app that comes then has the same answer as from the host that was there, and nothing is read again for it.
  const here = await socket(two.httpPort, "/app", "open", secret);
  for (const tool of ["status_get", "orders_board"]) {
    const [was, is] = await Promise.all([apps[0]!, here].map(async ({ ws }) => {
      await ws.send({ t: "call", id: tool, tool, input: {} });
      return ((await ws.next((f) => f.id === tool)) as unknown as { output: Record<string, unknown> }).output;
    }));
    expect({ ...is, at: undefined }).toEqual({ ...was, at: undefined });
  }
  await Bun.sleep(50);
  // The one more is that app's own snapshot.
  expect(reads.slice(3 * FRONT_MAX).map((r) => r.tool)).toEqual(["fleetd_status"]);
  expect(reads.every((r) => r.team === open && r.team !== shut && r.as === "app" && JSON.stringify(r.grants) === JSON.stringify([{ role: "read", machines: ["devbox"] }]))).toBe(true);
  expect(reads.filter((r) => r.tool === "status_get")).toHaveLength(FRONT_MAX);
  await two.stop();
  await one.stop();
});
