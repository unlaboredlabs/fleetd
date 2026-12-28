import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../../../src/instance.ts";
import { projectPage } from "../../../src/status/metrics/project.ts";
import { merges as readMerges, requestOrders, touches as readTouches } from "../../../src/status/metrics/store.ts";
import { repoProjects } from "../../../src/status/metrics/tools.ts";
import { UPKEEP_KIND } from "../../../src/status/metrics/upkeep.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startPair, whole } from "../../harness.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2031, 4, 6, 12, 0, 0);
const clock = { now: () => NOW };
const iso = (ms: number) => new Date(ms).toISOString();
const SHA = "a".repeat(40);

let db: TestDb;
let one: Instance;
let two: Instance;
let ports: number[];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  ports = [one.httpPort, two.httpPort];
});
afterAll(() => stopCluster(db, one, two));

type Admin = TestDb["admin"];

test("project touches include shared repos and local work exactly once, even when the repo list is empty", async () => {
  const id = await team(db, "touches");
  const project = { machineId: "m1", projectId: "p1" };
  await one.service.db.transaction(id, async (tx) => {
    await tx`insert into metric_touches (id, src, src_key, kind, at_ms, credit_ms, machine_id, project_id, repo) values
      (1, 'app', 'local', 'app.use', 1, 100, 'm1', 'p1', null),
      (2, 'app', 'other', 'app.use', 2, 100, 'm2', 'p1', 'other'),
      (3, 'app', 'shared', 'app.use', 2, 100, 'm2', 'p2', 'repo'),
      (4, 'app', 'both', 'app.use', 2, 100, 'm1', 'p1', 'repo'),
      (5, 'app', 'unassigned', 'app.use', 2, 100, null, null, 'repo'),
      (6, 'app', 'later', 'app.use', 3, 100, 'm1', 'p1', 'repo')`;
    expect((await readTouches(tx, 1, 3, { project, repos: ["repo"] })).map((row) => row.srcKey)).toEqual(["local", "shared", "both", "unassigned"]);
    expect((await readTouches(tx, 1, 3, { project, repos: [] })).map((row) => row.srcKey)).toEqual(["local", "both"]);
    expect(await readTouches(tx, 1, 3)).toHaveLength(5);
  });
});

test("metrics seeks to the next repository rather than scanning past every historical change and merge", async () => {
  const id = await team(db, "repo-history");
  await db.admin`insert into changes (team_id, n, repo, pr_number, state, machine_id, project_id, train_order, data)
    select ${id}, num, 'Org/Repo', num, 'merged', 'machine', 'one', num, '{}' from generate_series(1, 2000) num`;
  await db.admin`insert into metric_merges (team_id, repo, unit_key, machine_id, project_id, merged_ms, route, src)
    select ${id}, 'example.test/other', num::text, 'machine', 'two', num, 'train', 'train' from generate_series(1, 2000) num`;
  await db.admin`insert into metric_merges (team_id, repo, unit_key, machine_id, merged_ms, route, src)
    values (${id}, 'example.test/unassigned', 'only', 'machine', 1, 'train', 'train')`;
  await db.admin`analyze changes`;
  await db.admin`analyze metric_merges`;
  await one.service.db.transaction(id, async (tx) => {
    const all = await repoProjects(tx);
    expect([...all.keys()].sort()).toEqual(["example.test/other", "example.test/unassigned", "github.com/org/repo"]);
    expect(all.get("example.test/unassigned")?.size).toBe(0);
    expect([...(await repoProjects(tx, { machineId: "machine", projectId: "two" })).keys()]).toEqual(["example.test/other"]);
    const [stats] = await tx`select sum(seq_tup_read + idx_tup_fetch) as rows from pg_stat_xact_user_tables where relname in ('changes', 'metric_merges')`;
    expect(Number(stats.rows)).toBeLessThan(20);
  });
});

/** Runs `work` as the team, past the service, as another area's writes would land. */
const asTeam = <T>(t: string, work: (tx: Admin) => Promise<T>): Promise<T> =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true)`;
    return await work(tx as unknown as Admin);
  }) as Promise<T>;

async function log(t: string, at: number, type: string, data: Record<string, unknown>, where: { machineId?: string; projectId?: string } = { machineId: "m1", projectId: "p1" }) {
  await asTeam(t, (tx) => tx`insert into events (created_ms, type, machine_id, data) values (${at}, ${type}, ${where.machineId ?? null}, ${{ at: iso(at), type, summary: type, ...where, data }}::jsonb)`);
}

/** A train on `repo` owned by the project, and a Change of PR `pr` on it in the order: its id. */
async function changeOn(t: string, repo: string, pr: number, r: { machineId: string; projectId: string }, workstreamId: string): Promise<string> {
  return await asTeam(t, async (tx) => {
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${repo}, ${r.machineId}, ${r.projectId}, 0) on conflict do nothing`;
    const [row] = await tx<{ n: string }[]>`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data)
      values (${repo}, ${pr}, 'merged', ${r.machineId}, ${r.projectId}, ${pr}, '{}') returning n`;
    const changeId = `X${row?.n}`;
    const change = { changeId, projectRef: r, repo, prNumber: pr, prUrl: `https://github.com/${repo}/pull/${pr}`, workstreamId, taskId: "T1", createdAt: iso(NOW - 5 * HOUR), state: "merged" };
    await tx`update changes set data = ${change}::jsonb where n = ${row?.n ?? null}`;
    return changeId;
  });
}

/** Walks the team's log on both instances at once until it is all folded. */
async function walk(t: string): Promise<void> {
  const page = (on: Instance) => on.service.db.transaction(t, (tx) => projectPage(tx));
  await Promise.all([page(one), page(two), page(one), page(two)]);
  while (await page(one)) {}
}

/** A team's landed changes and touches, as stored. */
const merges = (t: string) =>
  db.admin<{ unit_key: string; route: string; skip_why: string | null; review_passed_ms: string | null; requested_ms: string | null; machine_id: string | null }[]>`
    select unit_key, route, skip_why, review_passed_ms, requested_ms, machine_id from metric_merges where team_id = ${t} order by unit_key`;
const touches = (t: string) => db.admin<{ kind: string; key_id: string | null }[]>`select kind, key_id from metric_touches where team_id = ${t} order by kind`;

test("sparse event pages keep every touch and advance through an irrelevant tail", async () => {
  const id = await team(db, "sparse");
  await whole(one.service.db, id, async (tx) => {
    await tx`insert into events (seq, created_ms, type, machine_id, data)
      select num, ${NOW}::bigint + num, kind, 'm1', jsonb_build_object('type', kind, 'at', ${iso(NOW)}::text, 'machineId', 'm1', 'projectId', 'p1',
        'data', jsonb_build_object('fromMs', 100, 'toMs', 200))
      from (select num, case when num % 20 = 0 and num <= 2020 then 'app.presence' else 'thread.updated' end kind from generate_series(1, 3300) num) events`;
    let pages = 1;
    while (await projectPage(tx)) expect(++pages).toBeLessThan(10);
    const cursors = await tx<{ source: string; value: string }[]>`select source, value from time_cursors where source in ('metrics:known_since', 'metrics:events')`;
    expect(Object.fromEntries(cursors.map((row) => [row.source, Number(row.value)]))).toEqual({ "metrics:known_since": NOW + 1, "metrics:events": 3300 });
    expect(await projectPage(tx)).toBe(false);
  });
  expect(await touches(id)).toHaveLength(101);
});

test("repeated acts on a page retain their original order and the latest observation", async () => {
  const id = await team(db, "repeat-acts");
  for (const [step, decisionId] of ["D1", "D2", "D1"].entries()) {
    await log(id, NOW + step, "decision.recorded", { decisionId, source: "human" });
  }
  await walk(id);
  expect(await db.admin`select src_key, at_ms from metric_touches where team_id = ${id} order by id`).toEqual([
    { src_key: "D1", at_ms: String(NOW + 2) },
    { src_key: "D2", at_ms: String(NOW + 1) },
  ]);
});

type Out = { merges: { repo: string; prNumber?: number; route: string }[]; mergesTotal: number; repos?: { repo: string; n: number }[]; coverage: { repos: { repo: string }[] } };

/** The order in a team, its train's merge, a merge by hand, a bot's and a chat message: the log a test folds. */
async function seed(t: string, repo: string) {
  const order = await project(db, t, "m1", "p1");
  const changeId = await changeOn(t, repo, 12, order.projectRef, order.workstreamId);
  await log(t, NOW - 3 * HOUR, "change.state", { changeId, to: "ready" });
  await log(t, NOW - 2 * HOUR, "pr.merged", { repo, prNumber: 12, changeId, mergedAt: iso(NOW - 2 * HOUR), mergedSha: SHA });
  await log(t, NOW - HOUR, "pr.merged_outside", { repo, prNumber: 13, head: "feature", base: "main", authorKind: "human", mergedByKind: "human", mergedBy: "alice", mergedAt: iso(NOW - HOUR) });
  await log(t, NOW - HOUR, "pr.merged_outside", { repo, prNumber: 14, head: "deps", authorKind: "bot", mergedAt: iso(NOW - HOUR) });
  const message = { messageId: "M1", projectRef: order.projectRef, text: "Please port the metrics.", createdAt: iso(NOW - 4 * HOUR), by: "phone" };
  await log(t, NOW - 4 * HOUR, "chat.message", { author: "human", messageId: "M1", message });
  return { order, changeId };
}

test("landed changes and touches are folded once while both instances walk the log; either instance reads them", async () => {
  const a = await team(db, "metrics-a");
  const { order } = await seed(a, "acme/web");
  await walk(a);
  expect(await merges(a)).toEqual([
    { unit_key: "pr:12", route: "train", skip_why: null, review_passed_ms: String(NOW - 3 * HOUR), requested_ms: String(Date.parse("2031-01-01T00:00:00.000Z")), machine_id: "m1" },
    { unit_key: "pr:13", route: "outside", skip_why: null, review_passed_ms: null, requested_ms: null, machine_id: "m1" },
    { unit_key: "pr:14", route: "skipped", skip_why: "bot", review_passed_ms: null, requested_ms: null, machine_id: "m1" },
  ]);
  expect(await touches(a)).toEqual([
    { kind: "chat.message", key_id: "phone" },
    { kind: "merge.by_hand", key_id: "alice" },
  ]);
  // The upkeep's job was added once, whoever walked first.
  expect((await db.admin`select 1 from jobs where team_id = ${a} and kind = ${UPKEEP_KIND}`).length).toBe(1);
  const reader = await mcpClient(ports, "metrics-a", await key(db, a, "reader", { role: "read" }));
  const args = { since: iso(NOW - 7 * DAY), tz: "Europe/Berlin" };
  const [first, second] = [await reader.call<Out>("metrics_get", args), await reader.call<Out>("metrics_get", args)];
  expect(second).toEqual(first);
  expect(first.merges.map((m) => [m.prNumber, m.route])).toEqual([
    [13, "outside"],
    [12, "train"],
  ]);
  expect(first.mergesTotal).toBe(2);
  expect(first.repos?.map((r) => [r.repo, r.n])).toEqual([["github.com/acme/web", 2]]);
  // A project's own view, and one of a project the key can't read.
  const own = await reader.call<Out>("metrics_get", { ...args, projectRef: order.projectRef });
  expect(own.merges.length).toBe(2);
  expect(own.repos).toBeUndefined();
  const onM2 = await mcpClient(ports, "metrics-a", await key(db, a, "m2", { role: "read", machines: ["m2"] }));
  expect(await onM2.call("metrics_get", { ...args, projectRef: order.projectRef })).toMatchObject({ refused: { code: "forbidden" } });
  expect((await onM2.call<Out>("metrics_get", args)).merges).toEqual([]);
  expect(await reader.call("metrics_get", { since: iso(NOW + DAY), tz: "UTC" })).toMatchObject({ refused: { code: "invalid" } });
});

test("switching between fleet and project metrics reuses both views' unchanged days", async () => {
  const id = await team(db, "switch");
  await one.service.db.transaction(id, async (tx) => {
    for (const repo of ["a", "b"]) {
      await tx`insert into metric_merges (repo, unit_key, merged_ms, route, src) values (${repo}, '1', ${NOW - 1}, 'train', 'train')`;
      await tx`insert into workstreams (machine_id, project_id, state, data)
        values ('m', ${repo}, 'done', ${{ updatedAt: iso(NOW - 1) }}::jsonb)`;
    }
  });
  const read = (project?: string) => one.service.db.transaction(id, async (tx) => {
    // A miss fetches the tuples again by ctid to build the JSON bodies.
    const reads = async () => Number((await tx`select sum(seq_tup_read + idx_tup_fetch) as n from pg_stat_xact_user_tables
      where relname in ('metric_merges', 'workstreams')`)[0].n);
    const before = await reads();
    const merges = await readMerges(tx, NOW - DAY, NOW, project ? [project] : ["a", "b"]);
    const orders = await requestOrders(tx, NOW - DAY, NOW, project ? { machineId: "m", projectId: project } : undefined);
    expect(merges.length).toBe(project ? 1 : 2);
    expect(orders.length).toBe(project ? 1 : 2);
    return (await reads()) - before;
  });
  await read();
  const fleet = await read();
  await read("a");
  const project = await read("a");
  expect(await read()).toBe(fleet);
  expect(await read("a")).toBe(project);
});

test("a repeat metrics read tracks the exact day, repo, project and rows visible to this team", async () => {
  const a = await team(db, "day-a");
  const b = await team(db, "day-b");
  const read = (id: string, repo?: string, until = NOW) => one.service.db.transaction(id, async (tx) => {
    const rows = await readMerges(tx, NOW - DAY, until, repo ? [repo] : undefined);
    const orders = await requestOrders(tx, NOW - DAY, until, repo ? { machineId: "m", projectId: repo } : undefined);
    return [rows.map((row) => row.title), orders.map((o) => o.title).sort()];
  });
  for (const [id, name] of [[a, "one"], [b, "other"]] as const) {
    await two.service.db.transaction(id, async (tx) => {
      await tx`insert into metric_merges (repo, unit_key, merged_ms, route, title, src) values
        ('a', '2', ${NOW - 2}, 'train', 'older', 'train'), ('a', '1', ${NOW - 1}, 'train', ${name}, 'train')`;
      await tx`insert into workstreams (machine_id, project_id, state, data)
        values ('m', 'a', 'done', ${{ title: name, updatedAt: iso(NOW - 1) }}::jsonb)`;
    });
  }
  expect(await read(a)).toEqual([["one", "older"], ["one"]]);
  expect(await read(b)).toEqual([["other", "older"], ["other"]]);
  expect(await read(a, "a", NOW - 1)).toEqual([["older"], ["one"]]);
  await two.service.db.transaction(a, async (tx) => {
    await tx`update metric_merges set title = 'edited' where unit_key = '1'`;
    await tx`insert into metric_merges (repo, unit_key, merged_ms, route, title, src) values ('b', '1', ${NOW - 1}, 'train', 'new', 'train')`;
    await tx`update workstreams set data = data || '{"title":"edited"}'`;
    await tx`insert into workstreams (machine_id, project_id, state, data)
      values ('m', 'b', 'done', ${{ title: "new", updatedAt: iso(NOW - 1) }}::jsonb)`;
  });
  expect(await read(a)).toEqual([["edited", "new", "older"], ["edited", "new"]]);
  expect(await read(a, "a")).toEqual([["edited", "older"], ["edited"]]);
  await db.admin`delete from metric_merges where team_id = ${a} and unit_key = '1'`;
  await db.admin`delete from workstreams where team_id = ${a} and project_id = 'a'`;
  expect(await read(a, "a")).toEqual([["older"], []]);
});
