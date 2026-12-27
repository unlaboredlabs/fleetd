// hub/intake: attachments in pieces, their sweep, type checks and text kept as UTF-8, reads whole, in pieces and as
// previews, Office text, and the chat_file lead call against a fake node (crates/fleetd/src/hub/intake's tests and
// chat_image_tests.rs).
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerAll } from "../src/hub/serve/areas.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import {
  claimOwn,
  dir,
  get,
  part,
  place,
  put,
  safeName,
  show,
} from "../src/hub/intake/attachments.ts";
import { start } from "../src/hub/intake/loops.ts";
import { type LeadCaller, leadBy, leadCalls } from "../src/hub/lead_calls/index.ts";
import type { AttachmentGetInput, ChatPart, ProjectRef } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { docx, intakeHub, noisy, png } from "./intake-kit.ts";
import { key } from "./work-kit.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

function rig() {
  const r = intakeHub();
  cleanups.push(r.home.done);
  return r;
}

const me = key("operate", { human: true, name: "k1", machines: ["devbox"] });
const them = key("operate", { human: true, name: "k2", machines: ["devbox"] });
const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const app: ProjectRef = { machineId: "devbox", projectId: "app" };

async function refusal(p: Promise<unknown>): Promise<ToolError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof ToolError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const stored = (hub: Hub, id: string) =>
  hub.db.conn.query<{ sha256: string; name: string; bytes: number }, [number]>("SELECT sha256, name, bytes FROM attachments WHERE n = ?").get(Number(id.slice(1)))!;

test("attachment_get reads a file of the bot only", async () => {
  const { hub } = rig();
  const shot = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(" bytes")]);
  const id = (await put(hub, me, { name: "shot.png", mime: "image/png", dataB64: b64(shot) })).attachmentId;
  const input = (r: ProjectRef): AttachmentGetInput => ({ projectRef: r, attachmentId: id });
  const got = await get(hub, me, input(app));
  expect([got.name, got.mime, got.bytes, unb64(got.dataB64)]).toEqual(["shot.png", "image/png", 14, shot]);
  // Another key, and the file belongs to no order of the project: not found.
  expect((await refusal(get(hub, key("read", { human: true, name: "k2", machines: ["devbox"] }), input(app)))).code).toBe("not_found");
  expect((await refusal(get(hub, me, input({ machineId: "laptop", projectId: "app" })))).code).toBe("forbidden");
});

test("names cannot leave the attachments directory", () => {
  expect(safeName("../../etc/passwd")).toBe("_.._etc_passwd");
  expect(safeName(".bashrc")).toBe("bashrc");
  expect(safeName("screenshot 1.png")).toBe("screenshot 1.png");
  expect(safeName("...")).toBe("file");
  expect(safeName("Café ünï 東京.pdf")).toBe("Café ünï 東京.pdf");
});

test("a second photo with the first one's name gets a place of its own; a retry keeps it", async () => {
  const { hub } = rig();
  const PROJECT = { machineId: "devbox", projectId: "storefront" };
  const wrote: string[] = [];
  executors(hub).call = (_machine, _kind, input) => {
    if (input.op === "put_file") wrote.push(input.relPath);
    return Promise.resolve({ kind: "done" });
  };
  const photo = (words: string) => put(hub, me, { name: "image.txt", dataB64: b64(words), mime: "text/plain" });
  const [first, second, third] = [await photo("one"), await photo("two"), await photo("three")];
  await place(hub, [first.attachmentId], PROJECT, "chat");
  for (let turn = 0; turn < 2; turn++) await place(hub, [second.attachmentId, third.attachmentId], PROJECT, "chat");
  const at = (name: string) => `.fleetd/attachments/chat/${name}`;
  const later = [at(`${second.attachmentId}-image.txt`), at(`${third.attachmentId}-image.txt`)];
  expect(wrote).toEqual([at("image.txt"), ...later, ...later]);
});

test("a file is kept only as the type its bytes are, text as UTF-8, named with an extension of its type", async () => {
  const { hub } = rig();
  const send = (name: string, mime: string, bytes: Uint8Array | string) => put(hub, me, { name, mime, dataB64: b64(bytes) });
  for (const [name, mime, bytes] of [
    ["lease.pdf", "application/pdf", "%PDF-1.7 lease"],
    ["bank.csv", "text/csv", "date,amount\n"],
    ["lease.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", docx(["Lease"])],
  ] as const) {
    await send(name, mime, bytes);
  }
  for (const [name, mime, bytes] of [
    ["lease.pdf", "application/pdf", "just text"],
    ["lease.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "just text"],
    ["notes.txt", "text/plain", "\0\x01\x02 binary"],
    ["bank.csv", "text/csv", "PK\x03\x04\0\0 a workbook"],
  ] as const) {
    const e = await refusal(send(name, mime, bytes));
    expect(e.message).toContain("its bytes say otherwise");
  }
  // A bank's Windows-1252 CSV goes in, kept as UTF-8.
  const bank = (await send("bank.csv", "text/csv", Buffer.from("payee;amount\nCaf\xe9;\x8012\n", "latin1"))).attachmentId;
  const kept = stored(hub, bank);
  expect(readFileSync(join(dir(hub), kept.sha256), "utf8")).toBe("payee;amount\nCafé;€12\n");
  expect(kept.bytes).toBe(Buffer.byteLength("payee;amount\nCafé;€12\n"));
  const script = (await send("run.command", "text/plain", "echo hi")).attachmentId;
  expect(stored(hub, script).name).toBe("run.command.txt");
});

test("an upload cut off mid-way resumes with the piece it had no answer for", async () => {
  const { hub } = rig();
  const id = (await part(hub, me, { offset: 0, dataB64: b64("one-") })).uploadId;
  expect((await part(hub, me, { uploadId: id, offset: 4, dataB64: b64("two-") })).bytes).toBe(8);
  // Its answer was lost: the same piece again.
  expect((await part(hub, me, { uploadId: id, offset: 4, dataB64: b64("two-") })).bytes).toBe(8);
  expect((await refusal(part(hub, me, { uploadId: id, offset: 4, dataB64: b64("TWO-") }))).message).toBe(`Upload ${id} holds 8 bytes, not 4.`);
  const input = { name: "a.txt", mime: "text/plain", dataB64: b64("three"), uploadId: id };
  const first = await put(hub, me, input);
  expect(first.bytes).toBe(13);
  const again = await put(hub, me, input);
  expect([again.attachmentId, again.bytes, again.sha256]).toEqual([first.attachmentId, first.bytes, first.sha256]);
  expect(readFileSync(join(dir(hub), stored(hub, first.attachmentId).sha256), "utf8")).toBe("one-two-three");
  expect(first.sha256).toBe(new Bun.CryptoHasher("sha256").update("one-two-three").digest("hex"));
  expect((await refusal(part(hub, me, { uploadId: id, offset: 13, dataB64: b64("four") }))).message).toBe(
    `Upload ${id} is already stored, as ${first.attachmentId}.`,
  );
  // Another key can't learn the file through the upload's id.
  expect((await refusal(put(hub, them, { ...input, dataB64: b64("x") }))).message).toBe(`No upload ${id}.`);
});

/** A node that answers `read_image` from `files` (8 bytes a piece, so a file comes in several) and records `put_file`. */
function fakeNode(hub: Hub, files: Record<string, { name: string; mime: string; bytes: Uint8Array } | string>) {
  const put: Record<string, Uint8Array> = {};
  const reads: string[] = [];
  const ex = executors(hub);
  ex.attach("devbox", {
    linkId: 1,
    send(frame: HubToNodeSession) {
      const call = frame.call;
      let result: unknown = { ok: { kind: "done" } };
      if (call.op === "read_image") {
        reads.push(`${call.sessionId}:${call.path}`);
        const f = files[`${call.sessionId}:${call.path}`];
        if (f === undefined) result = { err: { code: "invalid", message: `${call.path} is outside your working directory.` } };
        else if (typeof f === "string") result = { err: { code: "invalid", message: f } };
        else {
          const at = call.offset ?? 0;
          result = { ok: { kind: "image", name: f.name, mime: f.mime, bytes: f.bytes.length, dataB64: b64(f.bytes.subarray(at, at + 8)) } };
        }
      } else if (call.op === "put_file") put[call.relPath] = unb64(call.dataB64);
      else if (call.op === "list_files") {
        reads.push(`files:${call.projectId}:${call.query}:${call.limit}`);
        result = { ok: { kind: "files", paths: ["src/main.ts", "", "README.md"], truncated: true } };
      }
      queueMicrotask(() => ex.handleFrame("devbox", { t: "session_reply", id: frame.id, result } as never));
    },
  });
  return { put, reads };
}

function chatRig() {
  const r = rig();
  start(r.hub);
  const lead = (p: string, thread: string) =>
    r.hub.db.conn
      .query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', ?, ?, '2026-10-17T10:00:00.000Z', 1)")
      .run(p, thread);
  lead("app", "app-lead");
  lead("shop", "shop-lead");
  r.hub.db.conn
    .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES ('devbox', 'app', 'W1', 'running', 'task-1', '{}')")
    .run();
  const asLead = (p: string): LeadCaller => ({ projectRef: { machineId: "devbox", projectId: p }, by: leadBy({ machineId: "devbox", projectId: p }), agent: { kind: "lead" } });
  const asTask: LeadCaller = { projectRef: app, by: leadBy(app), agent: { kind: "task", taskId: "T1" } };
  const call = (op: "chat_file", caller: LeadCaller, path: string) =>
    Promise.resolve(leadCalls(r.hub).handler(op)!(caller, { op, path })) as Promise<Record<string, any>>;
  return { ...r, asLead, asTask, call };
}

const imageBlock = (id: string): ChatPart => ({ start: 0, end: 10, block: { v: 1, kind: "image", attachmentId: id, caption: "the new header" } });

test("chat_file takes only a file the node reads in the caller's own directory; another bot's never shows; chat_image is gone", async () => {
  const { hub, asLead, call } = chatRig();
  const shot = png(40, 30, noisy);
  fakeNode(hub, {
    "app-lead:shot.png": { name: "shot.png", mime: "image/png", bytes: shot },
    "app-lead:notes.txt": "notes.txt is not a png, jpeg, webp or gif image.",
  });
  const outside = await refusal(call("chat_file", asLead("app"), "../shop-lead/shot.png"));
  expect([outside.code, outside.message]).toEqual(["invalid", "../shop-lead/shot.png is outside your working directory."]);
  expect(outside.fix).toContain("in your working directory or your $TMPDIR");
  // The images-only call older nodes sent is no lead call now.
  expect(leadCalls(hub).handler("chat_image")).toBeUndefined();
  expect((await refusal(call("chat_file", asLead("app"), "notes.txt"))).code).toBe("invalid");
  expect(hub.db.conn.query("SELECT COUNT(*) AS n FROM attachments").get()).toEqual({ n: 0 });
  const id = (await call("chat_file", asLead("app"), "shot.png")).attachmentId as string;
  // Shop's lead message names app's image: it shows as text, and shop's readers don't get the file.
  const shop: ProjectRef = { machineId: "devbox", projectId: "shop" };
  expect(show(hub.db.conn, shop, [imageBlock(id)])).toBeUndefined();
  expect(claimOwn(hub.db.conn, shop, id)).toBe(false);
  expect((await refusal(get(hub, them, { projectRef: shop, attachmentId: id }))).code).toBe("not_found");
  // A person's own upload never sent to the project doesn't show either.
  const theirs = (await put(hub, me, { name: "mine.png", mime: "image/png", dataB64: b64(shot) })).attachmentId;
  expect(show(hub.db.conn, app, [imageBlock(theirs)])).toBeUndefined();
  expect(claimOwn(hub.db.conn, app, id)).toBe(true);
});

test("a file its app picked for another member is refused at every piece and the put, and nothing of it is stored", async () => {
  const { hub } = rig();
  const tools = new Registry();
  registerAll(tools);
  const [sam, kim] = ["p_samsamsa", "p_kimkimki"].map((personId) => ({ ...me, keyId: `key_${personId}`, person: { personId, name: personId } })) as [typeof me, typeof me];
  const call = async (who: typeof me, tool: string, input: unknown) => {
    const out = await tools.call(hub, who, tool, input);
    return "output" in out ? (out.output as { uploadId?: string; attachmentId?: string }) : out.error.kind === "tool" ? out.error.error.reason : out.error.kind;
  };
  const by = "p_samsamsa";
  const put = { name: "notes.txt", mime: "text/plain", dataB64: b64("notes"), by };
  expect(await call(kim, "attachment_part", { dataB64: b64("no"), by })).toBe("other_member");
  expect(await call(kim, "attachment_put", put)).toBe("other_member");
  expect(hub.db.conn.query("SELECT (SELECT count(*) FROM attachments) + (SELECT count(*) FROM attachment_uploads) AS n").get()).toEqual({ n: 0 });
  const started = (await call(sam, "attachment_part", { dataB64: b64("no"), by })) as { uploadId: string };
  expect(await call(kim, "attachment_put", { ...put, uploadId: started.uploadId, dataB64: b64("tes") })).toBe("other_member");
  expect(await call(sam, "attachment_put", { ...put, uploadId: started.uploadId, dataB64: b64("tes") })).toMatchObject({ attachmentId: "F1" });
  // An older app names nobody.
  expect(await call(kim, "attachment_put", { name: "a.txt", mime: "text/plain", dataB64: b64("hi") })).toMatchObject({ attachmentId: "F2" });
});

test("the tools go through the registry: input decoded, a key without operate everywhere refused", async () => {
  const { hub } = rig();
  const tools = new Registry();
  registerAll(tools);
  const ok = await tools.call(hub, me, "attachment_put", { name: "a.txt", mime: "text/plain", dataB64: b64("hi") });
  expect("output" in ok && ok.output).toMatchObject({ attachmentId: "F1", bytes: 2 });
  const agent = key("operate", { machines: ["devbox"] });
  const refused = await tools.call(hub, agent, "attachment_part", { dataB64: b64("hi") });
  expect("error" in refused && refused.error.kind === "tool" && refused.error.error.code).toBe("forbidden");
  const bad = await tools.call(hub, me, "attachment_put", { name: "a.txt", mime: "text/plain", dataB64: "!!!!" });
  expect("error" in bad && bad.error.kind === "tool" && bad.error.error.message).toBe("dataB64 is not base64: Invalid symbol 33, offset 0.");
  const offline = await tools.call(hub, me, "project_files", { machineId: "devbox", projectId: "app" });
  expect("error" in offline && offline.error.kind === "tool" && offline.error.error.code).toBeTruthy();
});

