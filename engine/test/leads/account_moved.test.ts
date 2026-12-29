// A bot made before its team had a Claude key (a new team on fleetd's computers): its lead's thread launched on no
// account, and a refused sign-in tells where an admin adds the key, never `claude auth login` on a machine the bot has
// none of. The key saved afterwards reaches that bot at its next message: a fresh session on the key, with no remake
// and no Restart lead (fleetd's test/lead-account-change.test.ts). The write queue's sender and the lead's
// launch are fakes that record what they were asked (no node, no `claude`).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { CAP_CLAUDE_ACCOUNTS } from "fleetd/hub/claude_accounts/setup";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Instance } from "../../src/instance.ts";
import { freshDue } from "../../src/leads/fresh.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { launchedOf } from "../../src/leads/start.ts";
import { sender } from "../../src/tasks/queue/queue.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster, asTeam } from "../harness.ts";
import { settleLeadJobs } from "./turn.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { now: () => START };
const iso = (ms: number) => new Date(ms).toISOString();
const R = { machineId: RUNNER_ID, projectId: "p1" };

let db: TestDb;
let one: Instance;
let t: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
const sent: string[] = [];
const launched: { prompt: string; claudeAccount?: unknown }[] = [];

const as = <T>(work: (tx: Bun.SQL) => Promise<T>): Promise<T> => asTeam(db, t, work);

/** The instance runs what is due, round after round, until no job of the leads area is left due. */
const settle = () => settleLeadJobs(db, [one], t, "tasks.queue%");

beforeAll(async () => {
  db = await database();
  t = await team(db, "a");
  one = await instance(db, "one", { clock });
  sender(one.service).send = async (_service, _team, _r, message, clientRequestId) => {
    sent.push(message);
    return { runId: `run-${clientRequestId}` };
  };
  ports(one.service).starts = {
    ...STARTS,
    launch: async (_service, _team, _machineId, input) => {
      launched.push({ prompt: input.prompt, ...(input.claudeAccount === undefined ? {} : { claudeAccount: input.claudeAccount }) });
      return `th-new-${launched.length}`;
    },
  };
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
  person = await mcpClient([one.httpPort], "a", await key(db, t, "desk", { role: "admin", human: true, person: "p_aaaaaaaa" }));
  // fleetd's computers' machine, linked to the instance, its node running work on Claude accounts.
  await project(db, t, RUNNER_ID, "p1", "Order of p1");
  const profile = await one.service.db.transaction(t, (tx) => STARTS.leadProfile(tx, clock, R));
  await as(async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', ${RUNNER_ID}) returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values (${RUNNER_ID}, ${c?.connection_id ?? null}, 1, 0, '{}'::jsonb, ${[CAP_CLAUDE_ACCOUNTS]})`;
    await tx`update projects set data = ${{ ...R, title: "p1", workspaceRoot: "/work/p1", kind: "project" }}::jsonb where project_id = 'p1'`;
    // The bot's lead, made before the team had a key: its thread launched on no account (no thread_accounts row),
    // idle a minute, so nothing else makes its next turn fresh.
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, profile, profile_launched)
      values (${RUNNER_ID}, 'p1', 'th-p1', ${iso(START - 120_000)}, 1, ${profile.name}, ${launchedOf(profile)})`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values (${RUNNER_ID}, 'th-p1', 'p1', '', ${{ status: "idle", lastProgressAt: iso(START - 60_000) }}::jsonb)`;
  });
});
afterAll(() => stopCluster(db, one));
beforeEach(() => {
  sent.length = 0;
  launched.length = 0;
});

test("a key saved after the bot was made reaches it at its next message: a fresh session on the key, then that session", async () => {
  // No key yet: the message goes to the lead's session as it is.
  await person.call("chat_send", { projectRef: R, text: "Hello?", clientRequestId: "k-1" });
  await settle();
  expect(launched).toEqual([]);
  expect(sent).toHaveLength(1);

  // The team's key, saved and sealed to fleetd's computers' machine.
  await as((tx) => tx`insert into claude_accounts (account, data) values ('hub', ${{ sealedOn: [{ machineId: RUNNER_ID, fingerprint: "ab12cd34" }], updatedAt: iso(START) }}::jsonb)`);
  sent.length = 0;
  await person.call("chat_send", { projectRef: R, text: "Start the docs.", clientRequestId: "k-2" });
  await settle();
  expect(sent).toEqual([]);
  expect(launched).toHaveLength(1);
  expect(launched[0]?.claudeAccount).toEqual({ kind: "hub" });
  expect(launched[0]?.prompt).toContain("Start the docs.");
  const [row] = await db.admin<{ thread_id: string; session_generation: string }[]>`select thread_id, session_generation from leads where team_id = ${t} and project_id = 'p1'`;
  expect(row).toEqual({ thread_id: "th-new-1", session_generation: "2" });

  // The new session runs on the key (the launch records it, as the executor does): the next message goes to it.
  await as(async (tx) => {
    await tx`insert into thread_accounts (machine_id, thread_id, account) values (${RUNNER_ID}, 'th-new-1', 'hub')`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values (${RUNNER_ID}, 'th-new-1', 'p1', '', ${{ status: "idle", lastProgressAt: iso(START - 1_000) }}::jsonb)`;
  });
  launched.length = 0;
  await person.call("chat_send", { projectRef: R, text: "And the README.", clientRequestId: "k-3" });
  await settle();
  expect(launched).toEqual([]);
  expect(sent).toHaveLength(1);
});

async function geminiLead(projectId: string) {
  const r = { machineId: RUNNER_ID, projectId };
  await project(db, t, RUNNER_ID, projectId, `Order of ${projectId}`);
  const profile = await one.service.db.transaction(t, (tx) => STARTS.leadProfile(tx, clock, r));
  const launched = launchedOf(profile);
  const thread = `th-${projectId}`;
  await as(async (tx) => {
    await tx`insert into claude_accounts (account, data) values ('hub', ${{ sealedOn: [{ machineId: RUNNER_ID, fingerprint: "ab12cd34" }], updatedAt: iso(START) }}::jsonb) on conflict do nothing`;
    await tx`update projects set data = ${{ ...r, title: projectId, workspaceRoot: `/work/${projectId}`, kind: "project" }}::jsonb where project_id = ${projectId}`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, profile, profile_launched)
      values (${RUNNER_ID}, ${projectId}, ${thread}, ${iso(START - 120_000)}, 1, ${profile.name}, ${launched})`;
    await tx`insert into thread_accounts (machine_id, thread_id, account) values (${RUNNER_ID}, ${thread}, 'google:hub')`;
    const data = { status: "idle", lastProgressAt: iso(START - 60_000), model: "gemini-4-neon" };
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values (${RUNNER_ID}, ${thread}, ${projectId}, '', ${data}::jsonb)`;
  });
  return r;
}

test("a Gemini lead keeps its session across idle wakes while the team has a Claude key", async () => {
  // Its thread runs on the workspace's Gemini key (`google:hub`, as the executor records it), which Claude's key
  // doesn't move: each message goes to the session it has without starting fresh sessions on every wake.
  const R2 = await geminiLead("p2");
  expect(await one.service.db.transaction(t, (tx) => freshDue(tx, one.service, clock, R2))).toBe(false);
  for (const [i, text] of ["Hello?", "And again?"].entries()) {
    await person.call("chat_send", { projectRef: R2, text, clientRequestId: `g-${i}` });
    await settle();
  }
  expect(launched).toEqual([]);
  expect(sent).toHaveLength(2);
  const [row] = await db.admin<{ thread_id: string; session_generation: string }[]>`select thread_id, session_generation from leads where team_id = ${t} and project_id = 'p2'`;
  expect(row).toEqual({ thread_id: "th-p2", session_generation: "1" });
});
