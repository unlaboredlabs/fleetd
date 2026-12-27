// What a bot did stays that bot's, wherever its work ran and whatever went since: the folder's row, the repository's, the
// computer, or the bot itself (`bot_places`, migrations/202612281200_frame_bot_rows.sql).
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PersonId, ProjectRef } from "fleetd/contracts";
import type { HubEvent } from "fleetd/contracts";
import { connect, type Db, type Tx } from "../src/db.ts";
import { aboutBots, shows } from "../src/event_bots.ts";
import { hiddenFrom } from "../src/hidden.ts";
import { forget } from "../src/machines/forget.ts";
import { bindWork, followRename, projectForget, projectNamed, repos } from "../src/projects/store.ts";
import { byBot, byPerson, bySystem, type Viewer, viewing } from "../src/viewer.ts";
import { asTeam, database, project, team, type TestDb } from "./harness.ts";

let db: TestDb;
let service: Db;
let made = 0;
beforeAll(async () => {
  db = await database();
  service = connect(db.pooledUrl, { max: 2, prepare: true });
});
afterAll(async () => {
  await service.close();
  await db.drop();
});

const ref = (projectId: string, machineId = "m1") => ({ machineId, projectId }) as ProjectRef;
const [ann, bob] = ["ann", "bob"] as PersonId[] as [PersonId, PersonId];
const as = <T>(t: string, who: Viewer | undefined, work: (tx: Tx) => Promise<T>) => viewing(who, () => service.transaction(t, work));
const everything = bySystem("this test");

const limit = async (tx: Tx, machine = "m1", id = "hr") => {
  await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values (${machine}, ${id}, 'ann', 1)`;
  await tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values (${machine}, ${id}, 'ann', 'ann', 1)`;
};

/** The folders `m1/hr` works in, and whose the agent there was: its own, its other repository's, and its two on another computer. */
const WORKED = [["m1", "hr", "own"], ["m1", "payroll", "repo"], ["cloud", "folder-hr", "away"]] as const;

const work = async (tx: Tx, n: number, bot: string, machine: string, folder: string, name: string) => {
  await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (${n}, 'm1', ${bot}, 'W1', 'done', ${name}, ${{ threadRef: { machineId: machine, threadId: name } }}::jsonb)`;
  await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values (${machine}, ${folder}, ${name}, '', '{}')`;
  await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values (${machine}, ${folder}, ${`${name}-chat`}, '', '{}')`;
  for (const thread of [name, `${name}-chat`]) {
    await tx`insert into events (created_ms, type, machine_id, data) values (1, 'write.delivered', ${machine}, ${{ threadId: thread }}::jsonb)`;
    await tx`insert into events (created_ms, type, machine_id, data) values (1, 'thread.completed', ${machine}, ${{ threadId: thread, projectId: folder }}::jsonb)`;
  }
  await tx`insert into time_spans (id, src, src_key, kind, cat, start_ms, lane, status, machine_id, project_id, task_id, thread_id) values (${n}, 'x', ${name}, 1, 1, 1, '', 0, ${machine}, ${folder}, ${`T${n}`}, ${name})`;
  await tx`insert into time_spans (id, src, src_key, kind, cat, start_ms, lane, status, machine_id, project_id, thread_id) values (${n + 50}, 'x', ${`${name}-chat`}, 1, 1, 1, '', 0, ${machine}, ${folder}, ${`${name}-chat`})`;
  await tx`insert into time_project_hours (machine_id, project_id, hour, data) values (${machine}, ${folder}, 1, '{}')`;
  await tx`insert into usage_facts_daily (day, kind, machine_id, project_id, person_id) values (1, 'x', 'm1', ${bot}, '') on conflict do nothing`;
};

/** `m1/hr`'s work and `m1/open`'s, each in its own folder, a repository's and one on another computer. */
async function worked(name: string, limited = true): Promise<string> {
  const t = await team(db, `${name}-${made++}`);
  for (const id of ["hr", "open"]) await project(db, t, "m1", id);
  await as(t, everything, async (tx) => {
    for (const person of [ann, bob]) await tx`insert into people (person_id, name, role, created_ms) values (${person}, ${person}, 'member', 1)`;
    await tx`insert into time_hours (hour) values (1)`;
    for (const id of ["m1", "cloud", "hosted"]) await tx`insert into machines (machine_id, data) values (${id}, '{}')`;
    if (limited) await limit(tx);
    for (const [bot, repo] of [["hr", "payroll"], ["open", "site"]] as const) {
      const checkout = ref(repo);
      await projectNamed(tx, checkout, repo, `/w/${repo}`, new Date(0).toISOString());
      await bindWork(tx, checkout, { repoKey: `github.com/acme/${repo}`, base: "main" }, 1);
      await repos.ensureOwn(tx, checkout, `/w/${repo}`);
      await repos.attach(tx, ref(bot), repo, checkout);
      await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms) values ('m1', ${bot}, 'cloud', ${`folder-${bot}`}, '/w', 1)`;
      await tx`insert into metric_repos (host, repo) values ('github', ${`acme/${repo}`})`;
    }
    for (const [i, [machine, folder, what]] of WORKED.entries()) await work(tx, i + 1, "hr", machine, folder, `hr-${what}`);
    for (const [i, [machine, folder, what]] of ([["m1", "open", "own"], ["m1", "site", "repo"], ["cloud", "folder-open", "away"]] as const).entries()) await work(tx, i + 11, "open", machine, folder, `open-${what}`);
  });
  return t;
}

/** Whose work `who` reads, table by table: `hr` and `open`, and nothing else. */
async function told(t: string, who: Viewer | undefined): Promise<Record<string, string[]>> {
  const rows = await as(t, who, (tx) => tx<{ of: string; whose: string }[]>`
    select 'agents' as of, project_id as whose from tasks where n < 50
    union all select 'sessions', thread_id from threads
    union all select 'events', thread_id from events where thread_id is not null
    union all select 'time', src_key from time_spans
    union all select 'hours', data ->> 'none' from time_project_hours where project_id in ('hr', 'payroll', 'folder-hr')
    union all select 'usage', project_id from usage_facts_daily
    union all select 'repositories', case repo when 'acme/payroll' then 'hr' else 'open' end from metric_repos where repo in ('acme/payroll', 'acme/site')`);
  const out: Record<string, string[]> = {};
  for (const { of, whose } of rows) out[of] = [...new Set([...(out[of] ?? []), (whose ?? "hr").split("-")[0]!])].sort();
  return out;
}

/** Whose live events `who` would get, of those with a session, once each session's own row may be gone. */
async function live(t: string, who: Viewer): Promise<string[]> {
  return await as(t, everything, async (tx) => {
    const events: HubEvent[] = [];
    for (const [bot, machine, folder, what] of [...WORKED.map((w) => ["hr", ...w] as const), ["open", "m1", "open", "own"] as const]) {
      for (const threadId of [`${bot}-${what}`, `${bot}-${what}-chat`]) events.push({ seq: events.length, type: "thread.completed", machineId: machine, projectId: folder, threadId } as unknown as HubEvent);
    }
    const about = await aboutBots(tx, events);
    const hidden = (await hiddenFrom(tx, [who]))(who)!;
    return [...new Set(events.filter((event) => shows(about.get(event.seq), hidden)).map((event) => (event.threadId as string).split("-")[0]!))].sort();
  });
}

const move = async (tx: Tx, id: string, to = "hosted") => {
  await tx`update repos set machine_id = ${to} where machine_id = 'm1' and project_id = ${id}`;
  await tx`update projects set machine_id = ${to} where machine_id = 'm1' and project_id = ${id}`;
  await tx`update repos set checkout_machine_id = ${to} where checkout_machine_id = 'm1' and checkout_project_id = ${id}`;
  await tx`update project_checkouts set bot_machine_id = ${to} where bot_machine_id = 'm1' and bot_project_id = ${id}`;
  await tx`update tasks set machine_id = ${to} where machine_id = 'm1' and project_id = ${id}`;
};

const CHANGES: [string, (tx: Tx) => Promise<unknown>][] = [
  ["nothing", async () => {}],
  ["the bot is put away", (tx) => tx`insert into project_settings (machine_id, project_id, archived_ms) values ('m1', 'hr', 1)`],
  ["its repository is taken out", (tx) => repos.detach(tx, ref("hr"), "payroll" as never)],
  ["its repository is taken out, and its folder deleted", async (tx) => {
    await repos.detach(tx, ref("hr"), "payroll" as never);
    await projectForget(tx, ref("payroll"));
  }],
  ["its repository is another bot's now", async (tx) => {
    await repos.detach(tx, ref("hr"), "payroll" as never);
    await repos.attach(tx, ref("open"), "payroll" as never, ref("payroll"));
  }],
  ["its repository goes to another address", async (tx) => {
    await bindWork(tx, ref("payroll"), { repoKey: "github.com/acme/other", base: "main" }, 2);
    await repos.ensureOwn(tx, ref("payroll"));
  }],
  ["its repository is renamed", (tx) => followRename(tx, "acme/payroll", "acme/wages")],
  ["the computer another folder of it is on is removed", (tx) => forget(tx, "cloud")],
  ["its folder there is another one", (tx) => tx`update project_checkouts set node_project_id = node_project_id || '-2'`],
  ["its lead starts elsewhere and that folder is let go", (tx) => tx`delete from project_checkouts`],
  ["the bot is deleted", (tx) => projectForget(tx, ref("hr"))],
  ["the bot and all its folders are deleted", async (tx) => {
    for (const id of ["hr", "payroll"]) await projectForget(tx, ref(id));
    await forget(tx, "cloud");
  }],
  ["the bot moves to another computer and its own is removed", async (tx) => {
    await limit(tx, "hosted");
    for (const id of ["hr", "payroll", "open", "site"]) await move(tx, id);
    await forget(tx, "m1");
  }],
];

const SHARED = { "its repository is taken out": 1, "its repository is another bot's now": 1 };

test.each(CHANGES)("after %s, who doesn't see the bot still reads and is told nothing of its work, and all of an open one's", async (name, change) => {
  const t = await worked("kept");
  await as(t, everything, change);
  for (const who of [byPerson(bob), byBot(ref("open")), undefined]) {
    const seen = await told(t, who);
    // A repository that another bot works on now is that one's too, and so is one whose folder stands alone.
    const repositories = name in SHARED ? ["hr", "open"] : ["open"];
    expect(seen).toEqual({ ...(seen.sessions ? { sessions: ["open"] } : {}), agents: ["open"], events: ["open"], time: ["open"], usage: ["open"], repositories });
  }
  expect(await live(t, byPerson(bob))).toEqual(["open"]);
  // And who does see it loses nothing but what went for everyone.
  const seen = await told(t, byPerson(ann));
  expect(seen).toEqual({ ...(seen.sessions ? { sessions: seen.sessions } : {}), agents: ["hr", "open"], events: ["hr", "open"], time: ["hr", "open"], hours: ["hr"], usage: ["hr", "open"], repositories: ["hr", "open"] });
  expect(await live(t, byPerson(ann))).toEqual(["hr", "open"]);
});

test.each(CHANGES.slice(1))("a bot limited only after %s takes the work it did before with it", async (_, change) => {
  const t = await worked("later", false);
  await as(t, everything, async (tx) => {
    await change(tx);
    if ((await tx`select 1 from bot_limits`).length === 0) await limit(tx);
    else await tx`delete from bot_limits where machine_id = 'm1'`;
  });
  const seen = await told(t, byPerson(bob));
  expect([seen.agents, seen.events, seen.time, seen.hours, seen.usage]).toEqual([["open"], ["open"], ["open"], undefined, ["open"]]);
  expect(await live(t, byPerson(bob))).toEqual(["open"]);
});

test.each(CHANGES)("%s before the places were kept: none of the bot's work shows, though its folders were bots with orders of their own", async (_, change) => {
  const t = await worked("early", false);
  await as(t, everything, async (tx) => {
    await tx`insert into workstreams (n, machine_id, project_id, state, data) values (7, 'm1', 'payroll', 'done', '{}'), (8, 'cloud', 'folder-hr', 'done', '{}')`;
    await change(tx);
    await tx`delete from bot_places`;
    if ((await tx`select 1 from bot_limits`).length === 0) await limit(tx);
  });
  await db.admin`select fleetd_bot_places_found(${t}::uuid)`;
  const seen = await told(t, byPerson(bob));
  expect([seen.agents, seen.time, seen.hours, seen.usage]).toEqual([["open"], ["open"], undefined, ["open"]]);
  expect([seen.events, await live(t, byPerson(bob))].flat()).not.toContain("hr");
});

test("a repository taken out is a bot of its own from then on: its new work is seen, and what the other bot did in it isn't", async () => {
  const t = await worked("apart");
  await as(t, everything, (tx) => repos.detach(tx, ref("hr"), "payroll" as never));
  await as(t, byPerson(bob), async (tx) => {
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (30, 'm1', 'payroll', 'W2', 'done', 'new', '{}')`;
    await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values ('m1', 'payroll', 'new', '', '{}')`;
    await tx`insert into events (created_ms, type, machine_id, data) values (1, 'project.changed', 'm1', '{"projectId": "payroll"}')`;
  });
  const threads = await as(t, byPerson(bob), async (tx) => (await tx<{ thread_id: string }[]>`select thread_id from threads where project_id = 'payroll'`).map((row) => row.thread_id));
  expect(threads).toEqual(["new"]);
});

test("the places from before they were kept are found from the work itself, and what nobody can place is hidden", async () => {
  const t = await worked("before");
  await as(t, everything, async (tx) => {
    // As it was before: the rows that said so are gone, and nothing kept them.
    await repos.detach(tx, ref("hr"), "payroll" as never);
    await tx`delete from project_checkouts`;
    await tx`delete from bot_places`;
    // A folder whose sessions no agent or lead is on record of, one of a bot that was deleted, and a repository of nobody's.
    for (const [i, folder] of ["whose", "gone"].entries()) {
      await tx`insert into time_spans (id, src, src_key, kind, cat, start_ms, lane, status, machine_id, project_id, thread_id) values (${90 + i}, 'x', ${folder}, 1, 1, 1, '', 0, 'm1', ${folder}, ${folder})`;
      await tx`insert into metric_repos (host, repo) values ('github', ${`acme/${folder}`})`;
    }
    await tx`insert into workstreams (n, machine_id, project_id, state, data) values (9, 'm1', 'gone', 'done', '{}')`;
    // A folder with orders of its own where the bot's lead had an earlier session, known by the event of its start alone.
    await tx`insert into workstreams (n, machine_id, project_id, state, data) values (10, 'cloud', 'stage', 'done', '{}')`;
    await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data) values ('cloud', 'stage', 'lead-1', '', '{}')`;
    await tx`insert into events (created_ms, type, machine_id, data) values (1, 'lead.started', 'm1', '{"threadId": "lead-1", "projectId": "hr"}')`;
    await tx`insert into time_spans (id, src, src_key, kind, cat, start_ms, lane, status, machine_id, project_id, thread_id) values (95, 'x', 'lead-1', 1, 1, 1, '', 0, 'cloud', 'stage', 'lead-1')`;
    await tx`insert into changes (n, repo, pr_number, state, machine_id, project_id, train_order, data) values (1, 'acme/gone', 1, 'merged', 'm1', 'gone', 1, '{}')`;
    // Work kept by its bot's id, on a computer where the bot had no folder.
    await tx`insert into time_project_hours (machine_id, project_id, hour, data) values ('cloud', 'open', 1, '{}'), ('m1', 'whose', 1, '{}'), ('m1', '', 1, '{}')`;
  });
  // Another workspace, whose bot has the id of a folder nobody can place here, and works on that repository.
  const other = await team(db, "beside");
  await asTeam(db, other, (tx) => tx`insert into repos (n, machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values (1, 'm9', 'whose', 'r', 'm9', 'whose', 'github.com/acme/whose')`);
  for (let i = 0; i < 2; i++) await db.admin`select fleetd_bot_places_found(${t}::uuid)`;
  expect(await asTeam(db, t, (tx) => tx`select 1 from bot_places where team_id = ${t} and (bot_machine_id = 'm9' or machine_id = 'm9')`)).toEqual([]);
  const read = (who: Viewer) => as(t, who, async (tx) => (await tx<{ of: string }[]>`
    select 'time ' || src_key as of from time_spans union all select 'repo ' || repo from metric_repos union all select 'hour ' || machine_id || '/' || project_id from time_project_hours order by 1`).map((row) => row.of));
  expect(await read(byPerson(bob))).toEqual(["hour cloud/folder-open", "hour cloud/open", "hour m1/open", "hour m1/site", "repo acme/gone", "repo acme/payroll", "repo acme/site", "time gone", "time open-away", "time open-away-chat", "time open-own", "time open-own-chat", "time open-repo", "time open-repo-chat"]);
  expect((await read(byPerson(ann))).length).toBe(9 + 4 + 15);
  // The app's live updates and what it catches up on are read for everyone at once: an event there is held back too.
  const got = (who: Viewer) => as(t, everything, async (tx) => {
    const event = { seq: 1, type: "thread.completed", machineId: "m1", projectId: "whose", threadId: "whose" } as unknown as HubEvent;
    return shows((await aboutBots(tx, [event])).get(1), (await hiddenFrom(tx, [who]))(who)!);
  });
  expect([await got(byPerson(bob)), await got(byPerson(ann))]).toEqual([false, true]);
  // Nothing is said of a place while every bot is seen.
  expect(await asTeam(db, t, async (tx) => (await tx<{ n: number }[]>`select count(*)::int as n from bot_places where team_id = ${t} and bot_project_id = ''`)[0]!.n)).toBe(2);
});
