// A bot's session that a fresh one replaced (Restart bot, a troubleshooting restart in settings, a prompt cache gone)
// hears nothing any more. On fleetd's computers its computer was paid for beside the new one's until its idle end;
// now it is asked to end as soon as the new one runs, and only if nothing is under way in it.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { CAP_CLAUDE_ACCOUNTS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Instance } from "../../src/instance.ts";
import { FRESH_AFTER_MS, switchIfDue } from "../../src/leads/fresh.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { launchedOf, restart } from "../../src/leads/start.ts";
import { ExecutorError, executors } from "../../src/tasks/executor/index.ts";
import { sender } from "../../src/tasks/queue/queue.ts";
import { asTeam, database, instance, key, mcpClient, project, stopCluster, team, type TestDb } from "../harness.ts";
import { settleLeadJobs } from "./turn.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { now: () => START };
const iso = (ms: number) => new Date(ms).toISOString();

let db: TestDb;
let one: Instance;
let t: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
/** What the machines were asked, in order: each launch, and each stop as it went out. */
const asked: unknown[] = [];
let refuses: Error | undefined;

beforeAll(async () => {
  db = await database();
  t = await team(db, "a");
  one = await instance(db, "one", { clock });
  sender(one.service).send = async (_service, _team, _r, _message, clientRequestId) => ({ runId: `run-${clientRequestId}` });
  ports(one.service).starts = { ...STARTS, launch: async (_service, _team, machineId, input) => (asked.push(`launch on ${machineId}`), `new-${input.projectId}`) };
  const known = executors(one.service);
  const call = known.call.bind(known);
  known.call = async (...args) => {
    if (args[3].op !== "stop") return await call(...args);
    asked.push({ on: args[1], ...args[3] });
    if (refuses) throw refuses;
    return { kind: "done" };
  };
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
  await asTeam(db, t, (tx) => tx`insert into claude_accounts (account, data) values ('hub', ${{ sealedOn: [RUNNER_ID, "m1"].map((machineId) => ({ machineId, fingerprint: "ab12cd34" })), updatedAt: iso(START) }}::jsonb)`);
  person = await mcpClient([one.httpPort], "a", await key(db, t, "desk", { role: "admin", human: true, person: "p_aaaaaaaa" }));
});
afterAll(() => stopCluster(db, one));
beforeEach(() => {
  asked.length = 0;
  refuses = undefined;
});

/** A bot on `machineId` whose lead's session `old-<projectId>` last did something `idleMs` ago. */
async function bot(projectId: string, machineId: string = RUNNER_ID, idleMs = 60_000) {
  const r = { machineId, projectId };
  await project(db, t, machineId, projectId, projectId);
  const profile = await one.service.db.transaction(t, (tx) => STARTS.leadProfile(tx, clock, r));
  await asTeam(db, t, async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', ${machineId}) returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values (${machineId}, ${c!.connection_id}, 1, 0, '{}'::jsonb, ${[CAP_CLAUDE_ACCOUNTS]}::jsonb) on conflict do nothing`;
    await tx`update projects set data = ${{ ...r, title: projectId, workspaceRoot: `/work/${projectId}`, kind: "project" }}::jsonb where project_id = ${projectId}`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, profile, profile_launched)
      values (${machineId}, ${projectId}, ${`old-${projectId}`}, ${iso(START - 2 * FRESH_AFTER_MS)}, 1, ${profile.name}, ${launchedOf(profile)})`;
    await tx`insert into thread_accounts (machine_id, thread_id, account) values (${machineId}, ${`old-${projectId}`}, 'hub')`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values (${machineId}, ${`old-${projectId}`}, ${projectId}, '', ${{ status: "idle", lastProgressAt: iso(START - idleMs) }}::jsonb)`;
  });
  return r;
}
const leadOf = async (projectId: string) => (await db.admin<{ thread_id: string }[]>`select thread_id from leads where team_id = ${t} and project_id = ${projectId}`)[0]?.thread_id;
const settings = async (r: { machineId: string; projectId: string }) => {
  await db.admin`update leads set switch_due = 2 where team_id = ${t} and project_id = ${r.projectId}`;
  await switchIfDue(one.service, t, r);
};
const message = async (r: { machineId: string; projectId: string }) => {
  await person.call("chat_send", { projectRef: r, text: "Start the docs.", clientRequestId: r.projectId });
  await settleLeadJobs(db, [one], t, "tasks.queue%");
};
const restarted = (r: { machineId: string; projectId: string }) => restart(one.service, t, r);

for (const [how, act, idleMs] of [
  ["restarted", restarted, 60_000],
  ["restarted in settings", settings, 60_000],
  ["written to after its prompt cache went", message, FRESH_AFTER_MS + 60_000],
] as const) {
  const id = how.replaceAll(" ", "-");
  test(`a bot on fleetd's computers ${how}: its session before ends once the new one runs`, async () => {
    await act(await bot(id, RUNNER_ID, idleMs));
    expect(await leadOf(id)).toBe(`new-${id}`);
    expect(asked).toEqual([`launch on ${RUNNER_ID}`, { on: RUNNER_ID, op: "stop", sessionId: `old-${id}`, idle: true, ifIdle: true }]);
  });

  test(`a bot on a person's own machine ${how}: its session before is left to its idle end there`, async () => {
    await act(await bot(`own-${id}`, "m1", idleMs));
    expect(await leadOf(`own-${id}`)).toBe(`new-own-${id}`);
    expect(asked).toEqual(["launch on m1"]);
  });
}

test("a bot whose session before can't be reached, or is gone, is restarted all the same", async () => {
  for (const [id, error] of [["gone", new ExecutorError("thread_not_found", RUNNER_ID, "no such session")], ["away", new Error("not linked")]] as const) {
    refuses = error;
    asked.length = 0;
    await restarted(await bot(id));
    expect(await leadOf(id)).toBe(`new-${id}`);
    expect(asked).toHaveLength(2);
  }
});

test("a restart that fails ends nothing: the session before is still the bot's", async () => {
  const r = await bot("fails");
  const { launch } = ports(one.service).starts;
  ports(one.service).starts.launch = async () => { throw new Error("no computer"); };
  try {
    await expect(restarted(r)).rejects.toThrow("no computer");
  } finally {
    ports(one.service).starts.launch = launch;
  }
  expect(await leadOf("fails")).toBe("old-fails");
  expect(asked).toEqual([]);
});
