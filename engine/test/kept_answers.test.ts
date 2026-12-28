// The board, the status rows and what else keeps rows between calls (../src/kept_rows.ts), after changes made on another
// instance: an instance that kept rows all along answers as one that has just started and keeps none, for a person who
// reaches every machine and for a key that reaches one; and as the reads that ask for each project by itself.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change, OrdersBoardOutput, Task } from "fleetd/contracts";
import type { Tx } from "../src/area.ts";
import type { Instance } from "../src/instance.ts";
import { callerOf } from "../src/keys/index.ts";
import { ordersBoard } from "../src/orders/board.ts";
import { SOURCES as BOARD } from "../src/orders/sources.ts";
import { SOURCES as STATUS, statusRows } from "../src/status/rows.ts";
import { database, instance, key, mcpClient, project, type TestDb, team } from "./harness.ts";

const NOW = Date.UTC(2031, 4, 6, 12);
const clock = { now: () => NOW };
const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const BOTS = [
  { machineId: "m1", projectId: "alpha" },
  { machineId: "m1", projectId: "beta" },
  { machineId: "m2", projectId: "gamma" },
];

let db: TestDb;
let warm: Instance;
let writer: Instance;
let a: string;
let b: string;
const keys: Record<string, string> = {};
const orders: Record<string, string> = {};

const as = <T>(teamId: string, work: (tx: Tx) => Promise<T>) => writer.service.db.transaction(teamId, work);

async function task(tx: Tx, n: number, state: string, more: Partial<Task> = {}) {
  const ref = BOTS[n % 3]!;
  const ended = ["done", "failed", "cancelled"].includes(state) ? at(n) : null;
  const threadRef = { machineId: ref.machineId, threadId: `s${n}` };
  const workstreamId = orders[ref.projectId]!;
  const data = { taskId: `T${n}`, kind: "write", title: `task ${n}`, attempt: 1, state, projectRef: ref, workstreamId, threadRef, createdAt: at(n + 60), ...(ended ? { endedAt: ended } : {}), ...more };
  await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, ended_at, thread_id, data)
    values (${n}, ${ref.machineId}, ${ref.projectId}, ${workstreamId}, ${state}, ${ended}, ${`s${n}`}, ${data}::jsonb)
    on conflict (team_id, n) do update set state = excluded.state, ended_at = excluded.ended_at, data = excluded.data`;
}
async function change(tx: Tx, n: number, state: string, more: Partial<Change> = {}) {
  const ref = BOTS[n % 3]!;
  const workstreamId = orders[ref.projectId]!;
  const data = { changeId: `X${n}`, repo: "acme/web", prNumber: n, prUrl: `https://github.com/acme/web/pull/${n}`, branch: `b${n}`, headSha: "a".repeat(40), projectRef: ref, workstreamId, state, reviews: [], createdAt: at(n * 100), updatedAt: at(n * 100), ...more };
  await tx`insert into changes (n, repo, pr_number, state, machine_id, project_id, train_order, data)
    values (${n}, 'acme/web', ${n}, ${state}, ${ref.machineId}, ${ref.projectId}, ${n}, ${data}::jsonb)
    on conflict (team_id, n) do update set state = excluded.state, data = excluded.data`;
}
async function thread(tx: Tx, n: number, data: Record<string, unknown>, tracked: Record<string, unknown> | null = null) {
  const ref = BOTS[n % 3]!;
  await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data, tracked)
    values (${ref.machineId}, ${`s${n}`}, ${ref.projectId}, ${at(0)}, ${{ threadId: `s${n}`, ...data }}::jsonb, ${tracked}::jsonb)
    on conflict (team_id, machine_id, thread_id) do update set data = excluded.data, tracked = excluded.tracked`;
}
async function message(tx: Tx, n: number, data: Record<string, unknown>) {
  const ref = BOTS[n % 3]!;
  await tx`insert into chat_messages (n, machine_id, project_id, seq, created_ms, data) values (${n}, ${ref.machineId}, ${ref.projectId}, ${n}, ${NOW - 100_000 + n}, ${{ messageId: `M${n}`, state: "done", ...data }}::jsonb)
    on conflict (team_id, n) do update set data = excluded.data`;
}

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  warm = await instance(db, "warm", { clock });
  writer = await instance(db, "writer", { clock });
  // Team b first, with rows of the same numbers and other words.
  for (const t of [b, a]) {
    for (const ref of BOTS) orders[ref.projectId] = (await project(db, t, ref.machineId, ref.projectId, `${ref.projectId} of ${t === a ? "a" : "b"}`)).workstreamId;
    await as(t, async (tx) => {
      const states = ["queued", "running", "idle", "done", "done", "failed", "cancelled"];
      for (let n = 1; n <= 28; n++) await task(tx, n, states[n % 7]!, t === b ? { title: `b's task ${n}` } : {});
      const of = ["queued", "ci", "merged", "refused", "abandoned", "reviewing", "merged"];
      for (let n = 1; n <= 28; n++) await change(tx, n, of[n % 7]!, t === b ? { branch: `b's change ${n}` } : {});
      for (let n = 1; n <= 28; n++) await thread(tx, n, { status: ["running", "idle", "waiting"][n % 3], ...(n % 4 ? { model: "claude-opus-5-6", effort: "high" } : {}) }, n % 5 ? null : { activeRunStarting: n % 2 === 0 });
      for (let n = 1; n <= 12; n++) await message(tx, n, { author: n % 2 ? "human" : "lead", text: `${t === a ? "a" : "b"} says ${n}` });
    });
    keys[`${t}/all`] = await key(db, t, "all", { role: "admin", human: true });
    keys[`${t}/one`] = await key(db, t, "one", { role: "read", machines: ["m1"] });
  }
}, 60_000);
afterAll(async () => {
  await Promise.all([warm.stop(), writer.stop()]);
  await db.drop();
});

/** Every answer that keeps rows, for the callers of both teams. */
async function answers(on: Instance): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, t] of [["a", a], ["b", b]] as const)
    for (const who of ["all", "one"]) {
      const caller = await mcpClient([on.httpPort], name, keys[`${t}/${who}`]!);
      const ask = async (tool: string, input: unknown = {}) => (out[`${name} ${who} ${tool} ${JSON.stringify(input)}`] = await caller.call(tool, input));
      await Promise.all([
        ask("orders_board"),
        ask("orders_board", { includeDoneSince: at(3 * 24 * 60) }),
        ask("status_get"),
        ...BOTS.flatMap((projectRef) => [ask("orders_board", { projectRef }), ask("status_get", { projectRef }), ask("agents_list", { projectRef })]),
        ask("order_get", { workstreamId: orders.alpha }),
        ask("order_get", { workstreamId: orders.gamma }),
      ]);
    }
  return out;
}

const steps: [string, (tx: Tx) => Promise<unknown>][] = [
  ["nothing", async () => {}],
  ["an agent ends and another starts", async (tx) => [await task(tx, 1, "done"), await task(tx, 7, "running"), await thread(tx, 7, { status: "running", model: "claude-opus-5-6" }, { activeRunStarting: true })]],
  ["a pull request merges, one has another branch, one is gone", async (tx) => [await change(tx, 1, "merged", { updatedAt: at(1) }), await change(tx, 8, "queued", { branch: "another" }), await tx`delete from changes where n = 15`]],
  // Old ones that are read only because a task names them, by its id or by its link.
  ["old changes named by tasks", async (tx) => [await change(tx, 25, "merged", { taskId: "T4", updatedAt: at(40 * 24 * 60) }), await task(tx, 10, "done", { result: { summary: "Done", prUrl: "https://github.com/acme/web/pull/28" } as never })]],
  ["a change of a task of another project", async (tx) => [await change(tx, 24, "merged", { taskId: "T1", updatedAt: at(40 * 24 * 60) })]],
  ["ended agents that still wait", async (tx) => [
    await thread(tx, 3, { status: "idle", watchingUntil: at(-60), watching: ["the build"] }),
    await thread(tx, 4, { status: "idle", watchingUntil: at(60), watching: ["one that is over"] }),
    await tx`insert into ci_waits (task_id, url, created_ms, progress) values ('T10', 'https://github.com/acme/web/pull/28', 1, '7/12')`,
    await tx`insert into task_questions (task_id, question_id, asked_ms, question) values ('T11', 'Q1', 5, 'Which?')`,
    await tx`update tasks set asked_ms = 5 where n = 11`,
  ]],
  ["messages", async (tx) => [await message(tx, 12, { author: "lead", text: "edited" }), await message(tx, 13, { author: "human", text: "new?" }), await tx`delete from chat_messages where n = 11`]],
  ["an order closes", (tx) => tx`update workstreams set state = 'closed', data = data || '{"state":"closed"}'::jsonb where 'W' || n = ${orders.beta!}`],
];

test("after each change made elsewhere, an instance that kept rows answers as one that has just started", async () => {
  let last = "";
  for (const [i, [what, change]] of steps.entries()) {
    await as(a, change);
    const fresh = await instance(db, `fresh${i}`, { clock });
    try {
      const [kept, whole] = [await answers(warm), await answers(fresh)];
      expect(kept, what).toEqual(whole);
      // The change is one these answers show, or the comparison says nothing.
      const said = JSON.stringify(whole);
      if (i > 0) expect(said === last, what).toBe(false);
      last = said;
    } finally {
      await fresh.stop();
    }
  }
  const mine = await answers(warm);
  const words = (t: string) => JSON.stringify(Object.entries(mine).filter(([k]) => k.startsWith(`${t} `)).map(([, v]) => v));
  expect(words("a")).not.toContain("b's ");
  expect(words("b")).toContain("b's task");
  // A key of one machine is shown nothing of the other's, though this instance keeps it.
  const one = (mine["a one orders_board {}"] as OrdersBoardOutput).orders.map((o) => o.projectRef.machineId);
  expect(new Set(one)).toEqual(new Set(["m1"]));
  expect(JSON.stringify(mine["a one status_get {}"])).not.toContain("gamma");
}, 60_000);

test("the changes of all projects in one statement are those a read per project gives", async () => {
  await warm.service.db.transaction(a, async (tx) => {
    for (const who of ["all", "one"]) {
      const caller = await callerOf(tx, keys[`${a}/${who}`]!, NOW);
      if (!caller) throw new Error("no caller");
      const per = await statusRows(warm.service, tx, caller, clock, { ...STATUS, changes: (...args) => STATUS.changes(...args) });
      expect(await statusRows(warm.service, tx, caller, clock)).toEqual(per);
      const quiet = () => undefined;
      const board = await ordersBoard(tx, caller, NOW, {}, { ...BOARD, changes: (...args) => BOARD.changes(...args) });
      expect((await ordersBoard(tx, caller, NOW, {})).show(quiet)).toEqual(board.show(quiet));
    }
  });
});
