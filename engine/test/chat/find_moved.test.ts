// Moved bots' chat search (src/chat/find_moved.ts): the job a team is given once gives every message of a moved bot the
// token of where the bot is now, whole chats over several runs, changes nothing else, and has nothing to write when it
// runs again.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ProjectRef } from "fleetd/contracts";
import { parseWords } from "fleetd/hub/chat/find_rules";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { find } from "../../src/chat/find.ts";
import { FIND_MOVED_JOB, WALK_BATCH } from "../../src/chat/find_moved.ts";
import { add, ensure } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, jobsUntil, project, type TestDb, team, stopCluster } from "../harness.ts";

let now = Date.UTC(2031, 4, 6, 7, 0);
const clock = { now: () => now };
let db: TestDb;
let one: Instance;
let a: string;
let b: string;

const land = (teamId: string, r: ProjectRef, texts: string[]) =>
  one.service.db.transaction(teamId, async (tx) => {
    await ensure(tx, clock, r, async () => []);
    for (const text of texts) await add(tx, clock, r, { author: "lead", createdMs: (now += 60_000), text });
  });
const search = (teamId: string, r: ProjectRef, words: string) =>
  one.service.db.transaction(teamId, async (tx) => (await find({ tx, team: teamId, clock }, r, { terms: parseWords(words), filters: {}, limit: 10 })).messages.map((m) => m.text));
/** The bot's words under `r`'s machine, their token `from`'s. */
const leftBehind = (teamId: string, r: ProjectRef, from: string) =>
  db.admin`update chat_find_words set fts = ts_delete(fts, ${`~c${teamId}/${r.machineId}/${r.projectId}`}::text) || array_to_tsvector(array[${`~c${teamId}/${from}/${r.projectId}`}::text])
    where team_id = ${teamId} and machine_id = ${r.machineId} and project_id = ${r.projectId}`;
/** Every row of the search as it stands, with the transaction that last wrote it. */
const rows = () => db.admin<{ team_id: string; n: string; fts: string; xmin: string }[]>`select team_id, n, fts::text as fts, xmin::text as xmin from chat_find_words order by team_id, n`;
const words = async () => (await rows()).map(({ team_id, n, fts }) => ({ team_id, n, fts }));
const queue = () => db.admin`insert into jobs (team_id, kind, data) select team_id, ${FIND_MOVED_JOB}, '{}'::jsonb from teams`;
const run = async () => {
  await db.admin`update jobs set due_at = now() where kind = ${FIND_MOVED_JOB}`;
  await jobsUntil(db, one, [FIND_MOVED_JOB]);
};

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock });
});
afterAll(() => stopCluster(db, one));

test("a moved bot's messages are found where it is now, and nothing else changes, however often it runs", async () => {
  const ref = async (teamId: string, machine: string, id: string) => (await project(db, teamId, machine, id)).projectRef;
  const shop = await ref(a, RUNNER_ID, "shop");
  const notes = await ref(a, RUNNER_ID, "it's notes");
  const home = await ref(a, "devbox", "home");
  const other = await ref(b, RUNNER_ID, "shop");
  // The word stands early in the longest chat, past what one run looks at.
  await land(a, shop, ["The bakery opens at nine", "Ovens arrive friday"]);
  await one.service.db.transaction(a, (tx) => tx`with m as (
      insert into chat_messages (team_id, machine_id, project_id, seq, created_ms, held, data)
      select ${a}, ${RUNNER_ID}, 'shop', 100 + g, ${now} + g, 0, jsonb_build_object('messageId', 'x', 'seq', 100 + g, 'author', 'lead', 'text', 'filler', 'state', 'final')
      from generate_series(1, ${WALK_BATCH * 2 + 100}::int) g returning team_id, n, machine_id, project_id, seq, created_ms)
    insert into chat_find_words (team_id, n, machine_id, project_id, seq, created_ms, fts)
    select team_id, n, machine_id, project_id, seq, created_ms, 'filler:1'::tsvector || array_to_tsvector(array['~c' || team_id || '/' || machine_id || '/' || project_id]) from m`);
  await land(a, notes, ["The bakery needs flour"]);
  await land(a, home, ["The bakery stays here"]);
  await land(b, other, ["Another workspace's bakery"]);
  const right = await words();

  await leftBehind(a, shop, "attic");
  await leftBehind(a, notes, "cellar");
  await leftBehind(b, other, "attic");
  // Written since the move, so already right.
  await land(a, notes, ["The bakery is paid"]);
  const since = (await words()).filter((r) => !right.some((o) => o.team_id === r.team_id && o.n === r.n));
  expect(since).toHaveLength(1);
  expect(await search(a, shop, "bakery")).toEqual([]);
  expect(await search(a, notes, "bakery")).toEqual(["The bakery is paid"]);
  expect(await search(b, other, "bakery")).toEqual([]);

  const before = await rows();
  await queue();
  await run();
  expect(await search(a, shop, "bakery")).toEqual(["The bakery opens at nine"]);
  expect(await search(a, notes, "bakery")).toEqual(["The bakery is paid", "The bakery needs flour"]);
  expect(await search(a, home, "bakery")).toEqual(["The bakery stays here"]);
  expect(await search(b, other, "bakery")).toEqual(["Another workspace's bakery"]);
  // Every vector is what it was before the bots moved, and the rows that were right weren't written.
  const key = (r: { team_id: string; n: string }) => `${r.team_id}/${r.n}`;
  const byKey = (list: { team_id: string; n: string; fts: string }[]) => Object.fromEntries(list.map((r) => [key(r), r.fts]));
  const after = await rows();
  expect(byKey(after)).toEqual(byKey([...right, ...since]));
  const [wasRight, xminBefore] = [byKey(right), new Map(before.map((r) => [key(r), r.xmin]))];
  const written = after.filter((r) => xminBefore.get(key(r)) !== r.xmin).map(key);
  const wrong = before.filter((r) => (wasRight[key(r)] ?? r.fts) !== r.fts).map(key);
  expect(written).toEqual(wrong);
  expect(wrong).toHaveLength(2 + WALK_BATCH * 2 + 100 + 1 + 1);
  expect(await db.admin`select 1 from jobs where kind = ${FIND_MOVED_JOB}`).toHaveLength(0);

  await queue();
  await run();
  expect(await rows()).toEqual(after);
}, 30_000);

test("a row someone else is writing is passed by, not waited for", async () => {
  const [row] = await db.admin<{ n: string }[]>`select min(n) as n from chat_find_words where team_id = ${b}`;
  await leftBehind(b, { machineId: RUNNER_ID, projectId: "shop" }, "attic");
  await queue();
  await db.admin.begin(async (tx) => {
    await tx`select 1 from chat_find_words where team_id = ${b} and n = ${row?.n ?? null} for update`;
    await run();
  });
  expect(await search(b, { machineId: RUNNER_ID, projectId: "shop" }, "bakery")).toEqual([]);
  await queue();
  await run();
  expect(await search(b, { machineId: RUNNER_ID, projectId: "shop" }, "bakery")).toEqual(["Another workspace's bakery"]);
}, 30_000);
