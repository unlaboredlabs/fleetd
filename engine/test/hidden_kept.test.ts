// What is hidden from a viewer, kept from one transaction to the next (migrations/202612291500_frame_hidden_kept.sql):
// a kept answer is used, and never one from before a change to who sees a bot or to what its places are read from.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PersonId, ProjectRef } from "fleetd/contracts";
import { connect, type Db, fence, type Tx } from "../src/db.ts";
import { byBot, byPerson, bySystem, type Viewer, viewerText, viewing } from "../src/viewer.ts";
import { database, project, team, type TestDb } from "./harness.ts";

let db: TestDb;
let service: Db;
/** As a pooler without prepared statements has it: BEGIN and the first statement in one simple query. */
let plain: Db;
let made = 0;
beforeAll(async () => {
  db = await database();
  service = connect(db.pooledUrl, { max: 8, prepare: true });
  plain = connect(db.pooledUrl, { max: 2, prepare: false });
});
afterAll(async () => {
  await Promise.all([service.close(), plain.close()]);
  await db.drop();
});

const [ann, bob] = ["ann", "bob"] as PersonId[] as [PersonId, PersonId];
const everything = bySystem("this test");
const nobody = undefined;
const bot = (projectId: string) => ({ machineId: "m1", projectId }) as ProjectRef;
const as = <T>(t: string, who: Viewer | undefined, work: (tx: Tx) => Promise<T>, on = service) => viewing(who, () => on.transaction(t, work));
const PLACES = "'fleetd_hidden_places(uuid, text[])'::regprocedure";

/** What a transaction of `who` opens with. */
const opened = (t: string, who: Viewer | undefined, on = service) =>
  as(t, who, async (tx) => (await tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`)[0]!.hidden, on);
/** What it is with nothing kept: the bots and their places read there and then, in `tx` or a transaction of the test's own. */
const reading = async (tx: Tx, t: string, who: Viewer | undefined) =>
  (await tx<{ places: string }[]>`
    select case when bots = '{}' then '{}' else fleetd_hidden_places(${t}::uuid, bots)::text end as places
    from fleetd_hidden_bots(${t}::uuid, ${viewerText(who)}::text::jsonb) bots`)[0]!.places;
const read = (t: string, who: Viewer | undefined) => as(t, everything, (tx) => reading(tx, t, who));
const keys = (hidden: string) => Object.keys(JSON.parse(hidden) as object);
const kept = (t: string) => db.admin<{ bots: string[]; stamp: string }[]>`select bots, stamp from hidden_kept where team_id = ${t} order by bots`;
const stamp = async (t: string) => (await db.admin<{ stamp: string }[]>`select stamp from hidden_stamps where team_id = ${t}`)[0]?.stamp;
/**
 * Writes `kept` into every answer the team has kept, as no reading of the rows ever would: a transaction that opens
 * with it took a kept answer, and after a change to the rows that is a stale one.
 */
const mark = (t: string) => db.admin`update hidden_kept set places = (places::jsonb || '{"kept": true}')::text where team_id = ${t}`;
const MARK = "kept";

const limit = async (tx: Tx, id: string, people: PersonId[]) => {
  await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', ${id}, 'ann', 1)`;
  for (const person of people) await tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values ('m1', ${id}, ${person}, 'ann', 1)`;
};
/** The repository `repo` among those of the bot `id`, checked out in the folder `m1/<repo>`. */
const attach = (tx: Tx, id: string, repo: string) =>
  tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', ${id}, ${repo}, 'm1', ${repo}, ${`github.com/acme/${repo}`})`;
/** The bot `id` at work in `folder` on the computer `cloud`: its one checkout there, or its checkout of `repo`. */
const checkout = (tx: Tx, id: string, folder: string, repo = "") =>
  tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms) values ('m1', ${id}, 'cloud', ${repo}, ${folder}, '/w', 1)`;

/**
 * A workspace of Ann and Bob with three bots: `hr`, limited to both, `pay`, limited to Ann, and `open`, everyone's.
 * Each has a repository of its own (payroll, ledger, site) and a folder on the computer `cloud`.
 */
async function workspace(name: string): Promise<string> {
  const t = await team(db, `${name}-${made++}`);
  for (const id of ["hr", "pay", "open"]) await project(db, t, "m1", id);
  await as(t, everything, async (tx) => {
    for (const person of [ann, bob]) await tx`insert into people (person_id, name, role, created_ms) values (${person}, ${person}, 'member', 1)`;
    await limit(tx, "hr", [ann, bob]);
    await limit(tx, "pay", [ann]);
    for (const [id, repo] of [["hr", "payroll"], ["pay", "ledger"], ["open", "site"]] as const) {
      await attach(tx, id, repo);
      await checkout(tx, id, `folder-${id}`);
    }
  });
  return t;
}
const PAYROLL = "repo:github.com/acme/payroll";
const VIEWERS: [string, Viewer | undefined][] = [["nobody", nobody], ["ann", byPerson(ann)], ["bob", byPerson(bob)], ["hr", byBot(bot("hr"))], ["open", byBot(bot("open"))]];

/** Every viewer's answer kept and marked, the mark seen by each who has one: from here a change must take it away. */
async function keptAndMarked(t: string): Promise<void> {
  for (const [, who] of VIEWERS) await opened(t, who);
  await mark(t);
  for (const [name, who] of VIEWERS) if ((await read(t, who)) !== "{}") expect([name, keys(await opened(t, who)).includes(MARK)]).toEqual([name, true]);
}
const unmarked = (hidden: string) => {
  const places = JSON.parse(hidden) as Record<string, unknown>;
  delete places[MARK];
  return places;
};
/**
 * Each viewer opens with what the rows say now. A kept answer may be among them where it is that one: who sees a bot
 * changed, and the places of the bots somebody doesn't see now were read and kept before, for whoever didn't then.
 */
async function current(t: string): Promise<void> {
  for (const [name, who] of VIEWERS) expect([name, unmarked(await opened(t, who))]).toEqual([name, JSON.parse(await read(t, who)) as Record<string, unknown>]);
}
/** After a change to the places themselves: each viewer's are read anew, and no answer kept before is anybody's. */
async function fresh(t: string): Promise<void> {
  for (const [name, who] of VIEWERS) expect([name, await opened(t, who)]).toEqual([name, await read(t, who)]);
}

test("what a transaction opens with is kept for the next one, prepared or not, and a viewer who sees every bot keeps nothing", async () => {
  const t = await workspace("kept");
  expect(await kept(t)).toEqual([]);
  expect(await opened(t, everything)).toBe("{}");
  expect(await opened(t, byPerson(ann))).toBe(await read(t, byPerson(ann)));
  // Ann sees `hr` and `pay`: nothing to keep where no other bot is limited.
  if ((await read(t, byPerson(ann))) === "{}") expect(await kept(t)).toEqual([]);
  const first = await opened(t, nobody);
  expect(first).toBe(await read(t, nobody));
  expect(keys(first)).toEqual(expect.arrayContaining(["m1/hr", "m1/pay", PAYROLL, "repo:acme/payroll", "repo:github.com/acme/ledger"]));
  expect(keys(first)).not.toContain("repo:github.com/acme/site");
  const [row] = (await kept(t)).filter((k) => k.bots.includes("m1/hr"));
  expect(row).toEqual({ bots: expect.arrayContaining(["m1/hr", "m1/pay"]) as string[], stamp: (await stamp(t))! });
  await mark(t);
  for (const on of [service, plain]) expect(keys(await opened(t, nobody, on))).toContain(MARK);
  // Asked in the middle of a transaction too, of whoever is named there.
  const [asked] = await as(t, everything, (tx) => tx<{ hidden: string }[]>`select fleetd_hidden(${t}::uuid, null) as hidden`);
  expect(keys(asked!.hidden)).toContain(MARK);
  // Bob is on `hr`, so his answer is another: of `pay` alone, read and kept by itself.
  const bobs = await opened(t, byPerson(bob));
  expect(bobs).toBe(await read(t, byPerson(bob)));
  expect(keys(bobs)).not.toContain("m1/hr");
  expect((await kept(t)).length).toBeGreaterThan(1);
  // Opened without prepared statements, it is kept as well.
  const u = await workspace("kept-plain");
  expect(await opened(u, nobody, plain)).toBe(await read(u, nobody));
  await mark(u);
  for (const on of [plain, service]) expect(keys(await opened(u, nobody, on))).toContain(MARK);
});

test("a person taken off a bot, or out of the workspace, has it hidden with its places from their next transaction on, and back again when they are", async () => {
  const t = await workspace("access");
  const bobSees = async () => keys(await opened(t, byPerson(bob)));
  await keptAndMarked(t);
  expect(await bobSees()).not.toContain("m1/hr");

  await as(t, everything, (tx) => tx`delete from bot_people where project_id = 'hr' and person_id = ${bob}`);
  expect(await bobSees()).toEqual(expect.arrayContaining(["m1/hr", PAYROLL]));
  await current(t);
  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values ('m1', 'hr', ${bob}, 'ann', 2)`);
  expect(await bobSees()).not.toContain("m1/hr");
  expect(await bobSees()).not.toContain(PAYROLL);
  await current(t);

  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`update people set removed_ms = 5 where person_id = ${bob}`);
  expect(await bobSees()).toEqual(expect.arrayContaining(["m1/hr", PAYROLL]));
  await current(t);
  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`update people set removed_ms = null where person_id = ${bob}`);
  expect(await bobSees()).not.toContain("m1/hr");
  await current(t);
});

test("a bot newly limited is hidden with its places from the next transaction on, and one opened to everyone is seen again", async () => {
  const t = await workspace("limited");
  await keptAndMarked(t);
  expect(keys(await opened(t, nobody))).not.toContain("m1/open");

  await as(t, everything, (tx) => limit(tx, "open", [ann]));
  for (const who of [nobody, byPerson(bob), byBot(bot("hr"))]) expect(keys(await opened(t, who))).toEqual(expect.arrayContaining(["m1/open", "repo:github.com/acme/site"]));
  expect(keys(await opened(t, byPerson(ann)))).not.toContain("m1/open");
  await current(t);

  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`delete from bot_limits where project_id = 'open'`);
  for (const who of [nobody, byPerson(bob)]) expect(keys(await opened(t, who))).not.toContain("m1/open");
  await current(t);

  // The last limit gone, nothing is hidden from anyone, whatever is still kept.
  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`delete from bot_limits where machine_id = 'm1'`);
  if ((await read(t, nobody)) === "{}") expect(await opened(t, nobody)).toBe("{}");
  await current(t);
});

test("a repository or a folder that moves between bots is hidden, or seen, from the next transaction on", async () => {
  const t = await workspace("moved");
  const sees = async (who: Viewer | undefined = nobody) => keys(await opened(t, who));
  await keptAndMarked(t);
  expect(await sees()).toContain(PAYROLL);

  // A bot everyone sees works on the repository too: it is seen.
  await as(t, everything, (tx) => attach(tx, "open", "payroll"));
  expect(await sees()).not.toContain(PAYROLL);
  await fresh(t);
  // And no longer: hidden again, with the bots that still do.
  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`delete from repos where project_id = 'open' and name = 'payroll'`);
  expect(await sees()).toContain(PAYROLL);
  await fresh(t);
  // The open bot's own repository goes to a hidden one, by its row or by its name alone.
  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`update repos set project_id = 'pay' where project_id = 'open' and name = 'site'`);
  expect(await sees()).toContain("repo:github.com/acme/site");
  await fresh(t);
  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`update repos set repo_key = 'github.com/acme/books' where project_id = 'pay' and name = 'ledger'`);
  expect(await sees()).toContain("repo:github.com/acme/books");
  await fresh(t);

  // A folder on another computer: the hidden bot's, then the open one's as well, then the open one's alone.
  await keptAndMarked(t);
  expect(await sees()).toContain("cloud/folder-hr");
  await as(t, everything, (tx) => checkout(tx, "open", "folder-hr", "payroll"));
  expect(await sees()).not.toContain("cloud/folder-hr");
  await fresh(t);
  await keptAndMarked(t);
  await as(t, everything, (tx) => tx`update project_checkouts set node_project_id = 'folder-new' where bot_project_id = 'hr'`);
  expect(await sees()).toContain("cloud/folder-new");
  await fresh(t);
  // The open bot's folder goes to a hidden one: the open bot worked there, so it stays seen, and is on record as shared.
  await keptAndMarked(t);
  const shared = await sees();
  await as(t, everything, (tx) => tx`update project_checkouts set bot_project_id = 'pay', repo_name = 'site' where bot_project_id = 'open' and node_project_id = 'folder-open'`);
  expect(await sees()).not.toEqual(shared);
  expect(await sees()).not.toContain("cloud/folder-open");
  await fresh(t);

  // What says a folder is a bot's own, or was another's: an order, a lead, a bot there, and where a bot worked.
  const changes: ((tx: Tx) => Promise<unknown>)[] = [
    (tx) => tx`insert into bot_places (bot_machine_id, bot_project_id, machine_id, folder) values ('m1', 'hr', 'cloud', 'once')`,
    (tx) => tx`insert into workstreams (machine_id, project_id, state, data) values ('m1', 'site', 'open', '{}')`,
    (tx) => tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'payroll', 'th', '', 1)`,
    (tx) => tx`delete from workstreams where project_id = 'site'`,
    (tx) => tx`update leads set project_id = 'ledger' where project_id = 'payroll'`,
    (tx) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values ('m1', 'payroll', '', '', '{}')`,
    (tx) => tx`update projects set project_id = 'ledger-2' where project_id = 'payroll'`,
    (tx) => tx`delete from bot_places where bot_project_id = 'hr' and folder = 'once'`,
    (tx) => tx`update bot_places set machine_id = 'elsewhere' where bot_project_id = 'pay' and folder <> ''`,
  ];
  for (const change of changes) {
    await keptAndMarked(t);
    const was = await stamp(t);
    await as(t, everything, change);
    expect([String(change), await stamp(t)]).not.toEqual([String(change), was]);
    await fresh(t);
  }
});

test("a change that says nothing about where a bot works leaves the kept answer in use, and so does one undone", async () => {
  const t = await workspace("unchanged");
  await keptAndMarked(t);
  const was = await stamp(t);
  await as(t, everything, async (tx) => {
    await tx`update repos set base = 'main', repo_key = repo_key`;
    await tx`update project_checkouts set updated_ms = 9, node_project_id = node_project_id`;
    await tx`update workstreams set state = 'done'`;
    await tx`update projects set search = 'x'`;
    await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms) values ('m1', 'hr', 'cloud', 'folder-hr', '/w', 2)
      on conflict (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name) do update set node_project_id = excluded.node_project_id, updated_ms = excluded.updated_ms`;
  });
  expect(await stamp(t)).toBe(was!);
  expect(keys(await opened(t, nobody))).toContain(MARK);

  // Undone, as a whole or to a savepoint: the rows are as they were, and so is the stamp.
  await expect(as(t, everything, async (tx) => {
    await attach(tx, "open", "payroll");
    throw new Error("undone");
  })).rejects.toThrow("undone");
  await as(t, nobody, async (tx) => {
    const asked = async () => keys((await tx<{ hidden: string }[]>`select fleetd_hidden(${t}::uuid, null) as hidden`)[0]!.hidden);
    await tx`savepoint tried`;
    await attach(tx, "open", "payroll");
    // Its own change counts for it while it stands.
    expect(await asked()).not.toContain(PAYROLL);
    expect(await asked()).not.toContain(MARK);
    await tx`rollback to savepoint tried`;
    expect(await asked()).toEqual(expect.arrayContaining([MARK, PAYROLL]));
  });
  expect(await stamp(t)).toBe(was!);
  expect(keys(await opened(t, nobody))).toContain(MARK);
});

test("a transaction that changes where a bot works reads its own change, and keeps nothing of it for others", async () => {
  const t = await workspace("own");
  await keptAndMarked(t);
  const was = await kept(t);
  let let_go!: () => void;
  const held = new Promise<void>((resolve) => (let_go = resolve));
  let changed!: () => void;
  const changing = new Promise<void>((resolve) => (changed = resolve));
  const writer = as(t, nobody, async (tx) => {
    const asked = async () => (await tx<{ hidden: string }[]>`select fleetd_hidden(${t}::uuid, null) as hidden`)[0]!.hidden;
    expect(keys(await asked())).toEqual(expect.arrayContaining([MARK, PAYROLL]));
    await attach(tx, "open", "payroll");
    // Its stamp comes with its commit: until then the kept answer is of the rows without its change.
    expect(await asked()).toBe(await reading(tx, t, nobody));
    expect(keys(await asked())).not.toContain(PAYROLL);
    changed();
    await held;
  });
  await changing;
  // Not committed: everyone else still has the rows as they were, and the answer kept for them.
  expect(keys(await opened(t, nobody))).toEqual(expect.arrayContaining([MARK, PAYROLL]));
  expect(await kept(t)).toEqual(was);
  let_go();
  await writer;
  expect(keys(await opened(t, nobody))).not.toContain(PAYROLL);
  await fresh(t);
});

test("an answer read before a change commits and kept after it is nobody's afterwards", async () => {
  const t = await workspace("late");
  const gate = () => {
    let open!: () => void;
    const closed = new Promise<void>((resolve) => (open = resolve));
    return { open, closed };
  };
  const [wrote, read1, commit1, commit2] = [gate(), gate(), gate(), gate()];
  // The writer has made its change and not committed; the reader opens, reads the rows without it and keeps that.
  const writer = as(t, everything, async (tx) => {
    await attach(tx, "open", "payroll");
    wrote.open();
    await commit1.closed;
  });
  await wrote.closed;
  const before = await stamp(t);
  const reader = as(t, nobody, async (tx) => {
    const [row] = await tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`;
    read1.open();
    await commit2.closed;
    return row!.hidden;
  });
  await read1.closed;
  // The writer commits first, the reader after it: what it kept is on record now, under the stamp from before.
  commit1.open();
  await writer;
  expect(await stamp(t)).not.toBe(before!);
  commit2.open();
  expect(keys(await reader)).toContain(PAYROLL);
  expect((await kept(t)).map((k) => k.stamp)).toEqual([before!]);
  await mark(t);
  expect(keys(await opened(t, nobody))).not.toContain(PAYROLL);
  await fresh(t);
  // And the answers of the new stamp replaced it.
  expect(new Set((await kept(t)).map((k) => k.stamp))).toEqual(new Set([(await stamp(t))!]));
});

test("opening never waits for another transaction's keeping, and answers of an older stamp go with the next one kept", async () => {
  const t = await workspace("waits");
  let let_go!: () => void;
  const held = new Promise<void>((resolve) => (let_go = resolve));
  let began!: () => void;
  const beginning = new Promise<void>((resolve) => (began = resolve));
  // It keeps the answer as it opens, and holds its row until it ends.
  const first = as(t, nobody, async (tx) => {
    await tx`select 1`;
    began();
    await held;
  });
  await beginning;
  expect(await kept(t)).toEqual([]);
  for (const on of [service, plain]) expect(await opened(t, nobody, on)).toBe(await read(t, nobody));
  // A change meanwhile is everyone's at once, though the first still holds the row of the old answer.
  await as(t, everything, (tx) => attach(tx, "open", "payroll"));
  expect(await opened(t, nobody)).toBe(await read(t, nobody));
  expect(await opened(t, byPerson(bob))).toBe(await read(t, byPerson(bob)));
  let_go();
  await first;
  await fresh(t);
  const now = await stamp(t);
  expect(new Set((await kept(t)).map((k) => k.stamp))).toEqual(new Set([now!]));
  const answers = (await kept(t)).length;
  expect(answers).toBeGreaterThan(1);
  // The next stamp's first answer takes the old ones along.
  await as(t, everything, (tx) => tx`delete from repos where project_id = 'open' and name = 'payroll'`);
  await opened(t, nobody);
  expect((await kept(t)).map((k) => k.stamp)).toEqual([(await stamp(t))!]);
});

test("a workspace deleted while a transaction opens with nothing kept yet: the opening waits for the delete, and neither is ended", async () => {
  for (const on of [service, plain]) {
    const t = await workspace("leaving");
    expect([await kept(t), await stamp(t)]).toEqual([[], expect.any(String) as string]);
    let opening: Promise<unknown> | undefined;
    // As a team's delete goes: its fence alone, then its row. The opening has to be at the fence before it keeps.
    await db.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${fence(t)}, 0))`;
      opening = opened(t, nobody, on).catch((error: unknown) => error);
      const waits = () => db.admin`select 1 from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`;
      for (let i = 0; i < 400 && !(await waits()).length; i++) await Bun.sleep(5);
      expect((await waits()).length).toBe(1);
      await tx`delete from teams where team_id = ${t}`;
    });
    expect(await opening).toBe("{}");
  }
});

test("with changes and readers at once, nobody opens with less than what was committed before they began", async () => {
  const t = await workspace("at-once");
  const ROUNDS = 25;
  let committed = 0;
  let writing = true;
  const wrong: string[] = [];
  /** The folders `m1/pay` worked in, as a transaction opened by `who` has them hidden: all up to the last committed before it began. */
  const check = async (who: Viewer | undefined, on: Db) => {
    const least = committed;
    const seen = new Set(keys(await opened(t, who, on)));
    for (let n = 1; n <= least; n++) if (!seen.has(`cloud/f${n}`)) return void wrong.push(`f${n} of ${least} missing for ${viewerText(who)}`);
  };
  const readers = [nobody, byPerson(bob), byBot(bot("open")), nobody].map(async (who, i) => {
    while (writing) await check(who, i === 3 ? plain : service);
  });
  for (let n = 1; n <= ROUNDS; n++) {
    await as(t, everything, (tx) => tx`insert into bot_places (bot_machine_id, bot_project_id, machine_id, folder) values ('m1', 'pay', 'cloud', ${`f${n}`})`);
    committed = n;
    await Promise.all([check(nobody, service), check(byPerson(bob), service)]);
  }
  writing = false;
  await Promise.all(readers);
  expect(wrong).toEqual([]);
  await fresh(t);
});

test("rows emptied and filled again from an earlier copy, as an import does, bring back what was hidden then", async () => {
  const t = await workspace("restored");
  const TABLES = ["bot_places", "repos", "project_checkouts"];
  const backup = await as(t, everything, async (tx) => {
    const rows: Record<string, string> = {};
    for (const table of TABLES) rows[table] = (await tx.unsafe<{ rows: string }[]>(`select coalesce(jsonb_agg(to_jsonb(r)), '[]')::text as rows from ${table} r`))[0]!.rows;
    return rows;
  });
  const then = await read(t, nobody);
  // Since the copy: the hidden bot's repository and its folder became an open bot's too.
  await as(t, everything, async (tx) => {
    await attach(tx, "open", "payroll");
    await checkout(tx, "open", "folder-hr", "payroll");
  });
  await keptAndMarked(t);
  expect(keys(await opened(t, nobody))).not.toContain(PAYROLL);

  await as(t, everything, async (tx) => {
    for (const table of TABLES) await tx.unsafe(`delete from ${table}`);
    for (const table of [...TABLES].reverse()) await tx.unsafe(`insert into ${table} select * from jsonb_populate_recordset(null::${table}, $1::text::jsonb) on conflict do nothing`, [backup[table]]);
  });
  expect(await read(t, nobody)).toBe(then);
  expect(await opened(t, nobody)).toBe(then);
  expect(keys(await opened(t, nobody))).toEqual(expect.arrayContaining([PAYROLL, "cloud/folder-hr"]));
  await fresh(t);
});

test("a copy of the whole database has the kept answers of its rows, and its own changes from then on", async () => {
  const source = await database();
  let copy: TestDb | undefined;
  let there: Db | undefined;
  try {
    const original = connect(source.pooledUrl, { max: 2, prepare: true });
    const t = await team(source, "copied");
    for (const id of ["hr", "open"]) await project(source, t, "m1", id);
    await viewing(everything, () => original.transaction(t, async (tx) => {
      await limit(tx, "hr", []);
      await attach(tx, "hr", "payroll");
    }));
    const first = await viewing(nobody, () => original.transaction(t, async (tx) => (await tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`)[0]!.hidden));
    expect(keys(first)).toContain(PAYROLL);
    await source.admin`update hidden_kept set places = (places::jsonb || '{"kept": true}')::text where team_id = ${t}`;
    await original.close();

    copy = await database(source);
    there = connect(copy.pooledUrl, { max: 2, prepare: true });
    const on = there;
    const opens = () => viewing(nobody, () => on.transaction(t, async (tx) => (await tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`)[0]!.hidden));
    // The rows, their stamp and the answer read under it came together.
    expect(keys(await opens())).toEqual(expect.arrayContaining([MARK, PAYROLL]));
    await viewing(everything, () => on.transaction(t, (tx) => attach(tx, "open", "payroll")));
    expect(keys(await opens())).not.toContain(MARK);
    expect(keys(await opens())).not.toContain(PAYROLL);
  } finally {
    await there?.close();
    await copy?.drop();
    await source.drop();
  }
});

test("an answer kept by another text of the function that reads the places is not used", async () => {
  const t = await workspace("rewritten");
  await keptAndMarked(t);
  const [was] = await db.admin<{ text: string }[]>`select pg_get_functiondef(${db.admin.unsafe(PLACES)}) as text`;
  expect(was!.text).toContain("RETURN places;");
  try {
    await db.admin.unsafe(was!.text.replace("RETURN places;", `RETURN places || '{"rewritten": true}';`));
    for (const who of [nobody, byPerson(bob)]) {
      expect(keys(await opened(t, who))).toContain("rewritten");
      expect(keys(await opened(t, who))).not.toContain(MARK);
    }
    await fresh(t);
    await mark(t);
    expect(keys(await opened(t, nobody))).toEqual(expect.arrayContaining([MARK, "rewritten"]));
  } finally {
    await db.admin.unsafe(was!.text);
  }
  expect(keys(await opened(t, nobody))).not.toContain("rewritten");
  await fresh(t);
});

test("every table the places are read from gives its team a new stamp, for each of its columns the function names", async () => {
  const [fn] = await db.admin<{ text: string }[]>`select prosrc as text from pg_proc where oid = ${db.admin.unsafe(PLACES)}`;
  const text = fn!.text.replace(/--[^\n]*/g, "");
  const words = new Set(text.match(/[a-z_]+/g));
  const named = [...new Set([...text.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/g)].map((m) => m[1]!))];
  const tables = await db.admin<{ name: string; columns: string[]; triggers: { name: string; on: string; columns: string[]; says: string; deferred: boolean }[] }[]>`
    select c.relname as name,
      array(select a.attname::text from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
      coalesce((select json_agg(json_build_object('name', g.tgname, 'on', g.tgenabled, 'says', pg_get_triggerdef(g.oid), 'deferred', g.tginitdeferred,
        'columns', array(select a.attname from pg_attribute a where a.attrelid = c.oid and a.attnum = any(g.tgattr::int2[]))) order by g.tgname)
        from pg_trigger g where g.tgrelid = c.oid and g.tgname like 'hidden\_%'), '[]') as triggers
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname = any(${db.admin.array(named, "text")}) order by 1`;
  expect(tables.map((table) => table.name)).toEqual(["bot_places", "leads", "project_checkouts", "projects", "repos", "workstreams"]);
  for (const table of tables) {
    const reads = table.columns.filter((column) => words.has(column)).sort();
    expect(reads).toContain("team_id");
    expect(reads.length).toBeGreaterThan(2);
    const [changing, moves, rows] = ["hidden_changing", "hidden_stamped_moves", "hidden_stamped_rows"].map((name) => table.triggers.find((g) => g.name === name));
    // All three there, switched on, and for every write: none goes by the columns a statement happens to set.
    expect([table.name, table.triggers.map((g) => [g.name, g.on, g.columns])]).toEqual([table.name, [["hidden_changing", "O", []], ["hidden_stamped_moves", "O", []], ["hidden_stamped_rows", "O", []]]]);
    expect(changing!.says).toContain(`BEFORE INSERT OR DELETE OR UPDATE ON public.${table.name} FOR EACH STATEMENT`);
    expect(rows!.says).toContain(`AFTER INSERT OR DELETE ON public.${table.name} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE`);
    expect(moves!.says).toContain(`AFTER UPDATE ON public.${table.name} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN`);
    for (const column of reads) expect([table.name, moves!.says]).toEqual([table.name, expect.stringContaining(`old.${column} IS DISTINCT FROM new.${column}`) as string]);
    expect([moves!.deferred, rows!.deferred]).toEqual([true, true]);
  }
  // The service's role can't empty one of them past its triggers.
  const [may] = await db.admin<{ truncate: boolean }[]>`select bool_or(has_table_privilege('fleetd_service', c.oid, 'TRUNCATE')) as truncate from pg_class c where c.relname = any(${db.admin.array(named, "text")})`;
  expect(may!.truncate).toBe(false);
});

test("a workspace that goes takes its stamp and its kept answers along, and a change for two teams stamps both", async () => {
  const [t, u] = [await workspace("gone"), await workspace("stays")];
  await opened(t, nobody);
  expect([(await kept(t)).length, await stamp(t)]).toEqual([1, expect.any(String) as string]);
  const was = await stamp(u);
  // As a migration goes: team after team in one transaction, the session saying the last of them at its end.
  await db.admin.begin(async (tx) => {
    for (const id of [t, u]) {
      await tx`select set_config('fleetd.team', ${id}, true), set_config('fleetd.hidden', '{}', true)`;
      await tx`update repos set repo_key = repo_key || '-2' where team_id = ${id}`;
    }
  });
  expect(await stamp(u)).not.toBe(was!);
  expect(await opened(u, nobody)).toBe(await read(u, nobody));
  expect(keys(await opened(u, nobody))).toContain(`${PAYROLL}-2`);
  await db.admin`delete from teams where team_id = ${t}`;
  expect(await kept(t)).toEqual([]);
  expect(await stamp(t)).toBeUndefined();
});

/** A generator of the same numbers each run (mulberry32), so a failure names the step it comes back at. */
function random(seed: number): (below: number) => number {
  let a = seed;
  return (below) => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return Math.floor((((x ^ (x >>> 14)) >>> 0) / 4294967296) * below);
  };
}

test("after any run of changes, each viewer opens with what the rows say", async () => {
  const t = await workspace("any");
  const pick = random(20261229);
  const of = <T>(list: readonly T[]) => list[pick(list.length)]!;
  const BOTS = ["hr", "pay", "open"] as const;
  const REPOS = ["payroll", "ledger", "site", "docs"] as const;
  const FOLDERS = ["folder-hr", "folder-pay", "folder-open", "payroll", "site", "f1"] as const;
  const MACHINES = ["m1", "cloud"] as const;
  const steps: (() => [string, (tx: Tx) => Promise<unknown>])[] = [
    () => { const [b, r] = [of(BOTS), of(REPOS)]; return [`attach ${r} to ${b}`, (tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', ${b}, ${r}, 'm1', ${r}, ${`github.com/acme/${r}`}) on conflict do nothing`]; },
    () => { const [b, r] = [of(BOTS), of(REPOS)]; return [`detach ${r} from ${b}`, (tx) => tx`delete from repos where project_id = ${b} and name = ${r}`]; },
    () => { const [b, to, r] = [of(BOTS), of(BOTS), of(REPOS)]; return [`${r} from ${b} to ${to}`, (tx) => tx`update repos set project_id = ${to} where project_id = ${b} and name = ${r} and not exists (select 1 from repos o where o.project_id = ${to} and o.name = ${r})`]; },
    () => { const [r, k] = [of(REPOS), of(REPOS)]; return [`${r} renamed ${k}`, (tx) => tx`update repos set repo_key = ${`github.com/acme/${k}`} where name = ${r}`]; },
    () => { const [b, f] = [of(BOTS), of(FOLDERS)]; return [`${b} checks out in ${f}`, (tx) => tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms) values ('m1', ${b}, 'cloud', ${f}, ${f}, '/w', 1) on conflict do nothing`]; },
    () => { const [b, f] = [of(BOTS), of(FOLDERS)]; return [`${b} leaves ${f}`, (tx) => tx`delete from project_checkouts where bot_project_id = ${b} and node_project_id = ${f}`]; },
    () => { const [f, to] = [of(FOLDERS), of(FOLDERS)]; return [`the checkout in ${f} is in ${to}`, (tx) => tx`update project_checkouts set node_project_id = ${to} where node_project_id = ${f}`]; },
    () => { const [b, m, f] = [of(BOTS), of(MACHINES), of(FOLDERS)]; return [`${b} worked in ${m}/${f}`, (tx) => tx`insert into bot_places (bot_machine_id, bot_project_id, machine_id, folder) values ('m1', ${b}, ${m}, ${f}) on conflict do nothing`]; },
    () => { const [b, f] = [of(BOTS), of(FOLDERS)]; return [`${b} never worked in ${f}`, (tx) => tx`delete from bot_places where bot_project_id = ${b} and folder = ${f}`]; },
    () => { const [m, f] = [of(MACHINES), of(FOLDERS)]; return [`an order in ${m}/${f}`, (tx) => tx`insert into workstreams (machine_id, project_id, state, data) values (${m}, ${f}, 'open', '{}')`]; },
    () => { const f = of(FOLDERS); return [`no order in ${f}`, (tx) => tx`delete from workstreams where project_id = ${f}`]; },
    () => { const [m, f] = [of(MACHINES), of(FOLDERS)]; return [`a lead in ${m}/${f}`, (tx) => tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${m}, ${f}, 'th', '', 1) on conflict do nothing`]; },
    () => { const f = of(FOLDERS); return [`no lead in ${f}`, (tx) => tx`delete from leads where project_id = ${f}`]; },
    () => { const [m, f] = [of(MACHINES), of(FOLDERS)]; return [`${m}/${f} on record as a project`, (tx) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values (${m}, ${f}, '', '', '{}') on conflict do nothing`]; },
    () => { const f = of(FOLDERS); return [`${f} on record as none`, (tx) => tx`delete from projects where project_id = ${f}`]; },
    () => { const b = of(BOTS); return [`${b} limited`, (tx) => tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', ${b}, 'ann', 1) on conflict do nothing`]; },
    () => { const b = of(BOTS); return [`${b} opened`, (tx) => tx`delete from bot_limits where machine_id = 'm1' and project_id = ${b}`]; },
    () => { const [b, p] = [of(BOTS), of([ann, bob])]; return [`${p} on ${b}`, (tx) => tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) select 'm1', ${b}, ${p}, 'ann', 1 where exists (select 1 from bot_limits where machine_id = 'm1' and project_id = ${b}) on conflict do nothing`]; },
    () => { const [b, p] = [of(BOTS), of([ann, bob])]; return [`${p} off ${b}`, (tx) => tx`delete from bot_people where project_id = ${b} and person_id = ${p}`]; },
    () => { const p = of([ann, bob]); return [`${p} leaves or comes back`, (tx) => tx`update people set removed_ms = case when removed_ms is null then 5 end where person_id = ${p}`]; },
  ];
  const done: string[] = [];
  let hid = 0;
  for (let n = 0; n < 160; n++) {
    const [what, step] = of(steps)();
    done.push(what);
    await as(t, everything, step);
    for (const [name, who] of VIEWERS) {
      const [has, should] = [await opened(t, who), await read(t, who)];
      if (has !== should) throw new Error(`after ${done.slice(-8).join("; ")} (step ${n}), ${name} opens with ${has}, and the rows say ${should}`);
      if (should !== "{}") hid++;
    }
  }
  // The run did hide things, for most viewers most of the time: otherwise it compared nothing.
  expect(hid).toBeGreaterThan(160);
});

test("opening a transaction for a team of 50 bots and 200 repositories with limited bots costs a fraction of reading the places", async () => {
  const t = await team(db, `cost-${made++}`);
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true), set_config('fleetd.hidden', '{}', true)`;
    await tx`insert into projects (machine_id, project_id, search, last_activity_at, data) select 'm1', 'b' || g, '', '', '{}' from generate_series(1, 50) g`;
    await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) select 'm1', 'b' || g, 'ann', 1 from generate_series(1, 5) g`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key)
      select 'm1', 'b' || (1 + g % 50), 'r' || g, 'm1', 'r' || g, 'github.com/acme/r' || g from generate_series(1, 200) g`;
    await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms)
      select 'm1', 'b' || g, 'cloud', 'f' || g, '/w', 1 from generate_series(1, 50) g`;
    await tx`insert into bot_places (bot_machine_id, bot_project_id, machine_id, folder) select 'm1', 'b' || (1 + g % 50), 'cloud', 'old' || g from generate_series(1, 300) g`;
  });
  const CALLS = 300;
  const timed = async (tx: Tx, call: string) => {
    const began = performance.now();
    await tx.unsafe(`select count(${call}) from generate_series(1, ${CALLS}) g`);
    return (performance.now() - began) / CALLS;
  };
  expect(keys(await opened(t, nobody)).length).toBeGreaterThan(20);
  const [reading_ms, kept_ms] = await as(t, nobody, async (tx) => {
    const bots = `fleetd_hidden_bots('${t}', case when g > 0 then null::jsonb end)`;
    // Once each first, so neither pays for its plans.
    for (const call of [`fleetd_hidden_places('${t}', ${bots})`, `fleetd_hidden_keep('${t}', case when g > 0 then null::jsonb end)`]) await timed(tx, call);
    return [await timed(tx, `fleetd_hidden_places('${t}', ${bots})`), await timed(tx, `fleetd_hidden_keep('${t}', case when g > 0 then null::jsonb end)`)];
  });
  console.log(`hidden places at 50 bots, 200 repositories: read ${reading_ms.toFixed(3)} ms a transaction, kept ${kept_ms.toFixed(3)} ms`);
  expect(kept_ms * 5).toBeLessThan(reading_ms);
  expect(await opened(t, nobody)).toBe(await read(t, nobody));
});
