// The routine ladder (src/tasks/ladder.ts), behind a bot's cheap-helpers switch: a routine job's run that fails on
// Sonnet restarts once, fresh, on Opus while the switch is on, whatever the bot's Agents pick; with it off, the same failure ends it
// failed, as every task's does. The node is fleetd's fake with sessions (./machine.ts) on the devbox.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { CAP_CODEX } from "fleetd/shared/node_link";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { modelsOn } from "../../src/projects/ai_models.ts";
import { checkedPick, setPick } from "../../src/projects/picks.ts";
import { seed } from "../../src/projects/profiles.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { starts } from "../../src/tasks/launch.ts";
import { project, type TestDb, stopTeamsCluster, startOne } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, LATER, type Machine, online, running, session, snapshot, launchAgent } from "./machine.ts";

let db: TestDb;
let one: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
});
afterAll(() => stopTeamsCluster(teams, db, one));

const agent = () => launchAgent({ send: true });

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
/** A death no resume would fix: on its own it ends the task failed. */
const broke = (sessionId: string, runId: string): SessionSummary =>
  session(sessionId, {
    status: "failed",
    latestRun: { id: runId, status: "failed", ordinal: 1, endedAt: LATER, end: "failed", failure: { class: "other", message: "the rebase went wrong" } },
    updatedAt: LATER,
  });

async function work(): Promise<void> {
  await one.jobs();
  await one.jobs();
  for (let i = 0; i < 6 && (await db.admin`select 1 from jobs where kind in ('tasks.keep', 'tasks.stop', 'tasks.retry') and due_at <= now() limit 1`).length > 0; i++) await one.jobs();
  await retriesSettled(one.service);
  await stopsSettled(one.service);
}

/** A team whose bot p1 on its devbox has its switch `on` (and its Agents pick `pick`), and a routine rebase started on Sonnet. */
async function routineFails(name: string, on: boolean, pick?: string, kind: "review" | "write" = "write", failure = broke) {
  const t = await fresh(db, name, [one.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  await one.service.db.transaction(t.id, async (tx) => {
    await seed(tx, clock);
    await tx`insert into profiles (name, model, effort, is_default, set_at) values ('sonnet', 'claude-sonnet-5-5', 'high', 0, ${new Date(NOW).toISOString()})`;
    await tx`insert into project_settings (machine_id, project_id, cheap_helpers) values ('devbox', 'p1', ${on ? 1 : null})
      on conflict (team_id, machine_id, project_id) do update set cheap_helpers = excluded.cheap_helpers`;
    if (pick?.startsWith("proxy/")) {
      await tx`insert into ai_models (model, fast, company, enabled, custom) values (${pick}, 0, 'claude', 1, 1)`;
      await setPick(tx, clock, order.projectRef, "agents", checkedPick({ model: pick, reasoning: "high" }, undefined, await modelsOn(tx)));
    } else if (pick !== undefined) await setPick(tx, clock, order.projectRef, "agents", { model: pick, reasoning: "high" });
  });
  const node = agent();
  const m = await online(t, 0, node.answer, { capabilities: [CAP_CODEX] });
  await until(async () => (await one.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
  const made = await starts(one.service).create(t.id, { ...order, title: "Rebase the dark mode PR", kind, prompt: "Rebase it.", profile: "sonnet", routine: true });
  await starts(one.service).start(t.id, made.taskId);
  const [first] = launches(m);
  if (!first) throw new Error("no launch");
  expect(first.model).toBe("claude-sonnet-5-5");
  node.say(m, failure(first.sessionId, first.runId));
  const task = async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${Number(made.taskId.slice(1))}`)[0]?.data as Task;
  return { t, m, node, task };
}

// A routine task can have a different actual provider (an explicit pick, or a profile changed
// while it ran). A safety refusal never moves it to another model, even on a ladder profile.
test("a flagged turn Codex kept gets one same-thread retry, never a ladder launch", async () => {
  const flagged = (sessionId: string, id: string) => session(sessionId, {
    status: "failed", model: "gpt-6.3-astra", updatedAt: LATER,
    latestRun: { id, status: "failed", ordinal: 1, endedAt: LATER, end: "failed", toolCalls: 0,
      failure: { class: "content_safety", keptTurn: true, message: "OpenAI flagged this turn as a possible security risk." } },
  });
  const { m, node, task } = await routineFails("flagged", true, undefined, "write", flagged);
  try {
    const retry = await until(async () => {
      await work();
      return m.calls.find((c) => c.op === "send");
    }, "one same-thread retry");
    expect(retry.sessionId).toBe(launches(m)[0]!.sessionId);
    expect(retry.text).not.toContain("Rebase it.");
    node.say(m, flagged(retry.sessionId, retry.runId));
    await until(async () => {
      await work();
      return (await task()).state === "failed" || launches(m).length > 1;
    }, "the second refusal ends the task");
    expect(launches(m)).toHaveLength(1);
    expect(m.calls.filter((c) => c.op === "send")).toHaveLength(1);
    expect((await task()).state).toBe("failed");
  } finally {
    m.node.close();
  }
});

test("a failed routine Sonnet run climbs once to Opus 5.6", async () => {
  const { m } = await routineFails("climb", true);
  try {
    await until(async () => {
      await work();
      return launches(m).length > 1;
    }, "a fresh climb launch on Opus 5.6");
    expect(launches(m)[1]?.model).toBe("claude-opus-5-6");
  } finally {
    m.node.close();
  }
});
