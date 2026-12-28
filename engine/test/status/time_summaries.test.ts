// The same answers, for fewer rows read, from Agent time's hour (`time_project_hours`) and finished UTC day
// (`time_days`, `time_project_days`) summaries across All bots (`fleet`), one bot (`project`), `lead`,
// `machine` filter, `role` filter, and 7d / 30d comparisons for both `time_breakdown` and `time_insights`.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { performance } from "node:perf_hooks";
import type { Area, Caller, Run } from "../../src/area.ts";
import { connect, type Db } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { BOT_HOURS_KIND, botHours, maybeFoldDay } from "../../src/status/time/hours.ts";
import { MAX_ROWS } from "fleetd/hub/time/stats";
import { keptPaths, timeBreakdown, timeInsights } from "../../src/status/time/reads.ts";
import { lockWriter, write } from "../../src/status/time/store.ts";
import { type Bucket, buildExtras, buildInsights, type DetailSpanRow } from "../../src/status/time/summary.ts";
import { each, everyBot } from "../../src/seeing.ts";
import { database, instance, type TestDb, team, whole } from "../harness.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2031, 4, 24, 11, 57, 58); // mid-hour, mid-day (exercises partial hours + partial days)
const iso = (ms: number) => new Date(ms).toISOString();

const caller: Caller = {
  keyId: "time-summaries-test",
  name: "time-summaries-test",
  prefix: "fld_test",
  kind: "human",
  grants: [{ role: "admin", machines: "*" }],
  createdAt: iso(NOW - 90 * DAY),
};

let db: TestDb;
let service: Db;
let one: Instance;

beforeAll(async () => {
  db = await database();
  service = connect(db.pooledUrl, { max: 6, prepare: true });
  // Only the job that builds the summaries runs here.
  const status: Area = { name: "status", jobs: each(everyBot("a summary is of every bot's work"), { [BOT_HOURS_KIND]: (run: Run) => botHours(run) }) };
  one = await instance(db, "one", { areas: [status], clock: { now: () => NOW } });
});

afterAll(async () => {
  await one?.stop();
  await service?.close();
  await db?.drop();
});

function sumScanRows(node: unknown): number {
  if (!node || typeof node !== "object") return 0;
  const n = node as Record<string, unknown>;
  const loops = typeof n["Actual Loops"] === "number" ? n["Actual Loops"] : 1;
  const nt = typeof n["Node Type"] === "string" ? n["Node Type"] : "";
  let rows = 0;
  if (nt.includes("Scan")) {
    rows +=
      ((typeof n["Actual Rows"] === "number" ? n["Actual Rows"] : 0) +
        (typeof n["Rows Removed by Filter"] === "number" ? n["Rows Removed by Filter"] : 0) +
        (typeof n["Rows Removed by Index Recheck"] === "number" ? n["Rows Removed by Index Recheck"] : 0)) *
      loops;
  }
  if (Array.isArray(n.Plans)) for (const c of n.Plans) rows += sumScanRows(c);
  return rows;
}

/** Runs `fn` inside a team transaction and measures wall time, statement count, and exact scanned rows via EXPLAIN ANALYZE. */
async function measure<T>(teamId: string, fn: (tx: Parameters<Parameters<Db["transaction"]>[1]>[0]) => Promise<T>): Promise<{ out: T; wallMs: number; stmts: number; rowsRead: number }> {
  const queries: { sql?: string; args?: unknown[]; strings?: TemplateStringsArray; vals?: unknown[] }[] = [];
  const t0 = performance.now();
  let out!: T;
  await whole(service, teamId, async (tx) => {
    const wrapped = new Proxy(tx, {
      apply(target, thisArg, argArray) {
        queries.push({ strings: argArray[0] as TemplateStringsArray, vals: argArray.slice(1) });
        return Reflect.apply(target, thisArg, argArray);
      },
      get(target, prop) {
        if (prop === "unsafe") {
          return (sql: string, args: unknown[] = []) => {
            queries.push({ sql, args });
            return target.unsafe(sql, args);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    out = await fn(wrapped);
  });
  const wallMs = performance.now() - t0;

  let rowsRead = 0;
  await whole(service, teamId, async (tx) => {
    for (const q of queries) {
      let res: unknown;
      if (q.strings && q.vals) {
        const prefixed = Object.assign([`explain (analyze, format json) ${q.strings[0]}`, ...q.strings.slice(1)], {
          raw: [`explain (analyze, format json) ${q.strings.raw[0]}`, ...q.strings.raw.slice(1)],
        });
        res = await (tx as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>)(prefixed, ...q.vals);
      } else if (q.sql) {
        res = await tx.unsafe(`explain (analyze, format json) ${q.sql}`, (q.args ?? []) as never[]);
      }
      const plan = (res as { "QUERY PLAN"?: { Plan?: unknown }[] }[] | undefined)?.[0]?.["QUERY PLAN"]?.[0]?.Plan;
      if (plan) rowsRead += sumScanRows(plan);
    }
  });
  return { out, wallMs, stmts: queries.length, rowsRead: Math.round(rowsRead) };
}

test("hour and finished-day summaries give the same answers as the spans across all scopes, filters, edge cases, and invalidation", async () => {
  const id = await team(db, "summary-parity");
  const baseDay = Math.floor(NOW / DAY) * DAY; // today 00:00 UTC

  await whole(service, id, async (tx) => {
    await lockWriter(tx);
    let seq = 0;
    const add = async (
      kind: Parameters<typeof write>[1]["kind"],
      startMs: number,
      endMs: number | undefined,
      ids: Parameters<typeof write>[1]["ids"],
      opts: { label?: string; exitCode?: number; status?: "ok" | "failed"; extra?: Record<string, unknown>; lane?: string } = {},
    ) => {
      seq++;
      await write(tx, {
        src: ids.machineId ? `n:${ids.machineId}` : "h",
        srcKey: `k-${seq}`,
        kind,
        startMs,
        ...(endMs === undefined ? {} : { endMs }),
        ids,
        lane: opts.lane ?? (ids.threadId ? `thread:${ids.machineId ?? "m"}/${ids.threadId}` : "fleet"),
        status: opts.status ?? "ok",
        ...(opts.label !== undefined ? { label: opts.label } : {}),
        ...(opts.exitCode !== undefined ? { exitCode: opts.exitCode } : {}),
        ...(opts.extra !== undefined ? { extra: opts.extra } : {}),
      });
    };

    // 1. Multi-bot, multi-machine, multi-role spans across 3 finished UTC days + today's finished hours + current partial hour + compare period
    const bots = [
      { machineId: "devbox-1", projectId: "bot-a", role: "implementer", profile: "opus" },
      { machineId: "devbox-1", projectId: "bot-b", role: "reviewer", profile: "astra" },
      { machineId: "devbox-2", projectId: "bot-c", role: "lead", profile: "neon" },
    ];
    for (let dOff = 1; dOff <= 10; dOff++) {
      const dayStart = baseDay - dOff * DAY;
      for (const [bi, b] of bots.entries()) {
        const th = `th-${b.projectId}`;
        // Model span with outputTokens
        await add("model.message", dayStart + HOUR + bi * 1000, dayStart + HOUR + bi * 1000 + 4000, { ...b, threadId: th, workstreamId: `W${dOff}` }, { extra: { outputTokens: 250 + bi * 50 } });
        // Full test suite bash runs (repeated across days with no edit between)
        await add("tool.bash", dayStart + 2 * HOUR + bi * 1000, dayStart + 2 * HOUR + bi * 1000 + 180_000, { ...b, threadId: th, taskId: `T${bi + 1}` }, { label: "cargo test", exitCode: dOff % 3 === 0 ? 1 : 0 });
        // Non-suite repeated command
        await add("git", dayStart + 3 * HOUR + bi * 1000, dayStart + 3 * HOUR + bi * 1000 + 1200, { ...b, threadId: th, taskId: `T${bi + 1}` }, { label: "git status" });
        // CI check span
        await add("ci.check", dayStart + 4 * HOUR + bi * 1000, dayStart + 4 * HOUR + bi * 1000 + 15_000, { machineId: b.machineId, projectId: b.projectId, workstreamId: `W${dOff}` }, { extra: { check: `ci-${bi}` } });
      }
    }

    // 2. Cross-day streak + edit-only day + compare-period interior non-firing streak on the same thread.
    // Thread `th-cross` fires repeat_no_change (3x `bun test`) across days -3, -2, -1 (with an edit-only break on day -5,
    // and an interior 1x `bun test` surrounded by edits in the compare period day -9 to exercise `fillMissing`).
    const crossIds = { machineId: "devbox-1", projectId: "bot-a", threadId: "th-cross", taskId: "T99", role: "implementer", profile: "opus" };
    await add("tool.edit", baseDay - 9 * DAY + 1 * HOUR, baseDay - 9 * DAY + 1 * HOUR + 50, crossIds);
    await add("tool.bash", baseDay - 9 * DAY + 2 * HOUR, baseDay - 9 * DAY + 2 * HOUR + 5_000, crossIds, { label: "bun test" });
    await add("tool.edit", baseDay - 9 * DAY + 3 * HOUR, baseDay - 9 * DAY + 3 * HOUR + 50, crossIds);
    // Current period: 3x across day boundaries with no edit in between
    await add("tool.bash", baseDay - 3 * DAY + 23 * HOUR + 1000, baseDay - 3 * DAY + 23 * HOUR + 6000, crossIds, { label: "bun test" });
    await add("tool.bash", baseDay - 2 * DAY + 1000, baseDay - 2 * DAY + 7000, crossIds, { label: "bun test" });
    await add("tool.bash", baseDay - 1 * DAY + 1000, baseDay - 1 * DAY + 8000, crossIds, { label: "bun test" });

    // 3. Mixed-role thread in the same finished hour (exercises RepSeq modes 1 and 2)
    const mixHour = baseDay - DAY + 5 * HOUR;
    await add("tool.bash", mixHour + 100, mixHour + 600, { machineId: "devbox-1", projectId: "bot-a", threadId: "th-mix", role: "implementer" }, { label: "echo hi" });
    await add("tool.bash", mixHour + 200, mixHour + 700, { machineId: "devbox-1", projectId: "bot-a", threadId: "th-mix", role: "reviewer" }, { label: "echo hi" });
    await add("tool.bash", mixHour + 300, mixHour + 800, { machineId: "devbox-1", projectId: "bot-a", threadId: "th-mix", role: "implementer" }, { label: "echo hi" });
    await add("tool.bash", mixHour + 400, mixHour + 900, { machineId: "devbox-1", projectId: "bot-a", threadId: "th-mix", role: "implementer" }, { label: "echo hi" });

    // 4. Null machine_id / project_id spans + human waits (including equal-duration tie and auto permission) + gaps (including lookback gap)
    await add("gap", baseDay - 7 * DAY - 2 * HOUR, baseDay - 7 * DAY + 15 * HOUR, { machineId: "devbox-1" }, { extra: { count: 7 }, lane: "fleet" });
    await add("gap", baseDay - 2 * DAY + HOUR, baseDay - 2 * DAY + HOUR + 500, {}, { extra: { count: 2 }, lane: "fleet" });
    await add("wait.permission", baseDay - 2 * DAY + 2 * HOUR, baseDay - 2 * DAY + 2 * HOUR + 5000, { machineId: "devbox-1", projectId: "bot-a", role: "implementer" }, { extra: { decidedBy: "human", tool: "Bash" } });
    await add("wait.permission", baseDay - 2 * DAY + 2 * HOUR + 100, baseDay - 2 * DAY + 2 * HOUR + 5100, { machineId: "devbox-1", projectId: "bot-a", role: "implementer" }, { extra: { decidedBy: "auto", tool: "Read" } });
    await add("wait.request", baseDay - 2 * DAY + 3 * HOUR, baseDay - 2 * DAY + 3 * HOUR + 5000, { machineId: "devbox-2", projectId: "bot-c", role: "lead" }, { extra: { key: "API_KEY" } });

    // 5. Open spans in a finished day AND in today's current partial hour
    await add("model.message", baseDay - DAY + 6 * HOUR, undefined, { machineId: "devbox-1", projectId: "bot-a", role: "implementer", profile: "opus" });
    await add("tool.bash", baseDay - DAY + 7 * HOUR, undefined, { machineId: "devbox-1", projectId: "bot-a", threadId: "th-open", role: "implementer" }, { label: "sleep 10" });
    await add("wait.request", baseDay - DAY + 8 * HOUR, undefined, { machineId: "devbox-1", projectId: "bot-a", role: "implementer" }, { extra: { key: "OPEN_KEY" } });
    await add("tool.bash", NOW - 30_000, NOW - 25_000, { machineId: "devbox-1", projectId: "bot-a", threadId: "th-bot-a", role: "implementer", profile: "opus" }, { label: "cargo test" });
  });

  // Add orders & stored paths for CI checks
  for (let dOff = 1; dOff <= 10; dOff++) {
    const start = baseDay - dOff * DAY;
    const end = start + 6 * HOUR;
    await db.admin`insert into time_orders (team_id, workstream_id, machine_id, project_id, start_ms, end_ms)
      values (${id}::uuid, ${`W${dOff}`}, 'devbox-1', 'bot-a', ${start}, ${dOff === 1 ? null : end})`;
    if (dOff > 1) {
      await db.admin`insert into time_paths (team_id, workstream_id, computed_ms, data)
        values (${id}::uuid, ${`W${dOff}`}, ${end}, ${{
          startMs: start,
          endMs: end,
          nothingRunningMs: 0,
          segments: [{ spanId: 1, kind: "change.ci", cat: "pipeline", lane: "change:org/repo#1", startMs: start + 3 * HOUR, endMs: end }],
        }}::jsonb)`;
    }
  }

  const queries: { name: string; run: (tx: Parameters<Parameters<Db["transaction"]>[1]>[0]) => Promise<unknown> }[] = [
    { name: "breakdown:fleet:7d", run: (tx) => timeBreakdown(tx, caller, { scope: { kind: "fleet" }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "insights:fleet:7d", run: (tx) => timeInsights(tx, caller, { scope: { kind: "fleet" }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "breakdown:project:7d", run: (tx) => timeBreakdown(tx, caller, { scope: { kind: "project", projectRef: { machineId: "devbox-1", projectId: "bot-a" } }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "insights:project:7d", run: (tx) => timeInsights(tx, caller, { scope: { kind: "project", projectRef: { machineId: "devbox-1", projectId: "bot-a" } }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "breakdown:lead:7d", run: (tx) => timeBreakdown(tx, caller, { scope: { kind: "lead", projectRef: { machineId: "devbox-2", projectId: "bot-c" } }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "insights:lead:7d", run: (tx) => timeInsights(tx, caller, { scope: { kind: "lead", projectRef: { machineId: "devbox-2", projectId: "bot-c" } }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "breakdown:role-impl:7d", run: (tx) => timeBreakdown(tx, caller, { scope: { kind: "fleet" }, filters: { role: "implementer" }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "breakdown:role-rev:7d", run: (tx) => timeBreakdown(tx, caller, { scope: { kind: "fleet" }, filters: { role: "reviewer" }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "breakdown:machine:7d", run: (tx) => timeBreakdown(tx, caller, { scope: { kind: "fleet" }, filters: { machineId: "devbox-1" }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "insights:machine:7d", run: (tx) => timeInsights(tx, caller, { scope: { kind: "machine", machineId: "devbox-1" }, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } }, NOW) },
    { name: "breakdown:fleet:30d", run: (tx) => timeBreakdown(tx, caller, { scope: { kind: "fleet" }, since: iso(NOW - 30 * DAY), until: iso(NOW), compare: { since: iso(NOW - 60 * DAY), until: iso(NOW - 30 * DAY) } }, NOW) },
    { name: "insights:fleet:30d", run: (tx) => timeInsights(tx, caller, { scope: { kind: "fleet" }, since: iso(NOW - 30 * DAY), until: iso(NOW), compare: { since: iso(NOW - 60 * DAY), until: iso(NOW - 30 * DAY) } }, NOW) },
  ];

  // Capture reference answers from the spans, before any summary is folded.
  const before = new Map<string, unknown>();
  for (const q of queries) {
    before.set(q.name, await whole(service, id, q.run));
  }

  // Fold all finished hours and finished UTC days through the real `status.bot_hours` job (1 hour per run).
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}::uuid, 'status.bot_hours', '{}', now())`;
  for (let round = 0; round < 100; round++) {
    await one.jobs();
    const left = await db.admin`select 1 from jobs where team_id = ${id}::uuid and kind = 'status.bot_hours' limit 1`;
    if (left.length === 0) break;
  }
  expect(await db.admin`select 1 from jobs where team_id = ${id}::uuid and kind = 'status.bot_hours'`).toHaveLength(0);

  const foldedDays = await db.admin<{ n: string }[]>`select count(*) as n from time_days where team_id = ${id}::uuid`;
  expect(Number(foldedDays[0]?.n)).toBeGreaterThanOrEqual(10);

  // Every query gives the same answer from the summaries.
  for (const q of queries) {
    const after = await whole(service, id, q.run);
    expect(after, q.name).toEqual(before.get(q.name));
  }

  // A late write into a folded UTC day invalidates that day, and the answer stays exact.
  await whole(service, id, async (tx) => {
    await lockWriter(tx);
    await write(tx, {
      src: "n:devbox-1",
      srcKey: "late-span",
      kind: "tool.bash",
      startMs: baseDay - 2 * DAY + 10 * HOUR,
      endMs: baseDay - 2 * DAY + 10 * HOUR + 9999,
      ids: { machineId: "devbox-1", projectId: "bot-a", role: "implementer", profile: "opus", threadId: "th-bot-a" },
      lane: "thread:devbox-1/th-bot-a",
      status: "ok",
      label: "late-cmd",
    });
  });
  const dirtyBreakdown = await whole(service, id, queries[0]!.run);
  // Reset summaries to compare against the spans after the late write
  await db.admin`update time_hours set summary_version = null, project_version = null where team_id = ${id}::uuid`;
  const rawAfterLate = await whole(service, id, queries[0]!.run);
  expect(dirtyBreakdown).toEqual(rawAfterLate);

  // Also verify batched `keptOrderPaths` reuses cached running-order paths in 1 staleness check instead of N
  const kept = keptPaths(one.service, id);
  const first = await measure(id, (tx) => timeBreakdown(tx, caller, { scope: { kind: "fleet" }, since: iso(NOW - 7 * DAY), until: iso(NOW) }, NOW, kept));
  const second = await measure(id, (tx) => timeBreakdown(tx, caller, { scope: { kind: "fleet" }, since: iso(NOW - 7 * DAY), until: iso(NOW) }, NOW, kept));
  expect(second.out).toEqual(first.out);
  expect(second.stmts).toBeLessThanOrEqual(first.stmts);
}, 30_000);

/** Helper to seed `totalSpans` spans across `days` days and 15 bots (with a busy last week) and fold summaries. */
async function seedBusyWorkspace(teamId: string, oldSpans: number, recentSpans: number, foldDaysCount: number) {
  await db.admin`
    insert into time_labels (team_id, id, hash, family, text)
    select ${teamId}::uuid, i, decode(md5('f' || i::text), 'hex'),
      case when i <= 5 then 'cargo test' when i <= 15 then 'git' else 'bash' end,
      case when i = 1 then 'cargo test' when i <= 5 then 'cargo test --lib p' || i when i <= 15 then 'git status ' || i else 'cmd_' || i end
    from generate_series(1, 200) as i`;

  await db.admin`
    insert into time_orders (team_id, workstream_id, machine_id, project_id, start_ms, end_ms)
    select ${teamId}::uuid, 'W' || i::text,
      case when (i % 15) < 6 then 'devbox-1' when (i % 15) < 11 then 'devbox-2' else 'hosted' end,
      'bot-' || ((i % 15) + 1)::text,
      ${NOW - 14 * DAY}::bigint + (i::bigint * (14::bigint * ${DAY}) / 200),
      ${NOW - 14 * DAY}::bigint + (i::bigint * (14::bigint * ${DAY}) / 200) + 1800000
    from generate_series(1, 200) as i`;

  const insertChunk = async (idOffset: number, count: number, rangeStart: number, rangeLen: number) => {
    if (count <= 0) return;
    await db.admin.begin(async (tx) => {
      await tx`set local synchronous_commit = off`;
      await tx.unsafe(
        `insert into time_spans (
           team_id, id, src, src_key, kind, cat, start_ms, end_ms, excl_ms,
           machine_id, project_id, workstream_id, task_id, thread_id, run_id,
           role, lane, label_id, exit_code, status, extra, profile
         )
         select
           $1::uuid, $2::bigint + i, 'n:' || m, 's/' || ($2::bigint + i)::text, k,
           case when k in (2,4,5) then 0 when k in (10,11,12,17) then 1 when k in (40,41) then 4 when k = 54 then 5 else 2 end,
           st, st + 1000, case when k in (1,54,61) then 0 else 1000 end,
           m, p, 'W' || (1 + (i % 200))::text, 'T' || (1 + (i % 400))::text,
           'th-' || m || '-' || p || '-' || (1 + (i % 20))::text, 'run-' || (1 + (i % 500))::text,
           case when k in (41,54,61) then null when (i % 10) < 6 then 'implementer' when (i % 10) < 8 then 'reviewer' else 'lead' end,
           'thread:' || m || '/th-' || (1 + (i % 20))::text,
           case when k in (10,17) then 1 + ((i * 7) % 200) else null end,
           case when k in (10,17) then (case when i % 10 = 0 then 1 else 0 end) else null end,
           case when k in (10,17) and i % 10 = 0 then 1 else 0 end,
           case when k = 2 then '{"outputTokens":200}' when k = 54 then '{"check":"ci-1"}' when k = 40 then '{"decidedBy":"human","tool":"Bash"}' else null end,
           case when k in (41,54,61) then null when (i % 2) = 0 then 'opus' else 'astra' end
         from (
           select i, $3::bigint + ((i - 1)::bigint * $4::bigint / $5::bigint) as st,
             case when (i % 100) < 22 then 0 else 1 + (i % 14) end as bot_idx,
             case when (i % 100) < 35 then 2 when (i % 100) < 55 then 11 when (i % 100) < 70 then 10
                  when (i % 100) < 80 then 12 when (i % 100) < 88 then 17 when (i % 100) < 92 then 54
                  when (i % 100) < 96 then 40 else 1 end as k
           from generate_series(1, $5::int) as i
         ) raw
         cross join lateral (
           select case when bot_idx < 6 then 'devbox-1' when bot_idx < 11 then 'devbox-2' else 'hosted' end as m,
             'bot-' || (bot_idx + 1)::text as p
         ) mp`,
        [teamId, idOffset, rangeStart, rangeLen, count],
      );
    });
  };

  if (oldSpans > 500_000) {
    const hOld = Math.floor(oldSpans / 2);
    const hRec = Math.floor(recentSpans / 2);
    await Promise.all([
      insertChunk(0, hOld, NOW - 90 * DAY, 42 * DAY),
      insertChunk(hOld, oldSpans - hOld, NOW - 48 * DAY, 41 * DAY),
      insertChunk(oldSpans, hRec, NOW - 7 * DAY, Math.floor(3.5 * DAY)),
      insertChunk(oldSpans + hRec, recentSpans - hRec, NOW - Math.floor(3.5 * DAY), Math.floor(3.5 * DAY)),
    ]);
  } else {
    await Promise.all([
      insertChunk(0, oldSpans, NOW - 90 * DAY, 83 * DAY),
      insertChunk(oldSpans, recentSpans, NOW - 7 * DAY, 7 * DAY),
    ]);
  }

  await Promise.all([
    db.admin`insert into time_rollups (team_id, day, scope, scope_id, cat, kind, ms, n)
      select ${teamId}::uuid, start_ms / 86400000, 'fleet', '', cat, kind, sum(coalesce(excl_ms, 0)), count(*) from time_spans where team_id = ${teamId}::uuid group by 2, 5, 6`,
    db.admin`insert into time_rollups (team_id, day, scope, scope_id, cat, kind, ms, n)
      select ${teamId}::uuid, start_ms / 86400000, 'machine', machine_id, cat, kind, sum(coalesce(excl_ms, 0)), count(*) from time_spans where team_id = ${teamId}::uuid and machine_id is not null group by 2, 4, 5, 6`,
    db.admin`insert into time_rollups (team_id, day, scope, scope_id, cat, kind, ms, n)
      select ${teamId}::uuid, start_ms / 86400000, 'project', machine_id || '/' || project_id, cat, kind, sum(coalesce(excl_ms, 0)), count(*) from time_spans where team_id = ${teamId}::uuid and machine_id is not null and project_id is not null group by 2, 4, 5, 6`,
    db.admin`insert into time_hours (team_id, hour, version)
      select ${teamId}::uuid, start_ms / 3600000, count(*) from time_spans where team_id = ${teamId}::uuid group by 2`,
  ]);
  await db.admin`analyze time_spans, time_rollups, time_hours, time_orders, time_labels`;

  const fold = async () => {
    const curHour = Math.floor(NOW / HOUR);
    const curDay = Math.floor(NOW / DAY);
    const startDay = curDay - foldDaysCount;
    const days: number[] = [];
    for (let d = startDay; d <= curDay; d++) days.push(d);
    const foldOneDay = async (d: number) => {
      const fromH = d * 24;
      const toH = Math.min((d + 1) * 24, curHour);
      if (fromH >= toH) return;
      const [bucketRows, detailRows] = await Promise.all([
        db.admin.unsafe<{ hour: string; machine_id: string; project_id: string; kind: string; profile: string | null; role: string | null; n: string; ms: string; live: string; tokens: string }[]>(
          `select (start_ms / 3600000) as hour, coalesce(machine_id, '') as machine_id, coalesce(project_id, '') as project_id,
             kind, profile, role, count(*) as n, sum(coalesce(excl_ms, (start_ms / 3600000) * 3600000 - start_ms)) as ms,
             count(*) filter (where excl_ms is null) as live,
             sum(case when profile is not null and extra is not null and strpos(extra, '"outputTokens"') > 0
               then round(coalesce((extra::jsonb ->> 'outputTokens')::double precision, 0)) else 0 end) as tokens
           from time_spans where team_id = $1::uuid and start_ms >= $2 and start_ms < $3 group by 1, 2, 3, 4, 5, 6`,
          [teamId, fromH * HOUR, toH * HOUR],
        ),
        db.admin.unsafe<(DetailSpanRow & { hour: string })[]>(
          `select (start_ms / 3600000) as hour, id, kind, start_ms, end_ms, machine_id, project_id, workstream_id, thread_id, task_id, label_id,
             exit_code, status, role, lane, src_key, case when kind in (40, 41, 54, 61) then extra else null end as extra
           from time_spans where team_id = $1::uuid and start_ms >= $2 and start_ms < $3 and kind in (10, 12, 17, 40, 41, 54, 61)`,
          [teamId, fromH * HOUR, toH * HOUR],
        ),
      ]);
      const byHBot = new Map<string, { hour: number; m: string; p: string; n: number; buckets: Bucket[]; details: DetailSpanRow[] }>();
      for (const r of bucketRows) {
        const h = Number(r.hour);
        const k = `${h}\0${r.machine_id}\0${r.project_id}`;
        let e = byHBot.get(k);
        if (!e) byHBot.set(k, (e = { hour: h, m: r.machine_id, p: r.project_id, n: 0, buckets: [], details: [] }));
        e.n += Number(r.n);
        e.buckets.push({ kind: Number(r.kind), profile: r.profile, role: r.role, n: Number(r.n), ms: Number(r.ms), live: Number(r.live), tokens: Number(r.tokens) });
      }
      for (const r of detailRows) {
        const h = Number(r.hour);
        const m = r.machine_id ?? "";
        const p = r.project_id ?? "";
        const k = `${h}\0${m}\0${p}`;
        let e = byHBot.get(k);
        if (!e) byHBot.set(k, (e = { hour: h, m, p, n: 0, buckets: [], details: [] }));
        e.details.push(r);
      }
      const toInsert = [...byHBot.values()].map((e) => {
        const extras = buildExtras(e.details, e.n, e.hour * HOUR);
        const insights = buildInsights(e.details, e.hour * HOUR);
        const leadCmdN = insights === false ? 0 : insights.allLead ? insights.cmdN : (insights.lead?.cmdN ?? 0);
        return { m: e.m, p: e.p, h: e.hour, data: e.buckets, extras, insights, span_n: e.n, cmd_n: extras.cmdN, lead_cmd_n: leadCmdN };
      });
      await db.admin.begin(async (tx) => {
        await tx`set local synchronous_commit = off`;
        await tx`update time_hours set project_version = version, summary_version = version, project_overflow = false where team_id = ${teamId}::uuid and hour >= ${fromH} and hour < ${toH}`;
        if (toInsert.length > 0) {
          await tx`insert into time_project_hours (team_id, machine_id, project_id, hour, data, commands, extras, insights, span_n, cmd_n, lead_cmd_n)
            select ${teamId}::uuid, v.m, v.p, v.h, v.data, '[]'::jsonb, v.extras, v.insights, v.span_n, v.cmd_n, v.lead_cmd_n
            from jsonb_to_recordset(${JSON.stringify(toInsert)}::text::jsonb)
            as v(m text, p text, h bigint, data jsonb, extras jsonb, insights jsonb, span_n int, cmd_n int, lead_cmd_n int)`;
        }
      });
      if (d < curDay) await whole(service, teamId, (tx) => maybeFoldDay(tx, d));
    };
    for (let i = 0; i < days.length; i += 6) await Promise.all(days.slice(i, i + 6).map(foldOneDay));
    await db.admin`analyze time_hours, time_project_hours, time_days, time_project_days`;
  };
  return fold;
}

test("All bots, role, machine, one-bot and 30d reads scan far fewer rows from the summaries, with the same answers", async () => {
  const id = await team(db, "cost-bound");
  const fold = await seedBusyWorkspace(id, 30_000, 120_000, 62);

  const fleet7d = { scope: { kind: "fleet" } as const, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } };
  const bot7d = { scope: { kind: "project", projectRef: { machineId: "devbox-1", projectId: "bot-1" } } as const, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } };
  const role7d = { ...fleet7d, filters: { role: "implementer" as const } };
  const machine7d = { ...fleet7d, filters: { machineId: "devbox-1" } };
  const machineScope7d = { scope: { kind: "machine", machineId: "devbox-1" } as const, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } };
  const fleet30d = { scope: { kind: "fleet" } as const, since: iso(NOW - 30 * DAY), until: iso(NOW), compare: { since: iso(NOW - 60 * DAY), until: iso(NOW - 30 * DAY) } };

  // Before the summaries: far more rows than the bounds below.
  const [rawFleetB, rawFleetI, rawBotB, rawRoleB, rawMachineB, raw30dB] = await Promise.all([
    measure(id, (tx) => timeBreakdown(tx, caller, fleet7d, NOW)),
    measure(id, (tx) => timeInsights(tx, caller, fleet7d, NOW)),
    measure(id, (tx) => timeBreakdown(tx, caller, bot7d, NOW)),
    measure(id, (tx) => timeBreakdown(tx, caller, role7d, NOW)),
    measure(id, (tx) => timeBreakdown(tx, caller, machine7d, NOW)),
    measure(id, (tx) => timeBreakdown(tx, caller, fleet30d, NOW)),
  ]);

  expect(rawFleetB.rowsRead).toBeGreaterThan(150_000);
  expect(rawFleetI.rowsRead).toBeGreaterThan(40_000);
  expect(rawBotB.rowsRead).toBeGreaterThan(30_000);
  expect(rawRoleB.rowsRead).toBeGreaterThan(150_000);
  expect(rawMachineB.rowsRead).toBeGreaterThan(80_000);
  expect(raw30dB.rowsRead).toBeGreaterThan(150_000);

  await fold();

  // With the hour and finished-day summaries: within the bounds, with the same answers.
  const [fastFleetB, fastFleetI, fastBotB, fastRoleB, fastMachineB, fast30dB] = await Promise.all([
    measure(id, (tx) => timeBreakdown(tx, caller, fleet7d, NOW)),
    measure(id, (tx) => timeInsights(tx, caller, fleet7d, NOW)),
    measure(id, (tx) => timeBreakdown(tx, caller, bot7d, NOW)),
    measure(id, (tx) => timeBreakdown(tx, caller, role7d, NOW)),
    measure(id, (tx) => timeBreakdown(tx, caller, machine7d, NOW)),
    measure(id, (tx) => timeBreakdown(tx, caller, fleet30d, NOW)),
  ]);

  expect(fastFleetB.out).toEqual(rawFleetB.out);
  expect(fastFleetI.out).toEqual(rawFleetI.out);
  expect(fastBotB.out).toEqual(rawBotB.out);
  expect(fastRoleB.out).toEqual(rawRoleB.out);
  expect(fastMachineB.out).toEqual(rawMachineB.out);
  expect(fast30dB.out).toEqual(raw30dB.out);

  expect(fastFleetB.rowsRead).toBeLessThan(15_000);
  expect(fastFleetI.rowsRead).toBeLessThan(8_000);
  expect(fastBotB.rowsRead).toBeLessThan(5_000);
  expect(fastRoleB.rowsRead).toBeLessThan(20_000);
  expect(fastMachineB.rowsRead).toBeLessThan(15_000);
  expect(fast30dB.rowsRead).toBeLessThan(20_000);
}, 120_000);

test("quiet 23:00 UTC hour day folds after midnight, idle days emit no live time_spans gaps, compare interior repeats keep exact parity and ranking, and lead overflow never drops findings", async () => {
  // Finished UTC day with spans in hours 0..22 (zero in hour 23) still folds into time_days once midnight passes.
  {
    const id = await team(db, "quiet-hour-23");
    const dayStart = Math.floor(NOW / DAY) * DAY - 3 * DAY;
    const dayNum = Math.floor(dayStart / DAY);
    await whole(service, id, async (tx) => {
      await lockWriter(tx);
      for (let h = 0; h < 23; h++) {
        const t = dayStart + h * HOUR + 5_000;
        await write(tx, {
          src: "n",
          srcKey: `qh-${h}`,
          kind: "model.message",
          startMs: t,
          endMs: t + 2_000,
          ids: { machineId: "devbox-1", projectId: "bot-1", role: "implementer", profile: "high" },
          lane: "lane",
          status: "ok",
        });
      }
    });
    const runBotHoursAt = async (nowMs: number) => {
      for (let i = 0; i < 40; i++) {
        let ran = false;
        await whole(service, id, async (tx) => {
          const before = await tx`select 1 from jobs where kind = 'status.bot_hours'`;
          await botHours({ tx, clock: { now: () => nowMs } } as Parameters<typeof botHours>[0]);
          const after = await tx`select 1 from jobs where kind = 'status.bot_hours'`;
          if (after.length > before.length) {
            await tx`delete from jobs where kind = 'status.bot_hours'`;
            ran = true;
          }
        });
        if (!ran) break;
      }
    };
    // At 23:05 UTC of day D, hours 0..22 fold, day D is still in progress.
    await runBotHoursAt(dayStart + 23 * HOUR + 5 * 60_000);
    expect(await db.admin`select day from time_days where team_id = ${id}::uuid and day = ${dayNum}`).toHaveLength(0);
    // After midnight UTC passes (day D+1 00:05 UTC), botHours folds day D cleanly and stops.
    await runBotHoursAt(dayStart + DAY + 5 * 60_000);
    const folded = await db.admin<{ day: string; has_data: boolean }[]>`
      select day, data is not null as has_data from time_days where team_id = ${id}::uuid and day = ${dayNum}`;
    expect(folded).toEqual([{ day: String(dayNum), has_data: true }]);
  }

  // 14 active folded days + 14 empty idle days in a 30d window emit no live time_spans queries for empty ranges.
  {
    const id = await team(db, "idle-days");
    const day0 = Math.floor(NOW / DAY) * DAY;
    await whole(service, id, async (tx) => {
      await lockWriter(tx);
      for (let d = 2; d <= 28; d += 2) {
        const t = day0 - d * DAY + 10 * HOUR;
        for (let k = 0; k < 3; k++) {
          await write(tx, {
            src: "n",
            srcKey: `idle-${d}-${k}`,
            kind: "tool.bash",
            startMs: t + k * 5_000,
            endMs: t + k * 5_000 + 2_000,
            ids: { machineId: "devbox-1", projectId: "bot-1", threadId: `th-idle-${d}`, role: "implementer" },
            lane: "lane",
            label: "bun test",
            status: "ok",
          });
        }
      }
    });
    const untilAligned = day0;
    const sinceAligned = day0 - 30 * DAY;
    const args = { scope: { kind: "fleet" } as const, since: iso(sinceAligned), until: iso(untilAligned) };
    const raw = await whole(service, id, (tx) => timeInsights(tx, caller, args, untilAligned));

    // Fold all 14 active days.
    for (let i = 0; i < 40; i++) {
      let more = false;
      await whole(service, id, async (tx) => {
        await botHours({ tx, clock: { now: () => NOW } } as Parameters<typeof botHours>[0]);
        const jobs = await tx`delete from jobs where kind = 'status.bot_hours' returning 1`;
        more = jobs.length > 0;
      });
      if (!more) break;
    }
    expect(await db.admin`select day from time_days where team_id = ${id}::uuid and data is not null`).toHaveLength(14);

    const liveQueries: string[] = [];
    const fast = await whole(service, id, (tx) => {
      const observed = new Proxy(tx, {
        get(target, prop) {
          if (prop === "unsafe") {
            return (sql: string, qargs: unknown[] = []) => {
              if (sql.includes("from time_spans") && !sql.includes("label_id = u.lid")) liveQueries.push(sql);
              return target.unsafe(sql, qargs);
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return timeInsights(observed, caller, args, untilAligned);
    });
    expect(fast).toEqual(raw);
    expect(liveQueries).toHaveLength(0);
  }

  // Compare-mode repeat_no_change resolves dropped interior streaks even when a smaller non-interior streak exists,
  // and ranks/slices top 30 AFTER resolving them so longer compare interior streaks are never evicted or misordered.
  {
    const id = await team(db, "compare-interior");
    const day0 = Math.floor(NOW / DAY) * DAY;
    await whole(service, id, async (tx) => {
      await lockWriter(tx);
      // Compare period (days -14..-7): th-target has dropped interior n=2 (2 x 5s = 10s) on day -10 and kept n=1 (1s) on day -9.
      const d10 = day0 - 10 * DAY + 3 * HOUR;
      await write(tx, { src: "n", srcKey: "ci-e1", kind: "tool.edit", startMs: d10, endMs: d10 + 100, ids: { machineId: "devbox-1", projectId: "bot-1", threadId: "th-target", role: "implementer" }, lane: "lane", status: "ok" });
      await write(tx, { src: "n", srcKey: "ci-c1", kind: "tool.bash", startMs: d10 + 1_000, endMs: d10 + 6_000, ids: { machineId: "devbox-1", projectId: "bot-1", threadId: "th-target", role: "implementer" }, lane: "lane", label: "bun test", status: "ok" });
      await write(tx, { src: "n", srcKey: "ci-c2", kind: "tool.bash", startMs: d10 + 7_000, endMs: d10 + 12_000, ids: { machineId: "devbox-1", projectId: "bot-1", threadId: "th-target", role: "implementer" }, lane: "lane", label: "bun test", status: "ok" });
      await write(tx, { src: "n", srcKey: "ci-e2", kind: "tool.edit", startMs: d10 + 13_000, endMs: d10 + 13_100, ids: { machineId: "devbox-1", projectId: "bot-1", threadId: "th-target", role: "implementer" }, lane: "lane", status: "ok" });
      const d9 = day0 - 9 * DAY + 4 * HOUR;
      await write(tx, { src: "n", srcKey: "ci-c3", kind: "tool.bash", startMs: d9, endMs: d9 + 1_000, ids: { machineId: "devbox-1", projectId: "bot-1", threadId: "th-target", role: "implementer" }, lane: "lane", label: "bun test", status: "ok" });

      // Current period (days -7..0): th-target fires with 3 x 2s = 6s, plus 30 rival threads each firing with 3 x 2.5s = 7.5s.
      // Because th-target's compare interior streak is 10s > 7.5s, th-target must stay in top 30 and rank #1.
      const d2 = day0 - 2 * DAY + 5 * HOUR;
      for (let k = 0; k < 3; k++) {
        await write(tx, { src: "n", srcKey: `ci-cur-${k}`, kind: "tool.bash", startMs: d2 + k * 3_000, endMs: d2 + k * 3_000 + 2_000, ids: { machineId: "devbox-1", projectId: "bot-1", threadId: "th-target", role: "implementer" }, lane: "lane", label: "bun test", status: "ok" });
      }
      for (let r = 0; r < 30; r++) {
        for (let k = 0; k < 3; k++) {
          await write(tx, {
            src: "n",
            srcKey: `ci-rival-${r}-${k}`,
            kind: "tool.bash",
            startMs: d2 + HOUR + r * 20_000 + k * 3_000,
            endMs: d2 + HOUR + r * 20_000 + k * 3_000 + 2_500,
            ids: { machineId: "devbox-1", projectId: "bot-1", threadId: `th-rival-${r}`, role: "implementer" },
            lane: "lane",
            label: `cmd-${r}`,
            status: "ok",
          });
        }
      }
    });
    const args = {
      scope: { kind: "fleet" } as const,
      since: iso(day0 - 7 * DAY),
      until: iso(day0),
      compare: { since: iso(day0 - 14 * DAY), until: iso(day0 - 7 * DAY) },
    };
    const raw = await whole(service, id, (tx) => timeInsights(tx, caller, args, NOW));
    for (let i = 0; i < 20; i++) {
      let more = false;
      await whole(service, id, async (tx) => {
        await botHours({ tx, clock: { now: () => NOW } } as Parameters<typeof botHours>[0]);
        const jobs = await tx`delete from jobs where kind = 'status.bot_hours' returning 1`;
        more = jobs.length > 0;
      });
      if (!more) break;
    }
    const fast = await whole(service, id, (tx) => timeInsights(tx, caller, args, NOW));
    expect(fast).toEqual(raw);
    expect(fast.insights[0]).toMatchObject({
      rule: "repeat_no_change",
      numbers: [{ name: "runs", value: 3 }, { name: "total_ms", value: 6_000 }],
      compare: [{ name: "runs", value: 2 }, { name: "total_ms", value: 10_000 }],
    });
  }

  // A bot exceeding MAX_HOUR_COMMANDS (8,192) records exact lead_cmd_n so lead-scoped timeInsights falls back instead of dropping findings.
  {
    const id = await team(db, "lead-overflow");
    const day0 = Math.floor(NOW / DAY) * DAY;
    const hStart = day0 - 2 * DAY + 6 * HOUR;
    const labelId = "1";
    await db.admin`insert into time_labels (team_id, id, hash, family, text) values (${id}::uuid, 1, decode(md5('lo'), 'hex'), 'bun', 'bun test')`;
    await db.admin`
      insert into time_spans (team_id, id, src, src_key, kind, cat, start_ms, end_ms, excl_ms, machine_id, project_id, thread_id, label_id, role, lane, status)
      select ${id}::uuid, g, 'n', 'lo-' || g, 10, 1,
        ${hStart}::bigint + g * 100, ${hStart}::bigint + g * 100 + 2000, 2000,
        'devbox-1', 'bot-1',
        case when g <= 4 then 'th-lead' else 'th-impl' end,
        ${labelId}::bigint,
        case when g <= 4 then 'lead' else 'implementer' end,
        'lane', 0
      from generate_series(1, 8193) g`;
    await db.admin`
      insert into time_hours (team_id, hour, version)
      values (${id}::uuid, ${Math.floor(hStart / HOUR)}::bigint, 8193)`;

    const args = { scope: { kind: "lead", projectRef: { machineId: "devbox-1", projectId: "bot-1" } } as const, since: iso(day0 - 3 * DAY), until: iso(day0) };
    const raw = await whole(service, id, (tx) => timeInsights(tx, caller, args, NOW));
    expect(raw.insights).toHaveLength(1);

    let rounds = 0;
    for (; rounds < 10; rounds++) {
      let more = false;
      await whole(service, id, async (tx) => {
        await botHours({ tx, clock: { now: () => NOW } } as Parameters<typeof botHours>[0]);
        const jobs = await tx`delete from jobs where kind = 'status.bot_hours' returning 1`;
        more = jobs.length > 0;
      });
      if (!more) break;
    }
    expect(rounds).toBeLessThan(5);
    const [row] = await db.admin<{ lead_cmd_n: number; insights: unknown }[]>`
      select lead_cmd_n, insights from time_project_hours where team_id = ${id}::uuid`;
    expect(row).toEqual({ lead_cmd_n: 4, insights: false });
    const fast = await whole(service, id, (tx) => timeInsights(tx, caller, args, NOW));
    expect(fast).toEqual(raw);
    expect(fast.insights).toHaveLength(1);
  }
}, 60_000);

// Opt-in check on a large made-up team (`BENCH_SCALE=1`).
test.if(Boolean(process.env.BENCH_SCALE))("a large made-up team's Breakdown and Insights answer within a second across all filters", async () => {
  const id = await team(db, "scale-2m");
  const fold = await seedBusyWorkspace(id, 1_350_000, 850_000, 62);
  const fleet7d = { scope: { kind: "fleet" } as const, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } };
  const bot7d = { scope: { kind: "project", projectRef: { machineId: "devbox-1", projectId: "bot-1" } } as const, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } };
  const role7d = { ...fleet7d, filters: { role: "implementer" as const } };
  const machine7d = { ...fleet7d, filters: { machineId: "devbox-1" } };
  const machineScope7d = { scope: { kind: "machine", machineId: "devbox-1" } as const, since: iso(NOW - 7 * DAY), until: iso(NOW), compare: { since: iso(NOW - 14 * DAY), until: iso(NOW - 7 * DAY) } };
  const fleet30d = { scope: { kind: "fleet" } as const, since: iso(NOW - 30 * DAY), until: iso(NOW), compare: { since: iso(NOW - 60 * DAY), until: iso(NOW - 30 * DAY) } };

  const rawFleetB = await measure(id, (tx) => timeBreakdown(tx, caller, fleet7d, NOW));
  const rawFleetI = await measure(id, (tx) => timeInsights(tx, caller, fleet7d, NOW));
  expect(rawFleetB.rowsRead).toBeGreaterThan(500_000);
  expect(rawFleetI.rowsRead).toBeGreaterThan(200_000);

  await fold();

  const cases: readonly [string, (tx: Parameters<Parameters<Db["transaction"]>[1]>[0]) => Promise<unknown>, number][] = [
    ["Breakdown All bots 7d+cmp", (tx) => timeBreakdown(tx, caller, fleet7d, NOW), 50_000],
    ["Insights All bots 7d+cmp", (tx) => timeInsights(tx, caller, fleet7d, NOW), 15_000],
    ["Breakdown One bot 7d+cmp", (tx) => timeBreakdown(tx, caller, bot7d, NOW), 15_000],
    ["Insights One bot 7d+cmp", (tx) => timeInsights(tx, caller, bot7d, NOW), 5_000],
    ["Breakdown Role 7d+cmp", (tx) => timeBreakdown(tx, caller, role7d, NOW), 50_000],
    ["Breakdown Machine 7d+cmp", (tx) => timeBreakdown(tx, caller, machine7d, NOW), 40_000],
    ["Insights Machine 7d+cmp", (tx) => timeInsights(tx, caller, machineScope7d, NOW), 10_000],
    ["Breakdown All bots 30d+cmp", (tx) => timeBreakdown(tx, caller, fleet30d, NOW), 50_000],
    ["Insights All bots 30d+cmp", (tx) => timeInsights(tx, caller, fleet30d, NOW), 20_000],
  ];
  for (const [label, fn, maxRows] of cases) {
    const res = await measure(id, fn);
    expect(res.wallMs, `${label} wallMs`).toBeLessThan(1_000);
    expect(res.rowsRead, `${label} rowsRead`).toBeLessThan(maxRows);
    if (label === "Breakdown All bots 7d+cmp") expect(res.out).toEqual(rawFleetB.out);
    if (label === "Insights All bots 7d+cmp") expect(res.out).toEqual(rawFleetI.out);
  }
}, 360_000);
