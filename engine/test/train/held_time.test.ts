// Held time on two instances, from the train's events (`change.state` / `change.held`) to what each app reads:
// a `ready` change with the `hold` label opens `change.held` instead of `change.queue`, non-hold waits (person/approval)
// stay `change.queue`, apps without `held_time` read `change.held` folded into `change.queue`, mixed deploys wait for
// `HELD_TIME` on every live instance, rollback repairs open spans + `time_paths` + `metric_pipeline`, and Factory's
// `queue_ms` excludes held time.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change, Span, SpanKind, TimeBreakdownOutput } from "fleetd/contracts";
import { FakeApp } from "fleetd/fakes/app";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { approvalNote, HELD, peopleNote } from "fleetd/hub/train/notes";
import { HELD_TIME as HELD_FEATURE } from "fleetd/hub/time/review_split";
import type { Instance } from "../../src/instance.ts";
import { append } from "../../src/events.ts";
import { foldSome } from "../../src/status/metrics/pipeline_store.ts";
import { closeLeft, HELD_TIME, projectPage } from "../../src/status/time/project.ts";
import { write } from "../../src/status/time/store.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps, update } from "../../src/train/changes.ts";
import { type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { note } from "../../src/train/note.ts";
import { saveWriterPlan } from "../../src/train/plan.ts";
import { AREAS, BASE_DOMAIN, database, instance, key, project, refreshInstances, type TestDb, team, stopCluster, whole } from "../harness.ts";
import { drain, simulated, TRAIN_TEST_MS, waiting } from "./standin.ts";

const MIN = 60_000;
const START = Date.UTC(2031, 4, 8, 9, 0, 0);
let nowMs = START;
const clock = { now: () => nowMs };
const wait = (minutes: number) => { nowMs += minutes * MIN; };
const sha = (n: number) => n.toString(16).padStart(40, "b");
const diffOf = (n: number) => `diff --git a/h${n}.ts b/h${n}.ts\nindex 1..2 100644\n--- a/h${n}.ts\n+++ b/h${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** Teams whose PR #1 currently carries the `hold` label. */
const heldTeams = new Set<string>();
const github: TrainGithub = {
  ...waiting,
  pullFiles: async () => [{ path: "src/h.ts", status: "modified" }],
  pull: async (_s, t, repo, n): Promise<Pull> => ({
    number: n,
    state: "open",
    merged: false,
    draft: false,
    title: `PR ${n}`,
    head: { ref: `b${n}`, sha: sha(n), repo: { full_name: repo } },
    base: { ref: "main", repo: { default_branch: "main" } },
    labels: heldTeams.has(t) ? [{ name: "hold" }] : [],
  }),
  diff: async (_s, _t, _repo, base, head) => (base === "main" ? diffOf(Number.parseInt(head.replace(/^b+/, ""), 16)) : ""),
};
const deps: TrainDeps = { host: simulated, github, reviewers: { ...REVIEW_TASKS, message: async () => {} } };
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
const apps: FakeApp[] = [];

beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
});
afterAll(async () => {
  for (const x of apps) x.close();
  await stopCluster(db, one, two);
});

async function app(teamId: string, name: string, features: string[]): Promise<FakeApp> {
  const secret = await key(db, teamId, "ada", { role: "admin", human: true });
  const x = new FakeApp(`ws://127.0.0.1:${two.httpPort}/app`, { Host: `${name}.${BASE_DOMAIN}` });
  apps.push(x);
  await x.send({ t: "auth", key: secret, features });
  await x.tag("ready");
  return x;
}
let asked = 0;
async function call<T>(x: FakeApp, tool: string, input: unknown): Promise<T> {
  const id = `h${++asked}`;
  await x.send({ t: "call", id, tool, input });
  const got = await x.next((f) => f.id === id);
  if (got.t !== "result") throw new Error(JSON.stringify(got));
  return got.output as T;
}

const timeSpans = async (x: FakeApp, workstreamId: string, kinds?: SpanKind[]) =>
  (await call<{ spans: Span[] }>(x, "time_spans", {
    scope: { kind: "order", workstreamId },
    since: new Date(START).toISOString(),
    until: new Date(nowMs).toISOString(),
    ...(kinds ? { kinds } : {}),
  })).spans
    .filter((s) => s.kind.startsWith("change."))
    .sort((x, y) => x.startMs - y.startMs || (x.endMs ?? nowMs) - (y.endMs ?? nowMs));

async function lab(name: string) {
  await refreshInstances(db);
  const a = await team(db, name);
  const p = await project(db, a, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship held" } }}::jsonb where team_id = ${a}`;
  await db.admin`insert into project_settings (team_id, machine_id, project_id, merges) values (${a}, 'm1', 'p1', 'fleetd')`;
  const author = (await tasks(one.service.db, clock).create(a, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await whole(one.service.db, a, (tx) => saveWriterPlan(tx, author, [{ model: "claude-opus-5-5", effort: "high" }]));
  const began = nowMs;
  const { changeId } = await enqueue(deps, one.service, a, p.projectRef, { prUrl: "https://github.com/acme/web/pull/1", taskId: author });
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await db.admin`update jobs set due_at = now(), leased_until = null where team_id = ${a} and kind like 'train.%'`;
      await drain([one, two]);
    }
  };
  await settle();
  const approve = async () => {
    const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${changeId} and role in ('reviewer', 'panel') order by substr(task_id, 2)::int desc limit 1`;
    const caller: LeadCaller = { projectRef: p.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } };
    await calls.review_verdict!(two.service, a, caller, { summary: "Checked the diff and the relevant regression tests on this head.", findings: [] });
    await settle();
  };
  const projectAll = async () => {
    const walk = (on: Instance) => whole(on.service.db, a, (tx) => projectPage(tx));
    await Promise.all([walk(one), walk(two)]);
    await walk(one);
  };
  const lane = async (features: string[] = ["review_split", HELD_FEATURE]): Promise<[SpanKind, number][]> => {
    await projectAll();
    const spans = await timeSpans(await app(a, name, features), p.workstreamId);
    let at = began;
    for (const s of spans) {
      expect(s.startMs).toBe(at);
      at = s.endMs ?? nowMs;
    }
    expect(at).toBe(nowMs);
    expect(spans.slice(0, -1).every((s) => s.endMs !== undefined)).toBe(true);
    return spans.map((s): [SpanKind, number] => [s.kind, ((s.endMs ?? nowMs) - s.startMs) / MIN]).filter(([, m]) => m > 0);
  };
  return { a, began, changeId, order: p.workstreamId, settle, approve, projectAll, lane };
}

test("hold label splits change.held out of change.queue, and older apps read both as change.queue", async () => {
  const l = await lab("held-basic");
  wait(5);
  heldTeams.add(l.a);
  await l.approve();
  // Ready + hold label set immediately by train step -> 40 minutes held.
  wait(40);
  // Remove hold label and clear note -> back to change.queue for 10 minutes.
  heldTeams.delete(l.a);
  await whole(one.service.db, l.a, (tx) =>
    update(tx, clock, l.changeId, ["ready"], (c) => {
      const { lastError: _, ...rest } = c;
      return rest;
    }));
  wait(10);
  expect(await l.lane()).toEqual([["change.reviewing", 5], ["change.held", 40], ["change.queue", 10]]);

  // App without `held_time` reads change.held merged into change.queue, with identical category totals.
  const old = await app(l.a, "held-basic", ["review_split"]);
  const modern = await app(l.a, "held-basic", ["review_split", HELD_FEATURE]);
  const minutes = (spans: Span[]) => spans.map((s): [SpanKind, number] => [s.kind, ((s.endMs ?? nowMs) - s.startMs) / MIN]).filter(([, m]) => m > 0);
  expect(minutes(await timeSpans(old, l.order, ["change.queue"]))).toEqual([["change.queue", 40], ["change.queue", 10]]);
  const breakdown = (x: FakeApp) => call<TimeBreakdownOutput>(x, "time_breakdown", {
    scope: { kind: "order", workstreamId: l.order },
    since: new Date(l.began).toISOString(),
    until: new Date(nowMs).toISOString(),
  });
  const [was, is] = [await breakdown(old), await breakdown(modern)];
  const queueKinds = (b: TimeBreakdownOutput) =>
    Object.fromEntries(b.byCategory.flatMap((c) => c.kinds ?? []).filter((k) => /^change\.(queue|held)$/.test(k.kind)).map((k) => [k.kind, k.ms / MIN]));
  expect(queueKinds(was)).toEqual({ "change.queue": 50 });
  expect(queueKinds(is)).toEqual({ "change.held": 40, "change.queue": 10 });
  expect(was.byCategory.map((c) => [c.cat, c.ms])).toEqual(is.byCategory.map((c) => [c.cat, c.ms]));
  expect(JSON.stringify(was)).not.toContain("change.held");
}, TRAIN_TEST_MS);

test("person-merge and approval holds stay change.queue and never open change.held", async () => {
  const l = await lab("held-nonhold");
  wait(5);
  await l.approve();
  wait(10);
  await whole(one.service.db, l.a, (tx) => note(tx, clock, l.changeId, peopleNote("acme/web")));
  wait(20);
  await whole(one.service.db, l.a, (tx) => note(tx, clock, l.changeId, approvalNote("acme/web")));
  wait(15);
  expect(await l.lane()).toEqual([["change.reviewing", 5], ["change.queue", 45]]);
}, TRAIN_TEST_MS);

test("entering ready already held from CI opens change.held immediately", async () => {
  const l = await lab("held-from-ci");
  wait(5);
  await l.approve();
  wait(3);
  await whole(one.service.db, l.a, (tx) => update(tx, clock, l.changeId, ["ready"], (c) => ({ ...c, state: "ci" })));
  wait(7);
  // Hold label applied while in CI: train releases to ready with HELD note in one transition.
  await whole(one.service.db, l.a, (tx) => update(tx, clock, l.changeId, ["ci"], (c) => ({ ...c, state: "ready", lastError: HELD })));
  wait(25);
  expect(await l.lane()).toEqual([["change.reviewing", 5], ["change.queue", 3], ["change.ci", 7], ["change.held", 25]]);
}, TRAIN_TEST_MS);

test("held time stays change.queue while an older instance without held_time runs", async () => {
  await refreshInstances(db);
  const older = randomUUID();
  await db.admin`insert into instances (instance_id, name, address, version, abilities)
    select ${older}, 'older-held', address, version, array_remove(abilities, ${HELD_TIME}) from instances limit 1`;
  let l: Awaited<ReturnType<typeof lab>>;
  try {
    l = await lab("held-mixed");
    wait(5);
    heldTeams.add(l.a);
    await l.approve();
    wait(20);
    expect(await l.lane()).toEqual([["change.reviewing", 5], ["change.queue", 20]]);
  } finally {
    await db.admin`delete from instances where instance_id = ${older}`;
    heldTeams.delete(l!.a);
  }
  // Older instance is gone: unhold then re-hold opens change.held.
  await whole(one.service.db, l.a, (tx) =>
    update(tx, clock, l.changeId, ["ready"], (c) => {
      const { lastError: _, ...rest } = c;
      return rest;
    }));
  wait(5);
  await whole(one.service.db, l.a, (tx) => note(tx, clock, l.changeId, HELD));
  wait(15);
  expect(await l.lane()).toEqual([["change.reviewing", 5], ["change.queue", 25], ["change.held", 15]]);
}, TRAIN_TEST_MS);

test("rollback across change.held -> unhold -> merge repairs spans, critical path, and metric_pipeline", async () => {
  const l = await lab("held-rollback");
  wait(5);
  heldTeams.add(l.a);
  await l.approve();
  wait(30);
  // Current release projects the open `change.held` span.
  expect(await l.lane()).toEqual([["change.reviewing", 5], ["change.held", 30]]);
  heldTeams.delete(l.a);

  // Older release walks past unhold (`change.held` with no heldFor), ci, merging, merged, and folds metrics.
  const beforeEvent = (type: "change.held" | "change.state", data: Record<string, unknown>) =>
    whole(one.service.db, l.a, async (tx) => {
      await append(tx, clock, {
        at: new Date(nowMs).toISOString(),
        type,
        machineId: "m1",
        projectId: "p1",
        summary: type,
        data: { changeId: l.changeId, workstreamId: l.order, repo: "acme/web", prNumber: 1, ...data },
      });
      await tx`update time_cursors set value = (select max(seq) from events) where source = 'events'`;
    });

  // Unhold at +35m (10m of queue after unhold before CI).
  await beforeEvent("change.held", {});
  wait(10);
  await beforeEvent("change.state", { to: "ci" });
  const ciStart = nowMs;
  wait(8);
  await whole(one.service.db, l.a, (tx) =>
    write(tx, { src: "h", srcKey: `change/${l.changeId}/ci/${ciStart}`, lane: "change:acme/web#1", ids: { machineId: "m1", projectId: "p1", workstreamId: l.order }, kind: "change.ci", status: "ok", startMs: ciStart, endMs: nowMs }));
  await beforeEvent("change.state", { to: "merged" });
  const mergedAt = nowMs;
  await db.admin`insert into metric_merges (team_id, repo, unit_key, merged_ms, route, change_id, workstream_id, src)
    values (${l.a}, 'acme/web', ${l.changeId}, ${mergedAt}, 'train', ${l.changeId}, ${l.order}, 'live')`;
  // Older release already folded metrics (with queue_ms = 0 because it missed the unhold span) and saved a fallback path.
  await db.admin`insert into metric_pipeline (team_id, change_id, repo, merged_ms, known, review_ms, back_ms, queue_ms, ci_ms, merge_ms, conflicts, red_ci, reviews, blocking, runs)
    values (${l.a}, ${l.changeId}, 'acme/web', ${mergedAt}, 1, ${5 * MIN}, 0, 0, ${8 * MIN}, 0, 0, 0, 0, 0, '[]')`;
  await db.admin`insert into time_cursors (team_id, source, value) values (${l.a}, 'metrics:folded', ${mergedAt + MIN})
    on conflict (team_id, source) do update set value = excluded.value`;
  await db.admin`insert into time_orders (team_id, workstream_id, machine_id, project_id, start_ms, end_ms)
    values (${l.a}, ${l.order}, 'm1', 'p1', ${l.began}, ${mergedAt})
    on conflict (team_id, workstream_id) do update set start_ms = excluded.start_ms, end_ms = excluded.end_ms`;
  await db.admin`insert into time_paths (team_id, workstream_id, computed_ms, data)
    values (${l.a}, ${l.order}, ${mergedAt}, ${{ startMs: l.began, endMs: mergedAt, nothingRunningMs: 0, totals: [], segments: [{ spanId: 1, lane: "change:acme/web#1", kind: "runner.other", cat: "overhead", startMs: l.began, endMs: mergedAt }] }}::jsonb)`;

  // Current release returns: `closeLeft` closes `change.held`, opens & closes the post-unhold `change.queue`, updates `time_paths`, and rewinds `metrics:folded`.
  await whole(one.service.db, l.a, async (tx) => {
    await closeLeft(tx);
    await foldSome(tx, mergedAt + 6 * MIN);
  });

  const modern = await app(l.a, "held-rollback", ["review_split", HELD_FEATURE]);
  const b = await call<TimeBreakdownOutput>(modern, "time_breakdown", {
    scope: { kind: "order", workstreamId: l.order },
    since: new Date(l.began).toISOString(),
    until: new Date(mergedAt + MIN).toISOString(),
  });
  expect(b.criticalPath?.segments.map((s) => [s.kind, (s.endMs - s.startMs) / MIN])).toEqual([
    ["change.reviewing", 5],
    ["change.held", 30],
    ["change.queue", 10],
    ["change.ci", 8],
  ]);

  // Factory pipeline `queue_ms` includes the 10m post-unhold queue and excludes the 30m `change.held`.
  const [pipe] = await db.admin<{ review_ms: string; queue_ms: string; ci_ms: string }[]>`
    select review_ms, queue_ms, ci_ms from metric_pipeline where team_id = ${l.a} and change_id = ${l.changeId}`;
  expect([Number(pipe!.review_ms) / MIN, Number(pipe!.queue_ms) / MIN, Number(pipe!.ci_ms) / MIN]).toEqual([5, 10, 8]);
}, TRAIN_TEST_MS);

test("Factory's queue_ms excludes change.held while keeping change.queue", async () => {
  const a = await team(db, "held-factory");
  const rows = await whole(one.service.db, a, async (tx) => {
    await tx`insert into time_cursors (source, value) values ('events', 1) on conflict (team_id, source) do update set value = 1`;
    await tx`insert into metric_merges (repo, unit_key, merged_ms, route, change_id, workstream_id, src)
      values ('acme/web', 'X1', ${START + 100 * MIN}, 'train', 'X1', 'W1', 'live')`;
    let from = START;
    for (const [kind, mins] of [["change.reviewing", 10], ["change.held", 45], ["change.queue", 7], ["change.ci", 12]] as [SpanKind, number][]) {
      await write(tx, { src: "h", srcKey: `change/X1/${from}`, lane: "X1", ids: { workstreamId: "W1" }, kind, status: "ok", startMs: from, endMs: (from += mins * MIN) });
    }
    await foldSome(tx, START + 200 * MIN);
    return (await tx<{ review_ms: string; queue_ms: string; ci_ms: string }[]>`select review_ms, queue_ms, ci_ms from metric_pipeline where change_id = 'X1'`)
      .map((r) => [Number(r.review_ms) / MIN, Number(r.queue_ms) / MIN, Number(r.ci_ms) / MIN]);
  });
  expect(rows).toEqual([[10, 7, 12]]);
});
