// A bot's files corrected in place and removed, on two instances and two teams, the files in the S3 stand-in and read
// through fleetd's fake node: a file by the name of one the bot shows, or by `replaces`, is its next version, the
// list shows it once with its earlier ones, each still opens; and a person takes it out with all of them, its bytes too
// unless another file is the same, which an agent, a reader, another bot and another team may not.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AttachmentId, ProjectRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Caller } from "../../src/area.ts";
import { claim, ofChat, remove } from "../../src/artifacts/attachments.ts";
import { DOC_FIND_JOB } from "../../src/artifacts/doc_find.ts";
import { flush, storageUsed } from "../../src/artifacts/objects.ts";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { jobsUntil, key, mcpClient, project, type TestDb, envPatch, startPair, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online } from "../tasks/machine.ts";
import { s3StandIn } from "./s3.ts";

const s3 = s3StandIn();
const P1: ProjectRef = { machineId: "devbox", projectId: "p1" };
const P2: ProjectRef = { machineId: "devbox", projectId: "p2" };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const GONE = { code: "not_found", message: "This file is no longer in this bot: someone removed it, or it was never sent." };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: TestTeam;
let b: TestTeam;
let m: Machine;
let person: Awaited<ReturnType<typeof mcpClient>>;
let restoreEnv: () => void = () => {};
/** What the node answers a file read with. */
let served: { name: string; mime: string; bytes: Buffer };

const leadOf = (r: ProjectRef): LeadCaller => ({ projectRef: r, by: `lead:${r.machineId}/${r.projectId}`, agent: { kind: "lead" } });
type Put = { attachmentId: AttachmentId; version?: number; next: string };
/** The bot's lead puts a file in its chat, read from its machine; shown unless told not to. */
async function put(name: string, content: string | Buffer, options: { replaces?: string; bot?: ProjectRef; shown?: false; mime?: string } = {}): Promise<Put> {
  const { bot = P1, replaces } = options;
  served = { name, mime: options.mime ?? "text/plain", bytes: Buffer.from(content as string) };
  clock.at += 1000;
  const handler = (OPS as unknown as Record<string, (s: unknown, t: string, c: LeadCaller, call: unknown) => Promise<Put>>).chat_file;
  const out = await (handler as NonNullable<typeof handler>)(two.service, a.id, leadOf(bot), { op: "chat_file", path: name, ...(replaces === undefined ? {} : { replaces }) });
  if (options.shown !== false) await one.service.db.transaction(a.id, (tx) => claim(tx, [out.attachmentId], bot));
  return out;
}
const who = (kind: "human" | "agent", role: string, machines: string[] | "*" = "*") =>
  ({ keyId: "key_ada", name: "desk", prefix: "fld_", createdAt: "", kind, grants: [{ role, machines }], ...(kind === "human" ? { person: { personId: "P-ada", name: "Ada" } } : {}) }) as unknown as Caller;
const owner = who("human", "admin");
const removeAs = (caller: Caller, r: ProjectRef, attachmentId: string, team = a.id) =>
  two.service.db.transaction(team, (tx) => remove({ tx, team, caller, clock, service: two.service } as never, { projectRef: r, attachmentId }));
const listed = (r: ProjectRef, team = a.id) => one.service.db.transaction(team, (tx) => ofChat(tx, r));
const refusal = (p: Promise<unknown>) => p.then(() => undefined, (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }));
const textOf = async (id: string, r = P1) => {
  const out = await person.call<{ dataB64?: string; refused?: { code: string; message: string } }>("attachment_get", { projectRef: r, attachmentId: id });
  return out.refused ? { code: out.refused.code, message: out.refused.message } : Buffer.from(out.dataB64 ?? "", "base64").toString();
};
const objects = (team: string) => [...s3.objects.keys()].filter((k) => k.startsWith(`t/${team}/attachments/`)).length;

beforeAll(async () => {
  clock.at = NOW;
  restoreEnv = envPatch(s3.env());
  ({ db, one, two } = await startPair({ clock }));
  a = await fresh(db, "arta", [one.httpPort, two.httpPort], one);
  b = await fresh(db, "artb", [one.httpPort, two.httpPort], one);
  person = await mcpClient([one.httpPort, two.httpPort], "arta", await key(db, a.id, "desk", { role: "admin", human: true }));
  for (const [team, id] of [[a.id, "p1"], [a.id, "p2"], [b.id, "p1"]] as const) {
    await project(db, team, "devbox", id);
    await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${team}, 'devbox', ${id}, ${`th-${id}`}, '2031-01-01T00:00:00.000Z', 1)`;
  }
  m = await online(a, 0, (c) => (c.op === "read_image" ? ({ kind: "image", name: served.name, mime: served.mime, bytes: served.bytes.length, dataB64: served.bytes.toString("base64") } as Answer) : undefined));
  await until(() => executors(two.service).liveHere(a.id, "devbox") || executors(one.service).liveHere(a.id, "devbox"), "devbox followed");
});
afterAll(async () => {
  m.node.close();
  await Promise.all([a.stop(), b.stop()]);
  await stopCluster(db, one, two);
  restoreEnv();
  s3.stop();
});

test("a file by the name of one the bot shows is its next version: listed once, with the earlier ones, each still open", async () => {
  const first = await put("Budget.csv", "a,1", { mime: "text/csv" });
  expect(first).not.toHaveProperty("version");
  const second = await put("budget.csv", "a,2", { mime: "text/csv", shown: false });
  expect(second).toMatchObject({ version: 2, next: expect.stringContaining("Once shown, it replaces Budget.csv as version 2; the earlier one stays under it, so there is nothing to delete.") });
  // Until it is shown, the list has the one before.
  expect(await listed(P1)).toMatchObject([{ attachmentId: first.attachmentId, name: "Budget.csv" }]);
  await one.service.db.transaction(a.id, (tx) => claim(tx, [second.attachmentId], P1));
  const third = await put("Budget 2031.csv", "a,3", { mime: "text/csv", replaces: first.attachmentId });
  expect(third.version).toBe(3);
  const [file, ...others] = await listed(P1);
  expect(others).toEqual([]);
  expect(file).toMatchObject({ attachmentId: third.attachmentId, name: "Budget 2031.csv" });
  expect(file?.versions?.map((v) => [v.attachmentId, v.version, v.name])).toEqual([
    [third.attachmentId, 3, "Budget 2031.csv"],
    [second.attachmentId, 2, "budget.csv"],
    [first.attachmentId, 1, "Budget.csv"],
  ]);
  expect([await textOf(first.attachmentId), await textOf(second.attachmentId), await textOf(third.attachmentId)]).toEqual(["a,1", "a,2", "a,3"]);
  // The apps' tool answers with the same list.
  expect((await person.call<{ files: unknown[] }>("artifacts_list", { projectRef: P1 })).files).toHaveLength(1);
});

test("the very same file again is the one the chat has, and an image by the same name is a file of its own", async () => {
  const first = await put("minutes.txt", "Agreed.");
  const again = await put("minutes.txt", "Agreed.", { shown: false });
  expect(again).toMatchObject({ attachmentId: first.attachmentId, next: expect.stringContaining(`The chat already has this very file, as ${first.attachmentId}.`) });
  expect(again).not.toHaveProperty("version");
  const shot = await put("shot.png", PNG, { mime: "image/png" });
  const other = await put("shot.png", Buffer.concat([PNG, Buffer.from([0])]), { mime: "image/png" });
  expect(other).not.toHaveProperty("version");
  expect(other.attachmentId).not.toBe(shot.attachmentId);
});

test("another bot's file, another team's, and one nobody put here are never replaced, by id or by name", async () => {
  const theirs = await put("plan.txt", "p2's plan", { bot: P2 });
  for (const id of [theirs.attachmentId, "F999999"]) {
    expect(await refusal(put("plan.txt", "mine", { replaces: id }))).toEqual({ code: "not_found", message: `No file ${id} in this bot to replace.` });
  }
  // By name it is a file of its own here, and p2 keeps its own.
  expect(await put("plan.txt", "p1's plan")).not.toHaveProperty("version");
  expect(await listed(P2)).toMatchObject([{ attachmentId: theirs.attachmentId, name: "plan.txt" }]);
  expect((await listed(P2))[0]).not.toHaveProperty("versions");
});

test("only a person who may change the bot removes its file; nobody else's call touches it", async () => {
  const { attachmentId } = await put("offer.txt", "Ten a month");
  const before = await db.admin`select n, sha256 from attachments order by team_id, n`;
  expect((await refusal(removeAs(who("agent", "admin"), P1, attachmentId)))?.code).toBe("forbidden");
  expect((await refusal(removeAs(who("human", "read"), P1, attachmentId)))?.code).toBe("forbidden");
  expect((await refusal(removeAs(who("human", "operate", ["laptop"]), P1, attachmentId)))?.code).toBe("forbidden");
  // Through a bot it isn't in, or from another team, it is no file at all.
  for (const [r, team] of [[P2, a.id], [P1, b.id]] as const) expect((await refusal(removeAs(owner, r, attachmentId, team)))?.code).toBe("not_found");
  // A person's own upload, not sent in any chat, is no file of the bot's either.
  const { attachmentId: draft } = await person.call<{ attachmentId: string }>("attachment_put", { name: "private.txt", mime: "text/plain", dataB64: Buffer.from("mine").toString("base64") });
  expect((await refusal(removeAs(owner, P1, draft)))?.code).toBe("not_found");
  expect(await refusal(put("private.txt", "x", { replaces: draft }))).toMatchObject({ code: "not_found" });
  await db.admin`delete from attachments where team_id = ${a.id} and n = ${Number(draft.slice(1))}`;
  expect(await db.admin`select n, sha256 from attachments order by team_id, n`).toEqual(before);
});

test("removing a file takes every version, their bytes unless another file is the same, and its words; reading it then says so", async () => {
  await jobsUntil(db, one, [DOC_FIND_JOB]);
  const [count, used] = [objects(a.id), await storageUsed(one.service, a.id)];
  const first = await put("contract.txt", "Draft of the contract");
  const second = await put("contract.txt", "Signed contract");
  // p2 has the first version's bytes too, as a file of its own.
  const copy = await put("copy.txt", "Draft of the contract", { bot: P2 });
  await jobsUntil(db, one, [DOC_FIND_JOB]);
  const words = () => db.admin`select title, version from doc_find_words where team_id = ${a.id} and title = 'contract.txt'`;
  expect(await words()).toEqual([{ title: "contract.txt", version: second.attachmentId.slice(1) }]);
  expect(objects(a.id)).toBe(count + 2);
  // By any of its versions.
  expect(await removeAs(owner, P1, first.attachmentId)).toEqual({ ok: true, name: "contract.txt", removed: 2 });
  expect(await words()).toEqual([]);
  expect((await listed(P1)).map((f) => f.name)).not.toContain("contract.txt");
  expect([await textOf(first.attachmentId), await textOf(second.attachmentId)]).toEqual([GONE, GONE]);
  expect(await textOf(copy.attachmentId, P2)).toBe("Draft of the contract");
  // Its unused bytes left the team's count with it, and the store after.
  expect(await storageUsed(one.service, a.id)).toBe(used + "Draft of the contract".length);
  await flush(one.service, a.id);
  expect(objects(a.id)).toBe(count + 1);
  const [event] = await db.admin<{ data: { data: unknown } }[]>`select data from events where team_id = ${a.id} and type = 'artifacts.changed' order by seq desc limit 1`;
  expect(event?.data.data).toMatchObject({ projectRef: P1, file: first.attachmentId, by: expect.anything() });
  expect((await refusal(removeAs(owner, P1, first.attachmentId)))?.code).toBe("not_found");
  // The name is free again: the next one is a first version.
  expect(await put("contract.txt", "Another one")).not.toHaveProperty("version");
});

test("the apps' tool removes a file for a person who may change the bot, with one line in the audit log; a reader and an agent are refused, with none", async () => {
  const { attachmentId } = await put("quote.txt", "Twelve a month");
  const ports = [one.httpPort, two.httpPort];
  const call = async (secret: string, id = attachmentId) => await (await mcpClient(ports, "arta", secret)).call<{ ok?: true; name?: string; removed?: number; refused?: { code: string } }>("attachment_remove", { projectRef: P1, attachmentId: id });
  const lines = () => db.admin<{ summary: string }[]>`select summary from audit_log where team_id = ${a.id} and summary like 'Removed the file%'`;
  expect((await call(await key(db, a.id, "reader", { role: "read", human: true }))).refused?.code).toBe("forbidden");
  expect((await call(await key(db, a.id, "agent", { role: "admin" }))).refused?.code).toBe("forbidden");
  expect(await lines()).toEqual([]);
  expect(await person.call<unknown>("attachment_remove", { projectRef: P1, attachmentId })).toEqual({ ok: true, name: "quote.txt", removed: 1 });
  expect((await lines()).map((l) => l.summary)).toEqual(["Removed the file quote.txt"]);
  expect((await call(await key(db, a.id, "desk2", { role: "admin", human: true }))).refused?.code).toBe("not_found");
  expect(await lines()).toHaveLength(1);
});
