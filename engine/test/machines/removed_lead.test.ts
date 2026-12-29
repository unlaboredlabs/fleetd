// A bot whose machine was removed runs on fleetd's computers (src/machines/move.ts): its next message starts its lead
// there, once, as a new bot's first message does; and Restart lead works for it too. The lead's launch and the write
// queue's sender are fakes that record what they were asked (no node, no computer).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ProjectStatusRow } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { CAP_MODEL_ACCOUNTS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Instance } from "../../src/instance.ts";
import { state } from "../../src/chat/messages.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { launchedOf } from "../../src/leads/start.ts";
import * as provided from "../../src/plugs.ts";
import * as plugs from "../../src/plugs/tasks.ts";
import { sender } from "../../src/tasks/queue/queue.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, modelConnected, stopCluster, asTeam } from "../harness.ts";
import { standIn } from "../stand_in.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { now: () => START };
const iso = (ms: number) => new Date(ms).toISOString();

let db: TestDb;
let one: Instance;
let t: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
const sent: string[] = [];
const launched: { machineId: string; projectId: string; prompt: string }[] = [];
/** Set: the launch is refused with it, as fleetd's computers refuse a bot whose repo fleetd's GitHub App doesn't reach. */
let refuse: ToolError | undefined;
let refusedTries = 0;
const UNREACHED = () =>
  new ToolError(
    "failed",
    "fleetd's GitHub App doesn't reach octocat/hello-world, so the bot's .fleetd/policy.yaml can't be read",
    "An owner or admin installs fleetd's GitHub App on octocat/hello-world (Settings › GitHub), or points this bot at a repo fleetd's GitHub App reaches; the bot starts once it is read",
  );

const as = <T>(work: (tx: Bun.SQL) => Promise<T>): Promise<T> => asTeam(db, t, work);

/** The instance runs what is due now, round after round, until no job of the leads area is due; later ones wait. */
async function runDue(): Promise<void> {
  for (let round = 0; round < 20; round++) {
    await one.jobs();
    const [due] = await db.admin<{ n: number }[]>`select count(*)::int as n from jobs where team_id = ${t} and (kind like 'leads.%' or kind like 'tasks.queue%') and due_at <= now()`;
    if (due?.n === 0) return;
  }
  throw new Error("the jobs never finished");
}

/** The instance runs what is due, round after round, until no job of the leads area is left due. */
async function settle(): Promise<void> {
  for (let round = 0; round < 20; round++) {
    await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t} and (kind like 'leads.%' or kind like 'tasks.queue%') and due_at > now()`;
    await one.jobs();
    const [due] = await db.admin<{ n: number }[]>`select count(*)::int as n from jobs where team_id = ${t} and (kind like 'leads.%' or kind like 'tasks.queue%')`;
    if (due?.n === 0) return;
  }
  throw new Error("the jobs never finished");
}

beforeAll(async () => {
  db = await database();
  t = await team(db, "a");
  await modelConnected(db, t);
  one = await instance(db, "one", { clock });
  await db.admin`with linked as (insert into connections (team_id, connection_id, instance_id, kind, subject)
    values (${t}, gen_random_uuid(), ${one.id}, 'node', ${RUNNER_ID}) returning connection_id)
    insert into machine_links (team_id, machine_id, connection_id, link_id, seen_ms, capabilities)
    select ${t}, ${RUNNER_ID}, connection_id, 1, 0, ${[CAP_MODEL_ACCOUNTS]}::jsonb from linked`;
  sender(one.service).send = async (_service, _team, _r, message, clientRequestId) => {
    sent.push(message);
    return { runId: `run-${clientRequestId}` };
  };
  ports(one.service).starts = {
    ...STARTS,
    launch: async (_service, _team, machineId, input) => {
      if (refuse) {
        refusedTries += 1;
        throw refuse;
      }
      launched.push({ machineId, projectId: input.projectId, prompt: input.prompt });
      return `th-new-${launched.length}`;
    },
  };
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
  person = await mcpClient([one.httpPort], "a", await key(db, t, "desk", { role: "admin", human: true, person: "p_aaaaaaaa" }));
});
afterAll(() => stopCluster(db, one));
beforeEach(() => {
  sent.length = 0;
  launched.length = 0;
  refuse = undefined;
  refusedTries = 0;
});

const heldOf = async (p: string) => (await db.admin<{ n: number }[]>`select count(*)::int as n from chat_messages where team_id = ${t} and project_id = ${p} and held = 1`)[0]?.n;
const linesOf = async (p: string) => {
  const persistent = await db.admin`select 1 from chat_messages where team_id = ${t} and project_id = ${p} and data ->> 'author' = 'system'`;
  expect(persistent).toHaveLength(0);
  return (await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_activity where team_id = ${t} and project_id = ${p} order by n`).map((l) => l.text);
};
/** What the chat shows under the message, live and after a reload, in place of a lead that thinks. */
const shownOf = async (r: { machineId: string; projectId: string }) => (await as((tx) => state(tx as never, clock as never, r, false))).waitEndedNotice?.label;
const retriesOf = async (p: string) =>
  (await db.admin<{ n: number }[]>`select count(*)::int as n from jobs where team_id = ${t} and kind = 'leads.chat_message' and data -> 'projectRef' ->> 'projectId' = ${p} and due_at > now()`)[0]?.n;

/** A bot on the team's machine `m` whose lead ran there and is idle, then `m` removed anyway: the bot moves. `copied`:
 * fleetd holds a copy of the lead's session, so its row names `m` until it carries on elsewhere (src/machines/move.ts). */
async function movedBot(m: string, p: string, { ownOnly = false, copied = false } = {}): Promise<{ machineId: string; projectId: string }> {
  const was = { machineId: m, projectId: p };
  await project(db, t, m, p, `Order of ${p}`);
  const profile = await one.service.db.transaction(t, (tx) => STARTS.leadProfile(tx, clock, was));
  await as(async (tx) => {
    await tx`update projects set data = ${{ ...was, title: p, workspaceRoot: `/home/ada/${p}`, kind: "project" }}::jsonb where machine_id = ${m} and project_id = ${p}`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, profile, profile_launched)
      values (${m}, ${p}, ${`th-${p}`}, ${iso(START - 3_600_000)}, 3, ${profile.name}, ${launchedOf(profile)})`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values (${m}, ${`th-${p}`}, ${p}, '', ${{ status: "idle", lastProgressAt: iso(START - 3_000_000) }}::jsonb)`;
  });
  if (ownOnly) await as((tx) => tx`insert into project_settings (machine_id, project_id, own_machines_only) values (${m}, ${p}, true)`);
  if (copied) await as((tx) => tx`insert into lead_copies (machine_id, project_id, thread_id, cwd, bytes, sha256, gen, parts, copied_ms) values (${m}, ${p}, ${`th-${p}`}, ${`/home/ada/${p}`}, 1, 'x', 1, 1, 0)`);
  await person.call("machine_remove", { machineId: m, force: true });
  const [moved] = await db.admin<{ machine_id: string }[]>`select machine_id from projects where team_id = ${t} and project_id = ${p}`;
  expect(moved?.machine_id).toBe(RUNNER_ID);
  return { machineId: RUNNER_ID, projectId: p };
}

test("a moved bot whose lead's start is refused says why and what to do in its chat, keeps the message, and starts the lead by itself once the cause is gone", async () => {
  const r = await movedBot("gone-node", "unreached");
  refuse = UNREACHED();
  await person.call("chat_send", { projectRef: r, text: "Still there?", clientRequestId: "m-2" });
  await runDue();
  expect(refusedTries).toBe(1);
  expect(launched).toEqual([]);
  expect(await heldOf("unreached")).toBe(1);
  const lines = await linesOf("unreached");
  expect(lines).toEqual([expect.stringContaining("was removed from this workspace"), expect.stringContaining("the lead couldn't start: fleetd's GitHub App doesn't reach octocat/hello-world")]);
  expect(lines[1]).toContain("or points this bot at a repo fleetd's GitHub App reaches");
  expect(lines[1]).toContain("fleetd tries again to start the lead");
  expect(await shownOf(r)).toStartWith(lines[1]!.slice(0, 390));
  expect(await retriesOf("unreached")).toBe(1);
  // Refused again: the line isn't said twice, and the job is tried again later still.
  await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t} and kind = 'leads.chat_message'`;
  await runDue();
  expect(refusedTries).toBe(2);
  expect(await linesOf("unreached")).toHaveLength(2);
  expect(await retriesOf("unreached")).toBe(1);
  // The cause gone (the App installed, or the bot pointed at a repo it reaches): its next try starts the lead, once.
  refuse = undefined;
  await settle();
  expect(launched.map((l) => [l.machineId, l.projectId])).toEqual([[RUNNER_ID, "unreached"]]);
  expect(launched[0]?.prompt).toContain("Still there?");
  expect(await heldOf("unreached")).toBe(0);
});

test("a bot kept to its own machine, that machine removed, runs nowhere else by itself: its chat says which switch to turn off, and the message goes in once it is", async () => {
  const r = await movedBot("last-node", "kept", { ownOnly: true });
  await person.call("chat_send", { projectRef: r, text: "Anyone home?", clientRequestId: "m-3" });
  await runDue();
  expect(launched).toEqual([]);
  expect(await heldOf("kept")).toBe(1);
  expect((await linesOf("kept")).at(-1)).toBe(
    "Your message didn't reach the lead: This bot is set to run only on its own machine, which was removed. For it to run on fleetd's computers, an owner or admin turns off \"Use only this bot's machine\" in Settings › Bots › this bot › General. It is kept and goes in once that is off.",
  );
  expect(await shownOf(r)).toBe((await linesOf("kept")).at(-1));
  await person.call("project_settings_set", { ...r, ownMachinesOnly: false });
  await settle();
  expect(launched.map((l) => [l.machineId, l.projectId])).toEqual([[RUNNER_ID, "kept"]]);
  expect(launched[0]?.prompt).toContain("Anyone home?");
  expect(await heldOf("kept")).toBe(0);
});

test("a bot whose last machine was removed, in a workspace with no plan, says the plan is what it waits for, not a machine", async () => {
  const r = await movedBot("only-node", "unpaid", { copied: true });
  const row = async () => (await person.call<{ rows: ProjectStatusRow[] }>("status_get", {})).rows.find((s) => s.projectRef.projectId === "unpaid");
  {
    // Its agents run on fleetd's computers alone, and it may have none of them.
    using _on = standIn(provided, "providedOn", async () => true);
    using _pick = standIn(plugs, "pickOf", async () => "hosted_only");
    using _limits = standIn(provided, "providedLimits", async () => []);
    using _held = standIn(plugs, "heldSaid", async () => "This workspace has no plan or credits");
    expect(await row()).toMatchObject({ state: "blocked", blockedReason: "this workspace has no plan or credits", blockedFix: "billing" });
  }
  // The workspace may run work again: nothing holds the lead.
  expect((await row())?.blockedReason).not.toBe("this workspace has no plan or credits");
});

test("a bot on a machine of the team's own that is low on memory offers no Billing, though the plan holds fleetd's computers", async () => {
  const memory = "devbox is low on memory; new agents wait";
  await project(db, t, "devbox", "own", "Bot on devbox");
  using _on = standIn(provided, "providedOn", async () => true);
  using _pick = standIn(plugs, "pickOf", async () => "hosted_only");
  using _limits = standIn(provided, "providedLimits", async () => []);
  using _held = standIn(plugs, "heldSaid", async () => "This workspace's credits are used up");
  await as(async (tx) => {
    await tx`insert into machines (machine_id, data) values ('devbox', ${{ machineId: "devbox", name: "devbox", status: "online" }}::jsonb)`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, capabilities, paused)
      select 'devbox', connection_id, 2, 0, ${[CAP_MODEL_ACCOUNTS]}::jsonb, ${{ text: memory, guard: true, brake: false }}::jsonb from machine_links where machine_id = ${RUNNER_ID}`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox', 'own', 'th-own', ${iso(START)}, 1)`;
  });
  const row = (await person.call<{ rows: ProjectStatusRow[] }>("status_get", {})).rows.find((s) => s.projectRef.projectId === "own");
  expect(row).toMatchObject({ state: "blocked", blockedReason: memory });
  expect(row?.blockedFix).toBeUndefined();
});
