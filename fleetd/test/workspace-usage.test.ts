import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { Requests } from "../src/hub/approvals/store.ts";
import { connections } from "../src/hub/connections/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { catchUp as projectMerges, landed } from "../src/hub/metrics/project.ts";
import { PRUNE_BATCH as mergeBatch, prune as pruneMetrics, upsertMerge } from "../src/hub/metrics/store.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { ingestNode } from "../src/hub/time/ingest.ts";
import { projectSome } from "../src/hub/time/project.ts";
import { PRUNE_BATCH as spanBatch, prune as pruneTime, write } from "../src/hub/time/store.ts";
import { catchUp } from "../src/hub/workspace_usage/fold.ts";
import { estimateReviewCostUsd, period, reviewUsage } from "../src/hub/workspace_usage/read.ts";
import type { SpanExtra, WorkspaceUsageOutput } from "../src/shared/contracts.ts";
import { refusal, testHub } from "./people-kit.ts";
import { seed } from "./usage-seed.ts";

test("Mythos 5.2 uses Anthropic's input, cache write, cache read and output rates", () => {
  expect(estimateReviewCostUsd("claude-mythos-5-2", { inputTokens: 100_000, cacheWriteTokens: 10_000, cacheReadTokens: 50_000, outputTokens: 1_000 }))
    .toEqual({ costUsd: 0.95, totalInputTokens: 160_000 });
});

function seeded(days: number) {
  const kit = testHub();
  const now = kit.clock.now();
  kit.hub.db.transaction((c) => seed(c, now, { days, seed: 3, queued: 2, waiting: 1 }));
  const owner = kit.device([{ role: "admin", machines: "*" }], "p_maya", "laptop");
  return { ...kit, now, owner };
}

const call = (kit: ReturnType<typeof seeded>, days: 7 | 30 | 90, tz = "UTC") => kit.call<WorkspaceUsageOutput>(kit.owner, "workspace_usage", { days, tz });

test("an approval can be answered exactly once after reading Usage", async () => {
  const kit = seeded(0);
  const before = await call(kit, 7);
  const requests = new Requests(kit.hub.db);
  const { requestId } = requests.create({
    projectRef: { machineId: "devbox", projectId: "prj-storefront" },
    kind: "approval", text: "Publish?", at: new Date(kit.now).toISOString(), atMs: kit.now,
    gated: { argv: ["echo", "publish"], class: "irreversible", reason: "Publish the report", timeoutSec: 60 },
  });
  expect((await call(kit, 7)).now.waiting).toBe(before.now.waiting + 1);
  await kit.call(kit.owner, "approval_answer", { requestId, decision: "deny" });
  expect(requests.get(requestId)?.state).toBe("denied");
  expect((await refusal(kit.call(kit.owner, "approval_answer", { requestId, decision: "approve" }))).code).toBe("invalid");
  kit.clock.advance(1);
  expect((await call(kit, 7)).total.approvals).toBe(before.total.approvals + 1);
});

test("Usage folds new agents without losing failures or a replacement of a failed task", async () => {
  const kit = seeded(0);
  const db = kit.hub.db.conn;
  const projectRef = { machineId: "devbox", projectId: "prj-storefront" };
  const at = new Date(kit.now - 1000).toISOString();
  const before = await call(kit, 7);
  const { workstream } = new LeadRecords(kit.hub.db).workstreamCreate({ projectRef, title: "Check", text: "Check", channel: "app", by: "human", at });
  expect((await call(kit, 7)).total.orders).toBe(before.total.orders + 1);
  const task = TaskRecords.create(db, {
    projectRef, workstreamId: workstream.workstreamId, taskId: "", title: "Check", prompt: "Check", kind: "read", state: "queued", attempt: 1, createdAt: at,
  });
  expect(catchUp(kit.hub, "loop")).toBe(false);
  expect((await call(kit, 7)).total.agents).toBe(before.total.agents + 1);
  const failed = TaskRecords.create(db, { ...task, state: "failed", endedAt: at });
  expect((await call(kit, 7)).total.failed).toBe(before.total.failed + 1);
  db.query(`INSERT OR REPLACE INTO tasks (n, machine_id, project_id, workstream_id, state, data)
    SELECT n, machine_id, project_id, workstream_id, 'queued', json_set(data, '$.state', 'queued') FROM tasks WHERE n = ?`)
    .run(Number(failed.taskId.slice(1)));
  expect((await call(kit, 7)).total.failed).toBe(before.total.failed);
});

test("Usage tracking doesn't hide full retention batches", async () => {
  const kit = seeded(0);
  const db = kit.hub.db.conn;
  const series = "WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < ?)";
  db.query(`${series} INSERT INTO metric_merges (repo, unit_key, merged_ms, route, src)
    SELECT 'shop', n, 0, 'train', 'test' FROM rows`).run(mergeBatch + 1);
  db.query(`${series} INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, lane, status)
    SELECT 'test', n, 1, 0, 0, 1, 'lead', 0 FROM rows`).run(spanBatch + 1);
  await call(kit, 7);
  expect(pruneMetrics(db, kit.now)).toBe(true);
  expect(pruneTime(db, kit.now)).toBe(true);
  expect(pruneMetrics(db, kit.now)).toBe(false);
  expect(pruneTime(db, kit.now)).toBe(false);
});

test("forgetting a bot counts its messages but not Usage tracker writes", async () => {
  const kit = seeded(0);
  await call(kit, 7);
  kit.hub.db.conn.run("INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, data) VALUES ('devbox', 'old', 1, 0, '{}')");
  expect(store(kit.hub).machineProjectForget({ machineId: "devbox", projectId: "old" })).toBe(1);
});

test("usage counts partial weeks exactly and credits agents to orders from the previous period", async () => {
  const kit = seeded(0);
  const tz = "Asia/Kathmandu";
  const { since, prevSince, until } = period({ now: kit.now, days: 30, tz });
  const insert = kit.hub.db.conn.query(
    `INSERT INTO usage_facts(kind, key, machine_id, project_id, at_ms, person_id, workstream_id) VALUES (?, ?, 'devbox', 'app', ?, ?, ?)`,
  );
  insert.run("order", "W1", prevSince, "p_maya", "W1");
  insert.run("order", "W2", since - 1, "p_tom", "W2");
  insert.run("agent", "T1", since, null, "W1");
  insert.run("agent", "T2", since + 1, null, "W1");
  insert.run("agent", "T3", since + 2, null, "W2");
  for (const at of [prevSince - 1, since - 1, since, since + 1, until - 1, until]) insert.run("message", String(at), at, "p_maya", null);
  const result = await call(kit, 30, tz);
  expect(result.previous).toMatchObject({ orders: 2, messages: 1, agents: 0 });
  expect(result.total).toMatchObject({ orders: 0, messages: 3, agents: 3 });
  expect(result.members.find((member) => member.person.personId === "p_maya")?.counts).toMatchObject({ agents: 2, messages: 3 });
  expect(result.members.find((member) => member.person.personId === "p_tom")?.counts.agents).toBe(1);
  for (const at of [since, since + 7 * 86_400_000, until - 1, until]) insert.run("order", String(at), at, "p_maya", null);
  const { days } = await call(kit, 30, tz);
  expect(days.filter((day) => day.orders).map((day) => day.date)).toEqual([days[0]!.date, days[7]!.date, days[29]!.date]);
  expect(days[29]!.orders).toBe(1);
});

test("Usage keeps live counters, time and folded history current across page reads and the minute loop", async () => {
  const kit = seeded(0);
  const db = kit.hub.db.conn;
  const first = await call(kit, 90);
  expect(first.now.queued).toBe(2);
  db.run("UPDATE tasks SET state = 'running' WHERE state = 'queued'");
  db.run("INSERT INTO requests (n, project_key, kind, state, created_ms, data) VALUES (1, 'devbox/app', 'approval', 'open', 1000, '{}')");
  expect((await call(kit, 90)).now).toEqual({ queued: 0, running: 2, waiting: 1 });
  db.query("INSERT INTO time_rollups (day, scope, scope_id, cat, kind, ms, n) VALUES (?, 'fleet', '', 0, 2, 900, 1)").run(Math.floor(kit.now / 86_400_000) - 1);
  expect((await call(kit, 90)).total).toEqual({ ...first.total, agentMs: first.total.agentMs + 900 });
  db.query("UPDATE tasks SET state = 'failed', ended_at = ? WHERE state = 'running'").run(new Date(kit.now - 1000).toISOString());
  expect(catchUp(kit.hub, "loop")).toBe(false);
  expect((await call(kit, 90)).total.failed).toBe(first.total.failed + 2);
  db.run("UPDATE tasks SET state = 'queued' WHERE state = 'failed'");
  expect((await call(kit, 90)).total.failed).toBe(first.total.failed);
});

test("Usage refreshes recent facts without missing backfills, replacements or orders attributed late", async () => {
  const kit = seeded(0);
  const db = kit.hub.db.conn;
  const read = () => call(kit, 90, "Asia/Kathmandu");
  const day = 86_400_000;
  const midnight = Math.floor(kit.now / day) * day;
  const insert = db.query(
    `INSERT OR REPLACE INTO usage_facts(kind, key, machine_id, project_id, at_ms, person_id, workstream_id) VALUES (?, ?, 'devbox', 'app', ?, ?, ?)`,
  );
  insert.run("message", "old", midnight - 1, "p_maya", null);
  insert.run("agent", "early", midnight - day, null, "late");
  db.query("INSERT INTO time_rollups (day, scope, scope_id, cat, kind, ms, n) VALUES (?, 'order', 'late', 0, 2, 900, 1)").run(midnight / day - 1);
  const first = await read();
  insert.run("message", "today", midnight, "p_tom", null);
  insert.run("message", "future", kit.now, "p_maya", null);
  expect((await read()).total.messages).toBe(first.total.messages + 1);
  kit.clock.advance(1);
  expect((await read()).total.messages).toBe(first.total.messages + 2);
  insert.run("message", "old", midnight + 1, "p_tom", null);
  expect((await read()).members.find((member) => member.person.personId === "p_tom")?.counts.messages).toBe(2);
  insert.run("message", "backfill", midnight - day, "p_maya", null);
  expect((await read()).total.messages).toBe(first.total.messages + 3);
  insert.run("order", "late", midnight, "p_tom", "late");
  expect((await read()).members.find((member) => member.person.personId === "p_tom")?.counts).toMatchObject({ agents: 1, agentMs: 900 });
  db.run("UPDATE time_rollups SET ms = 1000 WHERE scope_id = 'late'");
  expect((await read()).members.find((member) => member.person.personId === "p_tom")?.counts.agentMs).toBe(1000);
  kit.clock.ms = midnight + day + 1;
  insert.run("message", "tomorrow", midnight + day, "p_tom", null);
  expect((await read()).total.messages).toBe(first.total.messages + 4);
  db.run("DELETE FROM usage_facts WHERE key = 'today'");
  expect((await read()).total.messages).toBe(first.total.messages + 3);
});

test("Usage reconciles a stopped order, its corrected timestamp and a reopen", async () => {
  const kit = seeded(0);
  const db = kit.hub.db.conn;
  const before = await call(kit, 7);
  db.query(`INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (123, 'devbox', 'app', 'open', ?)`)
    .run(JSON.stringify({ workstreamId: "W123", createdAt: new Date(kit.now - 2000).toISOString(), updatedAt: new Date(kit.now - 1000).toISOString() }));
  expect((await call(kit, 7)).total.orders).toBe(before.total.orders + 1);
  db.run("UPDATE workstreams SET state = 'stopped' WHERE n = 123");
  expect((await call(kit, 7)).total.failed).toBe(before.total.failed + 1);
  db.query("UPDATE workstreams SET data = json_set(data, '$.updatedAt', ?) WHERE n = 123").run(new Date(kit.now - 8 * 86_400_000).toISOString());
  expect((await call(kit, 7)).previous.failed).toBe(before.previous.failed + 1);
  db.run("UPDATE workstreams SET state = 'open' WHERE n = 123");
  expect((await call(kit, 7)).previous.failed).toBe(before.previous.failed);
});

test("owners and admins read everyone's; a member's own device reads their own counts and nobody else's", async () => {
  const kit = seeded(5);
  const read = (key: Parameters<typeof kit.call>[0]) => kit.call<WorkspaceUsageOutput>(key, "workspace_usage", { days: 7, tz: "UTC" });
  const admin = kit.device([{ role: "admin", machines: "*" }], "p_tom", "tom");
  const all = await read(admin);
  expect(all.members.length).toBeGreaterThan(1);
  // Whatever its grants, a member's device gets their own.
  const member = kit.device([{ role: "admin", machines: "*" }], "p_priya", "priya");
  const own = await read(member);
  const mine = all.members.find((m) => m.person.personId === "p_priya");
  expect(mine).toBeDefined();
  expect(own.members).toEqual(mine === undefined ? [] : [mine]);
  expect(own.total).toEqual(own.members[0]!.counts);
  expect(own).toMatchObject({ bots: [], days: [], now: { queued: 0, running: 0, waiting: 0 } });
  for (const everyones of ["models", "work", "review", "keyFallbacks", "missingTokenRuns", "billedSince"]) expect(own).not.toHaveProperty(everyones);
  for (const other of all.members.filter((m) => m.person.personId !== "p_priya")) expect(JSON.stringify(own)).not.toContain(other.person.name);
  expect((await refusal(kit.call(kit.agent(), "workspace_usage", { days: 7, tz: "UTC" }))).code).toBe("forbidden");
  // An admin made a member loses the rest at once.
  kit.hub.db.conn.run("UPDATE people SET role = 'member' WHERE person_id = 'p_tom'");
  expect((await read(admin)).members.map((m) => m.person.personId)).toEqual(["p_tom"]);
});

test("workspace_usage reports per-lane Review cost across Claude, Google Antigravity and OpenAI, excluding non-review runs", async () => {
  const kit = seeded(7);
  const t = kit.now - 3_600_000;
  const addRun = (key: string, role: string, profile: string, ms: number, extra: Record<string, unknown>) =>
    kit.hub.db.conn
      .query(
        `INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, excl_ms, lane, role, profile, status, extra)
         VALUES ('n:devbox', ?, 1, 0, ?, ?, 0, 'thread:devbox/s', ?, ?, 0, ?)`,
      )
      .run(key, t, t + ms, role, profile, JSON.stringify(extra));

  // Claude review run with runner-reported costUsd.
  addRun("rev-claude-1", "reviewer", "high", 90_000, {
    model: "claude-opus-5-5",
    inputTokens: 10_000,
    cacheReadTokens: 40_000,
    cacheWriteTokens: 2_000,
    runOutputTokens: 1_500,
    costUsd: 0.145,
  });
  // Google Antigravity review run with token-estimated cost (uncached inputTokens separate from cacheReadTokens).
  addRun("rev-google-1", "reviewer", "auto:gemini-4-neon:high", 60_000, {
    model: "gemini-4-neon",
    inputTokens: 20_000,
    cacheReadTokens: 40_000,
    cacheWriteTokens: 0,
    runOutputTokens: 3_000,
  });
  // OpenAI codex review run with token-estimated cost (inputTokens includes cached tokens — must not double-charge!).
  addRun("rev-openai-1", "reviewer", "auto:gpt-6.2-sol:high", 45_000, {
    model: "gpt-6.2-sol",
    inputTokens: 60_000,
    cacheReadTokens: 50_000,
    cacheWriteTokens: 10_000,
    runOutputTokens: 1_000,
  });
  // Non-reviewer run must never show up under Review.
  addRun("impl-1", "implementer", "high", 120_000, {
    model: "claude-opus-5-5",
    inputTokens: 50_000,
    runOutputTokens: 5_000,
    costUsd: 1.5,
  });

  const out = await call(kit, 7);
  expect(out.review).toBeDefined();
  expect(out.review!.runs).toBe(3);
  expect(out.review!.agentMs).toBe(195_000);
  expect(out.review!.estimated).toBe(true);
  expect(out.review!.lanes).toEqual([
    {
      agentMs: 90_000,
      company: "claude",
      companyName: "Claude",
      costUsd: 0.145,
      inputTokens: 52_000,
      model: "claude-opus-5-5",
      modelName: "Opus 5.5",
      outputTokens: 1_500,
      runs: 1,
    },
    {
      agentMs: 60_000,
      company: "google",
      companyName: "Google Antigravity",
      costUsd: 0.111,
      estimated: true,
      inputTokens: 60_000,
      model: "gemini-4-neon",
      modelName: "Gemini 4 Neon",
      outputTokens: 3_000,
      runs: 1,
    },
    {
      agentMs: 45_000,
      company: "openai",
      companyName: "OpenAI",
      costUsd: 0.04,
      estimated: true,
      inputTokens: 60_000,
      model: "gpt-6.2-sol",
      modelName: "GPT-6.2 Sol",
      outputTokens: 1_000,
      runs: 1,
    },
  ]);
  expect(out.review!.costUsd).toBe(0.296);
  kit.hub.db.conn.query("UPDATE time_spans SET extra = json_set(extra, '$.costUsd', 0.245) WHERE src_key = 'rev-claude-1'").run();
  expect((await call(kit, 7)).review!.costUsd).toBe(0.396);
});

test("a review on an added endpoint costs what the endpoint publishes, or says it has no price", async () => {
  const kit = seeded(0);
  const at = new Date(kit.now).toISOString();
  const s = connections(kit.hub);
  for (const [id, name, price] of [["aaaaaaaa", "Acme", { input: 1, output: 4, cacheRead: 0.1 }], ["bbbbbbbb", "Bolt", undefined]] as const) {
    s.put({ id, name, address: "https://models.example.com/v1", kinds: ["chat"], keyHeader: "bearer", hasKey: false, sealedOn: [], testedAt: at, updatedAt: at }, { personId: "p_maya", name: "Maya" });
    s.putModels(id, [{ id: "openai/gpt-6.2-sol", facts: { id: "openai/gpt-6.2-sol", ...(price ? { price } : {}) }, typed: false, gone: false, enabled: true }], at);
    kit.hub.db.conn
      .query("INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, excl_ms, lane, role, profile, status, extra) VALUES ('n:devbox', ?, 1, 0, ?, ?, 0, 'thread:devbox/s', 'reviewer', 'high', 0, ?)")
      .run(id, kit.now - 60_000, kit.now - 30_000, JSON.stringify({ model: `@${id}/openai/gpt-6.2-sol`, inputTokens: 100_000, cacheReadTokens: 100_000, runOutputTokens: 10_000, ...(price ? { costUsd: 0.15 } : {}) }));
  }
  const review = (await call(kit, 7)).review!;
  const lanes = Object.fromEntries(review.lanes.map((l) => [l.companyName, l]));
  expect(lanes.Acme).toMatchObject({ company: "@aaaaaaaa", modelName: "openai/gpt-6.2-sol", costUsd: 0.15, inputTokens: 200_000 });
  expect(lanes.Acme).not.toHaveProperty("noPrice");
  expect(lanes.Bolt).toMatchObject({ company: "@bbbbbbbb", costUsd: 0, noPrice: true });
  expect(review.costUsd).toBe(0.15);
});

test("a run that reports it cost nothing has a price: only one with no cost at all marks its model as missing one", () => {
  const run = (costUsd?: number) => ({ ms: 20, extra: JSON.stringify({ model: "@bbbbbbbb/m", inputTokens: 100, runOutputTokens: 20, ...(costUsd === undefined ? {} : { costUsd }) }) }) as Parameters<typeof reviewUsage>[0][number];
  const lane = (...costs: (number | undefined)[]) => reviewUsage(costs.map(run), () => ({ company: "@bbbbbbbb", companyName: "Bolt", modelName: "m" }))!.lanes[0]!;
  expect(lane(0)).toMatchObject({ costUsd: 0, runs: 1 });
  expect(lane(0)).not.toHaveProperty("noPrice");
  expect(lane(0, 0.25)).toMatchObject({ costUsd: 0.25, runs: 2 });
  expect(lane(0, 0.25)).not.toHaveProperty("noPrice");
  expect(lane(0.25, undefined)).toMatchObject({ costUsd: 0.25, noPrice: true });
});

test("a review that says no model is of an unknown one, with no price", () => {
  const review = reviewUsage([{ model: null, profile: "high", ms: 20, extra: JSON.stringify({ inputTokens: 100, runOutputTokens: 20 }) }])!;
  expect(review.lanes).toMatchObject([{ modelName: "Unknown model", companyName: "Unknown", costUsd: 0, noPrice: true, inputTokens: 100, outputTokens: 20 }]);
});

test("a run whose cost its endpoint left unknown isn't priced from the tokens it did tell, also where the model has a price", () => {
  const lane = (...extras: object[]) =>
    reviewUsage(extras.map((e) => ({ ms: 20, extra: JSON.stringify({ model: "@aaaaaaaa/m", ...e }) }) as Parameters<typeof reviewUsage>[0][number]), () => ({ company: "@aaaaaaaa", companyName: "Acme", modelName: "m", price: { input: 1, output: 10 } }))!.lanes[0]!;
  const told = { inputTokens: 100_000, runOutputTokens: 1_000 };
  expect(lane(told)).toMatchObject({ costUsd: 0, noPrice: true, inputTokens: 100_000, outputTokens: 1_000 });
  expect(lane(told)).not.toHaveProperty("estimated");
  expect(lane({ ...told, costUsd: 0.25 }, told)).toMatchObject({ costUsd: 0.25, noPrice: true });
  // One the model answered without telling its tokens is as unknown; one that says it cost nothing isn't.
  const untold = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, runOutputTokens: 0 };
  expect(lane(untold)).toMatchObject({ costUsd: 0, noPrice: true, inputTokens: 0 });
  expect(lane({ ...untold, costUsd: 0 })).not.toHaveProperty("noPrice");
  // One that failed before the model answered used nothing.
  expect(lane({ ...told, costUsd: 0.25 }, {})).not.toHaveProperty("noPrice");
});

test("review totals survive new counts but expire at local midnight and include runs once their start passes", async () => {
  const kit = seeded(0);
  const tz = "Asia/Kathmandu";
  const db = kit.hub.db.conn;
  const { since, end } = period({ now: kit.now, days: 7, tz });
  const insert = db.query(`INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, lane, role, status)
    VALUES ('n:devbox', ?, 1, 2, ?, ?, 'thread:devbox/s', 'reviewer', 0)`);
  insert.run("old", since, since + 100);
  const read = () => call(kit, 7, tz);
  expect((await read()).review?.agentMs).toBe(100);
  db.query("INSERT INTO usage_facts(kind, key, machine_id, project_id, at_ms) VALUES ('message', 'new', 'devbox', 'app', ?)").run(kit.now - 1);
  const updated = await read();
  expect(updated.review?.agentMs).toBe(100);
  expect(updated.total.messages).toBe(1);
  kit.clock.ms = end;
  expect((await read()).review).toBeUndefined();
  insert.run("current", end, end + 200);
  insert.run("future", end + 500, end + 800);
  kit.clock.advance(500);
  expect((await read()).review?.agentMs).toBe(200);
  kit.clock.advance(500);
  expect((await read()).review?.agentMs).toBe(500);
});

test("workspace_usage cache invalidates when a merge is reclassified in place", async () => {
  const { hub, clock, call: rpc, device } = testHub();
  const admin = device([{ role: "admin", machines: "*" }]);
  const merged = async (days: 7 | 30) => (await rpc<WorkspaceUsageOutput>(admin, "workspace_usage", { days, tz: "UTC" })).total.merged;
  const put = (def: string | undefined) => {
    const row = landed(hub.db, false, { repo: "a/b", prNumber: 1, head: "fleetd/example", base: "feature" }, clock.now() - 5_000, ["m", "p"], def);
    expect(row).toBeDefined();
    upsertMerge(hub.db.conn, row!);
  };
  put(undefined);
  expect(await merged(7)).toBe(1);
  put("main");
  expect(await merged(7)).toBe(0);
  expect(await merged(30)).toBe(0);
});

test("a merge's repo is kept under its own git host, so its figures never wait on GitHub's sign-in", () => {
  const { hub, clock } = testHub();
  for (const repo of ["acme/web", "git.cafe/acme/web"]) events(hub).append({ type: "pr.merged", at: new Date(clock.now()).toISOString(), summary: "merged", data: { repo, prNumber: 1, mergedAt: new Date(clock.now()).toISOString() } });
  projectMerges(hub);
  expect(hub.db.conn.query("SELECT repo, host FROM metric_repos ORDER BY repo").all()).toEqual([
    { repo: "git.cafe/acme/web", host: "git" },
    { repo: "github.com/acme/web", host: "github" },
  ]);
});

test("workspace_usage invalidates historical week caches on backfill, replace, span close, and external connection writes", async () => {
  const kit = seeded(35);
  const db = kit.hub.db.conn;
  const before90 = await call(kit, 90);
  const oldAt = kit.now - 20 * 86_400_000;

  // Backfill a historical usage_facts row (older than current week) -> dirty week recomputed.
  db.query("INSERT INTO usage_facts(kind, key, machine_id, project_id, person_id, at_ms) VALUES ('message', 'hist-bf-1', 'devbox', 'prj-storefront', 'p_maya', ?)").run(oldAt);
  const afterBackfill = await call(kit, 90);
  expect(afterBackfill.total.messages).toBe(before90.total.messages + 1);

  // INSERT OR REPLACE mutates an existing historical fact's person_id -> weekCache + perDayHistory invalidate.
  db.query("INSERT OR REPLACE INTO usage_facts(kind, key, machine_id, project_id, person_id, at_ms) VALUES ('message', 'hist-bf-1', 'devbox', 'prj-storefront', 'p_leo', ?)").run(oldAt);
  const afterReplace = await call(kit, 90);
  const mayaBefore = afterBackfill.members.find((m) => m.person.personId === "p_maya")?.counts.messages ?? 0;
  const mayaAfter = afterReplace.members.find((m) => m.person.personId === "p_maya")?.counts.messages ?? 0;
  expect(mayaAfter).toBe(mayaBefore - 1);

  // Writer span close does not dirty review totals; reviewer span close updates review.agentMs immediately,
  // and time_rollups updates invalidate total.agentMs immediately.
  db.query(
    `INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, lane, machine_id, project_id, role, status)
     VALUES ('n:devbox', 'w-open', 1, 2, ?, NULL, 'thread:devbox/w', 'devbox', 'prj-storefront', 'writer', 0)`,
  ).run(kit.now - 5_000);
  db.query(
    `INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, lane, machine_id, project_id, role, status)
     VALUES ('n:devbox', 'r-open', 1, 2, ?, NULL, 'thread:devbox/r', 'devbox', 'prj-storefront', 'reviewer', 0)`,
  ).run(kit.now - 4_000);
  const withOpen = await call(kit, 7);
  db.query("UPDATE time_spans SET end_ms = start_ms + 1_234 WHERE src_key = 'w-open'").run();
  const afterWriterClose = await call(kit, 7);
  expect(afterWriterClose.review?.agentMs ?? 0).toBe(withOpen.review?.agentMs ?? 0);

  db.query("UPDATE time_spans SET end_ms = start_ms + 2_345 WHERE src_key = 'r-open'").run();
  const afterRevClose = await call(kit, 7);
  expect(afterRevClose.review?.agentMs).toBe((afterWriterClose.review?.agentMs ?? 0) + 2_345);

  const today = Math.floor(kit.now / 86_400_000);
  db.query(
    `INSERT INTO time_rollups (day, scope, scope_id, cat, kind, ms, n) VALUES (?, 'fleet', '', 2, 2, 1234, 1)
     ON CONFLICT(day, scope, scope_id, cat, kind) DO UPDATE SET ms = ms + 1234`,
  ).run(today);
  const afterRollup = await call(kit, 7);
  expect(afterRollup.total.agentMs).toBe(withOpen.total.agentMs + 1_234);

  // External connection write invalidates via PRAGMA data_version.
  if (kit.hub.db.path) {
    const other = new Database(kit.hub.db.path);
    try {
      other.query("INSERT INTO usage_facts(kind, key, machine_id, project_id, person_id, at_ms) VALUES ('message', 'ext-1', 'devbox', 'prj-storefront', 'p_maya', ?)").run(oldAt + 1_000);
      const afterExt = await call(kit, 90);
      expect(afterExt.total.messages).toBe(afterReplace.total.messages + 1);
    } finally {
      other.close();
    }
  }
});

/** A seeded workspace with an order of Tom's on the bot "storefront", its lead (thread "lead"), and runs as its machine sends them. */
function working() {
  const kit = seeded(0);
  const db = kit.hub.db.conn;
  const bot = { machineId: "devbox", projectId: "prj-storefront" };
  const at = kit.now - 3_600_000;
  const iso = new Date(at - 60_000).toISOString();
  db.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (901, 'devbox', 'prj-storefront', 'open', ?)").run(
    JSON.stringify({ workstreamId: "W901", projectRef: bot, createdAt: iso, updatedAt: iso, startedBy: { personId: "p_tom", name: "Tom" }, source: { by: "lead:devbox/x" } }),
  );
  const task = (n: number, thread: string, kind: string, machine = "devbox") => {
    db.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (?, 'devbox', 'prj-storefront', 'W901', 'done', ?)").run(
      n,
      JSON.stringify({ taskId: `T${n}`, workstreamId: "W901", projectRef: bot, kind, createdAt: iso, threadId: thread }),
    );
    db.query("INSERT OR REPLACE INTO task_threads (machine_id, thread_id, n) VALUES (?, ?, ?)").run(machine, thread, n);
  };
  db.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'prj-storefront', 'lead', '', 1)");
  const run = (thread: string, id: string, extra: SpanExtra, startMs = at, machine = "devbox") =>
    kit.hub.db.transaction((c) =>
      ingestNode(c, machine, 0, [{ key: `run/${id}`, kind: "run", sessionId: thread as never, runId: id, startMs, endMs: startMs + 60_000, status: "ok", extra }]),
    );
  return { ...kit, db, bot, at, task, run };
}
const someTokens = { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, runOutputTokens: 100_000 };

test("Usage counts the tokens of leads, agents and reviews, for each their bot, person and kind of work", async () => {
  const kit = working();
  kit.task(901, "writer", "write");
  kit.task(902, "reviewer", "review");
  // An agent on another machine than its bot's.
  kit.task(903, "far", "read", "devbox-2");
  kit.db.query("INSERT INTO time_lead_runs (machine_id, thread_id, run_id, workstream_id, n, at_ms) VALUES ('devbox', 'lead', 'l1', 'W901', 1, ?)").run(kit.at);
  kit.db.query("INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, data) VALUES ('devbox', 'prj-storefront', 1, ?, ?)").run(
    kit.at + 100_000,
    JSON.stringify({ author: "human", person: { personId: "p_maya", name: "Maya" } }),
  );
  kit.run("lead", "l1", { model: "claude-opus-5-6", ...someTokens, costUsd: 5, paid: "key" });
  // A turn with no order: for who wrote to the lead.
  kit.run("lead", "l2", { model: "claude-opus-5-6", ...someTokens, costUsd: 1, paid: "key" }, kit.at + 120_000);
  kit.run("writer", "w1", { model: "claude-opus-5-6", ...someTokens, paid: "plan" });
  kit.run("reviewer", "r1", { model: "gemini-4-neon", ...someTokens, costUsd: 0.5, paid: "key" });
  kit.run("far", "f1", { model: "some-new-model", ...someTokens }, kit.at, "devbox-2");

  const out = await call(kit, 7);
  // Opus 5.6's own rates: a million in at $4, 100,000 out at $20.
  expect(out.total.tokens).toEqual({
    runs: 5, runMs: 300_000, inputTokens: 5_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500_000,
    valueUsd: 12.5, billedUsd: 6.5, estimated: true, unpricedTokens: 1_100_000,
  });
  expect(out.previous.tokens).toBeUndefined();
  expect(out.tokensSince).toBe(new Date(Math.floor(kit.at / 900_000) * 900_000).toISOString());
  expect(out.work?.map((w) => [w.kind, w.tokens.runs, w.tokens.valueUsd])).toEqual([["agent", 2, 6], ["lead", 2, 6], ["review", 1, 0.5]]);
  expect(out.models?.map((m) => [m.modelName, m.tokens.runs, m.tokens.valueUsd])).toEqual([["Opus 5.6", 3, 12], ["Gemini 4 Neon", 1, 0.5], ["some-new-model", 1, 0]]);
  expect(out.bots.map((b) => [b.name, b.counts.tokens?.runs])).toEqual([["storefront", 5]]);
  const of = (id: string) => out.members.find((m) => m.person.personId === id)?.counts.tokens;
  expect(of("p_tom")).toMatchObject({ runs: 4, valueUsd: 11.5 });
  expect(of("p_maya")).toMatchObject({ runs: 1, valueUsd: 1 });
  expect(out.unattributed.tokens?.runs).toBe(0);
  expect(out.days.reduce((n, d) => n + (d.tokens?.runs ?? 0), 0)).toBe(5);
});

test.each(["devbox", "devbox-2"])("a lead's turn for an order counts for who started it, the bot on devbox and its lead on %s", async (machine) => {
  const kit = working();
  kit.db.query("UPDATE leads SET thread_machine = ? WHERE thread_id = 'lead'").run(machine);
  const at = new Date(kit.at).toISOString();
  events(kit.hub).append({ ...kit.bot, threadId: "lead", type: "lead.woken", summary: "", at, data: { triggers: ["order"], firstTriggerAt: at, workstreamIds: ["W901"] } });
  while (projectSome(kit.hub, 1_000));
  kit.run("lead", "l1", { model: "claude-opus-5-6", ...someTokens }, kit.at + 1_000, machine);
  const out = await call(kit, 7);
  expect(out.members.find((m) => m.person.personId === "p_tom")?.counts.tokens?.runs).toBe(1);
  expect(out.unattributed.tokens?.runs).toBe(0);
});

test("a run sent again, after a restart or a fold, counts once; an open one when it ends", async () => {
  const kit = working();
  kit.task(901, "writer", "write");
  const extra = { model: "gpt-6.3-astra", ...someTokens };
  kit.run("writer", "w1", extra);
  kit.run("writer", "w1", extra);
  const runs = async () => (await call(kit, 7)).total.tokens?.runs;
  expect(await runs()).toBe(1);
  kit.run("writer", "w1", { ...extra, inputTokens: 9 });
  expect(await runs()).toBe(1);
  const open = { src: "n:devbox", srcKey: "run/w2", kind: "run" as const, startMs: kit.at, ids: { machineId: "devbox", threadId: "writer" }, lane: "thread:devbox/writer", status: "ok" as const };
  kit.hub.db.transaction((c) => write(c, open));
  expect(await runs()).toBe(1);
  kit.hub.db.transaction((c) => write(c, { ...open, endMs: kit.at + 5, extra }));
  expect(await runs()).toBe(2);
  // Spans go after 30 days, their sums stay.
  kit.db.run("DELETE FROM time_spans");
  kit.clock.advance(1);
  expect(await runs()).toBe(2);
});

test("runs recorded before the sums existed are added up, more than a batch of them", async () => {
  const kit = working();
  kit.db.query(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 4500)
    INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, lane, machine_id, project_id, thread_id, role, status, extra)
    SELECT 'n:devbox', 'old/' || n, 1, 0, ?1 - n * 1000, ?1 - n * 1000 + 10, 'thread:devbox/lead', 'devbox', 'prj-storefront', 'lead', 'lead', 0, ?2 FROM rows`)
    .run(kit.at, JSON.stringify({ model: "claude-opus-5-6", inputTokens: 10, runOutputTokens: 1 }));
  // The migration's own line.
  kit.db.run(MIGRATIONS.find((m) => m.name.endsWith("_usage_tokens"))!.sql.split("\n").find((l) => l.startsWith("INSERT INTO usage_runs_new"))!);
  expect((await call(kit, 7)).total.tokens).toMatchObject({ runs: 4500, inputTokens: 45_000, outputTokens: 4500 });
});

test("a run is on what its machine says it ran on; one whose machine doesn't say is in every figure but the keys'", async () => {
  const kit = working();
  const usage = { model: "claude-opus-5-6", inputTokens: 100 };
  // The thread is on the workspace's key by the time any of them is counted.
  new ClaudeAccountStore(kit.hub.db).setThreadAccountKey("devbox", "lead", "hub");
  kit.run("lead", "old", { ...usage, costUsd: 8 }, kit.at - 3 * 86_400_000);
  expect(await call(kit, 7)).not.toHaveProperty("billedSince");
  kit.run("lead", "limited", { ...usage, costUsd: 4, paid: "plan" });
  kit.run("lead", "retried", { ...usage, costUsd: 1, paid: "key" }, kit.at + 1);
  kit.run("lead", "older-machine", { ...usage, costUsd: 2 }, kit.at + 2);
  const out = await call(kit, 7);
  expect(out.total.tokens).toMatchObject({ runs: 4, valueUsd: 15, billedUsd: 1 });
  expect(out.billedSince).toBe(new Date(Math.floor(kit.at / 900_000) * 900_000).toISOString());
  expect(Date.parse(out.tokensSince!)).toBeLessThan(Date.parse(out.billedSince!));
});

test("a review is worth the same among the reviews alone as by kind of work", async () => {
  const kit = working();
  kit.task(901, "reviewer", "review");
  kit.db.run("INSERT INTO profiles (name, model, effort, fast, set_at) VALUES ('quick', 'gpt-6.3-astra', 'high', 1, '')");
  const all = { inputTokens: 300_000, cacheReadTokens: 0, cacheWriteTokens: 0, runOutputTokens: 0 };
  kit.run("reviewer", "long", { model: "gpt-6.3-astra", ...all, longInputTokens: 300_000 });
  kit.run("reviewer", "grok", { model: "grok-4.7", ...all });
  const same = async () => {
    kit.db.run("UPDATE time_spans SET role = 'reviewer' WHERE thread_id = 'reviewer'");
    const out = await call(kit, 7);
    const work = out.work!.find((w) => w.kind === "review")!;
    expect(out.review!.costUsd).toBe(work.tokens.valueUsd);
    expect(out.review!.lanes.find((l) => l.model === "grok-4.7")).toMatchObject({ costUsd: 0, noPrice: true });
    expect(work.models.map((m) => m.model).sort()).toEqual(out.review!.lanes.map((l) => l.model).sort());
    return work.tokens.valueUsd;
  };
  const standard = await same();
  expect(standard).toBeGreaterThan(estimateReviewCostUsd("gpt-6.3-astra", { ...all, outputTokens: 0 }).costUsd);
  // At its profile's Fast price.
  kit.run("reviewer", "fast", { model: "gpt-6.3-astra", ...all, longInputTokens: 300_000 }, kit.at + 1);
  kit.db.run("UPDATE time_spans SET profile = 'quick' WHERE src_key = 'run/fast'");
  expect(await same()).toBeCloseTo(standard * 3, 6);
  // From before spans named the model, on a profile called as its model was, and since removed.
  kit.run("reviewer", "old", { ...all, inputTokens: 1_000, cacheReadTokens: 600 });
  kit.db.run("UPDATE time_spans SET profile = 'gpt-6.2-sol' WHERE src_key LIKE '%/old'");
  await same();
  // OpenAI counts what was cached in the input.
  expect((await call(kit, 7)).review!.lanes.find((l) => l.model === "gpt-6.2-sol")).toMatchObject({ inputTokens: 1_000, estimated: true });
});
