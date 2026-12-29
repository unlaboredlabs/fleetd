// A task whose person's own sign-in was removed under it (src/tasks/signed_out.ts): its run ends `signed_out`, as
// fleetd's computers' start and a node end it when the workspace's key isn't theirs to go on on. It never fails for
// that: it waits queued, saying what it needs, using none of its recoveries, and restarts by itself in a fresh thread
// as soon as an admin lets members use the workspace's key. The node is fleetd's fake with sessions (./machine.ts); no `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { SIGNED_OUT_WORDS } from "../../src/vault/signed_out_words.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import * as claude from "../../src/vault/claude_accounts.ts";
import { starts } from "../../src/tasks/launch.ts";
import { key, mcpClient, project, type TestDb, stopTeamsCluster, startOne } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, LATER, type Machine, online, running, session, snapshot, settleTasks, launchAgent } from "./machine.ts";

let db: TestDb;
let one: Instance;
const teams: TestTeam[] = [];
const BO = "p_memberbb";

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
});
beforeEach(async () => {
  await one.beat();
});
afterAll(() => stopTeamsCluster(teams, db, one));

/** The due jobs, the jobs those add, and every start and stop they set off. */
const work = () => settleTasks(one, { db });

/** A node that starts each session it is asked for and says so, as a node does. */
const agent = () => launchAgent();

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
/** Its start ended signed out, in the hub's words (the node's `#signedOut`; fleetd's computers' `settle`). */
const signedOut = (sessionId: string, runId: string): SessionSummary =>
  session(sessionId, {
    status: "failed",
    model: "gemini-4-neon",
    latestRun: { id: runId, status: "failed", ordinal: 1, endedAt: LATER, end: "failed", failure: { class: "signed_out" as never, message: SIGNED_OUT_WORDS.google } },
    updatedAt: LATER,
  });

test("an agent whose person's Google sign-in was removed waits for a sign-in, using none of its recoveries, and restarts by itself once the workspace's key is theirs to use", async () => {
  const t = await fresh(db, "signed-out", [one.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  const node = agent();
  const m = await online(t, 0, node.answer, { capabilities: ["model_accounts"] });
  await until(async () => (await one.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
  const at = new Date(NOW).toISOString();
  await one.service.db.transaction(t.id, async (tx) => {
    const { seed } = await import("../../src/projects/profiles.ts");
    await seed(tx, clock);
    await tx`insert into profiles (name, model, effort, is_default, set_at) values ('gem', 'gemini-4-neon', 'high', 0, ${at})`;
    // The workspace's Gemini key, on the team's machine; members may not use it.
    await claude.putGeminiKey(tx, { sealedOn: [{ machineId: "devbox", fingerprint: "sha256:key" }], updatedAt: at });
    await claude.setSettings(tx, { membersUseHubApi: false });
  });
  // Bo started the order, and runs on Bo's own Google sign-in, which the machine holds.
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_owneraaa', 'Ada', 'owner', 0), (${t.id}, ${BO}, 'Bo', 'member', 1)`;
  await db.admin`update workstreams set data = data || ${{ startedBy: { personId: BO, name: "Bo" } }}::jsonb where team_id = ${t.id} and n = ${Number(order.workstreamId.slice(1))}`;
  const signin = { connectedAt: at, plan: "Google AI Pro", sealedOn: [{ machineId: "devbox", fingerprint: "ab12" }] };
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${t.id}, 'google', ${BO}, ${signin}::jsonb)`;
  await db.admin`insert into model_choices (team_id, provider, person_id, choice) values (${t.id}, 'google', ${BO}, 'subscription')`;
  const task = await starts(one.service).create(t.id, { ...order, title: "Ask Gemini", kind: "write", prompt: "Do this: ask Gemini", profile: "gem" });
  expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "running" });
  const [launch] = launches(m);
  if (!launch) throw new Error("no launch");
  expect(launch.modelAccount).toEqual({ provider: "google", account: { kind: "person", personId: BO } });

  // Bo removes the sign-in, and the agent's next start ends signed out.
  await db.admin`delete from model_accounts where team_id = ${t.id} and provider = 'google' and account = ${BO}`;
  node.say(m, signedOut(launch.sessionId, launch.runId));
  await until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === 2, "its end in the log");
  await work();
  const row = async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = 1`)[0]?.data as Task;

  // Queued, never failed: none of its recoveries used, to restart in a fresh thread.
  expect(await row()).toMatchObject({ state: "queued", recovery: { count: 0, signature: "SignedOut", mode: "fresh" } });
  // Its start waits, saying what it needs, while nothing is there for it.
  expect(await starts(one.service).start(t.id, task.taskId)).toMatchObject({ state: "queued" });
  const waiting = await row();
  expect(waiting.queuedReason).toStartWith("waits for a sign-in: ");
  expect(launches(m)).toHaveLength(1);
  expect((await db.admin<{ trigger: { text: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`).map((r) => r.trigger.text)).toEqual([
    expect.stringContaining("It waits, its work kept, and restarts by itself once a sign-in or the workspace's key is there for it."),
  ]);

  // An admin lets members use the workspace's key: the save tries the queue at once (not at its next minute's try),
  // which restarts it in a fresh thread, on the key.
  const ada = await mcpClient([one.httpPort], "signed-out", await key(db, t.id, "p_owneraaa", { role: "admin", human: true, person: "p_owneraaa" }));
  expect(await ada.call("claude_settings_set", { membersUseHubApi: true })).toMatchObject({ settings: { membersUseHubApi: true } });
  await until(async () => {
    await work();
    return launches(m).length === 2;
  }, "its restart launched");
  const restart = launches(m)[1];
  expect(restart?.sessionId).not.toBe(launch.sessionId);
  expect(restart?.modelAccount).toEqual({ provider: "google", account: { kind: "hub" } });
  expect(await row()).toMatchObject({ state: "running", recovery: { count: 0 } });
  m.node.close();
});
