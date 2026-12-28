// A runner's word that a hosted computer's work didn't come back (fleetd's `box_work` machine event), told to the task's
// lead (src/tasks/box_work.ts): one line per state, never again for the same event heard twice (a replay, a relink to
// the other instance, both instances at once), and nothing for a session that is no task of the team on the machine.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { MachineEvent } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { instance, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { online, session, snapshot } from "./machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

async function a(name: string): Promise<TestTeam> {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  return t;
}

/** Task T<n> of bot p1 on devbox, in session `thread` on `on` (devbox). */
async function task(t: TestTeam, n: number, thread: string, on = "devbox"): Promise<void> {
  const data = { taskId: `T${n}`, projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", title: "Fix the cart", kind: "write", state: "running", threadRef: { machineId: on, threadId: thread } };
  await db.admin`insert into tasks (team_id, n, machine_id, project_id, workstream_id, state, thread_id, data) values (${t.id}, ${n}, 'devbox', 'p1', 'W1', 'running', ${thread}, ${data}::jsonb)`;
}

const lines = async (t: TestTeam) =>
  (await db.admin<{ line: string; text: string; quiet: boolean }[]>`
    select trigger ->> 'line' as line, trigger ->> 'text' as text, quiet from lead_triggers where team_id = ${t.id} and machine_id = 'devbox' and project_id = 'p1' order by n`).map(
    (r) => ({ line: r.line, text: r.text, quiet: r.quiet }),
  );
const told = async (t: TestTeam) => (await db.admin<{ n: string }[]>`select count(*) as n from task_box_work where team_id = ${t.id}`)[0]!.n;
const cursor = (via: Instance, t: TestTeam, seq: number) =>
  until(async () => (await via.service.db.transaction(t.id, (tx) => store.cursorGet(tx, "devbox"))) === seq, `the cursor at ${seq}`);

const givenUp: MachineEvent = {
  type: "box_work",
  sessionId: "s1",
  state: "given_up",
  text: "its sandbox's work since 07:08 UTC never came back to the machine (the sandbox is gone), so fleetd gave it up and deleted the sandbox; the machine's worktree has its work as of 07:08 UTC.",
};

test("an event naming a session of another team, or one that is no task, is refused: nothing written, no line", async () => {
  const mine = await a("boxwork-mine");
  const theirs = await a("boxwork-theirs");
  // The other team's task runs in session s9 on its own devbox.
  await task(theirs, 3, "s9");
  const m = await online(mine, 0, snapshot(2, [session("s1")]));
  await cursor(two, mine, 2);
  m.say(3, { ...givenUp, sessionId: "s9" });
  m.say(4, { ...givenUp, sessionId: "nobody" });
  // Not an event a node sends.
  m.say(5, { ...givenUp, state: "lost" } as never);
  await cursor(two, mine, 5);
  for (const t of [mine, theirs]) {
    expect(await lines(t)).toEqual([]);
    expect(await told(t)).toBe("0");
  }
  // The stream goes on.
  expect((await db.admin`select 1 from machines where team_id = ${mine.id} and machine_id = 'devbox' and data ->> 'status' = 'online'`).length).toBe(1);
  m.node.close();
});
