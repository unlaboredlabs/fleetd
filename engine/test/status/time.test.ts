// The time area on two instances: a machine's spans stored once and acked, whichever instance a batch (or its
// resend) reaches; a team's bound; two teams apart; the event log projected once; the hourly upkeep; and the reads'
// plans on a large team. No node link here: a test hands the `spans` frame to the area as the link would, and takes
// the `spans_ack` the area sends down.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { kindCode } from "fleetd/hub/time/kinds";
import type { SpansAck } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { inTrace, Trace } from "fleetd/shared/timing";
import type { Caller, Tx } from "../../src/area.ts";
import { awakeBeat } from "../../src/awake.ts";
import { connect, type Db } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { area } from "../../src/status/area.ts";
import { projectSummary } from "../../src/status/time/hours.ts";
import { downlink } from "../../src/status/time/ingest.ts";
import { closeLeft, projectPage } from "../../src/status/time/project.ts";
import { MAX_ROWS } from "fleetd/hub/time/stats";
import { timeSpans } from "../../src/status/time/reads.ts";
import { LABELS_SWEPT, lockWriter, tryLockPage, write } from "../../src/status/time/store.ts";
import { PRUNE_KIND, UPKEEP_KIND } from "../../src/status/time/upkeep.ts";
import { database, instance, jobsUntil, key, mcpClient, noExtraBot, project, type TestDb, team, whole } from "../harness.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2031, 4, 6, 12, 0, 0);
/** How far past NOW the instances' clock is: a test that moves it puts it back. */
let later = 0;
const clock = { now: () => NOW + later };
const iso = (ms: number) => new Date(ms).toISOString();

let db: TestDb;
let service: Db;
let one: Instance;
let two: Instance;
let ports: number[];
const acks: { on: string; team: string; machine: string; ack: SpansAck }[] = [];

beforeAll(async () => {
  db = await database();
  service = connect(db.pooledUrl, { max: 2, prepare: true });
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  ports = [one.httpPort, two.httpPort];
  for (const [name, on] of [["one", one], ["two", two]] as const) {
    downlink(on.service).send = async (teamId, machine, frame) => {
      acks.push({ on: name, team: teamId, machine, ack: { upto: frame.upto, ...(frame.rewind ? { rewind: true } : {}) } });
    };
  }
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  await service.close();
  await db.drop();
});

/** Hands a `spans` frame to the status area of `on`, as the machine's link does, and answers the ack it sent. */
async function send(on: Instance, teamId: string, machine: string, frame: { fromRid: number; toRid: number; spans: unknown[] }): Promise<SpansAck> {
  const before = acks.length;
  for (const handler of on.service.registry.node.get("spans") ?? []) await handler({ team: teamId, machine }, { t: "spans", ...frame }, on.service);
  // Only this team's: another test's batches never answer here.
  const sent = acks.slice(before).filter((x) => x.team === teamId && x.machine === machine);
  expect(sent.length).toBe(1);
  return (sent[0] as (typeof acks)[number]).ack;
}

/** A node span of session `s`, `i` of a run, in the hour before NOW. */
const span = (i: number, s = "sess-1", extra: Record<string, unknown> = {}) => ({
  key: `node/${s}/${i}`,
  kind: "tool.bash",
  sessionId: s,
  startMs: NOW - 3_600_000 + i * 1_000,
  endMs: NOW - 3_600_000 + i * 1_000 + 500,
  label: `cargo test --lib part${i % 3}`,
  status: "ok",
  ...extra,
});

const rollups = (teamId: string) =>
  db.admin<{ scope: string; n: string; ms: string }[]>`select scope, sum(n) as n, sum(ms) as ms from time_rollups where team_id = ${teamId} group by scope order by scope`;
const spanRows = async (teamId: string) => Number((await db.admin<{ n: string }[]>`select count(*) as n from time_spans where team_id = ${teamId}`)[0]?.n);

test("a projector takes both existing locks in one statement and skips either busy row", async () => {
  const id = await team(db, "page-locks");
  const attempt = () => whole(service, id, (tx) => tryLockPage(tx, "writer", "events"));
  expect(await attempt()).toBe(0);
  await db.admin`update time_cursors set value = 42 where team_id = ${id} and source = 'events'`;
  const trace = new Trace("read", "time_spans");
  expect(await whole(service, id, (tx) => inTrace(trace, () => tryLockPage(tx, "writer", "events")))).toBe(42);
  expect(trace.steps.filter((step) => step.kind === "db")).toHaveLength(1);
  for (const source of ["writer", "events"]) {
    await db.admin.begin(async (tx) => {
      await tx`select value from time_cursors where team_id = ${id} and source = ${source} for update`;
      expect(await attempt()).toBeUndefined();
    });
  }
  expect(await attempt()).toBe(42);
});

test("a batch is stored once and acked; its resend to the other instance counts nothing twice", async () => {
  const a = await team(db, "spans-a");
  const first = await send(one, a, "m1", { fromRid: 1, toRid: 3, spans: [span(1), span(2), span(3)] });
  expect(first).toEqual({ upto: 3 });
  const counted = await rollups(a);
  expect(counted.find((r) => r.scope === "fleet")).toEqual({ scope: "fleet", n: "3", ms: "1500" });
  // The link dropped before the ack reached the node: it redials the other instance and sends the batch again.
  expect(await send(two, a, "m1", { fromRid: 1, toRid: 3, spans: [span(1), span(2), span(3)] })).toEqual({ upto: 3 });
  // And again with the next rows on top: only the new one counts.
  expect(await send(two, a, "m1", { fromRid: 2, toRid: 4, spans: [span(2), span(3), span(4)] })).toEqual({ upto: 4 });
  expect(await spanRows(a)).toBe(4);
  expect((await rollups(a)).find((r) => r.scope === "fleet")).toEqual({ scope: "fleet", n: "4", ms: "2000" });
  // A frame past a hole is refused with a rewind to what is stored.
  expect(await send(one, a, "m1", { fromRid: 9, toRid: 10, spans: [span(9)] })).toEqual({ upto: 4, rewind: true });
  // One label per command, the worktree path folded.
  const labels = await db.admin<{ family: string; text: string }[]>`select family, text from time_labels where team_id = ${a} order by text`;
  expect(labels).toEqual([
    { family: "cargo test", text: "cargo test --lib part0" },
    { family: "cargo test", text: "cargo test --lib part1" },
    { family: "cargo test", text: "cargo test --lib part2" },
  ]);
  expect(Number((await db.admin<{ value: string }[]>`select value from time_settings where team_id = ${a} and key = 'span_rows'`)[0]?.value)).toBe(4);
});

test("a NUL in a span's text is taken out, not a batch refused for ever", async () => {
  const a = await team(db, "spans-nul");
  const odd = span(1, "sess\u00001", { label: "echo a\u0000b", runId: "r\u0000", extra: { tool: "Ba\u0000sh" }, exitCode: "x" });
  expect(await send(one, a, "m1", { fromRid: 1, toRid: 1, spans: [odd] })).toEqual({ upto: 1 });
  const [row] = await db.admin<{ thread_id: string; run_id: string; extra: string; exit_code: string | null }[]>`select thread_id, run_id, extra, exit_code from time_spans where team_id = ${a}`;
  expect(row).toEqual({ thread_id: "sess1", run_id: "r", extra: JSON.stringify({ tool: "Bash" }), exit_code: null });
  expect((await db.admin<{ text: string }[]>`select text from time_labels where team_id = ${a}`).map((l) => l.text)).toEqual(["echo ab"]);
});

test("two teams with the same machine names never see each other's spans, through either instance", async () => {
  const a = await team(db, "time-a");
  const b = await team(db, "time-b");
  // The sessions here are in no list, so they are nobody's to see once a bot is limited.
  for (const id of [a, b]) await noExtraBot(db, id);
  await project(db, a, "m1", "p1");
  await project(db, b, "m1", "p1");
  await send(one, a, "m1", { fromRid: 1, toRid: 3, spans: [span(1), span(2), span(3)] });
  await send(two, b, "m1", { fromRid: 1, toRid: 1, spans: [span(7, "sess-b")] });
  const ra = await mcpClient(ports, "time-a", await key(db, a, "reader", { role: "read" }));
  const rb = await mcpClient(ports, "time-b", await key(db, b, "reader", { role: "read" }));
  const args = { scope: { kind: "fleet" }, since: iso(NOW - DAY) };
  for (let i = 0; i < 2; i++) {
    const [sa, sb] = [await ra.call<{ spans: { threadId: string; label: string }[] }>("time_spans", args), await rb.call<{ spans: { threadId: string }[] }>("time_spans", args)];
    expect(sa.spans.map((s) => s.threadId)).toEqual(["sess-1", "sess-1", "sess-1"]);
    expect(sa.spans.map((s) => s.label)).toEqual(["cargo test --lib part1", "cargo test --lib part2", "cargo test --lib part0"]);
    expect(sb.spans.map((s) => s.threadId)).toEqual(["sess-b"]);
  }
  const ba = await ra.call<{ agentMs: number; topCommands: { label: string; n: number }[]; byCategory: { cat: string; n: number }[] }>("time_breakdown", args);
  const bb = await rb.call<{ agentMs: number; topCommands: { label: string; n: number }[] }>("time_breakdown", args);
  expect([ba.agentMs, bb.agentMs]).toEqual([1500, 500]);
  expect(bb.topCommands.map((c) => [c.label, c.n])).toEqual([["cargo test --lib part1", 1]]);
  expect(ba.byCategory).toEqual([expect.objectContaining({ cat: "tools", n: 3 })]);
  // A key on m2 only may not read the fleet, and a task of the other team is no task here.
  const onM2 = await mcpClient(ports, "time-a", await key(db, a, "m2", { role: "read", machines: ["m2"] }));
  expect(await onM2.call("time_breakdown", args)).toMatchObject({ refused: { code: "forbidden" } });
  expect(await ra.call("time_spans", { scope: { kind: "task", taskId: "T1" }, since: iso(NOW - DAY) })).toMatchObject({ refused: { code: "not_found" } });
  const insights = await rb.call<{ insights: unknown[] }>("time_insights", args);
  expect(insights.insights).toEqual([]);
});

test("fleet pages continue across gaps, including open spans and spans that ended on the boundary", async () => {
  const id = await team(db, "span-pages");
  const since = NOW - DAY;
  await db.admin`insert into time_spans (team_id, id, src, src_key, kind, cat, start_ms, end_ms, lane, status)
    select ${id}, num, 'n', num::text, 2, 0, ${since - 10}::bigint,
      case when num = 3 then null when num = 5 then ${since - 1}::bigint else ${since}::bigint end, 'lane', 0
    from unnest(array[1,2,3,4,5,6,1000,1001]) as num`;
  const reader = await mcpClient(ports, "span-pages", await key(db, id, "reader", { role: "read" }));
  const page = (afterId: number) => reader.call("time_spans", { scope: { kind: "fleet" }, since: iso(since), afterId, limit: 2 });
  expect(await page(2)).toMatchObject({ spans: [{ id: 3 }, { id: 4 }], nextAfterId: 4 });
  expect(await page(4)).toMatchObject({ spans: [{ id: 6 }, { id: 1000 }], nextAfterId: 1000 });
  expect(await page(1000)).toMatchObject({ spans: [{ id: 1001 }] });
});

test("command candidates keep top ties, short repeats and the other period's non-firing numbers", async () => {
  const id = await team(db, "time-commands");
  await noExtraBot(db, id);
  const spans = Array.from({ length: 22 }, (_, index) => span(index, "sess", { label: `echo ${22 - index}`, endMs: NOW - 3_600_000 + index * 1000 + 5000 }));
  spans.push(...[22, 23, 24].map((step) => span(step, "sess", { label: "echo again" })));
  spans.push(span(25, "sess", { label: "echo again", startMs: NOW - DAY - 1000, endMs: NOW - DAY - 500 }));
  await send(one, id, "devbox", { fromRid: 1, toRid: spans.length, spans });
  const reader = await mcpClient(ports, "time-commands", await key(db, id, "reader", { role: "read" }));
  const args = { scope: { kind: "fleet" }, since: iso(NOW - DAY), compare: { since: iso(NOW - 2 * DAY), until: iso(NOW - DAY) } };
  const breakdown = await reader.call<{ topCommands: { label: string }[]; repeated: unknown[] }>("time_breakdown", args);
  expect(breakdown.topCommands.map((row) => row.label)).toEqual(spans.slice(0, 22).map((row) => row.label).sort().slice(0, 20));
  expect(breakdown.repeated).toMatchObject([{ label: "echo again", n: 3 }]);
  const result = await reader.call<{ insights: { spanIds: number[] }[] }>("time_insights", args);
  expect(result.insights).toMatchObject([{ rule: "repeat_no_change", firedIn: "current", compare: [{ name: "runs", value: 1 }, { name: "total_ms", value: 500 }] }]);
  const linked = { scope: args.scope, since: args.since, rule: "repeat_no_change", limit: 2 };
  const page = await reader.call<{ spans: { id: number }[]; nextAfterId: number }>("time_spans", linked);
  const rest = await reader.call<{ spans: { id: number }[] }>("time_spans", { ...linked, afterId: page.nextAfterId });
  expect([...page.spans, ...rest.spans].map((row) => row.id)).toEqual(result.insights[0]!.spanIds);
});

test("findings and step lists keep to the role picked, and one command's, check's or finding's steps are found past the first page", async () => {
  const id = await team(db, "time-role");
  const { projectRef } = await project(db, id, "devbox", "storefront");
  const start = NOW - 3 * 3_600_000;
  await whole(service, id, async (tx) => {
    await lockWriter(tx);
    let n = 0;
    const add = (kind: "tool.bash" | "git" | "ci.check", from: number, ms: number, more: { label?: string; extra?: { check: string } }, role: "implementer" | "reviewer" = "implementer") =>
      write(tx, { src: "n:devbox", srcKey: `s-${++n}`, lane: role, kind, status: "ok", startMs: start + from, endMs: start + from + ms, ids: { ...projectRef, threadId: role, role }, ...more });
    for (let i = 0; i < 4; i++) await add("tool.bash", i * 600_000, 300_000, { label: "bun run lint" }, "reviewer");
    for (let i = 0; i < 4; i++) await add("tool.bash", i * 600_000, 300_000, { label: "bun run build" });
    // Eleven more commands, so the last is past the findings' top ten; and more than a page of quick ones.
    for (let i = 0; i < 11; i++) await add("tool.bash", i * 60_000, 50_000 - i * 1_000, { label: `make part-${i}` });
    for (let i = 0; i < 25; i++) await add("tool.bash", 800_000 + i * 1_000, 10, { label: "ls" });
    for (let i = 0; i < 25; i++) await add("ci.check", 800_000 + i * 1_000, 10, { extra: { check: "lint" } });
    await add("tool.bash", 1_500_000, 500, { label: "git push" });
    await add("git", 1_600_000, 700, { label: "git push" });
    // It began before the period, so the breakdown doesn't count it either.
    await add("tool.bash", -1_000, 2_000, { label: "git push" });
    await add("ci.check", 1_700_000, 900, { extra: { check: 'phone "build"' } });
  });
  const reader = await mcpClient(ports, "time-role", await key(db, id, "reader", { role: "read" }));
  type Found = { role?: string; insights: { rule: string; message: string }[] };
  type Listed = { role?: string; spans: { id: number; label?: string }[]; nextAfterId?: number };
  for (const scope of [{ kind: "fleet" }, { kind: "machine", machineId: "devbox" }, { kind: "project", projectRef }]) {
    const ask = <T>(tool: string, input: object) => reader.call<T>(tool, { scope, since: iso(start), ...input });
    const list = (input: object) => ask<Listed>("time_spans", { limit: 20, ...input });
    const labels = (l: Listed) => [...new Set(l.spans.map((s) => s.label))];
    const every = await ask<Found>("time_insights", {});
    expect(every.role).toBeUndefined();
    expect(JSON.stringify(every.insights)).toContain("bun run lint");
    for (const compare of [{}, { compare: { since: iso(start - DAY), until: iso(start) } }]) {
      const one = await ask<Found>("time_insights", { filters: { role: "implementer" }, ...compare });
      expect(one.role).toBe("implementer");
      expect(JSON.stringify(one.insights)).toContain("bun run build");
      expect(JSON.stringify(one.insights)).not.toContain("bun run lint");
    }
    const reviews = await list({ kinds: ["tool.bash"], filters: { role: "reviewer" } });
    expect([reviews.role, labels(reviews)]).toEqual(["reviewer", ["bun run lint"]]);
    expect(labels(await list({ rule: "slow_commands", filters: { role: "reviewer" } }))).toEqual(["bun run lint"]);
    expect(labels(await list({ rule: "slow_commands" }))).not.toContain("make part-10");
    expect(labels(await list({ rule: "slow_commands", label: "make part-10" }))).toEqual(["make part-10"]);
    expect((await list({ rule: "slow_commands", label: "git push" })).spans.length).toBe(2);
    expect((await list({ rule: "slow_commands", label: "no such command" })).spans).toEqual([]);
    const first = await list({ rule: "slow_commands", label: "ls" });
    const rest = await list({ rule: "slow_commands", label: "ls", afterId: first.nextAfterId });
    expect([first.spans.length, rest.spans.length, rest.nextAfterId]).toEqual([20, 5, undefined]);
    const phone = await list({ kinds: ["ci.check"], check: 'phone "build"' });
    expect(phone.spans.length).toBe(1);
    const ids = [first.spans[3]!.id, phone.spans[0]!.id];
    expect((await list({ rule: "slow_commands", ids })).spans.map((s) => s.id)).toEqual(ids);
  }
  // Another machine picked on the fleet's page is still another machine.
  const elsewhere = await mcpClient(ports, "time-role", await key(db, id, "elsewhere", { role: "read", machines: ["m2"] }));
  for (const tool of ["time_spans", "time_insights"]) {
    expect(await elsewhere.call(tool, { scope: { kind: "fleet" }, filters: { machineId: "devbox" }, since: iso(start) })).toMatchObject({ refused: { code: "forbidden" } });
  }
});

test("a check's runs are read through the CI steps' index, in the plan Postgres keeps too", async () => {
  const id = await team(db, "time-check-plan");
  await db.admin`insert into time_spans (team_id, id, src, src_key, kind, cat, start_ms, end_ms, lane, status, extra)
    select ${id}, n, 'h', 'k-' || n, case when n % 20 = 0 then 54 else 10 end, 1, ${NOW - DAY} + n * 1000, ${NOW - DAY} + n * 1000 + 500, 'l', 0,
      case when n % 20 = 0 then jsonb_build_object('check', 'check-' || n % 400)::text else '{"tool":"bash"}' end
    from generate_series(1, 20000) n`;
  await db.admin.unsafe("analyze time_spans");
  const caller: Caller = { keyId: "K", name: "k", prefix: "", grants: [{ role: "read", machines: "*" }], createdAt: iso(NOW) };
  await whole(service, id, async (tx: Tx) => {
    for (const kinds of [{ kinds: ["ci.check" as const] }, {}]) {
      const sent: string[] = [];
      const watched = new Proxy(tx, {
        get(target, name) {
          if (name !== "unsafe") return Reflect.get(target, name);
          return (text: string, values?: unknown[]) => (sent.push(text), target.unsafe(text, values));
        },
      });
      const { spans } = await timeSpans(watched, caller, { scope: { kind: "fleet" }, since: iso(NOW - DAY), check: "check-20", ...kinds }, NOW);
      expect(spans.length).toBe(50);
      const list = sent.filter((text) => text.includes("->> 'check'"));
      expect(list).toHaveLength(1);
      const plan = (await tx.unsafe(`explain (generic_plan, costs off) ${list[0]}`)).map((r: Record<string, string>) => r["QUERY PLAN"]).join("\n");
      expect(plan).toContain("time_spans_ci_waits");
    }
  });
});

test("a bot's hourly commands keep medians, failures and repeats crossing into a partial hour", async () => {
  const id = await team(db, "hour-commands");
  const { projectRef } = await project(db, id, "devbox", "storefront");
  const hour = 3_600_000;
  await whole(service, id, async (tx) => {
    await lockWriter(tx);
    for (const [step, duration] of [15, 70, 30].entries()) {
      const startMs = NOW - 2 * hour + step * hour + 50;
      await write(tx, { src: "n", srcKey: `run-${step}`, kind: "tool.bash", startMs, endMs: startMs + duration,
        ids: { ...projectRef, threadId: "thread", taskId: "T1" }, lane: "lane", status: "ok", label: "echo again", exitCode: step === 1 ? 1 : 0 });
    }
  });
  const reader = await mcpClient(ports, "hour-commands", await key(db, id, "reader", { role: "read" }));
  const args = { scope: { kind: "project", projectRef }, since: iso(NOW - 2 * hour), until: iso(NOW + 1000) };
  const detail = await reader.call("time_breakdown", args);
  expect(detail).toMatchObject({ topCommands: [{ n: 3, p50Ms: 30, failed: 1 }], repeated: [{ n: 3, totalMs: 115 }] });
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}, 'status.bot_hours', '{}', now())`;
  await jobsUntil(db, one, ["status.bot_hours"]);
  expect(await db.admin`select 1 from time_project_hours where team_id = ${id} and jsonb_array_length(commands) = 1`).toHaveLength(2);
  expect(await reader.call("time_breakdown", args)).toEqual(detail);
  await db.admin`update time_project_hours set commands = null where team_id = ${id}`;
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}, 'status.hour_commands', '{}', now())`;
  await jobsUntil(db, one, ["status.hour_commands"]);
  expect(await db.admin`select 1 from time_project_hours where team_id = ${id} and commands is null`).toHaveLength(0);
  expect(await reader.call("time_breakdown", args)).toEqual(detail);
  await db.admin`insert into time_spans (team_id, id, src, src_key, kind, cat, start_ms, end_ms, excl_ms, machine_id, project_id, lane, status)
    select ${id}, step + 10, 'n', step::text, 12, 1, ${NOW - hour}, ${NOW - hour + 10}, 10, 'devbox', 'storefront', 'lane', 0
    from generate_series(1, 4096) step`;
  await db.admin`update time_hours set version = version + 1 where team_id = ${id} and hour = ${NOW / hour - 1}`;
  const oversized = await reader.call("time_breakdown", args);
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}, 'status.bot_hours', '{}', now())`;
  await jobsUntil(db, one, ["status.bot_hours"]);
  expect(await db.admin`select 1 from time_project_hours where team_id = ${id} and commands = 'false'::jsonb`).toHaveLength(1);
  expect(await reader.call("time_breakdown", args)).toEqual(oversized);
});

test("a busy bot caps detail, not either period's partial-day totals", async () => {
  const id = await team(db, "busy-bot");
  const { projectRef } = await project(db, id, "devbox", "storefront");
  const hour = 3_600_000;
  const since = NOW - 7 * DAY - 1000;
  await db.admin`insert into time_spans (team_id, id, src, src_key, kind, cat, start_ms, end_ms, excl_ms, machine_id, project_id, lane, status, profile)
    select ${id}, step, 'n', step::text, 2, 0, at_ms, at_ms + 1, 1, 'devbox', 'storefront', 'lane', 0, 'high'
    from (select step, case step when 0 then ${since - 7 * DAY + hour}::bigint else ${NOW - 6 * hour}::bigint + (step / 40000) * 3600000 end as at_ms
      from generate_series(0, ${MAX_ROWS + 1}::int) step) spans`;
  await db.admin`update time_spans set profile = 'excluded' where team_id = ${id} and id = 1`;
  await db.admin`update time_spans set extra = '{"outputTokens":3.7}' where team_id = ${id} and id = 50000`;
  await db.admin`insert into time_hours (team_id, hour, version) select team_id, start_ms / 3600000, count(*) from time_spans where team_id = ${id} group by 1, 2`;
  const reader = await mcpClient(ports, "busy-bot", await key(db, id, "reader", { role: "read" }));
  const args = {
    scope: { kind: "project", projectRef }, since: iso(since), compare: { since: iso(since - 7 * DAY), until: iso(since) },
  };
  const result = await reader.call("time_breakdown", args);
  expect(result).toMatchObject({
    agentMs: MAX_ROWS + 1,
    compare: { agentMs: 1 },
    byProfile: [{ profile: "high", agentMs: MAX_ROWS, outputTokens: 4 }],
    coverage: { capped: true, complete: false },
    truncated: true,
  });
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}, 'status.bot_hours', '{}', now())`;
  for (let round = 0; round < 8; round++) await one.jobs();
  expect(await db.admin`select 1 from jobs where team_id = ${id} and kind = 'status.bot_hours'`).toHaveLength(0);
  expect(await db.admin`select 1 from time_project_hours where team_id = ${id}`).toHaveLength(7);
  expect(await reader.call("time_breakdown", args)).toEqual(result);
  const trace = new Trace("read", "time_breakdown");
  const summary = await whole(service, id, (tx) => inTrace(trace, () => projectSummary(tx, projectRef, NOW - 5 * hour, NOW, undefined, MAX_ROWS)));
  expect(summary.profiles).toEqual([{ profile: "high", agent: 160002, model: 160002, tokens: 4 }]);
  expect(trace.steps.filter((step) => step.kind === "db")).toHaveLength(1);
  await db.admin`insert into time_hours (team_id, hour, version, project_version)
    select ${id}, ${NOW / hour}::bigint - step, 1, 1 from generate_series(100, 160, 2) step`;
  const reads: number[][] = [];
  const recent = await whole(service, id, (tx) => {
    const observed = new Proxy(tx, { get(target, prop) {
      if (prop !== "unsafe") return Reflect.get(target, prop);
      return (sql: string, args: number[]) => {
        reads.push(args.slice(0, 2));
        return tx.unsafe(sql, args);
      };
    } });
    return projectSummary(observed, projectRef, NOW - 30 * DAY, NOW, [NOW - 30 * DAY, NOW], MAX_ROWS);
  });
  expect(recent.excluded?.id).toBe("1");
  expect(reads).toEqual([[NOW - 6 * hour, NOW - 5 * hour]]);
}, 30_000);

test("finished hours count open spans until the requested end, then a late close invalidates just its hour", async () => {
  const id = await team(db, "open-hour");
  const { projectRef } = await project(db, id, "devbox", "storefront");
  const hour = 3_600_000;
  const startMs = NOW - 2 * hour + 500;
  const open = { src: "n", srcKey: "open", kind: "model.message", startMs, ids: { ...projectRef, profile: "high" }, lane: "lane", status: "ok" } as const;
  await whole(service, id, async (tx) => {
    await lockWriter(tx);
    await write(tx, open);
    await write(tx, { ...open, srcKey: "edge", startMs: NOW + 100, endMs: NOW + 400 });
  });
  const reader = await mcpClient(ports, "open-hour", await key(db, id, "reader", { role: "read" }));
  const args = { scope: { kind: "project", projectRef }, since: iso(NOW - 3 * hour), until: iso(NOW + 1000) };
  const detail = await reader.call("time_breakdown", args);
  expect(detail).toMatchObject({ agentMs: 2 * hour + 800 });
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}, 'status.bot_hours', '{}', now())`;
  await one.jobs();
  expect(await db.admin`select 1 from time_project_hours where team_id = ${id}`).toHaveLength(1);
  expect(await reader.call("time_breakdown", args)).toEqual(detail);
  await whole(service, id, async (tx) => {
    await lockWriter(tx);
    await write(tx, { ...open, endMs: startMs + 70 });
  });
  expect(await reader.call("time_breakdown", args)).toMatchObject({ agentMs: 370, byProfile: [{ profile: "high", modelMs: 370 }] });
});

test("starts close both previously parked threads and threads parked earlier on the same page", async () => {
  const id = await team(db, "usage-parks");
  await whole(service, id, async (tx) => {
    const log = async (step: number, type: string, threadId: string, machineId = "m1") => {
      const event = { type, threadId, machineId, at: iso(NOW + step), summary: type };
      await tx`insert into events (type, machine_id, created_ms, data) values (${type}, ${machineId}, ${NOW + step}, ${event}::jsonb)`;
    };
    await log(1, "thread.usage_limited", "old");
    await projectPage(tx);
    await log(2, "thread.started", "old", "m2");
    await log(3, "thread.started", "new");
    await log(4, "thread.usage_limited", "new");
    await log(5, "thread.started", "old");
    await log(6, "thread.started", "new");
    await log(7, "thread.started", "new");
    await projectPage(tx);
    expect(await tx`select thread_id, end_ms from time_spans order by start_ms`).toEqual([
      { thread_id: "old", end_ms: String(NOW + 5) },
      { thread_id: "new", end_ms: String(NOW + 6) },
    ]);
  });
});

test("the event log is projected once, in order, while both instances walk it", async () => {
  const a = await team(db, "projected");
  const order = await project(db, a, "m1", "p1");
  const [task] = await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    return await tx<{ n: string }[]>`
      insert into tasks (machine_id, project_id, workstream_id, state, data) values ('m1', 'p1', ${order.workstreamId}, 'queued', ${{ title: "Port time", kind: "write" }}::jsonb) returning n`;
  });
  const taskId = `T${task?.n}`;
  const log = async (at: number, type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${a}, true)`;
      await tx`insert into events (created_ms, type, machine_id, data) values (${at}, ${type}, 'm1', ${{ at: iso(at), type, summary: type, machineId: "m1", projectId: "p1", data, ...extra }}::jsonb)`;
    });
  await log(NOW - 60_000, "workstream.created", { workstreamId: order.workstreamId });
  await log(NOW - 50_000, "task.queued", { taskId, queuedReason: "every slot is busy" });
  await log(NOW - 20_000, "task.started", { taskId }, { threadId: "th-1" });
  // Both instances walk the log at once, several times: the cursor's row takes them in turn.
  const walk = (on: Instance) => whole(on.service.db, a, (tx) => projectPage(tx));
  await Promise.all([walk(one), walk(two), walk(one), walk(two)]);
  const spans = await db.admin<{ kind: string; start_ms: string; end_ms: string | null; task_id: string; workstream_id: string }[]>`
    select kind, start_ms, end_ms, task_id, workstream_id from time_spans where team_id = ${a}`;
  expect(spans).toEqual([{ kind: "30", start_ms: String(NOW - 50_000), end_ms: String(NOW - 20_000), task_id: taskId, workstream_id: order.workstreamId }]);
  expect((await rollups(a)).find((r) => r.scope === "task")).toEqual({ scope: "task", n: "1", ms: "30000" });
  expect(await db.admin`select workstream_id, start_ms from time_orders where team_id = ${a}`).toEqual([{ workstream_id: order.workstreamId, start_ms: String(NOW - 60_000) }]);
  // The upkeep job was added once, whoever walked first.
  expect((await db.admin`select 1 from jobs where team_id = ${a} and kind = ${UPKEEP_KIND}`).length).toBe(1);
});

test("a team idle for 40 days keeps no row past its time, with its hourly upkeep still waiting", async () => {
  const a = await team(db, "idle-40-days");
  expect(await send(one, a, "m1", { fromRid: 1, toRid: 3, spans: [span(1), span(2), span(3)] })).toEqual({ upto: 3 });
  const kept = async () => {
    const [row] = await db.admin`select (select count(*)::int from time_spans where team_id = ${a}) as spans, (select count(*)::int from time_labels where team_id = ${a}) as labels,
      (select count(*)::int from time_hours where team_id = ${a}) as hours, (select count(*) > 0 from time_rollups where team_id = ${a}) as totals`;
    return row;
  };
  expect(await kept()).toEqual({ spans: 3, labels: 3, hours: 1, totals: true });
  // A run of either job, whatever the team's other ones do.
  const due = async () => {
    await db.admin`update jobs set due_at = now() where team_id = ${a} and kind in (${UPKEEP_KIND}, ${PRUNE_KIND}) and due_at < 'infinity'`;
    await jobsUntil(db, one, [UPKEEP_KIND, PRUNE_KIND]);
  };
  try {
    await db.admin`update team_awake set until = now() - interval '1 minute' where team_id = ${a}`;
    await awakeBeat(one.service, []);
    later = 29 * DAY;
    await due();
    expect(await kept()).toEqual({ spans: 3, labels: 3, hours: 1, totals: true });
    later = 40 * DAY;
    await due();
    // The day's totals are kept 400 days.
    expect(await kept()).toEqual({ spans: 0, labels: 0, hours: 0, totals: true });
    later = 402 * DAY;
    await due();
    expect(await kept()).toEqual({ spans: 0, labels: 0, hours: 0, totals: false });
  } finally {
    later = 0;
  }
  const jobs = await db.admin<{ kind: string; parked: boolean }[]>`select kind, due_at = 'infinity' as parked from jobs where team_id = ${a} and kind in (${UPKEEP_KIND}, ${PRUNE_KIND}) order by kind`;
  expect(jobs).toEqual([{ kind: UPKEEP_KIND, parked: true }, { kind: PRUNE_KIND, parked: false }]);
});

test("the daily prune goes through every label the same day, however many an idle team left", async () => {
  const a = await team(db, "idle-many-labels");
  expect(await send(one, a, "m1", { fromRid: 1, toRid: 1, spans: [span(1)] })).toEqual({ upto: 1 });
  await db.admin`insert into time_labels (team_id, id, hash, family, text)
    select ${a}::uuid, 10 + n, decode(md5('many' || n), 'hex'), 'bun', 'bun test ' || n from generate_series(1, ${2 * LABELS_SWEPT}) n`;
  // Where the hourly upkeep's walk rests at its end, past every label.
  await db.admin`insert into time_cursors (team_id, source, value) values (${a}, 'labels', ${10 + 2 * LABELS_SWEPT})`;
  const labels = async () => (await db.admin<{ n: number }[]>`select count(*)::int as n from time_labels where team_id = ${a}`)[0]?.n;
  const wait = async () => (await db.admin<{ s: number }[]>`select extract(epoch from due_at - now())::int as s from jobs where team_id = ${a} and kind = ${PRUNE_KIND}`)[0]?.s ?? 0;
  const left: (number | undefined)[] = [];
  try {
    later = 40 * DAY;
    do {
      await db.admin`update jobs set due_at = now() where team_id = ${a} and kind = ${PRUNE_KIND}`;
      await jobsUntil(db, one, [PRUNE_KIND]);
      left.push(await labels());
    } while ((await wait()) <= 60 && left.length < 10);
  } finally {
    later = 0;
  }
  expect(left).toEqual([LABELS_SWEPT + 1, 1, 0]);
  expect(await wait()).toBeGreaterThan(80_000);
});

test("the change that brings the daily prune gives it to a team whose hourly upkeep waits, and to none without one", async () => {
  const [idle, none] = [await team(db, "prune-parked"), await team(db, "prune-none")];
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${idle}, ${UPKEEP_KIND}, '{}'::jsonb, 'infinity')`;
  const added = await db.admin.begin(async (tx) => {
    const sql = area.migrations?.find((m) => m.name.endsWith("_status_time_prune"))?.sql as string;
    await tx.unsafe(sql).simple();
    const rows = await tx`select team_id, due_at between now() + interval '1 hour' and now() + interval '25 hours' as soon from jobs where kind = ${PRUNE_KIND} and team_id in (${idle}, ${none})`;
    return rows;
  });
  expect(added).toEqual([{ team_id: idle, soon: true }]);
});

test("open spans in whole UTC days count in agentMs, byCategory, compare, and every table without exceeding the total", async () => {
  const id = await team(db, "open-whole-day");
  const { projectRef, workstreamId } = await project(db, id, "devbox", "storefront");
  const hour = 3_600_000;
  const baseDay = Math.floor(NOW / DAY) * DAY;
  const openStart = baseDay - 2 * DAY + 6 * hour; // inside whole UTC days of 7d and 30d
  const openWaitStart = baseDay - 2 * DAY + 8 * hour;
  const cmpOpenStart = baseDay - 10 * DAY + 5 * hour; // inside whole UTC days of 7d compare
  const since7d = NOW - 7 * DAY;
  const since30d = NOW - 30 * DAY;

  await whole(service, id, async (tx) => {
    await lockWriter(tx);
    // Closed work in a whole day
    await write(tx, {
      src: "n",
      srcKey: "closed-model",
      kind: "model.message",
      startMs: baseDay - 3 * DAY + hour,
      endMs: baseDay - 3 * DAY + hour + 10_000,
      ids: { ...projectRef, workstreamId, role: "implementer", profile: "opus" },
      lane: "lane",
      status: "ok",
    });
    // Open spans starting inside a finished whole UTC day (current period)
    await write(tx, {
      src: "h",
      srcKey: "open-park",
      kind: "park.usage",
      startMs: openStart,
      ids: { ...projectRef, workstreamId, role: "implementer", profile: "gemini-4-neon-low" },
      lane: "thread:devbox/th-park",
      status: "ok",
    });
    await write(tx, {
      src: "h",
      srcKey: "open-wait",
      kind: "wait.request",
      startMs: openWaitStart,
      ids: { ...projectRef, workstreamId, role: "lead", profile: "opus" },
      lane: `requests:${workstreamId}`,
      status: "ok",
      extra: { key: "API_KEY" },
    });
    // Open span inside a finished whole UTC day of the comparison period
    await write(tx, {
      src: "h",
      srcKey: "cmp-open-park",
      kind: "park.usage",
      startMs: cmpOpenStart,
      ids: { ...projectRef, workstreamId, role: "implementer", profile: "gemini-4-neon-low" },
      lane: "thread:devbox/th-cmp",
      status: "ok",
    });
  });

  const reader = await mcpClient(ports, "open-whole-day", await key(db, id, "reader", { role: "read" }));
  type BreakdownOut = {
    agentMs: number;
    byCategory: { cat: string; ms: number }[];
    byProfile?: { profile: string; agentMs: number }[];
    humanWait: { totalMs: number };
    compare?: { agentMs: number; byCategory: { cat: string; ms: number }[] };
  };
  const checkInvariants = (out: BreakdownOut) => {
    const catSum = out.byCategory.reduce((s, c) => s + c.ms, 0);
    expect(catSum).toBe(out.agentMs);
    const profSum = (out.byProfile ?? []).reduce((s, p) => s + p.agentMs, 0);
    expect(profSum).toBeLessThanOrEqual(out.agentMs);
    const humanMs = out.byCategory.find((c) => c.cat === "human")?.ms ?? 0;
    expect(out.humanWait.totalMs).toBeLessThanOrEqual(humanMs);
    expect(humanMs).toBeLessThanOrEqual(out.agentMs);
    if (out.compare) {
      expect(out.compare.byCategory.reduce((s, c) => s + c.ms, 0)).toBe(out.compare.agentMs);
    }
  };
  const breakdown = (args: Record<string, unknown>) => reader.call("time_breakdown", args) as Promise<BreakdownOut>;

  const expectedOpenPark = NOW - openStart;
  const expectedOpenWait = NOW - openWaitStart;
  const expected7dTotal = 10_000 + expectedOpenPark + expectedOpenWait;
  const expectedCmpTotal = since7d - cmpOpenStart;

  const args7d = {
    scope: { kind: "fleet" as const },
    since: iso(since7d),
    until: iso(NOW),
    compare: { since: iso(since7d - 7 * DAY), until: iso(since7d) },
  };
  const args30d = { scope: { kind: "fleet" as const }, since: iso(since30d), until: iso(NOW) };
  const argsRole = { scope: { kind: "fleet" as const }, filters: { role: "implementer" as const }, since: iso(since7d), until: iso(NOW) };
  const argsBot = { scope: { kind: "project" as const, projectRef }, since: iso(since7d), until: iso(NOW) };
  const argsMachine = { scope: { kind: "machine" as const, machineId: projectRef.machineId }, since: iso(since7d), until: iso(NOW) };
  const argsLead = { scope: { kind: "lead" as const, projectRef }, since: iso(since7d), until: iso(NOW) };
  const argsOrder = { scope: { kind: "order" as const, workstreamId }, since: iso(since7d), until: iso(NOW) };

  const verifyAll = async () => {
    const fleet7d = await breakdown(args7d);
    const fleet30d = await breakdown(args30d);
    const roleImpl = await breakdown(argsRole);
    const bot7d = await breakdown(argsBot);
    const machine7d = await breakdown(argsMachine);
    const lead7d = await breakdown(argsLead);
    const order7d = await breakdown(argsOrder);

    for (const out of [fleet7d, fleet30d, roleImpl, bot7d, machine7d, lead7d, order7d]) checkInvariants(out);
    expect(fleet7d.agentMs).toBe(expected7dTotal);
    expect(fleet7d.compare?.agentMs).toBe(expectedCmpTotal);
    expect(roleImpl.agentMs).toBeLessThanOrEqual(fleet7d.agentMs);
    expect(bot7d.agentMs).toBe(expected7dTotal);
    expect(machine7d.agentMs).toBe(expected7dTotal);
    expect(lead7d.agentMs).toBe(expectedOpenWait);
    expect(order7d.agentMs).toBe(expected7dTotal);
    expect(fleet30d.agentMs).toBe(expected7dTotal + (NOW - cmpOpenStart));
    return { fleet7d, fleet30d, roleImpl, bot7d, machine7d, lead7d, order7d };
  };

  // Fallback path (before summaries are folded)
  const raw = await verifyAll();

  // Fold finished hours and days, then verify the summaries give the same answer
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${id}, 'status.bot_hours', '{}', now())`;
  for (let round = 0; round < 20; round++) {
    await one.jobs();
    if ((await db.admin`select 1 from jobs where team_id = ${id} and kind = 'status.bot_hours' limit 1`).length === 0) break;
  }
  const fast = await verifyAll();
  expect(fast).toEqual(raw);
}, 30_000);

test("park.usage closes on task end/restart, order close, repeated limit, lead restart, and closeLeft repairs orphaned parks", async () => {
  const id = await team(db, "park-lifecycle");
  const orderA = await project(db, id, "devbox", "bot-a");
  const orderB = await project(db, id, "devbox", "bot-b");
  const mkTask = async (workstreamId: string, projectId: string, threadId: string, state = "idle", endedAt?: string) => {
    const [row] = await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${id}, true)`;
      return await tx<{ n: string }[]>`
        insert into tasks (machine_id, project_id, workstream_id, state, thread_id, ended_at, data)
        values ('devbox', ${projectId}, ${workstreamId}, ${state}, ${threadId}, ${endedAt ?? null}, ${{ title: "Work", kind: "write", state, ...(endedAt ? { endedAt } : {}) }}::jsonb)
        returning n`;
    });
    return `T${row!.n}`;
  };

  const tCancel = await mkTask(orderA.workstreamId, "bot-a", "th-cancel");
  const tRestart = await mkTask(orderA.workstreamId, "bot-a", "th-restart-1");
  const tOrderDone = await mkTask(orderB.workstreamId, "bot-b", "th-order-done");
  const tStillParked = await mkTask(orderA.workstreamId, "bot-a", "th-still-parked", "idle");

  await whole(service, id, async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, thread_machine)
      values ('devbox', 'bot-a', 'th-lead-1', ${iso(NOW - 50_000)}, 1, ${RUNNER_ID})`;

    const log = async (offset: number, type: string, extra: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => {
      const at = NOW + offset;
      const machineId = (extra.machineId as string | undefined) ?? "devbox";
      const threadId = extra.threadId as string | undefined;
      const projectId = extra.projectId as string | undefined;
      const event = { at: iso(at), type, summary: type, machineId, ...(projectId ? { projectId } : {}), ...(threadId ? { threadId } : {}), data };
      await tx`insert into events (type, machine_id, created_ms, data) values (${type}, ${machineId}, ${at}, ${event}::jsonb)`;
    };

    await log(1, "workstream.created", { projectId: "bot-b" }, { workstreamId: orderB.workstreamId });
    // 1. Repeated usage_limited on same thread closes prior park, then task.cancelled closes the second
    await log(10, "thread.usage_limited", { threadId: "th-cancel" });
    await log(20, "thread.usage_limited", { threadId: "th-cancel" });
    await log(30, "task.cancelled", {}, { taskId: tCancel });
    // 2. task.started on a new thread closes park opened on old thread
    await log(40, "thread.usage_limited", { threadId: "th-restart-1" });
    await log(50, "task.started", { threadId: "th-restart-2" }, { taskId: tRestart });
    // 3. workstream.done closes park on its order's task
    await log(60, "thread.usage_limited", { threadId: "th-order-done" });
    await log(70, "workstream.done", { projectId: "bot-b" }, { workstreamId: orderB.workstreamId });
    // 4. lead.started on a new thread closes park on old hosted lead thread
    await log(80, "thread.usage_limited", { machineId: RUNNER_ID, threadId: "th-lead-1" });
    await log(90, "lead.started", { projectId: "bot-a", threadId: "th-lead-2" }, { sessionGeneration: 2 });
    // 5. Genuinely still parked task stays open
    await log(100, "thread.usage_limited", { threadId: "th-still-parked" });

    while (await projectPage(tx)) {}

    const rows = await tx<{ thread_id: string | null; start_ms: string; end_ms: string | null }[]>`
      select thread_id, start_ms, end_ms from time_spans where kind = ${kindCode("park.usage")} order by start_ms, id`;
    expect(rows).toEqual([
      { thread_id: "th-cancel", start_ms: String(NOW + 10), end_ms: String(NOW + 20) },
      { thread_id: "th-cancel", start_ms: String(NOW + 20), end_ms: String(NOW + 30) },
      { thread_id: "th-restart-1", start_ms: String(NOW + 40), end_ms: String(NOW + 50) },
      { thread_id: "th-order-done", start_ms: String(NOW + 60), end_ms: String(NOW + 70) },
      { thread_id: "th-lead-1", start_ms: String(NOW + 80), end_ms: String(NOW + 90) },
      { thread_id: "th-still-parked", start_ms: String(NOW + 100), end_ms: null },
    ]);
  });

  // Open park.usage spans whose task, order or lead has already moved on: closeLeft ends them without touching the still-parked one.
  const tEndedOrphan = await mkTask(orderA.workstreamId, "bot-a", "th-ended-orphan", "cancelled", iso(NOW + 250));
  const tMovedOrphan = await mkTask(orderA.workstreamId, "bot-a", "th-moved-new", "running");
  await whole(service, id, async (tx) => {
    await lockWriter(tx);
    await write(tx, {
      src: "h",
      srcKey: "park/devbox/th-ended-orphan/9001",
      kind: "park.usage",
      startMs: NOW + 200,
      ids: { machineId: "devbox", projectId: "bot-a", workstreamId: orderA.workstreamId, taskId: tEndedOrphan, threadId: "th-ended-orphan", role: "implementer" },
      lane: "thread:devbox/th-ended-orphan",
      status: "ok",
    });
    await write(tx, {
      src: "h",
      srcKey: "park/devbox/th-moved-old/9002",
      kind: "park.usage",
      startMs: NOW + 210,
      ids: { machineId: "devbox", projectId: "bot-a", workstreamId: orderA.workstreamId, taskId: tMovedOrphan, threadId: "th-moved-old", role: "implementer" },
      lane: "thread:devbox/th-moved-old",
      status: "ok",
    });
    await write(tx, {
      src: "h",
      srcKey: "park/devbox/th-closed-order-orphan/9003",
      kind: "park.usage",
      startMs: NOW + 65,
      ids: { machineId: "devbox", projectId: "bot-b", workstreamId: orderB.workstreamId, threadId: "th-closed-order-orphan", role: "implementer" },
      lane: "thread:devbox/th-closed-order-orphan",
      status: "ok",
    });
    // Also a lead park whose lead row already moved to th-lead-2 on home machine (thread_machine = null)
    await tx`update leads set thread_id = 'th-lead-2', started_at = ${iso(NOW + 280)}, thread_machine = null where machine_id = 'devbox' and project_id = 'bot-a'`;
    await write(tx, {
      src: "h",
      srcKey: `park/${RUNNER_ID}/th-lead-old/9004`,
      kind: "park.usage",
      startMs: NOW + 220,
      ids: { machineId: RUNNER_ID, projectId: "bot-a", threadId: "th-lead-old", role: "lead" },
      lane: `thread:${RUNNER_ID}/th-lead-old`,
      status: "ok",
    });

    await closeLeft(tx);

    const repaired = await tx<{ src_key: string; end_ms: string | null }[]>`
      select src_key, end_ms from time_spans
      where src_key in ('park/devbox/th-ended-orphan/9001', 'park/devbox/th-moved-old/9002', 'park/devbox/th-closed-order-orphan/9003', ${`park/${RUNNER_ID}/th-lead-old/9004`})
        or thread_id = 'th-still-parked'
      order by src_key`;
    expect(repaired).toEqual([
      { src_key: "park/devbox/th-closed-order-orphan/9003", end_ms: String(NOW + 70) },
      { src_key: "park/devbox/th-ended-orphan/9001", end_ms: String(NOW + 250) },
      { src_key: "park/devbox/th-moved-old/9002", end_ms: String(NOW + 210) },
      { src_key: expect.stringContaining("park/devbox/th-still-parked/"), end_ms: null },
      { src_key: `park/${RUNNER_ID}/th-lead-old/9004`, end_ms: String(NOW + 280) },
    ]);
  });
});

test("closeLeft never preempts unprojected events, closes role-null switched lead parks, and isolates shared project_id remote leads", async () => {
  const id = await team(db, "park-usage-edge-cases");
  const { workstreamId } = await project(db, id, "devbox", "solo-bot");
  await project(db, id, "m1", "shared-app");
  await project(db, id, "m2", "shared-app");
  const iso = (ms: number) => new Date(ms).toISOString();

  await whole(service, id, async (tx) => {
    const log = async (offset: number, type: string, extra: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => {
      const at = NOW + offset;
      const machineId = (extra.machineId as string | undefined) ?? "devbox";
      const threadId = extra.threadId as string | undefined;
      const projectId = extra.projectId as string | undefined;
      const event = { at: iso(at), type, summary: type, machineId, ...(projectId ? { projectId } : {}), ...(threadId ? { threadId } : {}), data };
      await tx`insert into events (type, machine_id, created_ms, data) values (${type}, ${machineId}, ${at}, ${event}::jsonb)`;
    };

    // Ended and restarted tasks: the live tasks table already reflects final state (done / restarted thread) before projection runs,
    // and a change.queued event in the same page triggers closeLeft mid-page.
    const [ta] = await tx<{ n: string }[]>`
      insert into tasks (machine_id, project_id, workstream_id, state, thread_id, ended_at, data)
      values ('devbox', 'solo-bot', ${workstreamId}, 'done', 'th-a', ${iso(NOW + 65_000)}, ${JSON.stringify({ kind: "write", startedAt: iso(NOW + 100) })}::jsonb)
      returning n`;
    const [tb] = await tx<{ n: string }[]>`
      insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
      values ('devbox', 'solo-bot', ${workstreamId}, 'running', 'th-b2', ${JSON.stringify({ kind: "write", startedAt: iso(NOW + 100) })}::jsonb)
      returning n`;
    await tx`insert into task_threads (n, machine_id, thread_id) values (${Number(tb!.n)}, 'devbox', 'th-b1')`;

    await log(1_000, "thread.usage_limited", { threadId: "th-a" });
    await log(1_000, "thread.usage_limited", { threadId: "th-b1" });
    // Mid-page change.queued calls closeLeft(tx, workstreamId) before thread.started / task.started are projected.
    await log(2_000, "change.queued", { projectId: "solo-bot" }, { changeId: "X1", workstreamId });
    await log(5_000, "thread.started", { threadId: "th-a" });
    await log(61_000, "task.started", { threadId: "th-b2" }, { taskId: `T${tb!.n}` });
    await log(65_000, "task.completed", {}, { taskId: `T${ta!.n}` });

    // A lead switched to another thread: the switch updated leads.thread_id to th-lead-sw-2 BEFORE thread.usage_limited on th-lead-sw-1 is projected
    // (tested both with no prior lead.started event so role is null, and with a prior lead.started event).
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, thread_machine)
      values ('devbox', 'solo-bot', 'th-lead-sw-2', ${iso(NOW + 1_500)}, 2, ${RUNNER_ID})`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
      values (${RUNNER_ID}, 'th-lead-sw-1', 'solo-bot', ${iso(NOW)}, '{}'::jsonb)`;
    await log(1_000, "thread.usage_limited", { machineId: RUNNER_ID, threadId: "th-lead-sw-1" });
    await log(1_500, "lead.started", { machineId: "devbox", projectId: "solo-bot", threadId: "th-lead-sw-2" }, { sessionGeneration: 2 });

    // Two bots on different machines share project_id 'shared-app', both running hosted leads on RUNNER_ID.
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, thread_machine)
      values ('m1', 'shared-app', 'th-m1-lead', ${iso(NOW)}, 1, ${RUNNER_ID}),
             ('m2', 'shared-app', 'th-m2-lead-2', ${iso(NOW + 2_000)}, 2, ${RUNNER_ID})`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
      values (${RUNNER_ID}, 'th-m1-lead', 'shared-app', ${iso(NOW)}, '{}'::jsonb),
             (${RUNNER_ID}, 'th-m2-lead-1', 'shared-app', ${iso(NOW)}, '{}'::jsonb),
             (${RUNNER_ID}, 'th-m2-lead-2', 'shared-app', ${iso(NOW)}, '{}'::jsonb)`;
    await log(500, "lead.started", { machineId: "m1", projectId: "shared-app", threadId: "th-m1-lead" }, { sessionGeneration: 1 });
    await log(600, "lead.started", { machineId: "m2", projectId: "shared-app", threadId: "th-m2-lead-1" }, { sessionGeneration: 1 });
    await log(1_000, "thread.usage_limited", { machineId: RUNNER_ID, threadId: "th-m1-lead" });
    await log(1_100, "thread.usage_limited", { machineId: RUNNER_ID, threadId: "th-m2-lead-1" });
    // m2 restarts its hosted lead: must close m2's th-m2-lead-1 (even after leads.thread_id already switched) and NOT touch m1's th-m1-lead.
    await log(2_000, "lead.started", { machineId: "m2", projectId: "shared-app", threadId: "th-m2-lead-2" }, { sessionGeneration: 2 });
    // m2's new hosted lead also becomes parked and active.
    await log(2_500, "thread.usage_limited", { machineId: RUNNER_ID, threadId: "th-m2-lead-2" });

    while (await projectPage(tx)) {}

    // A task is parked and projected; then thread.started (+5000) and task.completed (+65000) arrive while
    // tasks.state is already 'done', and closeLeft runs (as foldSome does) before projectPage catches up.
    const [tc] = await tx<{ n: string }[]>`
      insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
      values ('devbox', 'solo-bot', ${workstreamId}, 'running', 'th-c', ${JSON.stringify({ kind: "write", startedAt: iso(NOW + 100) })}::jsonb)
      returning n`;
    await log(70_000, "thread.usage_limited", { threadId: "th-c" });
    while (await projectPage(tx)) {}
    await tx`update tasks set state = 'done', ended_at = ${iso(NOW + 134_000)} where n = ${Number(tc!.n)}`;
    await log(74_000, "thread.started", { threadId: "th-c" });
    await log(134_000, "task.completed", {}, { taskId: `T${tc!.n}` });
    await closeLeft(tx);
    // Must remain open until projectPage projects thread.started.
    const [midC] = await tx<{ end_ms: string | null }[]>`select end_ms from time_spans where thread_id = 'th-c' and kind = ${kindCode("park.usage")}`;
    expect(midC?.end_ms).toBeNull();
    while (await projectPage(tx)) {}

    // Running closeLeft after catch-up must keep both active hosted leads on shared-app open.
    await closeLeft(tx);

    const spans = await tx<{ thread_id: string | null; role: string | null; end_ms: string | null; excl_ms: string | null }[]>`
      select thread_id, role, end_ms, excl_ms from time_spans
      where kind = ${kindCode("park.usage")}
      order by thread_id, start_ms`;
    expect(spans).toEqual([
      { thread_id: "th-a", role: "implementer", end_ms: String(NOW + 5_000), excl_ms: "4000" },
      { thread_id: "th-b1", role: "implementer", end_ms: String(NOW + 61_000), excl_ms: "60000" },
      { thread_id: "th-c", role: "implementer", end_ms: String(NOW + 74_000), excl_ms: "4000" },
      { thread_id: "th-lead-sw-1", role: null, end_ms: String(NOW + 1_500), excl_ms: "500" },
      { thread_id: "th-m1-lead", role: "lead", end_ms: null, excl_ms: null },
      { thread_id: "th-m2-lead-1", role: "lead", end_ms: String(NOW + 2_000), excl_ms: "900" },
      { thread_id: "th-m2-lead-2", role: "lead", end_ms: null, excl_ms: null },
    ]);
  });
});
