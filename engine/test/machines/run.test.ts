import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeNode } from "fleetd/fakes/node";
import { CAP_MACHINE_RUN } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Instance } from "../../src/instance.ts";
import { onLeadCall } from "../../src/leads/calls.ts";
import { ports } from "../../src/leads/ports.ts";
import { machineRun } from "../../src/machines/run.ts";
import { key, limitBot, project, type TestDb, startPair, stopCluster } from "../harness.ts";
import { clock, fresh, type TestTeam, until } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let mine: TestTeam;
let theirs: TestTeam;
const nodes: FakeNode[] = [];
type Answer = { result?: Record<string, unknown>; error?: { code: string; message: string } };
const answers = new Map<string, Answer>();

async function seed(name: string) {
  const team = await fresh(db, name, [one.httpPort, two.httpPort], one);
  for (const bot of ["qa", "other"]) {
    await project(db, team.id, RUNNER_ID, bot);
    await one.service.db.transaction(team.id, async (tx) => {
      await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${RUNNER_ID}, ${bot}, ${`lead-${bot}`}, '', 1)`;
    });
  }
  return team;
}

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  for (const inst of [one, two]) ports(inst.service).link = {
    send: async (_service, team, machineId, frame) => {
      expect(machineId).toBe(RUNNER_ID);
      answers.set(`${team}/${frame.id}`, frame as Answer);
    },
  };
  mine = await seed("mine");
  theirs = await seed("theirs");
});

afterAll(async () => {
  for (const node of nodes) node.close();
  await Promise.all([mine.stop(), theirs.stop()]);
  await stopCluster(db, one, two);
});

async function online(team: TestTeam, machineId: string) {
  const node = new FakeNode(team.at(1).link, { machineId, enrollToken: await team.code(machineId), capabilities: [CAP_MACHINE_RUN] });
  nodes.push(node);
  await node.tag("welcome");
  await until(async () => (await team.machine(machineId))?.status === "online");
  return node;
}

async function call(inst: Instance, team: TestTeam, machine: string, input: Record<string, unknown>, bot = "qa", retry?: string) {
  const id = crypto.randomUUID();
  const callId = retry ?? `cli-42-${id}`;
  await onLeadCall({ team: team.id, machine: RUNNER_ID }, {
    t: "lead_call", id, callId, resent: !!retry, cwd: `/work/${bot}`, threadId: `lead-${bot}`, call: { op: "machine_run", machine, ...input },
  }, inst.service);
  const answer = answers.get(`${team.id}/${id}`);
  if (!answer) throw new Error("No reply to the lead");
  return { ...answer, callId };
}

const output = { stdout: "18G free", stderr: "", exitCode: 0, timedOut: false, truncated: false };
const runs = (node: FakeNode) => node.frames.filter((frame) => frame.t === "machine_run");

test("a lead off its bot's machine can run commands only on the pinned home machine", async () => {
  const home = await online(mine, "bench");
  const other = await online(mine, "elsewhere");
  const { projectRef } = await project(db, mine.id, "bench", "pinned");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, own_machines_only) values (${mine.id}, 'bench', 'pinned', true)`;
  const caller = { projectRef, by: "lead:bench/pinned", via: RUNNER_ID, agent: { kind: "lead" as const } };
  const run = (machine: string) => machineRun(one.service, mine.id, caller, { op: "machine_run", machine, command: "pwd" });
  await expect(run("elsewhere")).rejects.toThrow(/only run agents.*bench/);
  expect(runs(other)).toHaveLength(0);
  const pending = run("bench");
  const request = await home.tag("machine_run");
  home.send({ t: "machine_result", id: request.id, ...output });
  expect(await pending).toMatchObject(output);
});

test("background handles follow the bot across instances, not other bots or teams, and expire", async () => {
  const node = await online(mine, "worker");
  await online(theirs, "worker");
  const started = await call(one, mine, "worker", { command: "df -h", background: true });
  const handle = started.result?.handle;
  expect(typeof handle).toBe("string");
  expect(started.result?.running).toBe(true);
  const request = await node.tag("machine_run");
  expect(await call(two, mine, "worker", { handle })).toMatchObject({ result: { handle, running: true } });
  node.send({ t: "machine_result", id: request.id, ...output, timedOut: true, truncated: true, exitCode: null });
  await until(async () => (await db.admin`select 1 from machine_runs where team_id = ${mine.id} and result is not null`).length > 0);
  expect((await call(two, mine, "worker", { handle })).result).toMatchObject({
    handle, running: false, stdout: output.stdout, timedOut: true, truncated: true, notice: expect.stringMatching(/timed out.*truncated/i),
  });
  expect((await call(two, mine, "worker", { handle }, "other")).error?.code).toBe("not_found");
  expect((await call(two, theirs, "worker", { handle })).error?.code).toBe("not_found");
  await db.admin`update machine_runs set expires_ms = 0 where team_id = ${mine.id}`;
  expect((await call(one, mine, "worker", { handle })).error?.code).toBe("not_found");
  expect(runs(node)).toHaveLength(1);
});

test("offline, disabled and restricted computers never receive the command", async () => {
  const node = await online(theirs, "disabled");
  const input = { command: "df -h" };
  await db.admin`insert into machine_roles (team_id, machine_id, agents, sessions) values (${theirs.id}, 'disabled', 0, 1)`;
  expect((await call(one, theirs, "disabled", input)).error?.code).toBe("forbidden");
  expect(runs(node)).toHaveLength(0);
  node.close();
  await until(async () => (await theirs.link("disabled"))?.connection_id === null);
  await db.admin`delete from machine_roles where team_id = ${theirs.id} and machine_id = 'disabled'`;
  expect((await call(one, theirs, "disabled", input)).error?.code).toBe("machine_offline");
  const limited = await online(theirs, "limited");
  await key(db, theirs.id, "limited", { human: true, role: "operate", machines: [RUNNER_ID] });
  expect((await call(one, theirs, "limited", input)).error?.code).toBe("forbidden");
  expect(runs(limited)).toHaveLength(0);
});

test("the list of background commands is the workspace's: a limited bot's fill it too, and the refusal doesn't say whose", async () => {
  const team = await seed("full");
  const node = await online(team, "worker");
  const { projectRef } = await project(db, team.id, "m2", "pay");
  await db.admin`insert into machine_runs (team_id, handle, bot_machine, project_id, target_machine, instance_id, expires_ms)
    select ${team.id}, gen_random_uuid(), 'm2', 'pay', 'worker', ${one.id}, ${clock.now() + 600_000} from generate_series(1, 128)`;
  await limitBot(db, team.id, projectRef, [], false);
  const answer = await call(one, team, "worker", { command: "df -h", background: true });
  expect(answer.error).toMatchObject({ code: "failed", message: "The workspace's background command list is full. Try again when older results expire." });
  expect(JSON.stringify(answer)).not.toContain("pay");
  expect(runs(node)).toHaveLength(0);
  await team.stop();
});
