// A lead makes its bot's approvals and merges stricter from the chat, never looser (src/projects/tighten.ts, the hub's
// hub/projects/tighten.ts): project_setup's approvals, merges and mergeMode. A looser value refuses the whole call before
// anything changes; acting for a member it is refused as a member's change is; the change posts one line with no Undo
// and goes in the audit log.
import { turn as leadTurn } from "../leads/turn.ts";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { leadCalls } from "../../src/projects/calls.ts";
import type { Seams } from "../../src/projects/seams.ts";
import { database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const r = { machineId: "m1", projectId: "p1" };
const lead = { threadId: "lead-thread", projectRef: r, by: "lead:m1/p1", agent: { kind: "lead" as const } };
// project_setup's tightening asks no machine: the seams are never reached.
const calls = leadCalls({} as Seams);
const setup = (call: Record<string, unknown>) => calls.project_setup?.(one.service, a, lead, { op: "project_setup", ...call } as never) as Promise<{ changed: string[]; next: string }>;

let db: TestDb;
let one: Instance;
let a: string;

const settings = async () => {
  const [row] = await db.admin<{ mode: string | null; merges: string | null; merge_mode: string | null }[]>`
    select (select mode from project_approvals where team_id = ${a} and project_id = 'p1') as mode,
      (select merges from project_settings where team_id = ${a} and project_id = 'p1') as merges,
      (select merge_mode from project_settings where team_id = ${a} and project_id = 'p1') as merge_mode`;
  return { approvals: row?.mode ?? "checker", merges: row?.merges ?? "people", mergeMode: row?.merge_mode ?? "test_first" };
};
const systemLines = async () => {
  const persistent = await db.admin`select 1 from chat_messages where team_id = ${a} and data ->> 'author' = 'system'`;
  expect(persistent).toHaveLength(0);
  return (await db.admin<{ text: string; undo: string | null }[]>`
    select data ->> 'text' as text, data ->> 'setupChanged' as undo from chat_activity where team_id = ${a} order by n`).map((m) => [m.text, m.undo]);
};
const audit = async () => (await db.admin<{ actor_name: string; target: string; summary: string }[]>`select actor_name, target, summary from audit_log where team_id = ${a} order by n`).map((l) => [l.actor_name, l.target, l.summary]);

/** The lead's running turn answers `personId`'s message. */
async function asks(personId: string, name: string): Promise<void> {
  await one.service.db.transaction(a, (tx) => leadTurn(tx, r, lead.threadId, { kind: "steer", personId }));
  await db.admin`delete from chat_messages where team_id = ${a} and data ->> 'author' = 'human'`;
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into chat_messages (machine_id, project_id, seq, created_ms, data)
      values ('m1', 'p1', (select coalesce(max(seq), 0) + 1 from chat_messages where team_id = ${a}), ${NOW - 1000},
        ${JSON.stringify({ author: "human", text: "ask me before every send", delivery: "queued", person: { personId, name } })}::text::jsonb)`;
  });
}

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock });
  await project(db, a, "m1", "p1");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_ada', 'Ada', 'admin', 1), (${a}, 'p_mia', 'Mia', 'member', 1)`;
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${a}, 'm1', 'p1', 'lead-thread', '', 0)`;
});
afterAll(() => stopCluster(db, one));
beforeEach(async () => {
  await db.admin`delete from project_approvals where team_id = ${a}`;
  await db.admin`update project_settings set merges = null, merge_mode = null where team_id = ${a}`;
  await db.admin`delete from chat_messages where team_id = ${a}`;
  await db.admin`delete from chat_activity where team_id = ${a}`;
  await db.admin`delete from audit_log where team_id = ${a}`;
});

test("a looser value refuses the whole call before anything changes, even beside a stricter one", async () => {
  await db.admin`insert into project_approvals (team_id, machine_id, project_id, mode) values (${a}, 'm1', 'p1', 'ask')`;
  await asks("p_ada", "Ada");
  await expect(setup({ approvals: "yolo" })).rejects.toThrow("Ask me before it acts: Never is looser than Every send, and a lead only makes a bot's settings stricter, never looser.");
  await expect(setup({ merges: "fleetd", title: "Renamed" })).rejects.toThrow("fleetd merges is looser than You merge");
  await expect(setup({ approvals: "checker" })).rejects.toThrow("looser");
  expect(await settings()).toEqual({ approvals: "ask", merges: "people", mergeMode: "test_first" });
  expect(await systemLines()).toEqual([]);
  expect(await audit()).toEqual([]);
});

test("acting for a member, the lead is refused as the member would be, and nothing changes", async () => {
  await db.admin`insert into project_approvals (team_id, machine_id, project_id, mode) values (${a}, 'm1', 'p1', 'yolo')`;
  await asks("p_mia", "Mia");
  await expect(setup({ approvals: "ask" })).rejects.toThrow("Only the workspace's owners and admins can change a bot's approvals.");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, merges) values (${a}, 'm1', 'p1', 'fleetd')
    on conflict (team_id, machine_id, project_id) do update set merges = excluded.merges`;
  await expect(setup({ merges: "people" })).rejects.toThrow("Only the workspace's owners and admins can change who merges a bot's PRs.");
  expect(await settings()).toEqual({ approvals: "yolo", merges: "fleetd", mergeMode: "test_first" });
  expect(await systemLines()).toEqual([]);
});


test("a stricter Ask me before it acts is made, said and logged in the words the bot's settings use", async () => {
  await db.admin`insert into project_approvals (team_id, machine_id, project_id, mode) values (${a}, 'm1', 'p1', 'yolo')`;
  await asks("p_ada", "Ada");
  await setup({ approvals: "ask" });
  expect(await settings()).toEqual({ approvals: "ask", merges: "people", mergeMode: "test_first" });
  const [[line]] = (await systemLines()) as [[string, string | null]];
  expect(line).toStartWith("Made stricter: Ask me before it acts: Every send.");
  expect((await audit()).map(([, target, summary]) => [target, summary])).toEqual([["Approvals", 'Made "Ask me before it acts" stricter: Every send']]);
});
