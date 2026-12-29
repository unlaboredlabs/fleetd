// An agent's `vault_store` through two instances on one database: without `sealed` it answers the team's box key and
// stores nothing; with the value sealed to it, a secret variable of the caller's bot is saved, its audit row names the
// task and its note, its machine is told, the person whose order it is reveals it and no agent does. A name the bot
// has already is never replaced; a person's shell, a bad name, a value sealed to another key, too large or not text
// is refused. No value is in a row other than the sealed item, an event, a job, the chat or a log line.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { database, key, mcpClient, project, type TestDb, team, startTeamPair, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { refused: { code: string; message: string; fix?: string } };
type Item = { itemId: string; kind: string; scope: string; envName?: string; value?: string; meta: { secret?: boolean; fingerprint?: string; bytes?: number }; machineId?: string; projectId?: string };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let owner: Client;
let member: Client;
let agentKey: Client;
let hubBox: string;
let order: string;
const P1 = { machineId: "m1", projectId: "p1" };
const P2 = { machineId: "m1", projectId: "p2" };
// Made up, long and distinctive enough that finding it anywhere is a leak.
const VALUE = "made-up-backup-key-1q8z7w3x0c9v5b2n4m6";
const LEAD_VALUE = "made-up-lead-held-token-5f0e2d9c7b4a1836";
/** What the service logged and warned of, where a value must never be. */
const said: string[] = [];
const log = { warn: console.warn, log: console.log, error: console.error };

const task = (projectRef = P1): LeadCaller => ({ projectRef, by: `lead:${projectRef.machineId}/${projectRef.projectId}`, agent: { kind: "task", taskId: "T1" }, via: projectRef.machineId });
const lead = (projectRef = P1): LeadCaller => ({ projectRef, by: `lead:${projectRef.machineId}/${projectRef.projectId}`, agent: { kind: "lead" }, via: projectRef.machineId });
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 8);
const sealedTo = (box: string, bytes: Uint8Array) => Buffer.from(sealBox(new Uint8Array(Buffer.from(box, "base64")), bytes)).toString("base64");
const text = (value: string) => new Uint8Array(Buffer.from(value, "utf8"));

/** A node's `vault_store` through the dispatch table, on `on`: its answer or the refusal. */
async function store(on: Instance, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    return await (OPS.vault_store as NonNullable<(typeof OPS)["vault_store"]>)(on.service, a, caller, { op: "vault_store", ...call } as never);
  } catch (error) {
    if (error instanceof ToolError) return { refused: { code: error.code, message: error.message, ...(error.fix ? { fix: error.fix } : {}) } };
    throw error;
  }
}

/** Both steps, as the agent's tool server takes them: the box key, then the value sealed to it. */
async function storeValue(caller: LeadCaller, name: string, value: string, note?: string): Promise<Record<string, unknown>> {
  const first = await store(one, caller, { name });
  if ("refused" in first) return first;
  return await store(two, caller, { name, sealed: sealedTo(String(first.sealTo), text(value)), ...(note !== undefined ? { note } : {}) });
}

async function reveal(as: Client, itemId: string): Promise<Record<string, string> | Refused["refused"]> {
  const secret = new Uint8Array(randomBytes(32));
  const answer = await as.call<{ sealed: string } & Partial<Refused>>("vault_reveal", { itemId, fields: ["value"], replyKey: Buffer.from(publicKeyOf(secret)).toString("base64") });
  if (answer.refused) return answer.refused;
  return JSON.parse(Buffer.from(openSealed(secret, new Uint8Array(Buffer.from(answer.sealed, "base64"))) as Uint8Array).toString("utf8")) as Record<string, string>;
}

const variables = async (r = P1) => (await owner.call<{ items: Item[] }>("vault_list", { ...r })).items.filter((i) => i.kind === "env");
const items = (caller: LeadCaller) => (OPS.vault_items as NonNullable<(typeof OPS)["vault_items"]>)(one.service, a, caller, { op: "vault_items" } as never);

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  console.warn = (...args: unknown[]) => void said.push(args.join(" "));
  console.log = (...args: unknown[]) => void said.push(args.join(" "));
  console.error = (...args: unknown[]) => void said.push(args.join(" "));
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0), (${a}, 'p-member', 'Bea', 'member', 0)`;
  owner = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "owner", { role: "admin", human: true, person: "p-owner" }));
  member = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "member", { role: "operate", human: true, person: "p-member" }));
  agentKey = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "agent", { role: "admin" }));
  order = (await project(db, a, "m1", "p1", "Keys")).workstreamId;
  await project(db, a, "m1", "p2", "Other");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    // Bea started the order T1 works on: the variable is stored on her behalf.
    await tx`update workstreams set data = data || ${{ startedBy: { personId: "p-member", name: "Bea" } }}::jsonb where n = ${Number(order.slice(1))}`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
      values ('m1', 'p1', ${order}, 'running', 'th-task', ${{ taskId: "T1", workstreamId: order, projectRef: P1, state: "running", threadRef: { machineId: "m1", threadId: "th-task" } }}::jsonb)`;
  });
  hubBox = (await owner.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
});
afterAll(async () => {
  console.warn = log.warn;
  console.log = log.log;
  console.error = log.error;
  await stopCluster(db, one, two);
});

test("who may store, and what name: a lead or a task, a variable name that isn't fleetd's own", async () => {
  const person: LeadCaller = { ...task(), agent: { kind: "person" } };
  expect((await store(one, person, { name: "DR_KEY" })).refused).toMatchObject({ code: "forbidden", message: "vault_store is an agent's: a person saves variables in the app." });
  expect((await store(one, task(), { name: "1BAD" })).refused).toMatchObject({ code: "invalid" });
  expect((await store(one, task(), { name: "FLEETD_HUB_URL" })).refused).toMatchObject({ code: "invalid", message: "FLEETD_HUB_URL is reserved for fleetd itself: it can't be set." });
  // Names that run code in later sessions: refused even for the box key, so nothing is sealed for them.
  for (const risky of ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "ENV", "NODE_OPTIONS", "PYTHONSTARTUP", "GIT_SSH_COMMAND", "PROMPT_COMMAND"]) {
    expect((await store(one, task(), { name: risky })).refused).toMatchObject({ code: "invalid", message: `${risky} changes what later sessions run: an agent can't store it.` });
  }
  expect((await store(one, task(), { name: "PATH" })).refused).toMatchObject({ code: "invalid" });
  // Provider keys and plain names are fine.
  expect(await store(one, task(), { name: "ANTHROPIC_API_KEY" })).toMatchObject({ name: "ANTHROPIC_API_KEY" });
  expect(await store(one, task(), { name: "GITHUB_TOKEN" })).toMatchObject({ name: "GITHUB_TOKEN" });
  expect(await variables()).toEqual([]);
});

test("a task's value is a secret variable of its bot: audited with the task, its machine told, revealed by the order's person and by no agent", async () => {
  const jobsBefore = (await db.admin`select 1 from jobs where kind = 'vault.deliver' and data ->> 'machineId' = 'm1'`).length;
  const out = await storeValue(task(), "DR_KEY", VALUE, "the backup's key");
  const [row] = await variables();
  expect(out).toEqual({ name: "DR_KEY", itemId: row?.itemId, fingerprint: fingerprint(VALUE), bytes: Buffer.byteLength(VALUE) });
  expect(row).toMatchObject({ scope: "project", envName: "DR_KEY", machineId: "m1", projectId: "p1", meta: { secret: true, fingerprint: fingerprint(VALUE) } });
  expect(row?.value).toBeUndefined();
  const itemId = row?.itemId as string;
  expect(await db.admin`select action, outcome, person_id, task_id, workstream_id, machine_id, project_id, data from vault_audit where team_id = ${a} and item_id = ${itemId}`).toEqual([
    {
      action: "create",
      outcome: "ok",
      person_id: "p-member",
      task_id: "T1",
      workstream_id: order,
      machine_id: "m1",
      project_id: "p1",
      data: { label: "DR_KEY", kind: "env", names: ["DR_KEY"], via: "vault_store", message: "the backup's key" },
    },
  ]);
  // The project's own row keeps only its fingerprint and size, and its machine is told to fetch it.
  expect(await db.admin`select name, value, fingerprint from project_env where team_id = ${a} and name = 'DR_KEY'`).toEqual([{ name: "DR_KEY", value: null, fingerprint: fingerprint(VALUE) }]);
  expect((await db.admin`select 1 from jobs where kind = 'vault.deliver' and data ->> 'machineId' = 'm1'`).length).toBeGreaterThan(jobsBefore);

  // The agent sees the name it stored, never its value; no agent key reveals it; Bea, whose order it is, does.
  expect((await items(task())).items).toEqual([{ itemId, kind: "env", label: "DR_KEY", envName: "DR_KEY" }]);
  expect(await reveal(agentKey, itemId)).toMatchObject({ code: "forbidden" });
  expect(await reveal(member, itemId)).toEqual({ value: VALUE });
  expect(await reveal(owner, itemId)).toEqual({ value: VALUE });
});

test("a name the bot has is never replaced, at either step; another bot's same name is its own", async () => {
  const refusal = { code: "invalid", message: "This bot has a variable DR_KEY already.", fix: "Store it under another name; only a person replaces or deletes a variable." };
  expect((await store(one, task(), { name: "DR_KEY" })).refused).toEqual(refusal);
  expect((await store(two, lead(), { name: "DR_KEY", sealed: sealedTo(hubBox, text("made-up-replacement-value")) })).refused).toEqual(refusal);
  const [row] = await variables();
  expect(await reveal(owner, row?.itemId as string)).toEqual({ value: VALUE });

  // A lead stores too: no order, so no person; the team's admins reveal it.
  const out = await storeValue(lead(P2), "DR_KEY", LEAD_VALUE);
  expect(out).toMatchObject({ name: "DR_KEY", fingerprint: fingerprint(LEAD_VALUE) });
  const [other] = await variables(P2);
  expect(await db.admin`select person_id, task_id, data ->> 'via' as via from vault_audit where team_id = ${a} and item_id = ${other?.itemId ?? ""}`).toEqual([{ person_id: null, task_id: null, via: "vault_store" }]);
  expect(await reveal(owner, other?.itemId as string)).toEqual({ value: LEAD_VALUE });
  expect(await reveal(member, other?.itemId as string)).toMatchObject({ code: "forbidden" });
});

test("a value sealed to another key, empty, too large, not text or holding a NUL is refused and nothing is stored", async () => {
  const otherBox = Buffer.from(publicKeyOf(new Uint8Array(randomBytes(32)))).toString("base64");
  expect((await store(one, task(), { name: "WRONG_KEY", sealed: sealedTo(otherBox, text("made-up-wrong-key-value")) })).refused).toMatchObject({
    code: "invalid",
    message: "The value wasn't sealed to this workspace's key.",
  });
  expect((await store(one, task(), { name: "EMPTY", sealed: sealedTo(hubBox, new Uint8Array(0)) })).refused).toMatchObject({ code: "invalid", message: "A stored value is 1 byte to 64 KB." });
  expect((await store(one, task(), { name: "NEWLINE", sealed: sealedTo(hubBox, text("\n")) })).refused).toMatchObject({ code: "invalid", message: "The value is empty." });
  expect((await store(one, task(), { name: "NUL", sealed: sealedTo(hubBox, text("a\0b")) })).refused).toMatchObject({ code: "invalid", message: "The value holds a NUL byte, which no variable can." });
  expect((await store(one, task(), { name: "HUGE", sealed: sealedTo(hubBox, new Uint8Array(64 * 1024 + 1).fill(65)) })).refused).toMatchObject({ code: "invalid", message: "A stored value is 1 byte to 64 KB." });
  expect((await store(one, task(), { name: "BINARY", sealed: sealedTo(hubBox, new Uint8Array([0xff, 0xfe, 0x00])) })).refused).toMatchObject({ code: "invalid", message: "The value isn't UTF-8 text: a variable holds text." });
  expect((await variables()).map((v) => v.envName)).toEqual(["DR_KEY"]);
});

test("no value is in a row other than the sealed item, an event, a job, the chat or a log line", async () => {
  const rows = JSON.stringify([
    await db.admin`select data from vault_audit where team_id = ${a}`,
    await db.admin`select data from events where team_id = ${a}`,
    await db.admin`select data from jobs`,
    await db.admin`select data from chat_messages where team_id = ${a}`,
    await db.admin`select * from project_env where team_id = ${a}`,
    await db.admin`select data from requests where team_id = ${a}`,
    await db.admin`select item_id, kind, scope, env_name, label, meta from vault_items where team_id = ${a}`,
  ]);
  const sealed = JSON.stringify(await db.admin`select encode(sealed, 'escape') as s from vault_items where team_id = ${a}`);
  for (const value of [VALUE, LEAD_VALUE]) {
    expect(rows.includes(value)).toBe(false);
    expect(sealed.includes(value)).toBe(false);
    expect(said.join("\n").includes(value)).toBe(false);
  }
});
