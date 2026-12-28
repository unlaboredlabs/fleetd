// An approved command that names a bot's Vault variable kept for the orders that name it (src/vault/approved.ts), on
// a linked machine: once a person approved the card, the value goes in the frame to the machine's node, sealed to its
// key for that one run, and nowhere else. The link is a fake that records each frame; the vault is the real one, and
// the machine's key is the test's, so what the node could open is opened here. Every value is made up.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ChatHistoryOutput, HumanRequest } from "fleetd/contracts";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { openForRun } from "fleetd/shared/gated_secret";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import { type Link, type LinkState, ports } from "../../src/chat/ports.ts";
import { create, gatedResult, get } from "../../src/chat/requests.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";

const now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const VALUE = "planted-approved-value-never-shown";
const NAME = "PROD_KEY";
const ENTRY = { name: NAME, secretKey: "vault.env", envName: NAME };
const EVERY = { name: "EVERY_KEY", secretKey: "vault.env", envName: "EVERY_KEY" };
const ARGV = ["deploy", "--prod"];
const P1 = { machineId: "m1", projectId: "p1" };
const P2 = { machineId: "m1", projectId: "p2" };

let db: TestDb;
let one: Instance;
let a: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
/** The machine's own box secret: what its node opens a sent value with. */
const box = new Uint8Array(randomBytes(32));
const state: LinkState = { linked: true, linkId: 1, capabilities: ["gated_resume", "gated_sealed"] };
/** Every frame sent down the machine's link, as sent. */
const sent: Record<string, unknown>[] = [];
const link: Link = {
  async send(_service, _team, machine, frame) {
    if (!state.linked) throw new NodeCommandError(machine, "offline", `${machine}'s node is not linked to the hub`);
    sent.push(frame as Record<string, unknown>);
  },
  async request(_service, _team, machine) {
    throw new NodeCommandError(machine, "offline", `${machine}'s node is not linked to the hub`);
  },
  state: async () => state,
};

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock });
  ports(one.service).link = link;
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p-owner', 'Ada', 'owner', 0)`;
  person = await mcpClient([one.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true, person: "p-owner" }));
  await project(db, a, "m1", "p1");
  await project(db, a, "m1", "p2");
  await db.admin`update projects set data = data || jsonb_build_object('workspaceRoot', '/work/' || project_id) where team_id = ${a}`;
  await db.admin`insert into machines (team_id, machine_id, data) values (${a}, 'm1', ${{ machineId: "m1", boxPubKey: Buffer.from(publicKeyOf(box)).toString("base64") }}::jsonb)`;
  const hubBox = (await person.call<{ hubBoxKey: string }>("vault_status")).hubBoxKey;
  const sealed = Buffer.from(sealBox(new Uint8Array(Buffer.from(hubBox, "base64")), new Uint8Array(Buffer.from(JSON.stringify({ value: VALUE }))))).toString("base64");
  for (const [envName, reach] of [[NAME, "orders"], ["OTHER_KEY", "orders"], ["EVERY_KEY", "all"]] as const) {
    const out = await person.call<{ refused?: unknown }>("vault_save", { kind: "env", scope: "project", ...P1, envName, secret: true, sealed, reach });
    if (out.refused) throw new Error(JSON.stringify(out.refused));
  }
});
afterAll(() => stopCluster(db, one));
beforeEach(() => {
  sent.length = 0;
  state.capabilities = ["gated_resume", "gated_sealed"];
});

/** A lead's `gated_run` naming `secretEnv`: the approval holding exactly that command. */
const ask = (projectRef: typeof P1, secretEnv: Record<string, unknown>[], argv = ARGV) =>
  one.service.db.transaction(a, (tx) =>
    create(tx, clock, ports(one.service), { projectRef, kind: "approval", text: `Run ${argv.join(" ")}`, gated: { argv, class: "credential", reason: "ship", timeoutSec: 60, secretEnv } as never }),
  );
const read = async (id: string) => (await one.service.db.transaction(a, (tx) => get(tx, id))) as HumanRequest;
/** The person approves the card, and what is due runs (the database's clock can't be moved). */
async function approve(requestId: string): Promise<HumanRequest> {
  const out = await person.call<{ request: HumanRequest }>("approval_answer", { requestId, decision: "approve" });
  expect(out.request.state).toBe("approved");
  await db.admin`update jobs set due_at = now() - interval '1 second', leased_until = null where kind = 'chat.gated_run'`;
  await one.jobs();
  return read(requestId);
}
const frameOf = (requestId: string) => sent.find((f) => f.t === "gated_run" && f.requestId === requestId) as { id: string; argv: string[]; cwd: string; secretEnv: { name: string; secretKey: string; envName?: string; sealed?: string }[] } | undefined;
const opened = (run: { requestId: string; argv: string[]; cwd: string }, sealed: string) =>
  openForRun((bytes) => openSealed(box, bytes), { ...run, name: NAME, envName: NAME }, sealed);
const uses = async () =>
  (await db.admin<{ project_id: string; machine_id: string; person_id: string | null; data: Record<string, unknown> }[]>`
    select project_id, machine_id, person_id, data from vault_audit where team_id = ${a} and action = 'deliver' and data ->> 'via' = 'gated_run' order by n`).map((x) => ({ ...x }));
/** Every row the database holds of the team, in every table, as text. */
async function stored(): Promise<string> {
  const tables = await db.admin<{ name: string }[]>`select table_name as name from information_schema.columns where table_schema = 'public' and column_name = 'team_id' order by 1`;
  const out: string[] = [];
  for (const { name } of tables) out.push(JSON.stringify(await db.admin.unsafe(`select to_jsonb(x)::text as row from "${name}" x where team_id = $1`, [a])));
  return out.join("\n");
}

test("an approved command gets the variable it names for that one run, sealed to its machine, and nothing keeps the value", async () => {
  // The card names the variable, the command and the computer; nothing leaves the vault until a person approves it.
  const asked = await ask(P1, [ENTRY]);
  const chat = await person.call<ChatHistoryOutput>("chat_history", { projectRef: P1 });
  expect(chat.messages.map((m) => m.item).at(-1)).toMatchObject({ kind: "command_approval", requestId: asked.requestId, machineId: "m1", gated: { argv: ARGV, secretEnv: [ENTRY] }, state: "open" });
  expect(sent).toEqual([]);
  expect(await uses()).toEqual([]);

  const running = await approve(asked.requestId);
  expect(running.evidence).toBe("running on m1, approved by human:desk");
  const frame = frameOf(asked.requestId)!;
  const sealed = frame.secretEnv[0]!.sealed!;
  expect(sealed).toBeString();
  expect(frame).toMatchObject({ argv: ARGV, cwd: "/work/p1", secretEnv: [{ ...ENTRY, sealed }] });
  const run = { requestId: asked.requestId, argv: frame.argv, cwd: frame.cwd };
  // The machine's node opens it for this run, and for no other request, command or folder.
  expect(opened(run, sealed)).toBe(VALUE);
  expect(opened({ ...run, requestId: "Q999" }, sealed)).toBeUndefined();
  expect(opened({ ...run, argv: ["sh", "-c", "env"] }, sealed)).toBeUndefined();
  expect(opened({ ...run, cwd: "/work/p2" }, sealed)).toBeUndefined();

  await gatedResult({ team: a, machine: "m1" }, { t: "gated_result", id: frame.id, exitCode: 0, outputTail: "done [secret]\n", timedOut: false }, one.service);
  const ran = await read(asked.requestId);
  expect(ran.state).toBe("ran");
  // Not in the request, its outcome, a job, an event, a notification or any other row; one use on record.
  const kept = `${await stored()}\n${JSON.stringify([ran, await person.call("chat_history", { projectRef: P1 })])}`;
  expect(kept).toContain(asked.requestId);
  expect(kept).not.toContain(VALUE);
  expect(kept).not.toContain(sealed);
  expect(await uses()).toEqual([{ project_id: "p1", machine_id: "m1", person_id: "p-owner", data: { label: NAME, kind: "env", names: [NAME], host: "m1", via: "gated_run" } }]);
});

test("only the variables the command names, of its own bot, are sent", async () => {
  const before = (await uses()).length;
  // Another bot's command naming it gets no value: the name is looked up for the command's own bot.
  const theirs = await ask(P2, [ENTRY]);
  await approve(theirs.requestId);
  expect(frameOf(theirs.requestId)?.secretEnv).toEqual([ENTRY]);
  expect(await uses()).toHaveLength(before);

  // Its own bot's: the one it names is sent, the one it doesn't name is not, and a variable every agent gets is read
  // from the bot's file on the machine, as before.
  const mine = await ask(P1, [ENTRY, EVERY], ["true"]);
  await approve(mine.requestId);
  const [named, fromFile] = frameOf(mine.requestId)!.secretEnv;
  expect(named?.sealed).toBeString();
  expect({ ...named, sealed: undefined }).toEqual({ ...ENTRY, sealed: undefined });
  expect(fromFile).toEqual(EVERY);
  expect((await uses()).slice(before).map((u) => u.data.names)).toEqual([[NAME]]);
  expect(JSON.stringify(sent)).not.toContain("OTHER_KEY");
  expect(await stored()).not.toContain(VALUE);
});

test("a machine whose fleetd can't take a sent value gets a plain refusal, and nothing is sent", async () => {
  state.capabilities = ["gated_resume"];
  const before = (await uses()).length;
  const asked = await ask(P1, [ENTRY]);
  const ran = await approve(asked.requestId);
  expect(ran.state).toBe("failed");
  expect(ran.evidence).toContain(`fleetd on m1 is too old to take ${NAME}, which is kept for the orders that name it: update fleetd on m1`);
  expect(sent).toEqual([]);
  expect(await uses()).toHaveLength(before);

  // What exists today still runs there: a variable every agent gets goes out as it always did.
  const every = await ask(P1, [EVERY], ["true"]);
  await approve(every.requestId);
  expect(frameOf(every.requestId)?.secretEnv).toEqual([EVERY]);
});

test("a lead that named such a variable under another key is told the entry that reads it", async () => {
  const asked = await ask(P1, [{ name: NAME, secretKey: "prod.key" }]);
  await approve(asked.requestId);
  const frame = frameOf(asked.requestId)!;
  expect(frame.secretEnv).toEqual([{ name: NAME, secretKey: "prod.key" }]);
  await gatedResult({ team: a, machine: "m1" }, { t: "gated_result", id: frame.id, exitCode: null, outputTail: "", timedOut: false, error: "secret prod.key was never delivered to m1" }, one.service);
  const ran = await read(asked.requestId);
  expect(ran.state).toBe("failed");
  expect(ran.evidence).toContain(`${NAME} is this bot's Vault variable kept for the orders that name it`);
  expect(ran.evidence).toContain(JSON.stringify(ENTRY));

  // Another bot's lead learns nothing of it.
  const theirs = await ask(P2, [{ name: NAME, secretKey: "prod.key" }]);
  await approve(theirs.requestId);
  await gatedResult({ team: a, machine: "m1" }, { t: "gated_result", id: frameOf(theirs.requestId)!.id, exitCode: null, outputTail: "", timedOut: false, error: "secret prod.key was never delivered to m1" }, one.service);
  expect((await read(theirs.requestId)).evidence).not.toContain("Vault variable");
});
