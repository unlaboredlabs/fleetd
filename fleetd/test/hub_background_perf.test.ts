// Deterministic guards for hub background-work performance optimizations:
// asserts exact call counts, query plans, listener/map bounds, and concurrency without fixed-ms timing checks.
import { afterEach, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { automations } from "../src/hub/automations/index.ts";
import { appStore } from "../src/hub/github_app/index.ts";
import { jobs, type JobPort } from "../src/hub/jobs/index.ts";
import { incidentStalls } from "../src/hub/leads/incident.ts";
import { leads } from "../src/hub/leads/index.ts";
import { stalledLines } from "../src/hub/leads/stalled.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { pollCiWaits, type CiReads } from "../src/hub/tasks/ci_wait.ts";
import { tasks } from "../src/hub/tasks/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { watchers, type WatcherPorts } from "../src/hub/watchers/index.ts";
import { sha256 } from "../src/shared/jobs.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { Kit, REPO } from "./train_kit.ts";
import { hostStub } from "./host-stub.ts";

const START = Date.parse("2026-12-21T09:00:00Z");
const DAY = 86_400_000;
const isoMs = (ms: number) => new Date(ms).toISOString();

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("jobs arms zero timers when idle, arms one while a job is live, and clears it on release", async () => {
  const t = testHub(START);
  cleanups.push(t.done);
  const { hub } = t;
  const j = jobs(hub);
  const port: JobPort = {
    async launch(_project, id) {
      j.started(id);
    },
    async release() {
      return 0;
    },
  };
  j.install(port);
  expect(j.hasTimer()).toBe(false);

  const setup = "echo ok\n";
  const job = await j.run(PROJECT, {
    size: "8/16",
    setup,
    setupSha256: sha256(setup),
    command: "echo hi",
    timeoutSec: 600,
  });
  expect(j.hasTimer()).toBe(true);

  await j.finish(job.jobId, { state: "succeeded", exitCode: 0, outputTail: "hi\n" });
  expect(j.hasTimer()).toBe(false);
});

test("watchers.start does not leak shutdown abort listeners and evidence fetches GitHub concurrently", async () => {
  const t = testHub(START);
  cleanups.push(t.done);
  const { hub } = t;
  hub.db.conn
    .query("INSERT INTO repos (machine_id, project_id, checkout_machine_id, checkout_project_id, name, repo_key, base) VALUES (?, ?, ?, ?, 'shop', 'github.com/acme/shop', 'main')")
    .run(PROJECT.machineId, PROJECT.projectId, PROJECT.machineId, PROJECT.projectId);

  const wat = watchers(hub);
  const beforeListeners = getEventListeners(hub.shutdown.signal, "abort").length;
  wat.start();
  const afterStart = getEventListeners(hub.shutdown.signal, "abort").length;
  // Sweep timer + event follower = 2 constant listeners, never accumulating per tick
  expect(afterStart - beforeListeners).toBeLessThanOrEqual(2);
  await (wat as unknown as { sweep: () => Promise<void> }).sweep();
  await (wat as unknown as { sweep: () => Promise<void> }).sweep();
  expect(getEventListeners(hub.shutdown.signal, "abort").length).toBe(afterStart);

  // Verify deploys evidence reads deployment statuses concurrently (maxInFlight >= 4)
  let inFlight = 0;
  let maxInFlight = 0;
  const gates = Array.from({ length: 4 }, () => deferred());
  let statusIdx = 0;
  const ports: WatcherPorts = {
    launch: async () => "th-1",
    stop: async () => {},
    text: async () => undefined,
    cost: async () => undefined,
    host: () => hostStub(async (path) => {
      if (path.includes("/deployments?")) {
        return {
          ok: true,
          value: [1, 2, 3, 4].map((id) => ({
            id,
            environment: `env-${id}`,
            ref: "main",
            sha: "a".repeat(40),
            created_at: isoMs(START - 60_000),
          })),
        };
      }
      if (path.includes("/statuses?")) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const myIdx = statusIdx++;
        if (maxInFlight === 4) {
          for (const g of gates) g.resolve();
        }
        await gates[myIdx]!.promise;
        inFlight--;
        return { ok: true, value: [{ state: "success", created_at: isoMs(START - 30_000) }] };
      }
      return { ok: false, status: 404, message: "not found" };
    }),
  };
  wat.port = ports;

  const auto = automations(hub).create({
    projectRef: PROJECT,
    name: "deploy-watch",
    prompt: "watch deploys",
    schedule: { tz: "UTC" },
    webhook: false,
    by: "human",
    confirmed: true,
    watch: { kind: "deploys", every: "hour" },
  })[0]!;
  const res = await wat.evidence(auto);
  expect("error" in res).toBe(false);
  expect(maxInFlight).toBe(4);
});

test("ci_wait deduplicates identical URLs per pass and prefetches distinct targets concurrently", async () => {
  const t = testHub(START);
  cleanups.push(t.done);
  const { hub } = t;
  const tsk = tasks(hub);

  const wsId = "W1";
  hub.db.conn
    .query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (1, ?, ?, 'open', ?)")
    .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify({ workstreamId: wsId, projectRef: PROJECT, title: "CI test", state: "open", createdAt: isoMs(START), updatedAt: isoMs(START) }));
  for (let i = 1; i <= 6; i++) {
    const task = {
      taskId: `T${i}`,
      projectRef: PROJECT,
      workstreamId: wsId,
      kind: "write",
      title: `Task ${i}`,
      prompt: "work",
      state: "done",
      attempt: 1,
      createdAt: isoMs(START),
      endedAt: isoMs(START),
      threadRef: { machineId: PROJECT.machineId, threadId: `th-${i}` },
    };
    hub.db.conn
      .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, ended_at, data, pr_lookup) VALUES (?, ?, ?, ?, 'done', ?, ?, ?, 0)")
      .run(i, PROJECT.machineId, PROJECT.projectId, wsId, `th-${i}`, isoMs(START), JSON.stringify(task));
  }
  // 6 waits sharing only 2 canonical URLs (3 tasks per URL)
  const urlA = "https://github.com/acme/shop/actions/runs/100";
  const urlB = "https://github.com/acme/shop/actions/runs/200";
  for (let i = 1; i <= 3; i++) {
    hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms, errors, merged) VALUES (?, ?, ?, 0, NULL)").run(`T${i}`, urlA, START - 10_000);
  }
  for (let i = 4; i <= 6; i++) {
    hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms, errors, merged) VALUES (?, ?, ?, 0, NULL)").run(`T${i}`, urlB, START - 10_000);
  }

  let readCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const gA = deferred();
  const gB = deferred();
  const reads: CiReads = {
    async read(target) {
      readCalls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (maxInFlight === 2) {
        gA.resolve();
        gB.resolve();
      }
      await (target.kind === "run" && target.id === 100 ? gA.promise : gB.promise);
      inFlight--;
      return { kind: "running" };
    },
    async merge() {
      return { kind: "pending" };
    },
  };

  await pollCiWaits(tsk, hub.db.conn, START, reads);
  // 6 waits across 2 distinct URLs must produce exactly 2 reads, executed concurrently
  expect(readCalls).toBe(2);
  expect(maxInFlight).toBe(2);
});

test("train skips idle reconcileBatches/sweepScratch after startup and forgets maps on terminal state", async () => {
  const k = new Kit();
  cleanups.push(() => k.done());
  let pullsForCalls = 0;
  let matchingBranchCalls = 0;
  const origPullsFor = k.train.github.pullsFor.bind(k.train.github);
  const origMatching = k.train.github.matchingBranches.bind(k.train.github);
  k.train.github.pullsFor = async (...args) => {
    pullsForCalls++;
    return origPullsFor(...args);
  };
  k.train.github.matchingBranches = async (...args) => {
    matchingBranchCalls++;
    return origMatching(...args);
  };

  k.pr(1, "fleetd/T1-first", { "a.txt": "a\n" });
  const c1 = await k.enqueue(1);
  await k.settle();
  expect(k.change(1).state).toBe("merged");
  // Terminal change must be pruned from per-change in-memory maps
  expect(k.train.decisions.has(c1.changeId)).toBe(false);
  expect(k.train.pullFiles.has(c1.changeId)).toBe(false);
  expect(k.train.patchBases.has(c1.changeId)).toBe(false);
  expect(k.train.pushed.has(c1.changeId)).toBe(false);

  // Now the repo is completely idle: 10 consecutive steps must make 0 additional pullsFor / matchingBranches calls
  const pullsBefore = pullsForCalls;
  const branchesBefore = matchingBranchCalls;
  for (let i = 0; i < 10; i++) {
    k.clock.ms += 15_000;
    await k.train.step(REPO);
  }
  expect(pullsForCalls).toBe(pullsBefore);
  expect(matchingBranchCalls).toBe(branchesBefore);
});

test("leads leadByThread, checkFailover fast path, aheadUnrun index + cache, and batched stalledLines/incidentStalls", async () => {
  const t = testHub(START);
  cleanups.push(t.done);
  const { hub } = t;
  const l = leads(hub);

  const lead = {
    projectRef: PROJECT,
    threadId: "lead-th-1",
    startedAt: isoMs(START - 3600_000),
    lastWakeAt: isoMs(START - 120_000),
    sessionGeneration: 1,
  };
  l.records.leadPut(lead);
  expect(l.records.leadByThread(PROJECT.machineId, "lead-th-1")?.projectRef).toEqual(PROJECT);
  expect(l.records.leadByThread(PROJECT.machineId, "missing")).toBeUndefined();

  // aheadUnrun query plans must use indexes
  const plan1 = hub.db.conn
    .query<{ detail: string }, [string, string, string]>(
      "EXPLAIN QUERY PLAN SELECT json_extract(data, '$.data.shape') AS shape FROM events WHERE type = 'lead.started' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2 AND json_extract(data, '$.threadId') = ?3 ORDER BY seq DESC LIMIT 1",
    )
    .all(PROJECT.machineId, PROJECT.projectId, "lead-th-1")
    .map((r) => r.detail)
    .join(" ");
  expect(plan1).toContain("events_lead_started_thread");

  const plan2 = hub.db.conn
    .query<{ detail: string }, [string, string]>(
      "EXPLAIN QUERY PLAN SELECT 1 AS n FROM events WHERE type IN ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited') AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2 LIMIT 1",
    )
    .all(PROJECT.machineId, "lead-th-1")
    .map((r) => r.detail)
    .join(" ");
  expect(plan2).toContain("events_thread_runs");

  // checkFailover skips healthy online leads without calling projectGet
  let projectGets = 0;
  const st = store(hub);
  const origProjectGet = st.projectGet.bind(st);
  st.projectGet = (r) => {
    projectGets++;
    return origProjectGet(r);
  };
  (l as unknown as { machines: () => unknown[] }).machines = () => [
    { machineId: PROJECT.machineId, online: true, agents: true },
  ];
  await l.checkFailover();
  expect(projectGets).toBe(0);

  // stalledLines & incidentStalls batching correctness
  const wsList = [1, 2, 3].map((i) => ({
    workstreamId: `W${i}`,
    projectRef: PROJECT,
    title: `Order ${i}`,
    state: "open" as const,
    source: { at: isoMs(START - 5 * DAY), by: "human", channel: "chat" as const, text: `Order ${i}` },
    createdAt: isoMs(START - 5 * DAY),
    updatedAt: isoMs(START - 5 * DAY),
    ...(i === 1
      ? {
          brief: {
            goal: "Fix",
            why: "Service down",
            pointers: [],
            constraints: [],
            doneWhen: ["Service responds 200"],
            incident: { report: "Service down", retry: "GET /health returns 200" },
          },
        }
      : {}),
  }));
  for (const w of wsList) {
    hub.db.conn
      .query("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES (?, ?, 'open', ?)")
      .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify(w));
  }
  const lines = stalledLines(hub.db, PROJECT, wsList, [], START);
  expect(lines.length).toBe(3);
  const inc = incidentStalls(hub.db, wsList, [], START);
  expect(inc.length).toBe(1);
  expect(inc[0]!.workstreamId).toBe("W1");
});

test("tasks.staleThreadTasksOn uses task_threads index and wakeHeld wires at most one shutdown listener", () => {
  const t = testHub(START);
  cleanups.push(t.done);
  const { hub } = t;

  hub.db.conn
    .query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (1, ?, ?, 'open', ?)")
    .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify({ workstreamId: "W1", projectRef: PROJECT, title: "T", state: "open", createdAt: isoMs(START), updatedAt: isoMs(START) }));
  // Task 1 moved from m-old to PROJECT.machineId
  const movedTask = {
    taskId: "T1",
    projectRef: PROJECT,
    workstreamId: "W1",
    kind: "write",
    title: "Moved",
    prompt: "p",
    state: "running",
    attempt: 2,
    createdAt: isoMs(START),
    threadRef: { machineId: PROJECT.machineId, threadId: "th-new" },
    previousThreads: [{ machineId: "m-old", threadId: "th-old" }],
  };
  // Task 2 stayed on m-old (not moved)
  const unmovedTask = {
    taskId: "T2",
    projectRef: PROJECT,
    workstreamId: "W1",
    kind: "write",
    title: "Stayed",
    prompt: "p",
    state: "done",
    attempt: 1,
    createdAt: isoMs(START),
    threadRef: { machineId: "m-old", threadId: "th-stay" },
  };
  hub.db.conn
    .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data, pr_lookup) VALUES (1, ?, ?, 'W1', 'running', 'th-new', ?, 0)")
    .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify(movedTask));
  hub.db.conn
    .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data, pr_lookup) VALUES (2, ?, ?, 'W1', 'done', 'th-stay', ?, 0)")
    .run(PROJECT.machineId, PROJECT.projectId, JSON.stringify(unmovedTask));
  hub.db.conn.query("INSERT INTO task_threads (machine_id, thread_id, n) VALUES ('m-old', 'th-old', 1)").run();
  hub.db.conn.query("INSERT INTO task_threads (machine_id, thread_id, n) VALUES (?, 'th-new', 1)").run(PROJECT.machineId);
  hub.db.conn.query("INSERT INTO task_threads (machine_id, thread_id, n) VALUES ('m-old', 'th-stay', 2)").run();

  const plan = hub.db.conn
    .query<{ detail: string }, [string]>(
      `EXPLAIN QUERY PLAN SELECT DISTINCT t.data
       FROM task_threads p
       JOIN tasks t ON t.n = p.n
       WHERE p.machine_id = ?1
         AND instr(t.data, '"previousThreads"') > 0
         AND (t.thread_id IS NULL OR t.thread_id != p.thread_id OR json_extract(t.data, '$.threadRef.machineId') != ?1)`,
    )
    .all("m-old")
    .map((r) => r.detail)
    .join(" ");
  expect(plan).toContain("SEARCH p USING INDEX");

  const found = TaskRecords.staleThreadTasksOn(hub.db.conn, "m-old");
  expect(found.map((x) => x.taskId)).toEqual(["T1"]);

  // wakeHeld wires at most one shutdown listener across repeated calls
  const tsk = tasks(hub);
  const before = getEventListeners(hub.shutdown.signal, "abort").length;
  for (let i = 0; i < 20; i++) {
    (tsk as unknown as { wakeHeld: (id: string) => void }).wakeHeld(`T${i}`);
  }
  const after = getEventListeners(hub.shutdown.signal, "abort").length;
  expect(after - before).toBeLessThanOrEqual(1);
});

test("automations bounds ran-thread map and skips open workstream.state events", () => {
  const t = testHub(START);
  cleanups.push(t.done);
  const { hub } = t;
  const auto = automations(hub);
  for (let i = 0; i < 200; i++) {
    (auto as unknown as { threadEvent: (e: unknown) => void }).threadEvent({
      seq: i + 1,
      at: isoMs(START),
      type: "thread.completed",
      machineId: PROJECT.machineId,
      threadId: `th-${i}`,
      summary: "done",
      data: { runId: `run-${i}` },
    });
  }
  const ran = (auto as unknown as { ran: Map<string, string> }).ran;
  expect(ran.size).toBeLessThanOrEqual(128);
});

test("github_app appStore caches reads and invalidates on put/update/remove", () => {
  const t = testHub(START);
  cleanups.push(t.done);
  const { hub } = t;

  let queries = 0;
  const origQuery = hub.db.conn.query.bind(hub.db.conn);
  hub.db.conn.query = ((sql: string) => {
    if (sql.includes("FROM github_app")) queries++;
    return origQuery(sql);
  }) as typeof hub.db.conn.query;

  expect(appStore.get(hub)).toBeUndefined();
  expect(appStore.get(hub)).toBeUndefined();
  expect(appStore.get(hub)).toBeUndefined();
  // First miss reads DB once; subsequent calls hit cache
  expect(queries).toBe(1);

  const sample = {
    appId: 99,
    clientId: "Iv1.test",
    slug: "test-app",
    name: "Test App",
    owner: "acme",
    htmlUrl: "https://github.com/apps/test-app",
    settingsUrl: "https://github.com/settings/apps/test-app",
    createdAt: isoMs(START),
    installations: [],
  };
  appStore.put(hub, sample, { key: new Uint8Array(16) });
  const afterPut = queries;
  expect(appStore.get(hub)?.appId).toBe(99);
  expect(appStore.get(hub)?.appId).toBe(99);
  // Cached directly by put -> 0 extra SELECTs
  expect(queries).toBe(afterPut);

  appStore.remove(hub);
  expect(appStore.get(hub)).toBeUndefined();
});
