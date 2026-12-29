// A message's files, from the upload to the project's machine, with two instances on one database and the bytes in the
// S3 stand-in: chat checks, shows and claims them through the attachments area, and `place` writes each into the
// project under .fleetd/attachments/<folder>/ on a node linked to the other instance, once, with the hub's lines for
// the lead, each naming its id. A node that is away gets a line saying so; another team's upload is no one's here. A
// lead's agents read the files by those ids (attachment_read) from wherever they run, as does another bot of the
// workspace whose people see it, logged; another team never does.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { AttachmentGetOutput, AttachmentPutOutput, ChatSendOutput } from "fleetd/contracts";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { deliver, place } from "../../src/artifacts/attachments.ts";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { markOffline } from "../../src/link/rows.ts";
import { byBot, viewing } from "../../src/viewer.ts";
import { database, instance, key, limitBot, mcpClient, project, type TestDb, envPatch, startPair, stopTeamsCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";
import { s3StandIn } from "./s3.ts";

const s3 = s3StandIn();
let db: TestDb;
let one: Instance;
let two: Instance;
let restoreEnv: () => void = () => {};
const teams: TestTeam[] = [];
const nodes: FakeNode[] = [];

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(async () => {
  for (const node of nodes) node.close();
  await stopTeamsCluster(teams, db, one, two);
  restoreEnv();
  s3.stop();
});

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** A machine's node: keeps what `put_file` hands it by path, and answers `has_file` from that, as node/sessions does. */
class Machine {
  /** Each file it was given, in order: where, and the bytes. */
  readonly puts: { projectId: string; relPath: string; data: string }[] = [];
  readonly files = new Map<string, string>();
  node!: FakeNode;

  constructor(
    readonly t: TestTeam,
    readonly machineId = "devbox",
    readonly capabilities = ["has_file"],
  ) {}

  async link(n: number): Promise<this> {
    const again = this.node !== undefined;
    this.node = new FakeNode(this.t.at(n).link, {
      machineId: this.machineId,
      capabilities: this.capabilities,
      ...(again ? { key: this.node.key } : { enrollToken: await this.t.code(this.machineId) }),
    });
    nodes.push(this.node);
    this.node.ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as Frame;
      if (frame.t === "session_call") this.call(frame as never);
    });
    await until(async () => {
      const link = await this.t.link(this.machineId);
      return (await this.t.machine(this.machineId))?.status === "online" && link?.runner && link.connection_id !== null;
    }, `${this.machineId} online`);
    return this;
  }

  /** Closes its socket; once no instance holds its link, marked offline as the silence job marks it 45 s later. */
  async away(): Promise<void> {
    this.node.close();
    await until(async () => (await this.t.link(this.machineId))?.connection_id === null, `${this.machineId} unlinked`);
    await one.service.db.transaction(this.t.id, (tx) => markOffline(tx, clock, this.machineId));
  }

  private call(f: { id: string; call: { op: string; projectId: string; relPath: string; dataB64?: string; sha256?: string } }): void {
    const { op, projectId, relPath } = f.call;
    const at = `${projectId}/${relPath}`;
    if (op === "has_file") {
      const held = this.files.get(at);
      return this.node.send({ t: "session_reply", id: f.id, result: { ok: { kind: "has_file", has: held !== undefined && sha(Buffer.from(held, "base64")) === f.call.sha256 } } });
    }
    if (op !== "put_file") return;
    const data = f.call.dataB64 ?? "";
    this.puts.push({ projectId, relPath, data: Buffer.from(data, "base64").toString("utf8") });
    this.files.set(at, data);
    this.node.send({ t: "session_reply", id: f.id, result: { ok: { kind: "done" } } });
  }
}

/** A team with a person's device on each instance alone, an agent's key, and a project `p1` on `devbox`. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const desk = await key(db, t.id, "desk", { role: "admin", human: true });
  const on = [await mcpClient([one.httpPort], name, desk), await mcpClient([two.httpPort], name, desk)] as const;
  const agent = await mcpClient([one.httpPort], name, await key(db, t.id, "agent", { role: "operate" }));
  await project(db, t.id, "devbox", "p1");
  const upload = async (n: 0 | 1, name: string, mime: string, data: string | Uint8Array) =>
    (await on[n].call<AttachmentPutOutput>("attachment_put", { name, mime, dataB64: Buffer.from(data).toString("base64") })).attachmentId;
  const rows = async () =>
    await db.admin<{ n: string; project: string | null; workstream_id: string | null }[]>`select n, project, workstream_id from attachments where team_id = ${t.id} order by n`;
  return { t, on, agent, upload, rows };
}

const p1 = { machineId: "devbox", projectId: "p1" };

test("place writes each file into the project on the node the other instance holds, once, with the workspace's lines", async () => {
  const { t, upload, rows } = await a("placed");
  const m = await new Machine(t).link(1);
  const plan = await upload(0, "plan.txt", "text/plain", "The plan.\n");
  const again = await upload(1, "plan.txt", "text/plain", "Another plan.\n");
  const zip = await upload(0, "src.zip", "application/zip", "PK\u0003\u0004 not much of a zip");

  const lines = await place(one.service, t.id, [plan, again, zip], p1, "chat");
  expect(m.puts.map((p) => [p.projectId, p.relPath, p.data])).toEqual([
    ["p1", ".fleetd/attachments/chat/plan.txt", "The plan.\n"],
    ["p1", ".fleetd/attachments/chat/2-plan.txt", "Another plan.\n"],
    ["p1", ".fleetd/attachments/chat/src.zip", "PK\u0003\u0004 not much of a zip"],
  ]);
  expect(lines).toEqual([
    `  - .fleetd/attachments/chat/plan.txt (${plan}, a text file, 10 B); open it with Read.`,
    `  - .fleetd/attachments/chat/2-plan.txt (${again}, a text file, 14 B); open it with Read.`,
    `  - .fleetd/attachments/chat/src.zip (${zip}, a zip archive, 22 B); unzip it to read what it holds.`,
  ]);
  expect((await rows()).map((r) => r.project)).toEqual(["devbox/p1", "devbox/p1", "devbox/p1"]);

  // Placed again (a held message sent on a retry), the node already holds the same bytes: nothing goes twice.
  await place(two.service, t.id, [plan], p1, "chat");
  expect(m.puts.length).toBe(3);

  // An order's folder, and the files marked the order's.
  await place(two.service, t.id, [plan], p1, "W1", "W1");
  expect(m.puts.at(-1)).toMatchObject({ relPath: ".fleetd/attachments/W1/plan.txt", data: "The plan.\n" });
  expect((await rows())[0]).toMatchObject({ project: "devbox/p1", workstream_id: "W1" });
});

test("deliver places only the caller's own uploads, and another team's are no one's here", async () => {
  const x = await a("left");
  const y = await a("right");
  const mx = await new Machine(x.t).link(0);
  const my = await new Machine(y.t).link(1);
  const mine = await x.upload(0, "a.txt", "text/plain", "left file");
  const theirs = await y.upload(1, "a.txt", "text/plain", "right file");
  expect(mine).toBe(theirs);
  const caller = async (teamId: string, keyName: string) => {
    const [row] = await db.admin<{ key_id: string; name: string; grants: unknown }[]>`select key_id, name, grants from agent_keys where team_id = ${teamId} and name = ${keyName}`;
    return { keyId: row!.key_id, name: row!.name, prefix: "", kind: "human", grants: row!.grants, createdAt: new Date(0).toISOString() } as never;
  };
  const lines = await deliver({ team: x.t.id, caller: await caller(x.t.id, "desk"), clock, service: two.service } as never, [mine], p1, "chat");
  expect(lines.length).toBe(1);
  expect(mx.puts.map((p) => p.data)).toEqual(["left file"]);
  expect(my.puts).toEqual([]);
  // The agent's key didn't upload it: refused before anything is placed.
  await expect(deliver({ team: x.t.id, caller: await caller(x.t.id, "agent"), clock, service: one.service } as never, [mine], p1, "chat")).rejects.toMatchObject({ code: "not_found" });
  expect(mx.puts.length).toBe(1);
});

const RED = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==", "base64");
const BLUE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAIAAACUgoPjAAAADUlEQVR4nGNgYPgPQQAL/gL+kc2Z/gAAAABJRU5ErkJggg==", "base64");
const taskOf = (r: { machineId: string; projectId: string }): LeadCaller => ({ projectRef: r, by: `lead:${r.machineId}/${r.projectId}`, agent: { kind: "task", taskId: "T7" } });
type Piece = { attachmentId: string; name: string; mime: string; bytes: number; sha256?: string; offset: number; dataB64: string; bot?: string };

/** A file read as a task's agent-mcp reads it with attachment_read: piece by piece, `length` bytes at a time. */
async function readAll(inst: Instance, team: string, caller: LeadCaller, attachmentId: string, length: number): Promise<{ head: Piece; data: Buffer }> {
  const read = OPS.attachment_read as unknown as (s: unknown, t: string, c: LeadCaller, call: unknown) => Promise<Piece>;
  const pieces: Buffer[] = [];
  let head: Piece | undefined;
  for (let offset = 0; head === undefined || offset < head.bytes; ) {
    const piece = await read(inst.service, team, caller, { op: "attachment_read", attachmentId, offset, length });
    head ??= piece;
    expect(piece.offset).toBe(offset);
    const chunk = Buffer.from(piece.dataB64, "base64");
    if (head.bytes > 0) expect(chunk.length).toBeGreaterThan(0);
    pieces.push(chunk);
    offset += chunk.length;
    if (head.bytes === 0) break;
  }
  return { head: head!, data: Buffer.concat(pieces) };
}

test("two images sent in chat reach a task of the bot by the ids on the lead's lines, byte for byte, and another bot of the workspace its people see; another team reads neither", async () => {
  const x = await a("readx");
  const y = await a("ready");
  const m = await new Machine(x.t).link(0);
  const red = await x.upload(0, "red.png", "image/png", RED);
  const blue = await x.upload(1, "blue.png", "image/png", BLUE);
  await x.on[1].call<ChatSendOutput>("chat_send", { projectRef: p1, text: "Align the icons as in these", attachments: [red, blue], clientRequestId: "c-1" });
  const lines = await place(one.service, x.t.id, [red, blue], p1, "chat");
  expect(lines).toEqual([
    `  - .fleetd/attachments/chat/red.png (${red}, an image, ${RED.length} B); open it with Read.`,
    `  - .fleetd/attachments/chat/blue.png (${blue}, an image, ${BLUE.length} B); open it with Read.`,
  ]);
  expect(m.puts.length).toBe(2);

  // A task of the bot, its working directory on no machine that holds the lead's checkout: the bytes come by id, from
  // either instance, in pieces as small as asked.
  const task = taskOf(p1);
  for (const [id, bytes, name, inst] of [[red, RED, "red.png", two], [blue, BLUE, "blue.png", one]] as const) {
    const { head, data } = await readAll(inst, x.t.id, task, id, 16);
    expect(head).toMatchObject({ attachmentId: id, name, mime: "image/png", bytes: bytes.length });
    expect(sha(data)).toBe(sha(bytes));
  }
  expect((await readAll(two, x.t.id, task, red, 4 * 1024 * 1024)).data.equals(RED)).toBe(true);
  expect(m.puts.length).toBe(2);

  // Another bot of the workspace reads it by the same id, a hand-off between leads, and says whose; its first piece is
  // a line of the audit log, its later pieces none.
  await project(db, x.t.id, "devbox", "p2");
  const other = OPS.attachment_read as unknown as (s: unknown, t: string, c: LeadCaller, call: unknown) => Promise<Piece>;
  const noFile = (id: string) => ({ code: "not_found", message: `No attachment ${id} in this workspace.` });
  const p2 = taskOf({ machineId: "devbox", projectId: "p2" });
  const across = await readAll(one, x.t.id, p2, red, 16);
  expect(across.data.equals(RED)).toBe(true);
  expect(across.head).toMatchObject({ attachmentId: red, name: "red.png", bot: "p1" });
  const logged = await db.admin<{ kind: string; actor_kind: string; machine_id: string; project_id: string; target: string; summary: string; data: Record<string, unknown> }[]>`
    select kind, actor_kind, machine_id, project_id, target, summary, data from audit_log where team_id = ${x.t.id} and kind = 'bot.read'`;
  expect(logged).toEqual([
    { kind: "bot.read", actor_kind: "agent", machine_id: "devbox", project_id: "p1", target: red, summary: `Read ${red} of p1 from p2`, data: { fromMachineId: "devbox", fromProjectId: "p2", attachmentId: red } },
  ]);
  // Its own bot's read is no such line.
  await readAll(two, x.t.id, task, red, 1024);
  expect((await db.admin`select 1 from audit_log where team_id = ${x.t.id} and kind = 'bot.read'`).length).toBe(1);
  // A bot on a machine some person of the workspace can't read, or an archived one, reads none of p1's.
  const noAccess = { code: "forbidden", message: "p1 is archived, or its people can't see it from this bot: its items aren't readable here.", fix: "Ask its lead with project_message to send what you need." };
  await project(db, x.t.id, "lab", "p3");
  await db.admin`update agent_keys set grants = ${JSON.stringify([{ role: "operate", machines: ["lab"] }])} where team_id = ${x.t.id} and kind = 'human' and key_id = (
    select key_id from agent_keys where team_id = ${x.t.id} and kind = 'human' and revoked_ms is null order by key_id limit 1)`;
  await expect(other(one.service, x.t.id, taskOf({ machineId: "lab", projectId: "p3" }), { op: "attachment_read", attachmentId: red })).rejects.toMatchObject(noAccess);
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${x.t.id}, 'devbox', 'p1', ${NOW})
    on conflict (team_id, machine_id, project_id) do update set archived_ms = excluded.archived_ms`;
  await expect(other(one.service, x.t.id, p2, { op: "attachment_read", attachmentId: red })).rejects.toMatchObject(noAccess);
  await db.admin`update project_settings set archived_ms = null where team_id = ${x.t.id} and machine_id = 'devbox' and project_id = 'p1'`;

  // One limited to chosen people is no bot at all to a bot whose people aren't all on it; its own agents read on.
  await limitBot(db, x.t.id, p1, ["p_somebody"]);
  await expect(viewing(byBot({ machineId: "devbox", projectId: "p2" }), () => other(one.service, x.t.id, p2, { op: "attachment_read", attachmentId: red }))).rejects.toMatchObject(noFile(red));
  expect((await viewing(byBot(p1), () => readAll(one, x.t.id, task, red, 1024))).data.equals(RED)).toBe(true);
  await limitBot(db, x.t.id, p1);

  // Another team, its own bot devbox/p1: the same ids are its own files or none, never team x's.
  const theirs = await y.upload(0, "theirs.png", "image/png", BLUE);
  expect(theirs).toBe(red);
  // Unsent, its upload is no bot's yet.
  await expect(other(two.service, y.t.id, task, { op: "attachment_read", attachmentId: theirs })).rejects.toMatchObject(noFile(theirs));
  await y.on[0].call<ChatSendOutput>("chat_send", { projectRef: p1, text: "Mine", attachments: [theirs], clientRequestId: "c-1" });
  expect((await readAll(one, y.t.id, task, theirs, 1024)).data.equals(BLUE)).toBe(true);
  await expect(other(two.service, y.t.id, task, { op: "attachment_read", attachmentId: blue })).rejects.toMatchObject(noFile(blue));

  // Past the file's end is refused in the hub's words.
  await expect(other(one.service, x.t.id, task, { op: "attachment_read", attachmentId: red, offset: RED.length + 1 })).rejects.toMatchObject({
    code: "invalid",
    message: `${red} has ${RED.length} bytes; offset ${RED.length + 1} is past its end.`,
  });
});

test("a text/plain attachment of 50 bytes or more reaches attachment_read whole with its sha256 for any offset and length", async () => {
  const x = await a("textread");
  await new Machine(x.t).link(0);
  // A few KiB of UTF-8 text, plus an exact 50-byte boundary file.
  const pasted = Buffer.from(`${"Line of a pasted brief with UTF-8 — résumé.\n".repeat(126)}end`.slice(0, 6000), "utf8");
  const text = Buffer.concat([pasted, Buffer.alloc(Math.max(0, 6000 - pasted.length), "x")]).subarray(0, 6000);
  const fifty = Buffer.from("0123456789".repeat(5), "utf8");
  expect(text.length).toBe(6000);
  expect(fifty.length).toBe(50);

  const id = await x.upload(0, "pasted-1.txt", "text/plain", text);
  const id50 = await x.upload(1, "fifty.txt", "text/plain", fifty);
  await x.on[0].call<ChatSendOutput>("chat_send", { projectRef: p1, text: "Brief attached", attachments: [id, id50], clientRequestId: "c-text" });

  const task = taskOf(p1);
  const read = OPS.attachment_read as unknown as (s: unknown, t: string, c: LeadCaller, call: unknown) => Promise<Piece>;

  // Whole read in one piece (as agent-mcp does for <= 4 MiB files), with sha256 verified.
  const whole = await readAll(two, x.t.id, task, id, 4 * 1024 * 1024);
  expect(whole.head).toMatchObject({ attachmentId: id, name: "pasted-1.txt", mime: "text/plain", bytes: 6000, sha256: sha(text) });
  expect(whole.data.length).toBe(6000);
  expect(whole.data.equals(text)).toBe(true);

  // Piece-by-piece and mid-file range reads return exact slices, never empty or whole compressed blobs.
  const chunked = await readAll(one, x.t.id, task, id, 1000);
  expect(chunked.data.equals(text)).toBe(true);
  const mid = await read(two.service, x.t.id, task, { op: "attachment_read", attachmentId: id, offset: 500, length: 250 });
  expect(mid).toMatchObject({ attachmentId: id, bytes: 6000, sha256: sha(text), offset: 500 });
  expect(Buffer.from(mid.dataB64, "base64").equals(text.subarray(500, 750))).toBe(true);

  // Exact 50-byte boundary file comes back whole too, and ranged attachment_get returns the exact slice.
  const got50 = await readAll(one, x.t.id, task, id50, 4 * 1024 * 1024);
  expect(got50.head).toMatchObject({ attachmentId: id50, bytes: 50, sha256: sha(fifty) });
  expect(got50.data.equals(fifty)).toBe(true);
  const ranged = await x.on[1].call<AttachmentGetOutput>("attachment_get", { projectRef: p1, attachmentId: id, offset: 500, length: 250 });
  expect(ranged.offset).toBe(500);
  expect(Buffer.from(ranged.dataB64, "base64").equals(text.subarray(500, 750))).toBe(true);

  // A truncated blob in the store fails loudly instead of returning a short or empty piece.
  const key = `t/${x.t.id}/attachments/${sha(text)}`;
  const stored = s3.objects.get(key)!;
  s3.objects.set(key, { ...stored, bytes: stored.bytes.subarray(0, 10) });
  await expect(read(one.service, x.t.id, task, { op: "attachment_read", attachmentId: id, offset: 0, length: 100 })).rejects.toMatchObject({
    code: "failed",
    message: `Attachment ${id} read 10 of 100 expected bytes at offset 0.`,
  });
});
