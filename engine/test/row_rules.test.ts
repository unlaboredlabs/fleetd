// The row rules (../src/row_rules.ts, migrations/202612281200_frame_bot_rows.sql) on real rows: no table gives or takes
// a row of a limited bot for one who doesn't see it, whoever that is, and a transaction that doesn't say who is looking
// gets an error and not a row.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { PersonId, ProjectRef } from "fleetd/contracts";
import { SQL } from "bun";
import { connect, type Db, type Tx } from "../src/db.ts";
import { RULES } from "../src/row_rules.ts";
import { rowRules, UNSAID } from "../src/row_rules_switch.ts";
import { byBot, byConnector, byPerson, bySystem, type Viewer, viewing } from "../src/viewer.ts";
import { migrate, SERVICE_ROLE } from "../src/migrate.ts";
import { schemaProblems, SHARED } from "../src/schema_check.ts";
import type { Caller } from "../src/area.ts";
import { mentionableBots } from "../src/chat/mentions.ts";
import { bindWork, projectNamed, projectsList, repos } from "../src/projects/store.ts";
import { botHours } from "../src/status/time/hours.ts";
import { timeBreakdown } from "../src/status/time/reads.ts";
import { DAY, write } from "../src/status/time/store.ts";
import { fold, stepReads } from "../src/status/usage/fold.ts";
import { purge } from "../src/vault/store.ts";
import { asTeam, database, MIGRATIONS, project, team, type TestDb } from "./harness.ts";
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
    expect(tables.filter((table) => seen.get(table) !== (table === "time_days" || table === "usage_review_daily" ? 0 : 1))).toEqual([]);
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

test("what is the workspace's own, of no bot, is everyone's to read and to write", async () => {
  const own = [["", ""], ["m1", ""]] as const;
  for (const [i, [name, who]] of [...ON, ...OFF].entries()) {
    const read = await viewing(who, () =>
      service.transaction(a, async (tx) => {
        for (const [machine, bot] of own) await tx`insert into mcp_servers (machine_id, project_id, name, data) values (${machine}, ${bot}, ${`own ${i}`}, '{}')`;
        return (await tx`select 1 from mcp_servers where name = ${`own ${i}`}`).length;
      }));
    expect([name, read]).toEqual([name, 2]);
  }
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
      if (!outcome.includes(UNSAID)) failing.push(`${round} ${table}: ${outcome}`);
    }
    // A setting of a transaction leaves an empty one behind on its connection.
    await bare.begin(async (tx) => await tx`select set_config('fleetd.hidden', '{}', true)`);
  }
  expect(failing).toEqual([]);
});

test("sums by scope go by the bot, the order or the agent they are of; the workspace's and a computer's are for who sees every bot", async () => {
  await viewing(bySystem("this test"), () =>
    service.transaction(a, async (tx) => {
      for (const [scope, id] of [["lead", "m1/hr"], ["lead", "m1/open"], ["order", "W1"], ["order", "W2"], ["task", "T1"], ["task", "T2"], ["fleet", ""], ["machine", "m1"]] as const) {
        await tx`insert into time_rollups (day, scope, scope_id, cat, kind, ms, n) values (1, ${scope}, ${id}, 0, 0, 0, 1)`;
      }
    }),
  );
  const seen = await viewing(byPerson(bob), () => service.one(a, (tx) => tx<{ of: string }[]>`select scope || ' ' || scope_id as of from time_rollups order by 1`));
  expect(seen.map((row) => row.of)).toEqual(["lead m1/open", "order W2", "project m1/open", "task T2"]);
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
  expect(Object.keys(JSON.parse(keys!.hidden)).sort()).toEqual(["hr", "m1/hr", "m1/more", "m1/own-folder", "more", "own-folder", "repo:acme/payroll", "repo:github.com/acme/payroll", "repo:gitlab.example.com/acme/more/pay", "~docs-folder"]);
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

/** Runs `work` as `who`, in a transaction of `t`. */
const as = <T>(t: string, who: Viewer | undefined, work: (tx: Tx) => Promise<T>) => viewing(who, () => service.transaction(t, work));
const everything = bySystem("this test");
/** A workspace with `m1/hr`, limited to Ann, and the open bots `m1/open` and `m2/hr`. */
async function workspace(name: string): Promise<string> {
  const t = await team(db, name);
  await service.transaction(t, people);
  for (const [machine, id] of [["m1", "hr"], ["m1", "open"], ["m2", "hr"]] as const) await project(db, t, machine, id);
  return t;
}
const refusal = async (work: Promise<unknown>) => await work.then(() => "ran", (error: { errno?: string }) => error.errno);
const one = async (rows: Promise<{ n: number }[]>) => (await rows)[0]!.n;

test("a limited bot's other repository is no bot to who doesn't see it, and one that has worked as a bot stays one", async () => {
  const t = await workspace("checkouts");
  await as(t, everything, async (tx) => {
    for (const id of ["payroll", "old"]) {
      const p = ref(id);
      await projectNamed(tx, p, id, `/w/${id}`, new Date(0).toISOString());
      await bindWork(tx, p, { repoKey: `github.com/acme/${id}`, base: "main" }, 1);
      await repos.ensureOwn(tx, p, `/w/${id}`);
      await repos.attach(tx, ref("hr"), id, p);
    }
    // A bot of its own, put away before its folder was added to the other.
    await tx`insert into workstreams (n, machine_id, project_id, state, data) values (90, 'm1', 'old', 'done', '{}')`;
  });
  const listed = (who: Viewer | undefined) => as(t, who, async (tx) => (await projectsList(tx, { shown: true })).map((p) => `${p.machineId}/${p.projectId}`).sort());
  expect(await listed(byPerson(ann))).toEqual(["m1/hr", "m1/open", "m2/hr"]);
  for (const who of [byPerson(bob), byBot(ref("open")), undefined]) {
    expect(await listed(who)).toEqual(["m1/old", "m1/open", "m2/hr"]);
    expect(await as(t, who, async (tx) => (await tx<{ n: number }[]>`select count(*)::int as n from projects where project_id = 'payroll'`)[0]!.n)).toBe(0);
  }
  const caller = { grants: [{ role: "operate", machines: "*" }] } as unknown as Caller;
  expect((await as(t, byBot(ref("open")), (tx) => mentionableBots(tx, caller, ref("open")))).map((b) => b.projectId)).not.toContain("payroll");
  expect((await as(t, byPerson(bob), (tx) => tx<{ repo: string }[]>`select fleetd_none_hidden() as x, current_setting('fleetd.hidden')::jsonb ? 'repo:acme/payroll' as repo`))[0]!.repo as unknown).toBe(true);
});

test("work on another computer goes by the folder its bot has there", async () => {
  const t = await workspace("away");
  await as(t, everything, async (tx) => {
    for (const [bot, n] of [["hr", 1], ["open", 2]] as const) {
      await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms) values ('m1', ${bot}, 'cloud', ${`folder-${bot}`}, '/w', 1)`;
      await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values ('cloud', ${`folder-${bot}`}, ${`thread-${bot}`}, '', '{}')`;
      await tx`insert into queued_writes (machine_id, thread_id, client_request_id, message, queued_ms, expires_ms) values ('cloud', ${`thread-${bot}`}, ${bot}, 'x', 1, 2)`;
      await tx`insert into time_spans (id, src, src_key, kind, cat, start_ms, lane, status, machine_id, project_id, thread_id) values (${n}, 'x', ${bot}, 1, 1, 1, '', 0, 'cloud', ${`folder-${bot}`}, ${`thread-${bot}`})`;
    }
  });
  const read = (who: Viewer | undefined) => as(t, who, async (tx) => (await tx<{ of: string }[]>`
    select 'thread ' || thread_id as of from threads union all select 'write ' || thread_id from queued_writes union all select 'span ' || thread_id from time_spans order by 1`).map((row) => row.of));
  expect(await read(byPerson(bob))).toEqual(["span thread-open", "thread thread-open", "write thread-open"]);
  expect((await read(byPerson(ann))).length).toBe(6);
});

test("an open bot keeps its rows, and adds to them, where a limited one has its id on another computer or works in its folder", async () => {
  const t = await workspace("shared");
  const read = (who: Viewer | undefined) => as(t, who, async (tx) => (await tx<{ of: string }[]>`
    select thread_id as of from threads union all select name from share_links union all select 'sum ' || scope_id from time_rollups where scope = 'project'
    union all select type || ' ' || machine_id || '/' || project_id from events where type = 'x' order by 1`).map((row) => row.of));
  await as(t, everything, async (tx) => {
    // The limited bot has the open one's folder as a repository; the open one has none on record.
    await tx`insert into repos (n, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values (1, 'm1', 'hr', 'r', 'm1', 'open', 'github.com/acme/shared')`;
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (1, 'm1', 'hr', 'W1', 'done', 'hr-agent', '{}')`;
    for (const [machine, folder, thread] of [["m1", "hr", "m1-hr"], ["m1", "open", "hr-agent"]]) await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values (${machine!}, ${folder!}, ${thread!}, '', '{}')`;
    for (const id of ["m1/hr", "m2/hr", "m1/open"]) await tx`insert into time_rollups (day, scope, scope_id, cat, kind, ms, n) values (1, 'project', ${id}, 0, 0, 0, 1)`;
  });
  await as(t, byPerson(bob), async (tx) => {
    await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values ('m2', 'hr', 'm2-hr', '', '{}')`;
    for (const [machine, folder] of [["m2", "hr"], ["m1", "open"]] as const) {
      await tx`insert into share_links (name, machine_id, port, secret, actor_kind, actor_name, project_id, created_ms, expires_ms) values (${`link ${machine}/${folder}`}, ${machine}, 1, 'x', 'human', 'bob', ${folder}, 1, 2)`;
      await tx`insert into events (created_ms, type, machine_id, data) values (1, 'x', ${machine}, ${{ projectId: folder }}::jsonb)`;
    }
  });
  // The sum of a folder both work in tells of the limited one's work too.
  expect(await read(byPerson(bob))).toEqual(["link m1/open", "link m2/hr", "m2-hr", "sum m2/hr", "x m1/open", "x m2/hr"]);
  expect(await read(byPerson(ann))).toEqual(["hr-agent", "link m1/open", "link m2/hr", "m1-hr", "m2-hr", "sum m1/hr", "sum m1/open", "sum m2/hr", "x m1/open", "x m2/hr"]);
  expect(await refusal(as(t, byPerson(bob), async (tx) => tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values ('m1', 'hr', 'more', '', '{}')`))).toBe("42501");
});

test("a row without a folder goes by its session, agent or order, and one that names two bots or a deleted one by each", async () => {
  const t = await workspace("unplaced");
  await as(t, everything, async (tx) => {
    for (const [n, bot] of [[1, "hr"], [2, "open"]] as const) {
      await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (${n}, 'm1', ${bot}, 'W1', 'done', ${`${bot}-agent`}, '{}')`;
      await tx`insert into task_threads (machine_id, thread_id, n) values ('m1', ${`${bot}-before`}, ${n})`;
      await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values ('m1', ${bot}, ${`${bot}-chat`}, '', '{}')`;
      // An earlier session of its lead, and what still waits for it once its computer is removed.
      await tx`insert into lead_run_inputs (machine_id, project_id, thread_machine, thread_id, run_id, input) values ('m1', ${bot}, 'm9', ${`${bot}-earlier`}, 'r', '{}')`;
      await tx`insert into queued_writes (machine_id, thread_id, client_request_id, message, queued_ms, expires_ms) values ('removed:m9', ${`${bot}-earlier`}, ${`write ${bot}`}, 'x', 1, 2)`;
      for (const thread of ["agent", "before", "chat", "earlier"]) await tx`insert into events (created_ms, type, machine_id, data) values (1, 'steer.sent', 'm1', ${{ threadId: `${bot}-${thread}` }}::jsonb)`;
      // Of an agent that has no session yet, and of an order alone.
      await tx`insert into workstreams (n, machine_id, project_id, state, data) values (${n + 20}, 'm1', ${bot}, 'running', '{}')`;
      await tx`insert into events (created_ms, type, machine_id, data) values (1, ${`agent ${bot}`}, 'm1', ${{ threadId: "", data: { taskId: `T${n}` } }}::jsonb)`;
      await tx`insert into events (created_ms, type, machine_id, data) values (1, ${`order ${bot}`}, 'm1', ${{ data: { workstreamId: `W${n + 20}` } }}::jsonb)`;
      await tx`insert into events (created_ms, type, machine_id, data) values (1, 'project.erased', 'm1', ${{ data: { machineId: "m1", projectId: bot } }}::jsonb)`;
      await tx`insert into time_spans (id, src, src_key, kind, cat, start_ms, lane, status, machine_id, task_id) values (${n}, 'x', ${`task ${bot}`}, 1, 1, 1, '', 0, 'm1', ${`T${n}`})`;
      await tx`insert into time_spans (id, src, src_key, kind, cat, start_ms, lane, status, machine_id, thread_id) values (${n + 2}, 'x', ${`thread ${bot}`}, 1, 1, 1, '', 0, 'm1', ${`${bot}-agent`})`;
    }
    await tx`insert into events (created_ms, type, machine_id, data) values (1, 'machine.online', 'm1', '{}')`;
    for (const [n, from, of] of [[1, "hr", "open"], [2, "open", "hr"], [3, "open", "open"]] as const) {
      await tx`insert into audit_log (n, at_ms, kind, actor_kind, actor_name, machine_id, project_id, outcome, summary, data) values (${n}, 1, 'bot.read', 'agent', 'x', 'm1', ${of}, 'ok', '', ${{ fromMachineId: "m1", fromProjectId: from }}::jsonb)`;
    }
  });
  const read = (who: Viewer | undefined) => as(t, who, async (tx) => (await tx<{ of: string }[]>`
    select coalesce(nullif(thread_id, ''), data #>> '{data,projectId}', type) as of from events where type <> 'x' union all select src_key from time_spans union all select client_request_id from queued_writes union all select 'read ' || n from audit_log order by 1`).map((row) => row.of));
  expect(await read(byPerson(bob))).toEqual(["agent open", "machine.online", "open", "open-agent", "open-before", "open-chat", "open-earlier", "order open", "read 3", "task open", "thread open", "write open"]);
  expect((await read(byPerson(ann))).length).toBe(24);
});

test("agent time is that of the bots its reader sees, in whole days and commands too, before the hours are summed and after", async () => {
  const t = await workspace("time");
  const from = Date.UTC(2026, 11, 20);
  const now = from + 2.5 * DAY;
  const span = (tx: Tx, bot: string, machine: string, n: number, minutes: number) =>
    write(tx, {
      src: `n:${machine}`, srcKey: `c${n}`, kind: "tool.bash", ids: { machineId: machine, projectId: bot, taskId: `T${n}`, threadId: `${bot}-agent`, role: "implementer" },
      startMs: from + n * 60_000, endMs: from + (n + minutes) * 60_000, lane: `thread:${machine}/${bot}`, status: "ok", label: `echo ${bot}`,
    } as Parameters<typeof write>[1]);
  await as(t, everything, async (tx) => {
    await tx`delete from projects where machine_id = 'm2'`;
    await span(tx, "hr", "cloud", 1, 2);
    await span(tx, "open", "cloud", 2, 3);
    await span(tx, "open", "m1", 3, 5);
  });
  const caller = { kind: "human", grants: [{ role: "read", machines: "*" }] } as unknown as Caller;
  const told = async (who: Viewer | undefined, days: number, machineId?: string) => {
    const scope = (machineId ? { kind: "machine", machineId } : { kind: "fleet" }) as { kind: "fleet" };
    const out = await as(t, who, (tx) => timeBreakdown(tx, caller, { scope, since: new Date(from).toISOString(), until: new Date(from + days * DAY).toISOString() }, now));
    return [out.agentMs / 60_000, out.topCommands.map((c) => c.label).sort()];
  };
  for (const summed of [false, true]) {
    // Each pass folds an hour.
    if (summed) for (let i = 0; i < 4; i++) await as(t, everything, (tx) => botHours({ tx, clock: { now: () => now } } as unknown as Parameters<typeof botHours>[0]));
    for (const days of [1, 2]) {
      expect([summed, days, await told(byPerson(bob), days), await told(byPerson(bob), days, "cloud")]).toEqual([summed, days, [8, ["echo open"]], [3, ["echo open"]]]);
      expect([summed, days, await told(byPerson(ann), days), await told(byPerson(ann), days, "cloud")]).toEqual([summed, days, [10, ["echo hr", "echo open"]], [5, ["echo hr", "echo open"]]]);
    }
  }
  expect(await one(as(t, everything, async (tx) => tx`select count(*)::int as n from time_project_hours`))).toBe(3);
});

test("time in a folder a limited bot works in too, and time without a folder, counts for who sees whose it was, as the commands do", async () => {
  const t = await workspace("mixed");
  const from = Date.UTC(2026, 11, 20);
  const now = from + 2.5 * DAY;
  // The limited bot has the open one's folder as a repository. Two hours of each day for each, and for each a run without a folder.
  await as(t, everything, async (tx) => {
    await tx`insert into repos (n, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values (1, 'm1', 'hr', 'r', 'm1', 'open', 'github.com/acme/shared')`;
    let key = 0;
    for (const [n, bot, minutes] of [[1, "hr", 7], [2, "open", 1]] as const) {
      await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (${n}, 'm1', ${bot}, 'W1', 'done', ${`${bot}-agent`}, '{}')`;
      for (const day of [0, 1]) {
        for (const [hour, folder] of [[3, "open"], [5, undefined], [9, bot]] as const) {
          const startMs = from + day * DAY + hour * 3_600_000 + n * 60_000;
          await write(tx, {
            src: "n:m1", srcKey: `c${++key}`, kind: "tool.bash", ids: { machineId: "m1", ...(folder ? { projectId: folder } : {}), threadId: `${bot}-agent`, role: "implementer" },
            startMs, endMs: startMs + minutes * 60_000, lane: `thread:m1/${bot}`, status: "ok", label: `echo ${bot} ${folder ? "in" : "out"}`,
          } as Parameters<typeof write>[1]);
        }
      }
    }
  });
  const caller = { kind: "human", grants: [{ role: "read", machines: "*" }] } as unknown as Caller;
  const scopes = [{ kind: "fleet" }, { kind: "machine", machineId: "m1" }, { kind: "project", projectRef: ref("open") }] as { kind: "fleet" }[];
  const told = (who: Viewer | undefined, since = from, until = from + 2 * DAY) =>
    Promise.all(scopes.map((scope) => as(t, who, async (tx) => {
      const period = { since: new Date(since).toISOString(), until: new Date(until).toISOString() };
      const out = await timeBreakdown(tx, caller, { scope, ...period, compare: period }, now);
      const commands = Object.fromEntries(out.topCommands.map((c) => [c.label, c.n]).sort());
      // The totals are those of the commands: there is nothing else.
      expect([scope.kind, out.agentMs, out.compare!.agentMs]).toEqual([scope.kind, out.topCommands.reduce((ms, c) => ms + c.totalMs, 0), out.agentMs]);
      return [out.agentMs / 60_000, commands];
    })));
  for (const summed of [false, true]) {
    if (summed) for (let i = 0; i < 9; i++) await as(t, everything, (tx) => botHours({ tx, clock: { now: () => now } } as unknown as Parameters<typeof botHours>[0]));
    expect([summed, ...(await told(byPerson(bob)))]).toEqual([summed, [6, { "echo open in": 4, "echo open out": 2 }], [6, { "echo open in": 4, "echo open out": 2 }], [4, { "echo open in": 4 }]]);
    // A day and a half, whose first day is whole.
    expect([summed, ...(await told(byPerson(bob), from, from + DAY + 4 * 3_600_000))]).toEqual([summed, [4, { "echo open in": 3, "echo open out": 1 }], [4, { "echo open in": 3, "echo open out": 1 }], [3, { "echo open in": 3 }]]);
    expect((await told(byPerson(ann)))[0]![0]).toBe(48);
  }
  // Of days whose spans are gone, the sums of those bots whose folder is theirs alone are left.
  await as(t, everything, async (tx) => {
    await tx`delete from time_spans where start_ms < ${from + DAY}`;
    await tx`delete from time_hours where hour < ${(from + DAY) / 3_600_000}`;
  });
  expect((await as(t, byPerson(bob), (tx) => timeBreakdown(tx, caller, { scope: { kind: "fleet" }, since: new Date(from).toISOString(), until: new Date(from + 2 * DAY).toISOString() }, now))).agentMs / 60_000).toBe(3);
});

test("a login removed for good takes its deliveries with it, whoever removes it", async () => {
  const t = await workspace("vault");
  const left = () => one(as(t, everything, async (tx) => tx`select count(*)::int as n from vault_deliveries`));
  await as(t, everything, async (tx) => {
    // Ann doesn't see every bot either.
    await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', 'open', 'bob', 1)`;
    await tx`insert into vault_items (item_id, kind, scope, machine_id, project_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by) values ('i', 'env', 'project', 'm1', 'hr', 'KEY', 'KEY', '{}', '', 'k', 1, 1, 'ann', 1, 'ann')`;
    for (const target of ["sink:i", "project:hr"]) await tx`insert into vault_deliveries (item_id, machine_id, target, version, at_ms) values ('i', 'm1', ${target}, 1, 1)`;
  });
  await as(t, byPerson(bob), (tx) => purge(tx, "i"));
  expect(await left()).toBe(2);
  await as(t, byPerson(ann), (tx) => purge(tx, "i"));
  expect(await left()).toBe(0);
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

test("what the database does by itself reaches a bot its statement's viewer doesn't see, and leaves the viewer as it was", async () => {
  const c = await team(db, "c");
  await service.transaction(c, people);
  const left = async () => (await viewing(bySystem("this test"), () => service.one(c, (tx) => tx<{ task_id: string }[]>`select task_id from task_questions`))).map((row) => row.task_id);
  await viewing(bySystem("this test"), () =>
    service.transaction(c, async (tx) => {
      await tx`insert into automations (automation_id, machine_id, project_id, created_by, data) values ('A1', 'm1', 'hr', 'ann', '{"mail": {}}')`;
      await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data) values (1, 'm1', 'open', 'W1', 'running', '{}')`;
      await tx`insert into task_questions (task_id, question_id, asked_ms, question) values ('T1', 'q', 1, 'which?')`;
    }),
  );
  await viewing(byPerson(bob), () =>
    service.transaction(c, async (tx) => {
      const hidden = async () => (await tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`)[0]!.hidden;
      const before = await hidden();
      expect(before).toContain("m1/hr");
      // A bot put away has every bot's automations look for their mail again; here only the limited one has any.
      await tx`insert into project_settings (machine_id, project_id, archived_ms) values ('m1', 'open', 1)`;
      expect((await tx`select 1 from jobs where kind = 'automations.mail_match'`).length).toBe(1);
      // Its question goes with the agent, though nothing says any more whose it was.
      await tx`delete from tasks where n = 1`;
      expect(await hidden()).toBe(before);
      await tx`select fleetd_push_behind_of(array[${c}]::uuid[])`;
      expect(await hidden()).toBe(before);
    }),
  );
  expect(await left()).toEqual([]);
});

test("off is refused while a bot is limited; then it is at once, for a read that says nothing too, and on again as it was", async () => {
  const other = await database();
  const on = connect(other.pooledUrl, { max: 1, prepare: true });
  const quiet = new SQL({ url: other.directUrl, max: 1 });
  try {
    const t = await team(other, "a");
    const limit = () => on.transaction(t, async (tx) => tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', 'hr', 'ann', 1)`);
    const read = () => quiet.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${t}, true)`;
      return (await tx`select 1 from projects`).length;
    }).catch((error: Error) => error.message);
    const bodies = () => other.admin<{ body: string }[]>`select proname, prosrc as body, provolatile, proparallel, proconfig from pg_proc where proname = 'fleetd_none_hidden'`;
    const made = await bodies();
    await on.transaction(t, async (tx) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values ('m1', 'hr', '', '', '{}')`);
    await limit();
    await expect(rowRules(other.adminUrl, "off")).rejects.toThrow("a bot is limited");
    expect(await rowRules(other.adminUrl)).toBe("on");
    await on.transaction(t, async (tx) => tx`delete from bot_limits`);
    // The same prepared statements on the same connections before, between and after.
    for (let i = 0; i < 8; i++) expect(await read()).toContain(UNSAID);
    expect(await rowRules(other.adminUrl, "off")).toBe("off");
    expect(await read()).toBe(1);
    await expect(limit()).rejects.toThrow("the row rules are off");
    expect(await rowRules(other.adminUrl, "on")).toBe("on");
    expect(await read()).toContain(UNSAID);
    expect(await bodies()).toEqual(made);
    await limit();
    expect((await on.one(t, (tx) => tx`select 1 from projects`)).length).toBe(0);
  } finally {
    await Promise.all([on.close(), quiet.close()]);
    await other.drop();
  }
}, 60_000);

test("the role that owns the tables needs no superuser's rights to make the rules, and switches them", async () => {
  const name = `fleetd_owned_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(12).toString("hex");
  await db.admin.unsafe(`CREATE ROLE ${name} LOGIN NOSUPERUSER NOBYPASSRLS CREATEROLE PASSWORD '${password}'`);
  await db.admin.unsafe(`CREATE DATABASE ${name} OWNER ${name}`);
  const url = new URL(db.adminUrl);
  Object.assign(url, { username: name, password, pathname: `/${name}` });
  const admin = new SQL({ url: Object.assign(new URL(db.adminUrl), { pathname: `/${name}` }).href, max: 1 });
  try {
    await admin.unsafe(`ALTER SCHEMA public OWNER TO ${name}`);
    await migrate(url.href, undefined, MIGRATIONS);
    expect(await schemaProblems(admin, SERVICE_ROLE, SHARED)).toEqual([]);
    expect([await rowRules(url.href, "off"), await rowRules(url.href, "on")]).toEqual(["off", "on"]);
    const [row] = await admin<{ id: string }[]>`insert into teams (name) values ('a') returning team_id as id`;
    await admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${row!.id}, true)`;
      await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', 'hr', 'ann', 1)`;
    });
    await expect(rowRules(url.href, "off")).rejects.toThrow("a bot is limited");
  } finally {
    await admin.close();
    await db.admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    await db.admin.unsafe(`DROP ROLE ${name}`);
  }
});

test("the Usage page's sums are folded by nobody who doesn't see every bot", async () => {
  const at = () => db.admin`select source, n from usage_cursors where team_id = ${a} order by source`;
  const before = await at();
  for (const [name, who] of OFF) {
    expect([name, await viewing(who, () => service.transaction(a, (tx) => stepReads(tx)))]).toEqual([name, expect.objectContaining({ partial: true, facts: [], runs: [], cursors: [] })]);
    expect(await viewing(who, () => service.transaction(a, (tx) => fold(tx)))).toBe(false);
  }
  expect(await at()).toEqual(before);
  const seen = await viewing(bySystem("this test"), () => service.transaction(a, (tx) => stepReads(tx)));
  expect([seen.partial, seen.cursors.length > 0]).toEqual([undefined, true]);
});
