// The row rules (../src/row_rules.ts, migrations/202612281200_frame_bot_rows.sql) on real rows: no table gives or takes
// a row of a limited bot for one who doesn't see it, whoever that is, and a transaction that doesn't say who is looking
// gets an error and not a row.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PersonId, ProjectRef } from "fleetd/contracts";
import { SQL } from "bun";
import { connect, type Db, type Tx } from "../src/db.ts";
import { RULES } from "../src/row_rules.ts";
import { byBot, byConnector, byPerson, bySystem, type Viewer, viewing } from "../src/viewer.ts";
import { asTeam, database, team, type TestDb } from "./harness.ts";
import { fillRows } from "./limited_rows.ts";

let db: TestDb;
let service: Db;
let plain: Db;
/** One connection of the service's role, with nothing set on it. */
let bare: SQL;
/** `m1/hr` is limited to Ann and `m1/open` is open, and every table has a row of each: 1 is the limited one's. */
let a: string;
/** Folders and repositories, by hand. */
let b: string;
let tables: string[];

const ref = (projectId: string) => ({ machineId: "m1", projectId }) as ProjectRef;
const [ann, bob] = ["ann", "bob"] as PersonId[] as [PersonId, PersonId];
const ON: [string, Viewer][] = [
  ["the system", bySystem("this test")],
  ["a person on it", byPerson(ann)],
  ["the bot itself", byBot(ref("hr"))],
  ["a connector a person on it picked it for", byConnector([{ bot: ref("hr"), by: ann }])],
];
const OFF: [string, Viewer | undefined][] = [
  ["a person off it", byPerson(bob)],
  ["another bot", byBot(ref("open"))],
  ["a connector", byConnector()],
  ["a connector a person off it picked it for", byConnector([{ bot: ref("hr"), by: bob }])],
  ["nobody named", undefined],
];

const people = async (tx: Tx) => {
  for (const person of [ann, bob]) await tx`insert into people (person_id, name, role, created_ms) values (${person}, ${person}, 'member', 1)`;
  await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', 'hr', 'ann', 1)`;
  await tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values ('m1', 'hr', 'ann', 'ann', 1)`;
};

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  service = connect(db.pooledUrl, { max: 2, prepare: true });
  plain = connect(db.pooledUrl, { max: 2, prepare: false });
  bare = new SQL({ url: db.directUrl, max: 1 });
  tables = await fillRows(db, a, RULES, ["hr", "open"], { time_rollups: (bot) => ({ scope: "project", scope_id: `m1/${bot}` }), doc_find_words: () => ({ kind: "notes" }), mac_removals: (_, n) => ({ machine_id: `m${n}` }) });
  await service.transaction(a, people);
  await service.transaction(b, people);
});
afterAll(async () => {
  await Promise.all([service.close(), plain.close(), bare.close()]);
  await db.drop();
});

/** How many rows of the limited bot, and of the open one, each table gives. */
async function given(through: Db, who: Viewer | undefined): Promise<Map<string, number>> {
  const all = tables.map((name) => `select '${name}' as name, count(*)::int as n from "${name}"`).join(" union all ");
  const rows = await viewing(who, () => through.one(a, (tx) => tx.unsafe<{ name: string; n: number }[]>(all)));
  return new Map(rows.map((row) => [row.name, row.n]));
}

test("the rows are there: every table that isn't the team's alone has one of the limited bot and one of the open one", async () => {
  expect(tables.length).toBeGreaterThan(180);
  for (const [name, who] of ON) {
    const seen = await given(service, who);
    expect([name, tables.filter((table) => seen.get(table) !== 2)]).toEqual([name, []]);
  }
});

test.each(OFF)("%s reads no row of a limited bot in any table, and all of the open one's", async (_, who) => {
  for (const through of [service, plain]) {
    const seen = await given(through, who);
    // The sums of all bots for a day are for who sees them all.
    expect(tables.filter((table) => seen.get(table) !== (table === "time_days" ? 0 : 1))).toEqual([]);
    // And the one left is the open bot's, for what others hang on.
    const [left] = await viewing(who, () =>
      through.one(a, (tx) => tx<Record<string, string>[]>`select (select project_id from projects) as bot, (select n from workstreams)::int as orders, (select n from tasks)::int as agents,
        (select n from changes)::int as changes, (select repo from project_clones) as repo, (select task_id from ci_waits) as waits, (select thread_id from threads) as threads`),
    );
    expect(left as unknown).toEqual({ bot: "open", orders: 2, agents: 2, changes: 2, repo: "acme/open", waits: "T2", threads: "open-thread" });
  }
});

test("one who doesn't see a bot changes, deletes and adds nothing of it", async () => {
  const off = <T>(work: (tx: Tx) => Promise<T>) => viewing(byPerson(bob), () => service.transaction(a, work));
  expect((await off(async (tx) => await tx`update tasks set state = 'x' where n = 1 returning n`)).length).toBe(0);
  expect((await off(async (tx) => await tx`delete from ci_waits where task_id = 'T1' returning 1`)).length).toBe(0);
  expect((await off(async (tx) => await tx`delete from threads where thread_id = 'hr-thread' returning 1`)).length).toBe(0);
  const refused = async (work: (tx: Tx) => Promise<unknown>) => await off(work).then(() => "ran", (error: { errno?: string }) => error.errno);
  expect(await refused(async (tx) => await tx`insert into order_env (machine_id, project_id, workstream_id) select 'm1', 'hr', 'W9'`)).toBe("42501");
  expect(await refused(async (tx) => await tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values ('m1', 'hr', '', '', '{}') on conflict (team_id, machine_id, project_id) do update set search = 'x'`)).toBe("42501");
  // Nor gives its own to it.
  expect(await refused(async (tx) => await tx`update tasks set project_id = 'hr' where n = 2`)).toBe("42501");
});

test("a transaction of a team that says nothing of who is looking is an error on every bot's table, on a new connection and on a used one", async () => {
  const failing: string[] = [];
  for (const round of ["new", "used"]) {
    for (const table of tables) {
      const outcome = await bare
        .begin(async (tx) => {
          await tx`select set_config('fleetd.team', ${a}, true)`;
          return await tx.unsafe(`select 1 from "${table}"`);
        })
        .then((rows) => `${rows.length} rows`, (error: Error) => error.message);
      if (!/^unrecognized configuration parameter "fleetd\.hidden"$|^invalid input syntax for type json$/.test(outcome) && !(table === "time_days" && round === "used" && outcome === "0 rows")) failing.push(`${round} ${table}: ${outcome}`);
    }
    // A setting of a transaction leaves an empty one behind on its connection.
    await bare.begin(async (tx) => await tx`select set_config('fleetd.hidden', '{}', true)`);
  }
  expect(failing).toEqual([]);
});

test("sums by scope go by the bot, the order or the agent they are of; the workspace's and a computer's are the team's", async () => {
  await viewing(bySystem("this test"), () =>
    service.transaction(a, async (tx) => {
      for (const [scope, id] of [["lead", "m1/hr"], ["lead", "m1/open"], ["order", "W1"], ["order", "W2"], ["task", "T1"], ["task", "T2"], ["fleet", ""], ["machine", "m1"]] as const) {
        await tx`insert into time_rollups (day, scope, scope_id, cat, kind, ms, n) values (1, ${scope}, ${id}, 0, 0, 0, 1)`;
      }
    }),
  );
  const seen = await viewing(byPerson(bob), () => service.one(a, (tx) => tx<{ of: string }[]>`select scope || ' ' || scope_id as of from time_rollups order by 1`));
  expect(seen.map((row) => row.of)).toEqual(["fleet ", "lead m1/open", "machine m1", "order W2", "project m1/open", "task T2"]);
});

test("a repository is hidden while only hidden bots work on it, and what ran in a folder two bots share goes by its agent or lead", async () => {
  await asTeam(db, b, async (tx) => {
    const repos = [["hr", "hr", "github.com/Acme/Payroll"], ["hr", "docs-folder", "github.com/acme/docs"], ["open", "docs-folder", "github.com/acme/docs"], ["open", "open", "gitlab.example.com/acme/site"], ["hr", "own-folder", null], ["hr", "more", "gitlab.example.com/acme/more/pay"]];
    for (const [i, [bot, folder, key]] of repos.entries()) {
      await tx`insert into repos (n, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values (${i + 1}, 'm1', ${bot!}, ${`r${i}`}, 'm1', ${folder!}, ${key!})`;
    }
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (1, 'm1', 'hr', 'W1', 'done', 'hr-agent', '{}'), (2, 'm1', 'open', 'W2', 'done', 'open-agent', '{}')`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'open', 'open-lead', '', 1)`;
    for (const [folder, thread] of [["hr", "hr-chat"], ["open", "open-chat"], ["own-folder", "alone"], ["docs-folder", "hr-agent"], ["docs-folder", "open-agent"], ["docs-folder", "open-lead"], ["docs-folder", "whose"]]) {
      await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values ('m1', ${folder!}, ${thread!}, '', '{}')`;
    }
    for (const pr of ["github.com/acme/payroll/pull/1", "github.com/acme/docs/pull/2", "gitlab.example.com/acme/more/pay/-/merge_requests/3", "gitlab.example.com/acme/site/-/merge_requests/4"]) {
      await tx`insert into review_people (pr_key, read_ms, data) values (${pr}, 1, '[]')`;
    }
    // What only an agent or an order says whose it is.
    for (const [i, [task, order]] of [["T1", null], ["T2", null], [null, "W2"], [null, null]].entries()) {
      await tx`insert into time_spans (id, src, src_key, kind, cat, start_ms, lane, status, project_id, task_id, workstream_id) values (${i + 1}, 'x', ${`k${i}`}, 1, 1, 1, '', 0, 'docs-folder', ${task!}, ${order!})`;
    }
    await tx`insert into workstreams (n, machine_id, project_id, state, data) values (2, 'm1', 'open', 'open', '{}')`;
  });
  const [keys] = await viewing(byPerson(bob), () => service.one(b, (tx) => tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`));
  expect(Object.keys(JSON.parse(keys!.hidden)).sort()).toEqual(["hr", "m1/hr", "more", "own-folder", "repo:acme/payroll", "repo:github.com/acme/payroll", "repo:gitlab.example.com/acme/more/pay", "~docs-folder"]);
  const threads = async (who: Viewer | undefined) => (await viewing(who, () => service.one(b, (tx) => tx<{ thread_id: string }[]>`select thread_id from threads order by 1`))).map((row) => row.thread_id);
  expect(await threads(byPerson(bob))).toEqual(["open-agent", "open-chat", "open-lead"]);
  expect((await threads(byPerson(ann))).length).toBe(7);
  const reviewed = async (who: Viewer | undefined) => (await viewing(who, () => service.one(b, (tx) => tx<{ pr_key: string }[]>`select pr_key from review_people order by 1`))).map((row) => row.pr_key);
  expect(await reviewed(byPerson(bob))).toEqual(["github.com/acme/docs/pull/2", "gitlab.example.com/acme/site/-/merge_requests/4"]);
  expect((await reviewed(byPerson(ann))).length).toBe(4);
  const spans = async (who: Viewer | undefined) => (await viewing(who, () => service.one(b, (tx) => tx<{ id: string }[]>`select id from time_spans order by 1`))).map((row) => Number(row.id));
  expect(await spans(byPerson(bob))).toEqual([2, 3]);
  expect(await spans(byPerson(ann))).toEqual([1, 2, 3, 4]);
});

test("the searches find nothing of a limited bot, though they read their words as the tables' owner", async () => {
  const seen = async (who: Viewer | undefined) => {
    const [row] = await viewing(who, () =>
      service.one(a, (tx) => tx<Record<string, number>[]>`select
        (select count(*)::int from fleetd_chat_find('m1', 'hr', 'word', 99, 0, 99, 9)) as chat,
        fleetd_chat_find_count('m1', 'hr', 'word', 99, 0, 99, 9)::int as counted,
        (select count(*)::int from fleetd_chat_find_across(array['m1', 'm1'], array['hr', 'open'], 'word', 99, 9)) as across,
        (select count(*)::int from fleetd_doc_find(array['m1/hr', 'm1/open'], 'notes', 'word', 'word', 9)) as docs,
        (select count(*)::int from fleetd_doc_find_best(array['m1/hr', 'm1/open'], 'm1/open', 'notes', 'word', 'word', 'word', 9)) as best`),
    );
    return row;
  };
  for (const [, who] of ON) expect(await seen(who)).toEqual({ chat: 1, counted: 1, across: 2, docs: 2, best: 2 });
  for (const [, who] of OFF) expect(await seen(who)).toEqual({ chat: 0, counted: 0, across: 1, docs: 1, best: 1 });
});
