// What a machine leaves behind when it goes, and which of a team's computers run agents (src/machines/), in the
// database: a second team has the same machine in every test.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { boxFailed, markBoxFailed } from "../../src/machines/box_failed.ts";
import { forget, KEEPS, MACHINE_TABLES } from "../../src/machines/forget.ts";
import { guestsOn } from "../../src/machines/guests.ts";
import { homeOnly, outsideHome, requireHome } from "../../src/machines/own.ts";
import { cantRunAgents, OFFLINE_MOVED, ownRunners, takesBack } from "../../src/machines/own_runners.ts";
import { project, startTeamsPair, stopCluster, type TestDb } from "../harness.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair());
  for (const t of [a, b])
    for (const m of ["laptop", "devbox"]) {
      await project(db, t, m, "shop");
      await as(t, async (tx) => {
        await tx`insert into machines (machine_id, data) values (${m}, '{}')`;
        await tx`insert into project_settings (machine_id, project_id, own_machines_only) values (${m}, 'shop', ${m === "laptop"})`;
      });
    }
});
afterAll(() => stopCluster(db, one, two));

/** As the service does it: row security holds, which it doesn't for the harness's own connection. */
const as = <T>(t: string, work: (tx: Tx) => Promise<T>) => one.service.db.transaction(t, work) as Promise<T>;
const inA = <T>(work: (tx: Tx) => Promise<T>) => as(a, work);
const rows = (t: string, table: string) => as(t, async (tx) => (await tx.unsafe<{ machine_id: string }[]>(`select machine_id from ${table} order by 1`)).map((r) => r.machine_id));

test("every table with a machine_id is one a removal clears or keeps", async () => {
  const tables = await db.admin<{ name: string }[]>`
    select c.table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = 'public' and c.column_name = 'machine_id' and t.table_type = 'BASE TABLE' order by 1`;
  const known = new Set<string>([...MACHINE_TABLES, ...KEEPS, "machines", "node_keys", "pair_codes", "vault_items", "repos"]);
  expect(tables.length).toBeGreaterThan(50);
  expect(tables.map((t) => t.name).filter((name) => !known.has(name))).toEqual([]);
});

test("a team's own computers run agents, but not one set to screens only, the agents' Mac, or one whose runner has a problem", async () => {
  await inA(async (tx) => {
    await tx`insert into machines (machine_id, data) values ('screens', '{}'), ('mac', '{"agentsMac":true}')`;
    await tx`insert into machine_roles (machine_id, agents, sessions) values ('screens', 0, 1)`;
    expect(await ownRunners(tx)).toEqual(["devbox", "laptop"]);
    expect(await cantRunAgents(tx)).toEqual(new Map());
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner) values ('devbox', gen_random_uuid(), 1, 0, '{"problem":"claude is not logged in"}')`;
    await tx`insert into lead_moves (machine_id, project_id, session_id, from_thread, last_seen, moved_ms) values ('laptop', 'shop', 's', 't', '', 0)`;
    expect(await cantRunAgents(tx)).toEqual(new Map([["devbox", "claude is not logged in"], ["laptop", OFFLINE_MOVED]]));
    // Agents run on the team's own computers only, until the host service says otherwise.
    expect(await takesBack(tx, "devbox")).toBe(false);
    await tx`delete from lead_moves`;
    await tx`delete from machine_links`;
  });
});

test("a bot kept to its own machine runs nowhere else, and one that isn't may", async () => {
  const [kept, free] = [{ machineId: "laptop", projectId: "shop" }, { machineId: "devbox", projectId: "shop" }];
  await inA(async (tx) => {
    expect(await outsideHome(tx, kept, "laptop")).toBe(false);
    expect(await outsideHome(tx, kept, "devbox")).toBe(true);
    expect(await outsideHome(tx, free, "laptop")).toBe(false);
    expect(await requireHome(tx, kept, "devbox").then(() => "ran", (e: Error) => e.message)).toBe(homeOnly(kept));
  });
});

test("a task whose computer didn't start is marked, and a lead that runs on another machine is a guest there", async () => {
  await inA(async (tx) => {
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data) values (7, 'laptop', 'shop', 'W1', 'queued', '{}')`;
    expect(await boxFailed(tx, { taskId: "T7" })).toBe(false);
    await markBoxFailed(tx, { taskId: "T7" }, 5);
    expect(await boxFailed(tx, { taskId: "T7" })).toBe(true);
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, thread_machine) values ('laptop', 'shop', 't', '', 0, 'devbox')`;
    expect(await guestsOn(tx, "devbox")).toEqual(new Map([["laptop", new Set(["shop"])]]));
    expect(await guestsOn(tx, "laptop")).toEqual(new Map());
  });
});

test("a machine that goes takes its own rows, no other machine's and no other team's, and the record of work stays", async () => {
  expect(await inA((tx) => forget(tx, "laptop"))).toBeGreaterThan(2);
  for (const table of ["projects", "project_settings"]) {
    expect(await rows(a, table)).toEqual(["devbox"]);
    expect(await rows(b, table)).toEqual(["devbox", "laptop"]);
  }
  expect(await rows(a, "leads")).toEqual([]);
  expect(await rows(a, "workstreams")).toEqual(["devbox", "laptop"]);
  expect(await rows(a, "tasks")).toEqual(["laptop"]);
});
