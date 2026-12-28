// A PR's time in review on two instances, from the train's own events to what each app reads: being reviewed until the
// reviews or a person send it back, then with its writer until a new head is taken up. The parts follow each other
// with no gap, an app from before the split reads them as the one part it knows, and while an instance of the release
// before still runs, a review stays whole. GitHub is a stand-in and the clock is the test's own.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change, Span, SpanKind, TimeBreakdownOutput } from "fleetd/contracts";
import { FakeApp } from "fleetd/fakes/app";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { peopleUnread } from "fleetd/hub/train/notes";
import type { Caller } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { foldSome } from "../../src/status/metrics/pipeline_store.ts";
import { append } from "../../src/events.ts";
import { closeLeft, projectPage, REVIEW_TIME } from "../../src/status/time/project.ts";
import { timeBreakdown } from "../../src/status/time/reads.ts";
import { write } from "../../src/status/time/store.ts";
import { flushJob, sender } from "../../src/tasks/queue/queue.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps, update } from "../../src/train/changes.ts";
import { type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { note } from "../../src/train/note.ts";
import { saveWriterPlan } from "../../src/train/plan.ts";
import { get } from "../../src/train/records.ts";
import { AREAS, BASE_DOMAIN, database, instance, key, project, refreshInstances, type TestDb, team, stopCluster, whole } from "../harness.ts";
import { drain, simulated, TRAIN_TEST_MS, waiting } from "./standin.ts";

const MIN = 60_000;
const START = Date.UTC(2031, 4, 6, 7, 0, 0);
let nowMs = START;
const clock = { now: () => nowMs };
const wait = (minutes: number) => { nowMs += minutes * MIN; };
const sha = (n: number) => n.toString(16).padStart(40, "a");
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** The PR's head, by team, and what people said on it. */
const heads = new Map<string, number>();
const said = new Map<string, unknown[]>();
/** The teams whose PR changes a screen. */
const onScreens = new Set<string>();
const github: TrainGithub = {
  ...waiting,
  file: async (_s, _t, _repo, path) => (path === ".fleetd/screen-check.json" ? { text: JSON.stringify({ paths: ["app/**"], start: "pnpm start", startFresh: "pnpm fresh", build: "pnpm build" }) } : undefined),
  pullFiles: async (_s, t) => [{ path: onScreens.has(t) ? "app/settings.ts" : "src/f.ts", status: "modified" }],
  pull: async (_s, t, repo, n): Promise<Pull> => ({ number: n, state: "open", merged: false, draft: false, title: `PR ${n}`, head: { ref: `b${n}`, sha: sha(heads.get(t) ?? n), repo: { full_name: repo } }, base: { ref: "main" } }),
  diff: async (_s, _t, _repo, base, head) => (base === "main" ? diffOf(Number.parseInt(head.replace(/^a+/, ""), 16)) : ""),
  people: async (_s, t, _repo, numbers) => ({ repository: Object.fromEntries(numbers.map((n) => [`p${n}`, { author: { login: "writer" }, reviews: { nodes: said.get(t) ?? [] }, reviewThreads: { nodes: [] } }])) }),
};
const byAna = (id: number, state: string) => ({ databaseId: id, state, body: "Please rename the flag.", url: `https://github.com/acme/web/pull/1#pullrequestreview-${id}`, authorAssociation: "MEMBER", author: { login: "ana", __typename: "User" } });
const deps: TrainDeps = { host: simulated, github, reviewers: { ...REVIEW_TASKS, message: async () => {} } };
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;

beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
});
afterAll(() => stopCluster(db, one, two));

/** A team with one PR just handed to the train, at this minute. */
async function lab(name: string, { reviewers = 1, screens = false } = {}) {
  await refreshInstances(db);
  const a = await team(db, name);
  const p = await project(db, a, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", ...(screens ? { steps: [{ text: "Open Settings and rename the bot to Ada" }] } : {}) } }}::jsonb where team_id = ${a}`;
  const author = (await tasks(one.service.db, clock).create(a, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await whole(one.service.db, a, (tx) => saveWriterPlan(tx, author, Array.from({ length: reviewers }, () => ({ model: "claude-opus-5-5", effort: "high" }))));
  if (screens) {
    onScreens.add(a);
    await db.admin`insert into project_settings (team_id, machine_id, project_id, proof_by_use) values (${a}, 'm1', 'p1', 1)`;
  }
  const began = nowMs;
  const { changeId } = await enqueue(deps, one.service, a, p.projectRef, { prUrl: "https://github.com/acme/web/pull/1", taskId: author });
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await db.admin`update jobs set due_at = now(), leased_until = null where team_id = ${a} and kind like 'train.%'`;
      await drain([one, two]);
    }
  };
  await settle();
  return {
    a,
    began,
    changeId,
    order: p.workstreamId,
    settle,
    change: async () => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${a} and n = ${Number(changeId.slice(1))}`)[0]!.data,
    push: async (head: number) => {
      heads.set(a, head);
      await settle();
    },
    /** The first of its reviewers now stops on its account's usage limit. */
    park: async () => {
      const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${changeId} and role in ('reviewer', 'panel') order by substr(task_id, 2)::int limit 1`;
      await db.admin`update tasks set state = 'idle', data = data || '{"state":"idle","parked":{"class":"usage_limit"}}'::jsonb where team_id = ${a} and n = ${Number(r!.task_id.slice(1))}`;
      await settle();
    },
    /** One of its two reviewers stops on its usage limit, and the other's blocker is queued for its running writer nine minutes in. */
    async sendEarly() {
      await db.admin`update tasks set state = 'running', thread_id = 'writer', data = data || '{"state":"running","threadRef":{"machineId":"m1","threadId":"writer"}}'::jsonb where team_id = ${a} and n = 1`;
      await this.park();
      wait(9);
      await this.verdict({ ...BLOCKER, findings: BLOCKER.findings.map((f) => ({ ...f, evidence: "The test fails on this head." })) });
      expect(await db.admin`select sent_ms from queued_writes where team_id = ${a}`).toEqual([{ sent_ms: null }]);
    },
    /** The verdict of the newest reviewer reading the change now, or of the agent checking it on screens. */
    verdict: async (verdict: Record<string, unknown>, by: "reviewer" | "screens" = "reviewer") => {
      const [r] = by === "screens"
        ? await db.admin<{ task_id: string }[]>`select data ->> 'taskId' as task_id from tasks where team_id = ${a} and data ->> 'qa' = 'true' order by n desc limit 1`
        : await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${changeId} and role in ('reviewer', 'panel') order by substr(task_id, 2)::int desc limit 1`;
      const caller: LeadCaller = { projectRef: p.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } };
      await calls.review_verdict!(two.service, a, caller, { summary: "Checked the diff and the relevant regression tests on this head.", findings: [], ...verdict });
      await settle();
    },
    /** The change's time in minutes, both instances having walked the log, once its spans are shown to leave no gap. */
    lane: async (): Promise<[SpanKind, number][]> => {
      const walk = (on: Instance) => whole(on.service.db, a, (tx) => projectPage(tx));
      await Promise.all([walk(one), walk(two)]);
      await walk(one);
      const spans = await timeSpans(await app(a, name, ["review_split"]), { workstreamId: p.workstreamId });
      let at = began;
      for (const s of spans) {
        expect(s.startMs).toBe(at);
        at = s.endMs ?? nowMs;
      }
      expect(at).toBe(nowMs);
      expect(spans.slice(0, -1).every((s) => s.endMs !== undefined)).toBe(true);
      return spans.map((s): [SpanKind, number] => [s.kind, ((s.endMs ?? nowMs) - s.startMs) / MIN]).filter(([, m]) => m > 0);
    },
  };
}
const BLOCKER = { blocking: 1, findings: [{ severity: "blocking", claim: "It is wrong.", path: "src/f.ts", line: 1, repro: { command: "bun test test/f.test.ts", output: "expected 2, got 1" } }] };
const FIXED = { resolved: [{ id: "M1", status: "fixed", why: "The test passes on this head." }] };

const apps: FakeApp[] = [];
afterAll(() => { for (const x of apps) x.close(); });
/** An app of the team that says it knows `features`. */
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
  const id = `c${++asked}`;
  await x.send({ t: "call", id, tool, input });
  const got = await x.next((f) => f.id === id);
  if (got.t !== "result") throw new Error(JSON.stringify(got));
  return got.output as T;
}
type Of = { workstreamId: string };
const CHANGE_KINDS: SpanKind[] = ["change.review", "change.queue", "change.ci", "change.merge", "change.blocked"];
/** The change's own spans, oldest first. */
const timeSpans = async (x: FakeApp, { workstreamId }: Of, kinds?: SpanKind[]) =>
  (await call<{ spans: Span[] }>(x, "time_spans", { scope: { kind: "order", workstreamId }, since: new Date(START).toISOString(), until: new Date(nowMs).toISOString(), ...(kinds ? { kinds } : {}) })).spans
    .filter((s) => s.kind.startsWith("change."))
    .sort((x, y) => x.startMs - y.startMs || (x.endMs ?? nowMs) - (y.endMs ?? nowMs));

test("a review that blocks starts the fixing, and the new head it lets in goes back to being reviewed", async () => {
  const l = await lab("split");
  wait(9);
  await l.verdict(BLOCKER);
  expect((await l.change()).state).toBe("reviewing");
  wait(30);
  await l.push(101);
  wait(6);
  await l.verdict(FIXED);
  expect((await l.change()).state).not.toBe("reviewing");
  expect((await l.lane()).slice(0, 3)).toEqual([["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6]]);

  // The app of before reads the same minutes as the one part it knows.
  const old = await app(l.a, "split", []);
  const now = await app(l.a, "split", ["review_split"]);
  const minutes = (spans: Span[]) => spans.map((s) => [s.kind, ((s.endMs ?? nowMs) - s.startMs) / MIN]).filter(([, m]) => m !== 0);
  expect(minutes(await timeSpans(old, { workstreamId: l.order }, CHANGE_KINDS))).toEqual([["change.review", 9], ["change.review", 30], ["change.review", 6]]);
  const breakdown = (x: FakeApp) => call<TimeBreakdownOutput>(x, "time_breakdown", { scope: { kind: "order", workstreamId: l.order }, since: new Date(l.began).toISOString(), until: new Date(nowMs).toISOString() });
  const [was, is] = [await breakdown(old), await breakdown(now)];
  const review = (b: TimeBreakdownOutput) => {
    const kinds = b.byCategory.flatMap((c) => c.kinds ?? []).filter((k) => /^change\.(review|reviewing|fixing)$/.test(k.kind));
    return Object.fromEntries(kinds.map((k) => [k.kind, k.ms / MIN]));
  };
  expect(review(was)).toEqual({ "change.review": 45 });
  expect(review(is)).toEqual({ "change.reviewing": 15, "change.fixing": 30 });
  // Every category's total is the same to both, and so is the path's.
  const totals = (b: TimeBreakdownOutput) => [b.byCategory.map((c) => [c.cat, c.ms]), b.criticalPath?.totals.map((c) => [c.cat, c.ms])];
  expect(totals(was)).toEqual(totals(is));
  expect(JSON.stringify(was)).not.toMatch(/change\.(reviewing|fixing)/);
}, TRAIN_TEST_MS);

test("a person's request for changes is time spent fixing, until they approve", async () => {
  const l = await lab("person");
  said.set(l.a, [byAna(11, "CHANGES_REQUESTED")]);
  wait(9);
  await l.verdict({});
  expect((await l.change()).lastError).toContain("@ana requested changes");
  wait(30);
  said.set(l.a, [byAna(11, "CHANGES_REQUESTED"), byAna(12, "APPROVED")]);
  await l.settle();
  expect((await l.change()).state).toBe("ready");
  expect((await l.lane()).slice(0, 2)).toEqual([["change.reviewing", 9], ["change.fixing", 30]]);
}, TRAIN_TEST_MS);

test("a blocker sent while another reviewer is paused starts the fixing, and a push ends it before that one resumes", async () => {
  const l = await lab("early", { reviewers: 2 });
  await l.sendEarly();
  // Its writer's machine takes the message two minutes later.
  wait(2);
  await db.admin`with linked as (insert into connections (team_id, connection_id, instance_id, kind, subject) values (${l.a}, gen_random_uuid(), ${two.id}, 'node', 'm1') returning connection_id)
    insert into machine_links (team_id, machine_id, connection_id, link_id, seen_ms, runner) select ${l.a}, 'm1', connection_id, 1, 0, '{}'::jsonb from linked`;
  const port = sender(two.service);
  const original = port.send;
  port.send = async () => ({ runId: "accepted" });
  try {
    await flushJob.outside({ service: two.service, team: l.a, clock }, { jobId: randomUUID(), kind: "tasks.queue_flush", data: { machineId: "m1" }, attempts: 1 });
  } finally {
    port.send = original;
  }
  expect((await l.change()).lastError).toMatch(/^waiting for a new head: review found 1 must-fix so far at [0-9a-f]{12}; sent to T\d+$/);
  wait(30);
  await l.push(401);
  wait(6);
  expect(await l.lane()).toEqual([["change.reviewing", 11], ["change.fixing", 30], ["change.reviewing", 6]]);
}, TRAIN_TEST_MS);

test("expired early review message never reached its writer", async () => {
  const l = await lab("expired", { reviewers: 2 });
  await l.sendEarly();
  wait(24 * 60);
  await db.admin`update jobs set due_at = now() where team_id = ${l.a} and kind = 'tasks.queue_expiry'`;
  await one.jobs();
  expect(await db.admin`select data ->> 'summary' as said from events where team_id = ${l.a} and type = 'write.expired'`).toEqual([{ said: expect.stringContaining("expired undelivered") }]);
  expect(await l.lane()).toEqual([["change.reviewing", 9 + 24 * 60]]);
}, TRAIN_TEST_MS);

test("a blocker that can't reach its writer isn't time spent fixing", async () => {
  const l = await lab("unsent", { reviewers: 2 });
  await l.park();
  wait(9);
  // Its writer hasn't started, so it takes no message.
  await l.verdict({ ...BLOCKER, findings: BLOCKER.findings.map((f) => ({ ...f, evidence: "The test fails on this head." })) });
  expect((await l.change()).lastError).toContain("Could not send blockers to the writer");
  wait(30);
  expect(await l.lane()).toEqual([["change.reviewing", 39]]);
}, TRAIN_TEST_MS);

test("a screen check that passes leaves a person's open request with its writer", async () => {
  const l = await lab("screens", { screens: true });
  said.set(l.a, [byAna(21, "CHANGES_REQUESTED")]);
  wait(9);
  await l.settle();
  expect((await l.change()).lastError).toContain("@ana requested changes");
  wait(2);
  await l.verdict({}, "screens");
  wait(28);
  await l.settle();
  expect((await l.change()).lastError).toContain("@ana requested changes");
  expect(await l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30]]);
}, TRAIN_TEST_MS);

test("the hold at the round limit counts as being reviewed: nobody is told to fix it until someone chooses", async () => {
  const l = await lab("rounds");
  wait(9);
  await l.verdict(BLOCKER);
  for (const round of [2, 3]) {
    wait(30);
    await l.push(200 + round);
    wait(6);
    await l.verdict({ resolved: [{ id: "M1", status: "open", why: "It still fails." }] });
  }
  expect((await l.change()).lastError).toContain("3 rounds");
  wait(50);
  await l.settle();
  expect(await l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6], ["change.fixing", 30], ["change.reviewing", 56]]);
}, TRAIN_TEST_MS);

test("a review stays whole while an instance of the release before runs, and from what one writes", async () => {
  await refreshInstances(db);
  const older = randomUUID();
  await db.admin`insert into instances (instance_id, name, address, version, abilities) select ${older}, 'older', address, version, array_remove(abilities, ${REVIEW_TIME}) from instances limit 1`;
  let l: Awaited<ReturnType<typeof lab>>;
  try {
    l = await lab("mixed");
    wait(9);
    await l.verdict(BLOCKER);
    wait(30);
    expect(await l.lane()).toEqual([["change.review", 39]]);
  } finally {
    await db.admin`delete from instances where instance_id = ${older}`;
  }
  // It is gone: the time from the next turn on is split, and what was whole stays so.
  await l.push(301);
  wait(6);
  expect(await l.lane()).toEqual([["change.review", 39], ["change.reviewing", 6]]);
}, TRAIN_TEST_MS);

/** The change goes to `state`, and the release before projects it: past its event, with the new kinds of span left open. */
const beforeTakes = (a: string, changeId: string, state: Change["state"], opens?: SpanKind) =>
  whole(one.service.db, a, async (tx) => {
    const c = (await update(tx, clock, changeId, undefined, (x) => ({ ...x, state })))!;
    await tx`update time_spans set end_ms = ${nowMs} where src_key like 'change/%' and end_ms is null and kind not in (59, 62)`;
    if (opens) await write(tx, { src: "h", srcKey: `change/${changeId}/${state}/${nowMs}`, lane: `change:${c.repo}#1`, ids: { workstreamId: c.workstreamId }, kind: opens, status: "ok", startMs: nowMs });
    await tx`update time_cursors set value = (select max(seq) from events) where source = 'events'`;
  });

test("rollback projects a terminal event then current release resumes", async () => {
  const l = await lab("rollback");
  wait(9);
  expect(await l.lane()).toEqual([["change.reviewing", 9]]);
  wait(10);
  await beforeTakes(l.a, l.changeId, "abandoned");
  wait(50);
  // Nothing happens to the PR again: the projector's next look at a log it is through with closes it.
  await whole(one.service.db, l.a, (tx) => projectPage(tx));
  expect(await db.admin`select kind, end_ms from time_spans where team_id = ${l.a} and src_key like 'change/%' and end_ms is distinct from start_ms`.values()).toEqual([["59", String(l.began + 19 * MIN)]]);
}, TRAIN_TEST_MS);

test("a review left open by a rollback ends where the next state began, whatever comes after", async () => {
  const l = await lab("resumed");
  wait(9);
  await l.lane();
  await beforeTakes(l.a, l.changeId, "ready", "change.queue");
  wait(10);
  await whole(one.service.db, l.a, (tx) => update(tx, clock, l.changeId, undefined, (x) => ({ ...x, state: "ci" })));
  wait(5);
  expect(await l.lane()).toEqual([["change.reviewing", 9], ["change.queue", 10], ["change.ci", 5]]);
}, TRAIN_TEST_MS);

/** The change is back with its writer, and the release before walks past the event that says so, which it doesn't know. */
const beforePasses = (a: string, changeId: string) =>
  whole(one.service.db, a, async (tx) => {
    await note(tx, clock, changeId, "waiting for a new head: review found 1 must-fix");
    await tx`update time_cursors set value = (select max(seq) from events) where source = 'events'`;
  });

test("a blocker sent while an instance of the release before runs still ends a split review's being reviewed", async () => {
  const l = await lab("joined");
  wait(9);
  await l.lane();
  const older = randomUUID();
  await db.admin`insert into instances (instance_id, name, address, version, abilities) select ${older}, 'joined', address, version, array_remove(abilities, ${REVIEW_TIME}) from instances limit 1`;
  try {
    await l.verdict(BLOCKER);
    await l.lane();
  } finally {
    await db.admin`delete from instances where instance_id = ${older}`;
  }
  wait(30);
  await l.push(501);
  wait(6);
  expect(await l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6]]);
}, TRAIN_TEST_MS);

test("a change of side the release before walked past is made up for, at the next event or before", async () => {
  for (const looks of [true, false]) {
    const l = await lab(`passed-${looks}`);
    wait(9);
    await l.lane();
    await beforePasses(l.a, l.changeId);
    wait(30);
    if (looks) expect(await l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30]]);
    await whole(one.service.db, l.a, (tx) => update(tx, clock, l.changeId, undefined, (x) => ({ ...x, state: "ready" })));
    wait(5);
    expect(await l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30], ["change.queue", 5]]);
  }
}, TRAIN_TEST_MS);

test("an order the release before finished gets its critical path with the two halves of its review", async () => {
  const l = await lab("path");
  wait(9);
  await l.lane();
  await beforePasses(l.a, l.changeId);
  wait(30);
  await beforeTakes(l.a, l.changeId, "merged");
  // That release knows neither kind, and saves both as the one it falls back to.
  await whole(one.service.db, l.a, async (tx) => {
    const segment = { spanId: 1, lane: "change:acme/web#1", kind: "runner.other", cat: "overhead", startMs: l.began, endMs: nowMs };
    await tx`insert into time_orders (workstream_id, machine_id, project_id, start_ms, end_ms) values (${l.order}, 'm1', 'p1', ${l.began}, ${nowMs}) on conflict (team_id, workstream_id) do update set start_ms = excluded.start_ms, end_ms = excluded.end_ms`;
    await tx`insert into time_paths (workstream_id, computed_ms, data) values (${l.order}, ${nowMs}, ${{ startMs: l.began, endMs: nowMs, nothingRunningMs: 0, totals: [], segments: [segment] }}::jsonb)`;
  });
  wait(20);
  await whole(one.service.db, l.a, (tx) => projectPage(tx));
  const x = await app(l.a, "path", ["review_split"]);
  const b = await call<TimeBreakdownOutput>(x, "time_breakdown", { scope: { kind: "order", workstreamId: l.order }, since: new Date(l.began).toISOString(), until: new Date(nowMs).toISOString() });
  expect(b.criticalPath?.segments.map((s) => [s.kind, (s.endMs - s.startMs) / MIN])).toEqual([["change.reviewing", 9], ["change.fixing", 30]]);
}, TRAIN_TEST_MS);

for (const ender of ["this release, before its upkeep", "the release before"]) {
  test(`an order whose split review a rollback left behind has the right critical path, ended by ${ender}`, async () => {
    const began = Date.UTC(2031, 4, 5, 12);
    const iso = (minute: number) => new Date(began + minute * MIN).toISOString();
    const caller: Caller = { keyId: "K-ended", name: "ended", prefix: "", grants: [{ role: "admin", machines: "*" }], createdAt: iso(0) };
    const a = await team(db, `ended-${ender.length}`);
    const { workstreamId } = await project(db, a, "m1", "p1");
    await whole(one.service.db, a, async (tx) => {
      const say = (minute: number, type: "workstream.created" | "workstream.done" | "change.queued" | "change.state" | "change.fixing", data: Record<string, unknown> = {}) =>
        append(tx, { now: () => began + minute * MIN }, { type, at: iso(minute), machineId: "m1", projectId: "p1", summary: type, data: { workstreamId, repo: "acme/web", changeId: "X1", prNumber: 1, ...data } });
      const pass = () => tx`update time_cursors set value = (select max(seq) from events) where source = 'events'`;
      await say(0, "workstream.created");
      await say(0, "change.queued", { fixing: false });
      await say(1, "change.state", { to: "reviewing", fixing: false });
      await projectPage(tx);
      // The release before takes the change through a second review to its merge: it walks past the change of side, and
      // leaves the first review's span open beside its own.
      await say(15, "change.fixing", { fixing: true });
      const states: [number, Change["state"], SpanKind?][] = [[45, "queued", "change.review"], [46, "reviewing", "change.review"], [51, "ready", "change.queue"], [52, "ci", "change.ci"], [60, "merging", "change.merge"], [61, "merged"]];
      for (const [n, [minute, to, kind]] of states.entries()) {
        await say(minute, "change.state", { to });
        if (kind) await write(tx, { src: "h", srcKey: `change/X1/${to}/${began + minute * MIN}`, lane: "change:acme/web#1", ids: { machineId: "m1", projectId: "p1", workstreamId }, kind, status: "ok", startMs: began + minute * MIN, endMs: began + states[n + 1]![0] * MIN });
      }
      await pass();
      await say(62, "workstream.done");
      if (ender === "the release before") {
        const segment = { spanId: 1, lane: "change:acme/web#1", kind: "runner.other", cat: "overhead", startMs: began, endMs: began + 62 * MIN };
        await tx`update time_orders set end_ms = ${began + 62 * MIN} where workstream_id = ${workstreamId}`;
        await tx`insert into time_paths (workstream_id, computed_ms, data) values (${workstreamId}, ${began + 62 * MIN}, ${{ startMs: began, endMs: began + 62 * MIN, nothingRunningMs: 0, totals: [], segments: [segment] }}::jsonb)`;
        await pass();
        // As Factory's figures do each minute: whoever puts the spans right puts the path right with them.
        await closeLeft(tx);
      } else await projectPage(tx);
      const b = await timeBreakdown(tx, caller, { scope: { kind: "order", workstreamId }, since: iso(-1) }, began + 70 * MIN);
      expect(b.criticalPath?.segments.map((s) => [s.kind, (s.endMs - s.startMs) / MIN])).toEqual([
        ["change.reviewing", 15], ["change.fixing", 30], ["change.review", 6], ["change.queue", 1], ["change.ci", 8], ["change.merge", 1], ["gap", 1],
      ]);
    });
  }, TRAIN_TEST_MS);
}

test("a review's halves add up to what the whole one counts, each on the day it began", async () => {
  const midnight = Date.UTC(2031, 4, 7);
  const iso = (minute: number) => new Date(midnight + minute * MIN).toISOString();
  const caller: Caller = { keyId: "K-days", name: "days", prefix: "", grants: [{ role: "admin", machines: "*" }], createdAt: iso(0) };
  const agent = async (splits: boolean) => {
    const a = await team(db, `days-${splits}`);
    const { workstreamId } = await project(db, a, "m1", "p1");
    return whole(one.service.db, a, async (tx) => {
      const say = (minute: number, type: "change.queued" | "change.state" | "change.fixing", data: Record<string, unknown>) =>
        append(tx, { now: () => midnight + minute * MIN }, { type, at: iso(minute), machineId: "m1", projectId: "p1", summary: type, data: { workstreamId, repo: "acme/web", changeId: "X1", prNumber: 1, ...data } });
      await say(-10, "change.queued", splits ? { fixing: false } : {});
      await say(-9, "change.state", { to: "reviewing", ...(splits ? { fixing: false } : {}) });
      if (splits) await say(5, "change.fixing", { fixing: true });
      await say(35, "change.state", { to: "ready" });
      await say(45, "change.state", { to: "merged" });
      await projectPage(tx);
      const ms = async (since: number, until: number) => (await timeBreakdown(tx, caller, { scope: { kind: "fleet" }, since: iso(since), until: iso(until) }, midnight + 60 * MIN)).agentMs / MIN;
      return { all: await ms(-20, 60), before: await ms(-20, 0), after: await ms(0, 60) };
    });
  };
  expect(await agent(false)).toEqual({ all: 55, before: 45, after: 10 });
  expect(await agent(true)).toEqual({ all: 55, before: 15, after: 40 });
}, TRAIN_TEST_MS);

for (const [name, of] of Object.entries({
  "rollback merge before time upkeep": { saved: undefined, ended: false, ran: true },
  "rollback merge folded by previous release": { saved: 0, ended: false, ran: true },
  "rollback merge folded by previous release, its review over before": { saved: 0, ended: true, ran: true },
  "rollback before the first metrics run, another train merge 25 hours later": { saved: 0, ended: false, ran: false },
})) {
  test(name, async () => {
    const l = await lab(`merged-${of.saved ?? "none"}-${of.ended}-${of.ran}`);
    wait(9);
    await l.lane();
    const inTeam = <T>(work: (tx: Parameters<typeof foldSome>[0]) => Promise<T>) => whole(one.service.db, l.a, work);
    if (of.ran) await inTeam((tx) => foldSome(tx, nowMs));
    if (of.ended) {
      await inTeam((tx) => update(tx, clock, l.changeId, undefined, (x) => ({ ...x, state: "ready" })));
      await l.lane();
    } else await beforeTakes(l.a, l.changeId, "ready", "change.queue");
    wait(1);
    await beforeTakes(l.a, l.changeId, "ci", "change.ci");
    wait(8);
    await beforeTakes(l.a, l.changeId, "merging", "change.merge");
    wait(1);
    await beforeTakes(l.a, l.changeId, "merged");
    await db.admin`insert into metric_merges (team_id, repo, unit_key, merged_ms, route, change_id, workstream_id, src) values (${l.a}, 'acme/web', ${l.changeId}, ${nowMs}, 'train', ${l.changeId}, ${l.order}, 'live')`;
    // Its fold knows no split review time, so it saves none.
    const saves = (changeId: string, review: number) => db.admin`insert into metric_pipeline (team_id, change_id, repo, merged_ms, known, review_ms, back_ms, queue_ms, ci_ms, merge_ms, conflicts, red_ci, reviews, blocking, runs)
      values (${l.a}, ${changeId}, 'acme/web', ${nowMs}, 1, ${review}, 0, ${MIN}, ${8 * MIN}, ${MIN}, 0, 0, 0, 0, '[]')`;
    if (of.saved !== undefined) await saves(l.changeId, of.saved);
    if (!of.ran) {
      wait(25 * 60);
      await saves("X99", 0);
    }
    wait(3);
    const stages = () => db.admin`select review_ms, queue_ms, ci_ms, merge_ms from metric_pipeline where team_id = ${l.a} and change_id = ${l.changeId}`.values().then((rows: unknown[][]) => rows.map((row) => row.map((ms) => Number(ms) / MIN)));
    await inTeam((tx) => foldSome(tx, nowMs));
    expect(await stages()).toEqual([[9, 1, 8, 1]]);
    await inTeam(async (tx) => {
      await projectPage(tx);
      await foldSome(tx, nowMs + 60 * MIN);
    });
    expect(await stages()).toEqual([[9, 1, 8, 1]]);
  }, TRAIN_TEST_MS);
}

test("a note that changes nothing about whose turn it is writes no event", async () => {
  const l = await lab("quiet");
  const sides = async () => (await db.admin<{ fixing: boolean }[]>`select (data -> 'data' ->> 'fixing')::boolean as fixing from events where team_id = ${l.a} and type = 'change.fixing' order by seq`).map((e) => e.fixing);
  const say = (text: string) => whole(one.service.db, l.a, (tx) => note(tx, clock, l.changeId, text));
  await say("its reviewer is reading");
  // Held until people's reviews are read, on a host that proves approvals: nobody asked its writer for anything yet.
  await say(peopleUnread((await whole(one.service.db, l.a, (tx) => get(tx, l.changeId)))!.repo));
  expect(await sides()).toEqual([]);
  await say("waiting for a new head: review found 1 must-fix");
  await say("waiting for a new head: review found 1 must-fix; sent to its author");
  await say("needs a decision");
  expect(await sides()).toEqual([true, false]);
}, TRAIN_TEST_MS);

test("Factory's review stage counts both halves, as it did the whole", async () => {
  const a = await team(db, "factory");
  const rows = await whole(one.service.db, a, async (tx) => {
    // The projector is past every merge.
    await tx`insert into time_cursors (source, value) values ('events', 1) on conflict (team_id, source) do update set value = 1`;
    const merge = async (change: string, spans: [kind: SpanKind, minutes: number][]) => {
      await tx`insert into metric_merges (repo, unit_key, merged_ms, route, change_id, workstream_id, src) values ('acme/web', ${change}, ${START + 60 * MIN}, 'train', ${change}, 'W1', 'live')`;
      let from = START;
      for (const [kind, minutes] of spans) {
        await write(tx, { src: "h", srcKey: `change/${change}/${from}`, lane: change, ids: { workstreamId: "W1" }, kind, status: "ok", startMs: from, endMs: (from += minutes * MIN) });
      }
    };
    await merge("X1", [["change.review", 45], ["change.ci", 15]]);
    await merge("X2", [["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6], ["change.ci", 15]]);
    await foldSome(tx, START + 1_000 * MIN);
    return (await tx<{ review_ms: string; ci_ms: string }[]>`select review_ms, ci_ms from metric_pipeline order by change_id`).map((r) => [Number(r.review_ms) / MIN, Number(r.ci_ms) / MIN]);
  });
  expect(rows).toEqual([[45, 15], [45, 15]]);
});
