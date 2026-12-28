// A team's stored bytes are kept as totals by the database itself, beside its rows: they stay equal to the rows' own sum
// as objects and recording pieces come, change and go, and leave out what isn't counted (an import's files, previews).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { storedBytes, type UsageRow, usageColumns } from "../../src/artifacts/objects.ts";
import { connect, type Db } from "../../src/db.ts";
import { database, type TestDb, team, whole } from "../harness.ts";

let db: TestDb;
let pool: Db;
beforeAll(async () => {
  db = await database();
  pool = connect(db.pooledUrl, { max: 2, prepare: true });
});
afterAll(async () => {
  await pool.close();
  await db.drop();
});

/** The kept totals beside the rows' own sums. */
const totals = (id: string) =>
  whole(pool, id, async (tx) => {
    const [kept] = await tx.unsafe<UsageRow[]>(`select ${usageColumns()}`);
    const [pieces] = await tx<{ n: string | null }[]>`select sum(bytes) as n from browser_pieces`;
    return { used: [Number(kept?.used ?? 0), await storedBytes(tx)], recordings: [Number(kept?.recordings ?? 0), Number(pieces?.n ?? 0)] };
  });

test("the totals follow every insert, change and delete, and a team's are its own", async () => {
  const [a, b] = [await team(db, "a"), await team(db, "b")];
  await whole(pool, a, async (tx) => {
    await tx`insert into stored_objects (path, bytes, at_ms) values
      ('attachments/a1', 5000, 1), ('reports/r1', 3000, 1), ('browser/s1/v/0', 700, 1), ('transfer/u1/0', 400, 1), ('previews/p1/720', 200, 1)`;
    await tx`insert into browser_pieces (session_id, file, "offset", bytes) values ('s1', 'v', 0, 700)`;
  });
  await whole(pool, b, (tx) => tx`insert into stored_objects (path, bytes, at_ms) values ('attachments/b1', 12, 1)`);
  expect(await totals(a)).toEqual({ used: [8700, 8700], recordings: [700, 700] });
  await whole(pool, a, async (tx) => {
    await tx`delete from stored_objects where path = 'attachments/a1'`;
    await tx`update stored_objects set bytes = 3500 where path = 'reports/r1'`;
    await tx`insert into stored_objects (path, bytes, at_ms) values ('attachments/a2', 100, 2)`;
    await tx`delete from browser_pieces where session_id = 's1'`;
    await tx`insert into browser_pieces (session_id, file, "offset", bytes) values ('s2', 'v', 0, 25)`;
  });
  expect(await totals(a)).toEqual({ used: [4300, 4300], recordings: [25, 25] });
  expect(await totals(b)).toEqual({ used: [12, 12], recordings: [0, 0] });
});
