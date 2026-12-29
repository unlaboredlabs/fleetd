// A bot's erase beside the time projector of its team, on two instances: the projector takes the team's time writer
// lock, then closes a span of the bot's session and ends its order's row, in its events' order. An erase that deleted
// the order's row and then waited on the span would deadlock with it.
// The erase takes the writer lock before any time row, so it waits the projector out: both commit.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { erase } from "../../src/projects/erase.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { writeHub } from "../../src/status/time/ingest.ts";
import { project, type TestDb, team, stopCluster, startPair, whole } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
/** Long enough for the erase to reach the span the projector holds. */
const PAUSE_MS = 300;

let db: TestDb;
let one: Instance;
let two: Instance;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(() => stopCluster(db, one, two));

test("a bot erased while the time projector closes its session's span and ends its order: both commit, and nothing of its time is left, nor counted", async () => {
  const a = await team(db, "a");
  const { projectRef: r, workstreamId: w } = await project(db, a, "m1", "p1");
  const ids = { machineId: r.machineId, projectId: r.projectId, workstreamId: w, threadId: "s1" };
  const span = { src: "h", srcKey: "run/s1/r1", kind: "run", startMs: NOW - 60_000, ids, lane: "thread:s1", status: "ok" } as const;
  // The lead's run open, and its order's row, as the projector wrote them before.
  await whole(one.service.db, a, async (tx) => {
    await writeHub(tx, span);
    await tx`insert into time_orders (workstream_id, machine_id, project_id, start_ms) values (${w}, ${r.machineId}, ${r.projectId}, ${NOW - 120_000})`;
  });

  let started = () => {};
  const holding = new Promise<void>((resolve) => (started = resolve));
  // The projector: the writer lock and the run's span closed, then (once the erase waits where it would) the order's end.
  const projected = whole(one.service.db, a, async (tx) => {
    await writeHub(tx, { ...span, endMs: NOW });
    started();
    await Bun.sleep(PAUSE_MS);
    await tx`update time_orders set end_ms = ${NOW} where workstream_id = ${w} and end_ms is null`;
  });
  await holding;
  const erased = whole(two.service.db, a, (tx) => erase(tx, STAND_INS.erasing, r));
  const [p, e] = await Promise.allSettled([projected, erased]);
  expect(p.status).toBe("fulfilled");
  expect(e.status).toBe("fulfilled");

  // The erase committed after the projector, so it took what the projector wrote too.
  const left = async (table: string) => (await db.admin.unsafe(`select count(*)::int as n from ${table} where team_id = $1 and project_id = $2`, [a, r.projectId]))[0].n;
  expect(await left("time_spans")).toBe(0);
  expect(await left("time_orders")).toBe(0);
  // Its span uncounted with it: the hourly upkeep takes the kept count as it is.
  const [count] = await db.admin<{ value: string }[]>`select value from time_settings where team_id = ${a} and key = 'span_rows'`;
  expect(Number(count?.value)).toBe(0);
});
