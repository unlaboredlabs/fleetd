// A new workspace on fleetd's computers with no model connected (src/leads/no_model.ts): a bot's lead doesn't start
// with no login at all. The person's message waits, saying "Connect a model to start", the bot's row says the same
// with Connect beside it, and once a model is connected the message goes in by itself: the lead starts with it. The
// write queue's sender and the lead's launch are fakes that record what they were asked (no node, no `claude`).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { CAP_CLAUDE_ACCOUNTS } from "fleetd/hub/claude_accounts/setup";
import type { ChatSendOutput } from "fleetd/contracts";
import { noModelOnSaid } from "fleetd/hub/leads/placement";
import { CAP_CONNECTIONS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { CONNECT_MODEL_WAITING, switchOnWaiting } from "../../src/leads/no_model.ts";
import { pickForNewLead } from "../../src/leads/place.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { signedInAgain } from "../../src/leads/signed_in.ts";
import { statusRows } from "../../src/status/rows.ts";
import { putHubApi, putOpenaiKey } from "../../src/vault/claude_accounts.ts";
import { signinsChanged } from "../../src/tasks/signed_out.ts";
import { sender } from "../../src/tasks/queue/queue.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";
import { until } from "../link/fixtures.ts";
import { settleLeadJobs } from "./turn.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { now: () => START };
const iso = (ms: number) => new Date(ms).toISOString();
const R = { machineId: RUNNER_ID, projectId: "p1" };

let db: TestDb;
let one: Instance;
let t: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
const launched: { prompt: string; claudeAccount?: unknown }[] = [];

const as = <T>(work: (tx: Bun.SQL) => Promise<T>): Promise<T> =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true)`;
    return await work(tx as unknown as Bun.SQL);
  });

/** The instance runs what is due, round after round, until no job of the leads area or the chat is left due. */
const settle = () => settleLeadJobs(db, [one], t, "chat.%");

const caller = { keyId: "K", name: "k", prefix: "fld_", grants: [{ role: "read" as const, machines: "*" as const }], createdAt: "" };
const row = async () => (await one.service.db.transaction(t, (tx) => statusRows(one.service, tx, caller, clock)))[0];

beforeAll(async () => {
  db = await database();
  t = await team(db, "a");
  one = await instance(db, "one", { clock });
  sender(one.service).send = async () => ({ runId: "run-1" });
  ports(one.service).starts = {
    ...STARTS,
    launch: async (_service, _team, _machineId, input) => {
      launched.push({ prompt: input.prompt, ...(input.claudeAccount === undefined ? {} : { claudeAccount: input.claudeAccount }) });
      return `th-new-${launched.length}`;
    },
  };
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
  person = await mcpClient([one.httpPort], "a", await key(db, t, "desk", { role: "admin", human: true, person: "p_aaaaaaaa" }));
  // fleetd's computers, linked; a bot there with no lead yet, and no model connected.
  await project(db, t, RUNNER_ID, "p1", "Order of p1");
  await as(async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', ${RUNNER_ID}) returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values (${RUNNER_ID}, ${c?.connection_id ?? null}, 1, 0, '{}'::jsonb, ${[CAP_CLAUDE_ACCOUNTS]})`;
    await tx`update projects set data = ${{ ...R, title: "Shop", workspaceRoot: "/work/p1", kind: "project" }}::jsonb where project_id = 'p1'`;
  });
});
afterAll(() => stopCluster(db, one));

test("with no model the message waits saying Connect a model to start, and goes in by itself once one is connected", async () => {
  const sent = await person.call<ChatSendOutput>("chat_send", { projectRef: R, text: "What's broken?", clientRequestId: "c-1" });
  expect(sent.leadWaiting).toBe(CONNECT_MODEL_WAITING);
  expect(sent.leadWaiting?.split(". ")[0]).toBe("Connect a model to start");
  await settle();
  expect(launched).toEqual([]);
  const [held] = await db.admin<{ held: number }[]>`select held::int as held from chat_messages where team_id = ${t} and project_id = 'p1'`;
  expect(held?.held).toBe(1);
  expect([(await row())?.blockedReason, (await row())?.blockedFix]).toEqual(["Connect a model to start", "connect_model"]);

  // The team's Claude key, saved and on fleetd's computers: the saving says so, and the message goes in.
  await as((tx) => tx`insert into claude_accounts (account, data) values ('hub', ${{ sealedOn: [{ machineId: RUNNER_ID, fingerprint: "ab12cd34" }], updatedAt: iso(START) }}::jsonb)`);
  await one.service.db.transaction(t, (tx) => signinsChanged(tx));
  await settle();
  expect(launched).toHaveLength(1);
  expect(launched[0]?.claudeAccount).toEqual({ kind: "hub" });
  expect(launched[0]?.prompt).toContain("What's broken?");
  expect((await row())?.blockedFix).toBeUndefined();
});

test("on the team's own machine with no Claude login, an endpoint whose models are all off holds the message too, until one is on", async () => {
  const O = { machineId: "devbox", projectId: "p2" };
  await project(db, t, O.machineId, O.projectId, "Order of p2");
  await as(async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', ${O.machineId}) returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values (${O.machineId}, ${c?.connection_id ?? null}, 2, 0, '{"cause":"claude_login"}'::jsonb, ${[CAP_CLAUDE_ACCOUNTS, CAP_CONNECTIONS]})`;
    await tx`update projects set data = ${{ ...O, title: "Own", workspaceRoot: "/work/p2", kind: "project" }}::jsonb where project_id = 'p2'`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${O.machineId}, 'p2', 'th-own', ${iso(START)}, 1)`;
    // The team's key is gone, and an endpoint is added with its one model off.
    await tx`delete from claude_accounts`;
    await tx`insert into ai_connections (id, name, address, kinds, key_header, has_key, sealed_on, tested_at, created_at, updated_at, updated_by)
      values ('c1', 'Acme', 'https://models.example/v1', '["chat"]', 'bearer', 0, '[]', ${iso(START)}, ${iso(START)}, ${iso(START)}, '{}')`;
    await tx`insert into ai_connection_models (connection_id, id, facts, enabled, updated_at) values ('c1', 'acme/big', '{"context":200000}', 0, ${iso(START)})`;
  });
  const own = async () => (await one.service.db.transaction(t, (tx) => statusRows(one.service, tx, caller, clock))).find((r) => r.projectRef.projectId === "p2");
  expect((await person.call<ChatSendOutput>("chat_send", { projectRef: O, text: "On your own box?", clientRequestId: "c-2" })).leadWaiting).toBe(switchOnWaiting());
  await settle();
  const held = async () => (await db.admin<{ held: number }[]>`select held::int as held from chat_messages where team_id = ${t} and project_id = 'p2' and data ->> 'author' = 'human'`)[0]?.held;
  expect(await held()).toBe(1);
  expect(await own()).toMatchObject({ blockedReason: noModelOnSaid(), blockedFix: "switch_on_model" });
  await as((tx) => tx`update ai_connection_models set enabled = 1`);
  await one.service.db.transaction(t, (tx) => signinsChanged(tx));
  await settle();
  expect(await held()).toBe(0);
  // The machine's own row still says its Claude login went, as the hub's does.
  expect((await own())?.blockedFix).toBe("connect_model");
});

test("on the team's own machine with no login and nothing connected, a new bot's message says Connect a model, not that no machine is online", async () => {
  const other = await team(db, "b");
  const [O, now] = [{ machineId: "devbox", projectId: "p3" }, iso(START)];
  const there = <T>(work: (tx: Bun.SQL) => Promise<T>): Promise<T> =>
    db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${other}, true)`;
      return await work(tx as unknown as Bun.SQL);
    });
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${other}, 'p_bbbbbbbb', 'Bo', 'owner', 0)`;
  const bo = await mcpClient([one.httpPort], "b", await key(db, other, "desk", { role: "admin", human: true, person: "p_bbbbbbbb" }));
  await project(db, other, O.machineId, O.projectId, "Order of p3");
  const runner = (verdict: object | null, linked = true) =>
    there(async (tx) => {
      const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', ${O.machineId}) returning connection_id`;
      await tx`delete from machine_links`;
      await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values (${O.machineId}, ${linked ? (c?.connection_id ?? null) : null}, 3, 0, ${verdict}::jsonb, ${[CAP_CLAUDE_ACCOUNTS]})`;
      await tx`insert into machines (machine_id, data) values (${O.machineId}, ${{ machineId: O.machineId, name: "devbox", status: linked ? "degraded" : "offline", lastSeenAt: now }}::jsonb)
        on conflict (team_id, machine_id) do update set data = excluded.data`;
    });
  const says = async (request: string) => (await bo.call<ChatSendOutput>("chat_send", { projectRef: O, text: "Anyone there?", clientRequestId: request })).leadWaiting;
  await runner({ problem: "claude is not logged in on this machine", cause: "claude_login" });
  expect(await says("c-3")).toBe(CONNECT_MODEL_WAITING);
  await expect(there((tx) => pickForNewLead(tx as unknown as Tx, START, O))).rejects.toThrow("Connect a model to start.");
  // Any other problem, and a machine that is away, are no model's to fix.
  await runner({ problem: "claude is broken" });
  expect(await says("c-4")).toStartWith("No machine is online right now");
  await runner({ problem: "claude is not logged in on this machine", cause: "claude_login" }, false);
  expect(await says("c-5")).toStartWith("No machine is online right now");
  // A bot kept to its own machine, which is away: signing in on another one wouldn't bring its message in.
  const P = { machineId: "laptop", projectId: "p4" };
  await project(db, other, P.machineId, P.projectId, "Order of p4");
  await runner({ problem: "claude is not logged in on this machine", cause: "claude_login" });
  const pinned = async (request: string) => (await bo.call<ChatSendOutput>("chat_send", { projectRef: P, text: "Anyone there?", clientRequestId: request })).leadWaiting;
  expect(await pinned("c-6")).toBe(CONNECT_MODEL_WAITING);
  await there((tx) => tx`insert into project_settings (machine_id, project_id, own_machines_only) values (${P.machineId}, ${P.projectId}, true)`);
  expect(await pinned("c-7")).toStartWith("No machine is online right now");
  // Models are connected, and the machine is refused one: connecting one again wouldn't mend it.
  const sealed = { sealedOn: [{ machineId: O.machineId, version: 1, fingerprint: "f" }], updatedAt: now };
  await there(async (tx) => {
    await putHubApi(tx as unknown as Tx, sealed);
    await putOpenaiKey(tx as unknown as Tx, sealed);
  });
  expect(await says("c-8")).toStartWith("No machine is online right now");
  await expect(there((tx) => pickForNewLead(tx as unknown as Tx, START, O))).rejects.toThrow("No machine is online to run this bot's lead right now.");
});

test("a machine with no Claude login takes work from the moment an endpoint is added, and waits for a model again from its removal, both before its next runner check", async () => {
  const other = await team(db, "c");
  const now = iso(START);
  const there = <T>(work: (tx: Bun.SQL) => Promise<T>): Promise<T> =>
    db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${other}, true)`;
      return await work(tx as unknown as Bun.SQL);
    });
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${other}, 'p_cccccccc', 'Cy', 'owner', 0)`;
  const cy = await mcpClient([one.httpPort], "c", await key(db, other, "desk", { role: "admin", human: true, person: "p_cccccccc" }));
  await there(async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'devbox') returning connection_id`;
    await tx`insert into machines (machine_id, data) values ('devbox', ${{ machineId: "devbox", name: "devbox", status: "degraded", lastSeenAt: now }}::jsonb)`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities)
      values ('devbox', ${c?.connection_id ?? null}, 4, 0, ${{ problem: "claude is not logged in on this machine", cause: "claude_login" }}::jsonb, ${[CAP_CLAUDE_ACCOUNTS, CAP_CONNECTIONS]})`;
  });
  const status = async () => (await db.admin<{ status: string }[]>`select data ->> 'status' as status from machines where team_id = ${other}`)[0]?.status;
  const before = launched.length;
  /** Why a message to a bot of its own waits, and how many leads started by then. */
  const says = async (projectId: string) => {
    await project(db, other, "devbox", projectId, `Order of ${projectId}`);
    const sent = await cy.call<ChatSendOutput>("chat_send", { projectRef: { machineId: "devbox", projectId }, text: "Anyone there?", clientRequestId: projectId });
    await settleLeadJobs(db, [one], other, "chat.%");
    return [sent.leadWaiting, launched.length - before];
  };

  await there(async (tx) => {
    await tx`insert into ai_connections (id, name, address, kinds, key_header, has_key, sealed_on, tested_at, created_at, updated_at, updated_by)
      values ('c2c2c2c2', 'Acme', 'https://models.example/v1', '["chat"]', 'bearer', 0, '[]', ${now}, ${now}, ${now}, '{}')`;
    await tx`insert into ai_connection_models (connection_id, id, facts, enabled, updated_at) values ('c2c2c2c2', 'acme/big', '{"context":200000}', 1, ${now})`;
  });
  await signedInAgain({ service: one.service, team: other, clock });
  expect(await status()).toBe("online");
  expect(await says("q1")).toEqual([undefined, 1]);

  expect(await cy.call("ai_connection_remove", { connectionId: "c2c2c2c2" })).not.toHaveProperty("refused");
  await until(async () => (await status()) === "degraded");
  expect(await says("q2")).toEqual([CONNECT_MODEL_WAITING, 1]);
});
