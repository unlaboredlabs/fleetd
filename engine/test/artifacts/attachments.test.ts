// Attachments and artifacts through `/mcp` of two instances, the bytes in the S3 stand-in: every call goes to the next
// instance in turn, so an upload's pieces land on both, and two teams never see each other's files.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ATTACHMENT_MAX_BYTES, type ArtifactsListOutput, type AttachmentGetOutput, type AttachmentLinkOutput, type AttachmentPartOutput, type AttachmentPutOutput, type ChatSendOutput } from "fleetd/contracts";
import { LINK_SECONDS, UNUSED_TTL_MS } from "../../src/artifacts/attachments.ts";
import type { Instance } from "../../src/instance.ts";
import { instance, key, mcpClient, personKey, project, type TestDb, team, envPatch, stopCluster, startTeamsPair } from "../harness.ts";
import { until } from "../link/fixtures.ts";
import { s3StandIn } from "./s3.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const s3 = s3StandIn();

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let person: Client;
let agent: Client;
let reader: Client;
let other: Client;
let m1: Awaited<ReturnType<typeof project>>;
let restoreEnv: () => void = () => {};

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await key(db, a, "desk", { role: "admin", human: true }));
  agent = await mcpClient(ports, "a", await key(db, a, "agent", { role: "operate" }));
  reader = await mcpClient(ports, "a", await key(db, a, "reader", { role: "read" }));
  other = await mcpClient(ports, "b", await key(db, b, "desk", { role: "admin", human: true }));
  m1 = await project(db, a, "m1", "p1");
  await project(db, b, "m1", "p1");
  await person.call("attachment_put", { name: "notes.txt", mime: "text/plain", dataB64: b64("hello, cloud") });
});
afterAll(async () => {
  await stopCluster(db, one, two);
  restoreEnv();
  s3.stop();
});

const b64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64");
const text = (dataB64: string) => Buffer.from(dataB64, "base64").toString();
const sha = (bytes: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const keysOf = (teamId: string) => [...s3.objects.keys()].filter((k) => k.startsWith(`t/${teamId}/`));

test("only a person's device or an operate key attaches", async () => {
  const refused = await reader.call<Refused>("attachment_put", { name: "a.txt", mime: "text/plain", dataB64: b64("x") });
  expect(refused.refused).toMatchObject({ code: "forbidden", message: "This key lacks the operate role." });
  const onOne = await mcpClient([one.httpPort], "a", await key(db, a, "m1-only", { role: "operate", machines: ["m1"] }));
  const narrow = await onOne.call<Refused>("attachment_put", { name: "a.txt", mime: "text/plain", dataB64: b64("x") });
  expect(narrow.refused).toMatchObject({ code: "forbidden", message: "Only a person's device or an operate key may attach files." });
  expect((await agent.call<AttachmentPutOutput>("attachment_put", { name: "a.txt", mime: "text/plain", dataB64: b64("x") })).bytes).toBe(1);
});

test("an upload in pieces: each piece on the other instance, one sent again is taken once, a gap refused, the put sent again answered alike", async () => {
  const p1 = await person.call<AttachmentPartOutput>("attachment_part", { dataB64: b64("first ") });
  expect(p1).toEqual({ uploadId: p1.uploadId, bytes: 6, next: "Send the next piece, or the last one with attachment_put and this uploadId." });
  const p2 = await person.call<AttachmentPartOutput>("attachment_part", { uploadId: p1.uploadId, offset: 6, dataB64: b64("second ") });
  expect(p2.bytes).toBe(13);
  // Its answer was lost: sent again, to the other instance.
  expect((await person.call<AttachmentPartOutput>("attachment_part", { uploadId: p1.uploadId, offset: 6, dataB64: b64("second ") })).bytes).toBe(13);
  const gap = await person.call<Refused>("attachment_part", { uploadId: p1.uploadId, offset: 20, dataB64: b64("x") });
  expect(gap.refused).toMatchObject({ code: "invalid", message: `Upload ${p1.uploadId} holds 13 bytes, not 20.` });
  const put = await person.call<AttachmentPutOutput>("attachment_put", { uploadId: p1.uploadId, name: "joined.txt", mime: "text/plain", dataB64: b64("third") });
  expect([put.bytes, put.sha256]).toEqual([18, sha("first second third")]);
  expect(await person.call<AttachmentPutOutput>("attachment_put", { uploadId: p1.uploadId, name: "joined.txt", mime: "text/plain", dataB64: b64("third") })).toEqual(put);
  const got = await person.call<AttachmentGetOutput>("attachment_get", { projectRef: m1.projectRef, attachmentId: put.attachmentId });
  expect(text(got.dataB64)).toBe("first second third");
  expect(await db.admin`select 1 from stored_objects where team_id = ${a} and starts_with(path, ${`uploads/${p1.uploadId}/`})`).toEqual([]);
  const after = await person.call<Refused>("attachment_part", { uploadId: p1.uploadId, offset: 18, dataB64: b64("x") });
  expect(after.refused.message).toBe(`Upload ${p1.uploadId} is already stored, as ${put.attachmentId}.`);
});

test("an upload past the cap is refused at the piece that crosses it", async () => {
  const big = b64(new Uint8Array(512 * 1024));
  let upload: string | undefined;
  let bytes = 0;
  while (bytes + 512 * 1024 <= ATTACHMENT_MAX_BYTES) {
    const out = await person.call<AttachmentPartOutput>("attachment_part", { ...(upload ? { uploadId: upload } : {}), offset: bytes, dataB64: big });
    upload = out.uploadId;
    bytes = out.bytes;
  }
  const refused = await person.call<Refused>("attachment_part", { uploadId: upload, offset: bytes, dataB64: b64("x") });
  expect(refused.refused.message).toBe(`The file is ${ATTACHMENT_MAX_BYTES + 1} bytes; attachments are at most 25 MiB.`);
});

test("another team's attachments and uploads don't exist for a team, though the numbers are the same", async () => {
  const theirs = await other.call<AttachmentPutOutput>("attachment_put", { name: "b.txt", mime: "text/plain", dataB64: b64("team b") });
  expect(theirs.attachmentId).toBe("F1");
  const got = await other.call<AttachmentGetOutput>("attachment_get", { projectRef: m1.projectRef, attachmentId: "F1" });
  expect(text(got.dataB64)).toBe("team b");
  const mine = await person.call<AttachmentGetOutput>("attachment_get", { projectRef: m1.projectRef, attachmentId: "F1" });
  expect(text(mine.dataB64)).toBe("hello, cloud");
  const upload = await person.call<AttachmentPartOutput>("attachment_part", { dataB64: b64("a's") });
  const refused = await other.call<Refused>("attachment_part", { uploadId: upload.uploadId, offset: 3, dataB64: b64("x") });
  expect(refused.refused).toMatchObject({ code: "not_found", message: `No upload ${upload.uploadId}.` });
  const notTheirs = await other.call<Refused>("attachment_get", { projectRef: m1.projectRef, attachmentId: "F2" });
  expect(notTheirs.refused).toMatchObject({ code: "not_found", message: "This file is no longer in this bot: someone removed it, or it was never sent." });
  expect(keysOf(b)).toEqual([`t/${b}/attachments/${sha("team b")}`]);
});

test("another key's upload not placed in the project isn't readable; once placed, anyone who reads the project reads it", async () => {
  const refused = await reader.call<Refused>("attachment_get", { projectRef: m1.projectRef, attachmentId: "F1" });
  expect(refused.refused.code).toBe("not_found");
  await db.admin`update attachments set workstream_id = ${m1.workstreamId} where team_id = ${a} and n = 1`;
  expect(text((await reader.call<AttachmentGetOutput>("attachment_get", { projectRef: m1.projectRef, attachmentId: "F1" })).dataB64)).toBe("hello, cloud");
  const list = await reader.call<ArtifactsListOutput>("artifacts_list", { projectRef: m1.projectRef });
  expect(list.files.map((f) => f.attachmentId)).toEqual(["F1"]);
});

test("attachment_link: a signed address of the store's own, whose GET gives the bytes with their length and Range, to those who may read the file", async () => {
  const body = "a line of text long enough that the edge in front of the store would compress it\n".repeat(40);
  const put = await person.call<AttachmentPutOutput>("attachment_put", { name: "notes ü v2.txt", mime: "text/plain", dataB64: b64(body) });
  // Not placed yet: only the key that put it may fetch it, as attachment_get.
  const refused = await reader.call<Refused>("attachment_link", { projectRef: m1.projectRef, attachmentId: put.attachmentId });
  expect(refused.refused).toMatchObject({ code: "not_found", message: "This file is no longer in this bot: someone removed it, or it was never sent." });
  const theirs = await other.call<Refused>("attachment_link", { projectRef: m1.projectRef, attachmentId: put.attachmentId });
  expect(theirs.refused.code).toBe("not_found");

  const link = await person.call<AttachmentLinkOutput>("attachment_link", { projectRef: m1.projectRef, attachmentId: put.attachmentId });
  expect(link).toMatchObject({ attachmentId: put.attachmentId, name: "notes ü v2.txt", mime: "text/plain", bytes: body.length, expiresAtMs: NOW + LINK_SECONDS * 1000 });
  const url = new URL(link.url);
  expect(url.origin).toBe(new URL(s3.url).origin);
  expect(url.searchParams.get("X-Amz-Expires")).toBe(String(LINK_SECONDS));

  // Straight from the store, no header but what a browser sends: the whole file with its length, never compressed.
  const fetched = s3.log.length;
  const whole = await fetch(link.url, { headers: { "accept-encoding": "gzip, br" } });
  expect(whole.status).toBe(200);
  expect(whole.headers.get("content-length")).toBe(String(body.length));
  expect(whole.headers.get("content-encoding")).toBeNull();
  expect(whole.headers.get("content-disposition")).toBe(`attachment; filename="notes _ v2.txt"; filename*=UTF-8''notes%20%C3%BC%20v2.txt`);
  expect(await whole.text()).toBe(body);
  // A cut download goes on from a byte.
  const rest = await fetch(link.url, { headers: { range: "bytes=100-", "accept-encoding": "gzip" } });
  expect(rest.status).toBe(206);
  expect(rest.headers.get("content-range")).toBe(`bytes 100-${body.length - 1}/${body.length}`);
  expect(await rest.text()).toBe(body.slice(100));
  // The instance read nothing of the file to answer: the two GETs above are the store's only reads.
  expect(s3.log.slice(fetched).map((l) => l.method)).toEqual(["GET", "GET"]);

  // The signature covers the object: another key's address, or the same one changed, is refused.
  const forged = new URL(link.url);
  forged.pathname = forged.pathname.replace(sha(body), sha("hello, cloud"));
  expect((await fetch(forged)).status).toBe(403);

  // Placed in the project, anyone who reads it gets an address; a key with no read on the machine gets none.
  await db.admin`update attachments set workstream_id = ${m1.workstreamId} where team_id = ${a} and n = ${Number(put.attachmentId.slice(1))}`;
  const read = await reader.call<AttachmentLinkOutput>("attachment_link", { projectRef: m1.projectRef, attachmentId: put.attachmentId });
  expect(await (await fetch(read.url)).text()).toBe(body);
  const elsewhere = await reader.call<Refused>("attachment_link", { projectRef: { machineId: "m9", projectId: m1.projectRef.projectId }, attachmentId: put.attachmentId });
  expect(elsewhere.refused.code).toMatch(/not_found|forbidden/);
});

/** The keys called `name...` end, as signing in again or out ends them. */
const ended = (name: string) => db.admin`update agent_keys set revoked_ms = 1 where team_id = ${a} and name like ${name + "%"}`;
const client = async (name: string, person: string) => mcpClient([one.httpPort, two.httpPort], "a", await personKey(db, a, name, person));
const say = async (by: Client, clientRequestId: string, text: string, more: object = {}) =>
  (await by.call<ChatSendOutput>("chat_send", { projectRef: m1.projectRef, text, clientRequestId, ...more })).message;
/** What the chat holds under a request id, whoever's key it came with. */
const stored = async (id: string) => (await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_messages where team_id = ${a} and split_part(request, ':', 2) = ${id} order by seq`).map((m) => m.text);

test("a message sent again after its person signed in again arrives once, whatever its id looks like", async () => {
  // The web and desktop's id, one of those that starts with zeros, the experimental desktop app's, the command line's, the phone's.
  const ids = [crypto.randomUUID(), "000000af-b9c3-4f06-ade2-91d50abfa289", "native-19f81e3d800-1", crypto.randomUUID().replaceAll("-", ""), "mjo3x1k2pq8z4r7t"];
  for (const [i, id] of ids.entries()) {
    const [before, after] = [await client(`renewed-${i}-old`, "P1"), await client(`renewed-${i}-new`, "P1")];
    const first = await say(before, id, "please run");
    // The same key's own retry, with the field and without.
    expect((await say(before, id, "please run")).messageId).toBe(first.messageId);
    expect((await say(before, id, "please run", { again: true })).messageId).toBe(first.messageId);
    await ended(`renewed-${i}-old`);
    expect((await say(after, id, "please run", { again: true })).messageId).toBe(first.messageId);
    expect(await stored(id)).toEqual(["please run"]);
  }
  // Sent again while the call it repeats, which takes its file, is still being stored.
  const [slow, quick, both] = [await client("renewed-slow", "P1"), await client("renewed-quick", "P1"), crypto.randomUUID()];
  const waiting = (n: number) => until(async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length >= n, `${n} sends at the chat`);
  const attachments = [await upload(slow)];
  const sends: Promise<{ messageId: string }>[] = [];
  await db.admin.begin(async (tx) => {
    await tx`lock table chat_messages in share mode`;
    sends.push(say(slow, both, "still on its way", { attachments }));
    await waiting(1);
    await ended("renewed-slow");
    sends.push(say(quick, both, "still on its way", { attachments, again: true }));
    await waiting(2);
  });
  const [went, repeated] = await Promise.all(sends);
  expect(repeated?.messageId).toBe(went?.messageId);
  expect(await stored(both)).toEqual(["still on its way"]);
  // Sent again, and stored, before the call it repeats got as far as the chat: that one is refused and stores nothing.
  const [late, early, turned] = [await client("renewed-late", "P1"), await client("renewed-early", "P1"), crypto.randomUUID()];
  const refused: Promise<Refused>[] = [];
  await db.admin.begin(async (tx) => {
    await tx`select 1 from chat_projects where team_id = ${a} and project_id = 'p1' for update`;
    refused.push(late.call<Refused>("chat_send", { projectRef: m1.projectRef, text: "overtaken", clientRequestId: turned }));
    await waiting(1);
    await ended("renewed-late");
  });
  expect((await refused[0])?.refused).toMatchObject({ code: "forbidden", message: "This key is signed out of the workspace, so the message wasn't sent." });
  expect(await stored(turned)).toEqual([]);
  await say(early, turned, "overtaken", { again: true });
  expect(await stored(turned)).toEqual(["overtaken"]);
  // Never arrived: it does now, and once.
  const [last, id] = [await client("renewed-last", "P1"), crypto.randomUUID()];
  const first = await say(last, id, "cut off on its way", { again: true });
  expect((await say(last, id, "cut off on its way", { again: true })).messageId).toBe(first.messageId);
  expect(await stored(id)).toEqual(["cut off on its way"]);
});

test("without the field each key's ids are its own: clients that count theirs lose nothing", async () => {
  const other = await project(db, a, "m1", "p1-other");
  const [old, live, next] = [await client("count-old", "P1"), await client("count-live", "P1"), await client("count-next", "P1")];
  const parent = await say(live, "0", "which one?");
  const replyTo = { messageId: parent.messageId, part: 0 };
  const mentions = [{ kind: "bot", ...other.projectRef }];
  const cases: readonly [string, object, string, object][] = [["first", {}, "different", {}], ["yes", {}, "yes", { replyTo }], ["review", {}, "review", { mentions }]];
  for (const [i, [text, more, text2, more2]] of cases.entries()) {
    for (const id of [`message00000${i + 1}`, String(i + 1), `00000000-0000-0000-0000-00000000000${i + 1}`]) {
      const [first, second] = [await say(old, id, text, more), await say(live, id, text2, more2)];
      expect(second.messageId).not.toBe(first.messageId);
      expect(second).toMatchObject({ text: text2, ...more2 });
      expect((await say(old, id, text, more)).messageId).toBe(first.messageId);
      expect((await say(live, id, text2, more2)).messageId).toBe(second.messageId);
    }
  }
  // A script given a new key once its old one ended starts at 1 again: its message is a new one.
  await ended("count-old");
  const [again, was] = [await say(next, "1", "first of the new key"), await stored("1")];
  expect(again.text).toBe("first of the new key");
  expect(was).toEqual(["first", "different", "first of the new key"]);
});

test("with the field, only an ended key of the same person counts: not one still in use, not anyone else's, not in another chat", async () => {
  const other = await project(db, a, "m1", "p1-elsewhere");
  const [live, mine, sam] = [await client("still-live", "P1"), await client("still-mine", "P1"), await client("still-sam", "P2")];
  const id = crypto.randomUUID();
  const first = await say(live, id, "from a key in use");
  const second = await say(mine, id, "from another key in use", { again: true });
  expect(second).toMatchObject({ text: "from another key in use" });
  await ended("still-live");
  await ended("still-mine");
  const theirs = await say(sam, id, "from someone else", { again: true });
  expect(theirs).toMatchObject({ text: "from someone else" });
  const elsewhere = await say(await client("still-next", "P1"), id, "in another chat", { again: true, projectRef: other.projectRef });
  expect(elsewhere).toMatchObject({ text: "in another chat" });
  expect(new Set([first, second, theirs, elsewhere].map((m) => m.messageId)).size).toBe(4);
  // An agent's key has no person to have signed in again.
  expect((await agent.call<{ message?: { text: string } }>("chat_send", { projectRef: m1.projectRef, text: "from an agent", clientRequestId: id, again: true })).message?.text).toBe("from an agent");
});

/** A send with a file, by its words: what the message shows of it, or the refusal. */
const withFile = (by: Client, attachmentId: string, more: object = {}) =>
  by.call<ChatSendOutput & Refused>("chat_send", { projectRef: m1.projectRef, text: "here is the plan", clientRequestId: crypto.randomUUID(), attachments: [attachmentId], ...more });
const upload = async (by: Client) => (await by.call<AttachmentPutOutput>("attachment_put", { name: "plan.txt", mime: "text/plain", dataB64: b64("the plan") })).attachmentId;

test("a file uploaded before its person signed in again goes with its message after it, the first time and sent again", async () => {
  const [old, next] = [await client("file-old", "P1"), await client("file-next", "P1")];
  const [first, repeated] = [await upload(old), await upload(old)];
  await ended("file-old");
  // Neither message left before: one goes for the first time, the other's call was cut off before it arrived.
  for (const [id, more] of [[first, {}], [repeated, { again: true }]] as const) {
    const words = { clientRequestId: crypto.randomUUID(), ...more };
    const sent = await withFile(next, id, words);
    expect(sent.message.attachments).toMatchObject([{ attachmentId: id, name: "plan.txt" }]);
    expect((await withFile(next, id, words)).message.messageId).toBe(sent.message.messageId);
  }
});

test("a message stored with its file before its person signed in again is found, though the file is taken", async () => {
  const [old, next] = [await client("taken-old", "P1"), await client("taken-next", "P1")];
  const id = await upload(old);
  const words = { clientRequestId: crypto.randomUUID() };
  const sent = await withFile(old, id, words);
  await ended("taken-old");
  expect((await withFile(next, id, { ...words, again: true })).message.messageId).toBe(sent.message.messageId);
});

test("a message and a file come only from the member they were written by: another's key stores nothing, their own new key does", async () => {
  const [sam, kim] = [await client("writer-sam", "p_samsamsa"), await client("writer-kim", "p_kimkimki")];
  const by = "p_samsamsa";
  const piece = { name: "plan.txt", mime: "text/plain", dataB64: b64("the plan") };
  const counts = async () => (await db.admin`select (select count(*) from attachments where team_id = ${a})::int as files, (select count(*) from attachment_uploads where team_id = ${a})::int as uploads`)[0];
  const had = await counts();
  const id = crypto.randomUUID();
  const send = { projectRef: m1.projectRef, text: "from sam", clientRequestId: id, by };
  for (const [tool, input] of [["chat_send", send], ["chat_send", { ...send, again: true }], ["attachment_part", { dataB64: piece.dataB64, by }], ["attachment_put", { ...piece, by }]] as const) {
    for (const other of [kim, agent]) {
      const { refused } = await other.call<{ refused: { code: string; message: string; reason?: string } }>(tool, input);
      expect(refused).toMatchObject({ code: "forbidden", message: "Another member wrote this, so it wasn't sent." });
    }
  }
  expect(await stored(id)).toEqual([]);
  expect(await counts()).toEqual(had);
  // Theirs, with their file, and once with the key they signed in again for.
  const { attachmentId } = await sam.call<AttachmentPutOutput>("attachment_put", { ...piece, by });
  const first = await say(sam, id, "from sam", { by, attachments: [attachmentId] });
  await ended("writer-sam");
  const renewed = await client("writer-sam-third", "p_samsamsa");
  expect((await say(renewed, id, "from sam", { by, attachments: [attachmentId], again: true })).messageId).toBe(first.messageId);
  expect(await stored(id)).toEqual(["from sam"]);
});

test("any other key's file is refused in the words for one that doesn't exist, the field sent or not", async () => {
  const elsewhere = await project(db, a, "m1", "p1-files");
  const next = await client("bounds-next", "P1");
  const refused = async (by: Client, id: string) => {
    const none = (await withFile(by, "F999999")).refused;
    expect(none).toMatchObject({ code: "not_found", message: "No attachment F999999." });
    for (const more of [{}, { again: true }]) expect((await withFile(by, id, more)).refused).toEqual({ ...none, message: `No attachment ${id}.` });
  };
  const file = async (name: string, person = "P1") => {
    const id = await upload(await client(`bounds-${name}`, person));
    return { id, n: Number(id.slice(1)) };
  };
  // Its key is still in use.
  await refused(next, (await file("live")).id);
  // Someone else's, from an ended key; and theirs is none of an agent's, of another person's, nor of a device's that says no person.
  const sams = await file("sam", "P2");
  await ended("bounds-sam");
  await refused(next, sams.id);
  const mine = await file("mine");
  await ended("bounds-mine");
  for (const by of [agent, person, await client("bounds-sam2", "P2")]) await refused(by, mine.id);
  // The same person's in another workspace.
  await refused(await mcpClient([one.httpPort], "b", await personKey(db, b, "bounds-b", "P1")), mine.id);
  // Gone with a message already, in another chat or this one.
  for (const projectRef of [elsewhere.projectRef, m1.projectRef]) {
    const by = await client(`bounds-sent-${projectRef.projectId}`, "P1");
    const id = await upload(by);
    expect((await withFile(by, id, { projectRef })).message.attachments).toHaveLength(1);
    await ended(`bounds-sent-${projectRef.projectId}`);
    await refused(next, id);
  }
  // Older than an unused upload is kept, though not swept yet; a minute less is still theirs.
  const late = await file("late");
  await ended("bounds-late");
  const age = (ms: number) => db.admin`update attachments set created_ms = ${NOW - ms} where team_id = ${a} and n = ${late.n}`;
  await age(UNUSED_TTL_MS + 1);
  await refused(next, late.id);
  await age(UNUSED_TTL_MS - 60_000);
  expect((await withFile(next, late.id)).message.attachments).toHaveLength(1);
  // An ended key that doesn't say whose it was, and one that was an agent's.
  for (const [name, set] of [["nobody", { person_id: null }], ["agents", { kind: "agent" }]] as const) {
    const { id } = await file(name);
    await ended(`bounds-${name}`);
    await db.admin`update agent_keys set ${db.admin(set)} where team_id = ${a} and name = ${`bounds-${name}`}`;
    await refused(next, id);
  }
});

test("a person who may not use the chat now is told that, never whether the file is there", async () => {
  const hidden = await project(db, a, "m1", "p1-limited");
  const [mine, next] = [await upload(await client("may-old", "P1")), await client("may-next", "P1")];
  await ended("may-old");
  await db.admin`insert into bot_limits (team_id, machine_id, project_id, limited_by, limited_ms) values (${a}, 'm1', 'p1-limited', 'P2', 1)`;
  await db.admin`insert into bot_people (team_id, machine_id, project_id, person_id, added_by, added_ms) values (${a}, 'm1', 'p1-limited', 'P2', 'P2', 1)`;
  const narrow = await mcpClient([one.httpPort], "a", await personKey(db, a, "may-narrow", "P1", { machines: ["m2"] }));
  for (const [by, projectRef, code] of [[next, hidden.projectRef, "not_found"], [narrow, m1.projectRef, "forbidden"]] as const) {
    const [there, none] = [await withFile(by, mine, { projectRef }), await withFile(by, "F999999", { projectRef })];
    expect(there.refused.code).toBe(code as string);
    expect(there.refused).toEqual(none.refused);
    expect(there.refused.message).not.toContain("attachment");
  }
  // Still unsent: it goes where they may write.
  expect((await withFile(next, mine)).message.attachments).toHaveLength(1);
});
