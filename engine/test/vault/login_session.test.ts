// The browser session a fill or a sign-in request belongs to is a column the database keeps from the row's own text, so
// a lookup finds exactly that session's rows, a team's own only.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { database, instance, type TestDb, team } from "../harness.ts";

let db: TestDb;
let server: Instance;
beforeAll(async () => {
  db = await database();
  server = await instance(db, "one");
});
afterAll(async () => {
  await server.stop();
  await db.drop();
});

test("a lookup by browser session finds that session's rows of the team, and follows a row that changes", async () => {
  const sessionId = `B${"1".repeat(32)}`;
  const teams = [await team(db, "first"), await team(db, "second")];
  for (const id of teams) {
    await server.service.db.transaction(id, async (tx) => {
      await tx`insert into vault_audit (at_ms, item_id, action, outcome, data)
        values (1, 'V1', 'fill', 'ok', ${{ sessionId }}::jsonb), (2, 'V2', 'fill', 'pending', ${{ sessionId: `B${"2".repeat(32)}` }}::jsonb)`;
      await tx`insert into requests (project_key, kind, state, created_ms, data)
        values ('m1/p1', 'secret', 'stored', 1, ${{ secureInput: { sessionId } }}::jsonb)`;
    });
  }
  for (const id of teams) {
    await server.service.db.transaction(id, async (tx) => {
      expect(await tx`select item_id from vault_audit where login_session = ${sessionId}`).toEqual([{ item_id: "V1" }]);
      expect(await tx`select team_id from requests where login_session = ${sessionId}`).toEqual([{ team_id: id }]);
      await tx`update vault_audit set data = '{}'::jsonb`;
      await tx`update requests set data = '{"secureInput":{"sessionId":"changed"}}'::jsonb`;
      expect(await tx`select 1 from vault_audit where login_session is not null`).toHaveLength(0);
      expect(await tx`select login_session from requests`).toEqual([{ login_session: "changed" }]);
    });
  }
});
