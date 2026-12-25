// workspace_find over every bot a person may read, and the files a bot corrects or a person removes: what each finds,
// for whom, and what is left.
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Registry } from "../src/hub/api/registry.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { publish } from "../src/hub/artifacts/index.ts";
import { auditLog } from "../src/hub/audit/store.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import { docLine, fileText, reportText } from "../src/hub/find/doc_rules.ts";
import { catchUp } from "../src/hub/find/docs.ts";
import { parseWords } from "../src/hub/chat/find_rules.ts";
import { claim, copyFor, dir, ofChat, put, show } from "../src/hub/intake/attachments.ts";
import { registerLeadCalls } from "../src/hub/intake/chat_file.ts";
import { DOCX } from "../src/hub/intake/mime.ts";
import { type LeadCaller, leadBy, leadCalls } from "../src/hub/lead_calls/index.ts";
import { erase } from "../src/hub/project_lead/erase.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import type { AttachmentId, ProjectRef, WorkspaceFindOutput } from "../src/shared/contracts.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { testHub } from "./hub-helpers.ts";
import { docx } from "./intake-kit.ts";
import { key, project } from "./work-kit.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

const club: ProjectRef = { machineId: "devbox", projectId: "club" };
const shop: ProjectRef = { machineId: "devbox", projectId: "shop" };
const home: ProjectRef = { machineId: "laptop", projectId: "home" };
const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");
const me = key("operate", { human: true, name: "k1", person: { personId: "p_cccccccc", name: "Ann" } });
const sha = (b: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

function rig() {
  const r = testHub();
  cleanups.push(r.done);
  const { hub } = r;
  project(hub, club, { title: "Club" });
  project(hub, shop, { title: "Shop" });
  project(hub, home, { title: "Home" });
  const tools = new Registry();
  registerAll(tools);
  registerLeadCalls(hub);
  const asLead = (p: ProjectRef): LeadCaller => ({ projectRef: p, by: leadBy(p), agent: { kind: "lead" } });
  for (const p of [club, shop]) {
    hub.db.conn
      .query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?, ?, ?, '2026-10-17T10:00:00.000Z', 1)")
      .run(p.machineId, p.projectId, `${p.projectId}-lead`);
  }
  // What the leads have in their folders, by path.
  const files: Record<string, { mime: string; bytes: Uint8Array }> = {};
  const ex = executors(hub);
  ex.attach("devbox", {
    linkId: 1,
    send(frame: HubToNodeSession) {
      const call = frame.call as { op: string; path: string; offset?: number };
      const f = files[call.path]!;
      const result = { ok: { kind: "image", name: call.path.split("/").at(-1), mime: f.mime, bytes: f.bytes.length, dataB64: b64(f.bytes.subarray(call.offset ?? 0)) } };
      queueMicrotask(() => ex.handleFrame("devbox", { t: "session_reply", id: frame.id, result } as never));
    },
  });
  const chatFile = async (p: ProjectRef, path: string, mime: string, bytes: Uint8Array | string, replaces?: string) => {
    files[path] = { mime, bytes: Buffer.from(bytes) };
    return (await leadCalls(hub).handler("chat_file")!(asLead(p), { op: "chat_file", path, ...(replaces ? { replaces } : {}) })) as { attachmentId: AttachmentId; version?: number; next: string };
  };
  /** The lead shows its file in a message. */
  const sent = (p: ProjectRef, id: string) => show(hub.db.conn, p, [{ start: 0, end: 1, block: { v: 1, kind: "file", attachmentId: id } }]);
  const find = async (words: string, caller = me, limit?: number, near?: ProjectRef): Promise<WorkspaceFindOutput> => {
    await catchUp(hub);
    const out = await tools.call(hub, caller, "workspace_find", { words, ...(limit ? { limit } : {}), ...(near ? { near } : {}) });
    if ("error" in out) throw new Error(JSON.stringify(out.error));
    return out.output as WorkspaceFindOutput;
  };
  const refused = async (caller: typeof me, tool: string, input: unknown) => {
    const out = await tools.call(hub, caller, tool as "workspace_find", input);
    if (!("error" in out)) throw new Error(`${tool} answered`);
    return out.error.kind === "tool" ? out.error.error : { code: out.error.kind, message: "" };
  };
  const report = (p: ProjectRef, name: string, title: string, content: string, format: "md" | "html" = "md") =>
    publish(hub, asLead(p), { op: "artifact_publish", name, title, format, content });
  const upload = async (p: ProjectRef, name: string, mime: string, bytes: Uint8Array | string) => {
    const id = (await put(hub, me, { name, mime, dataB64: b64(bytes) })).attachmentId;
    claim(hub, [id], p);
    return id;
  };
  return { ...r, tools, chatFile, sent, find, refused, report, upload };
}

const names = (out: WorkspaceFindOutput) => ({
  messages: out.messages.map((m) => m.hit.text),
  reports: out.reports.map((r) => r.title),
  files: out.files.map((f) => f.file.name),
});
const marked = (text: string, marks: [number, number][]) => marks.map(([a, b]) => text.slice(a, b));

test("one search finds the message, the report and the file, by title and by the words inside", async () => {
  const { hub, find, report, upload } = rig();
  chat(hub).add(club, { author: "lead", text: "The slides for the **landlord** meeting are ready." });
  chat(hub).add(shop, { author: "human", text: "What did the landlord say?" });
  report(club, "booking-software", "Booking software", "# Booking software\n\nThe landlord's own system takes *GoCardless*.\n\n```stats\n[{\"label\":\"Deposit\",\"value\":\"£240\"}]\n```\n");
  report(shop, "page", "Page", "<html><style>.landlord{}</style><body><h1>Rent</h1><p>Caf&eacute; &amp; hall</p></body></html>", "html");
  await upload(club, "Landlord slides.docx", DOCX, docx(["What we ask for", "Three more evenings"]));
  await upload(shop, "notes.csv", "text/csv", "family,owes\nShah,240\n");
  await upload(shop, "landlord-letter.pdf", "application/pdf", "%PDF-1.4 x");

  const all = await find("landlord");
  expect(names(all)).toEqual({
    messages: ["What did the landlord say?", "The slides for the landlord meeting are ready."],
    reports: ["Booking software"],
    files: ["landlord-letter.pdf", "Landlord slides.docx"],
  });
  expect(all.messages.map((m) => m.projectRef)).toEqual([shop, club]);
  expect(all.reports[0]).toMatchObject({ projectRef: club, name: "booking-software", version: 1, titleMarks: [] });
  expect(marked(all.reports[0]!.line!.text, all.reports[0]!.line!.marks)).toEqual(["landlord"]);
  expect(marked(all.files[1]!.file.name, all.files[1]!.nameMarks)).toEqual(["Landlord"]);
  // Words inside: a Word file's, a table's, a report's own words and its blocks', in any case and by a word's start.
  expect(names(await find("evenings")).files).toEqual(["Landlord slides.docx"]);
  expect(names(await find("shah"))).toEqual({ messages: [], reports: [], files: ["notes.csv"] });
  expect(names(await find("gocard")).reports).toEqual(["Booking software"]);
  expect(names(await find("deposit 240")).reports).toEqual(["Booking software"]);
  // Every word counts, one of them in the title and one inside.
  expect(names(await find("slides evenings")).files).toEqual(["Landlord slides.docx"]);
  expect(names(await find("slides shah")).files).toEqual([]);
  // A page's styles and tags are no words of it, and letters scattered over a word find nothing.
  expect(names(await find("rent hall")).reports).toEqual(["Page"]);
  expect(names(await find("sldes"))).toEqual({ messages: [], reports: [], files: [] });
  expect(await find("  ")).toEqual({ messages: [], reports: [], files: [] });
  expect((await find("landlord", me, 1)).messages).toHaveLength(1);
});

test("the words in a row come before the words apart, and among equals the open bot's come first", async () => {
  const { hub, clock, find, report, upload } = rig();
  const say = (p: ProjectRef, text: string) => chat(hub).add(p, { author: "human", text });
  const later = () => void (clock.ms += 60_000);
  say(club, "We said the Lantern festival opens at nine.");
  await upload(club, "old.csv", "text/csv", "the lantern festival\n");
  report(club, "old", "Old", "First a lantern.\n\nThen the lantern festival itself.");
  later();
  say(shop, "Another lantern festival, in the shop.");
  report(shop, "row", "Row", "A lantern festival.");
  for (let i = 0; i < 4; i++) {
    later();
    say(shop, `Festival ${i}: bring a lantern.`);
    report(shop, `apart-${i}`, `Festival with a lantern ${i}`, "x");
    await upload(shop, `apart-${i}.csv`, "text/csv", "festival,lantern\n");
  }
  later();
  say(club, "A lantern for the festival.");
  later();
  say(shop, "The festival needs a lantern.");
  report(shop, "apart-9", "Text apart", "festival of lantern");
  later();
  report(club, "apart", "Club apart", "festival of lantern");

  const open = await find("lantern festival", me, 4, club);
  expect(names(open)).toEqual({
    messages: ["We said the Lantern festival opens at nine.", "Another lantern festival, in the shop.", "A lantern for the festival.", "The festival needs a lantern."],
    reports: ["Old", "Row", "Festival with a lantern 3", "Festival with a lantern 2"],
    files: ["old.csv", "apart-3.csv", "apart-2.csv", "apart-1.csv"],
  });
  // The line shows them in a row, not the first of them alone.
  expect(marked(open.messages[0]!.hit.text, open.messages[0]!.hit.marks)).toEqual(["Lantern festival"]);
  expect(marked(open.reports[0]!.line!.text, open.reports[0]!.line!.marks)).toEqual(["lantern festival"]);
  // With no bot open, or one its person may not read, the newest of each.
  for (const near of [undefined, home]) {
    const out = names(await find("lantern festival", near ? key("operate", { human: true, machines: ["devbox"] }) : me, 4, near));
    expect(out.messages.slice(0, 3)).toEqual(["Another lantern festival, in the shop.", "We said the Lantern festival opens at nine.", "The festival needs a lantern."]);
    expect(out.reports.slice(0, 2)).toEqual(["Row", "Old"]);
  }
  // One word, or a quoted phrase, is one match: the open bot's come first. As it is typed, too.
  expect(names(await find("lantern", me, 2, club)).messages).toEqual(["A lantern for the festival.", "We said the Lantern festival opens at nine."]);
  expect(names(await find('"lantern festival"', me, 1, club)).messages).toEqual(["We said the Lantern festival opens at nine."]);
  expect(names(await find("lantern fes", me, 1, club)).messages).toEqual(["We said the Lantern festival opens at nine."]);
  // Archived, the open bot's own are in no answer.
  hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, archived_ms) VALUES ('devbox', 'club', 1)");
  expect((await find("lantern festival", me, 20, club)).messages.every((m) => m.projectRef.projectId === "shop")).toBe(true);
});

test("a search shows only the bots its person may read, and no archived or deleted one", async () => {
  const { hub, find, report, upload } = rig();
  for (const p of [club, home]) {
    chat(hub).add(p, { author: "lead", text: `rota of ${p.projectId}` });
    report(p, "rota", `Rota ${p.projectId}`, "who is on");
    await upload(p, `rota ${p.projectId}.txt`, "text/plain", "rota");
  }
  const only = (...m: string[]) => key("read", { human: true, name: "k2", machines: m });
  expect(names(await find("rota", only("devbox")))).toEqual({ messages: ["rota of club"], reports: ["Rota club"], files: ["rota club.txt"] });
  expect(names(await find("rota", only("other")))).toEqual({ messages: [], reports: [], files: [] });
  expect((await find("rota")).files).toHaveLength(2);
  // An upload nobody sent is in no search, its uploader's own included.
  await put(hub, me, { name: "rota draft.txt", mime: "text/plain", dataB64: b64("rota") });
  expect((await find("rota")).files).toHaveLength(2);

  hub.db.conn.query("INSERT INTO project_settings (machine_id, project_id, archived_ms) VALUES ('laptop', 'home', 1)").run();
  expect(names(await find("rota")).files).toEqual(["rota club.txt"]);
  store(hub).projectRemove(club);
  erase(hub, club);
  expect(hub.db.conn.query("SELECT COUNT(*) AS n FROM doc_find WHERE doc_find MATCH 'club'").get()).toEqual({ n: 0 });
});

test("reports and files from before the index are found once the hub has read them", async () => {
  const { hub, find } = rig();
  hub.db.conn.query("INSERT INTO attachments (sha256, name, mime, bytes, by, created_ms, project) VALUES ('gone', 'old plan.csv', 'text/csv', 3, 'k', 5, 'devbox/club')").run();
  for (const [v, text] of [[1, "first draft"], [2, "final wording"]] as const) {
    hub.db.conn.query("INSERT INTO artifact_versions (machine_id, project_id, name, version, title, format, by_name, content, at_ms) VALUES ('devbox', 'club', 'plan', ?, 'Plan', 'md', 'Lead', ?, 9)").run(v, text);
  }
  // A file whose bytes are gone is still found by its name.
  expect(names(await find("plan"))).toEqual({ messages: [], reports: ["Plan"], files: ["old plan.csv"] });
  expect((await find("draft")).reports).toEqual([]);
  expect((await find("wording")).reports).toMatchObject([{ version: 2 }]);
});

test("a corrected file takes the old one's place and keeps it as an earlier version", async () => {
  const { hub, chatFile, sent, find } = rig();
  const first = await chatFile(club, "autumn.csv", "text/csv", "family,owes\nShah,210\n");
  expect(first.version).toBeUndefined();
  sent(club, first.attachmentId);
  // The same name: a new version, listed once shown.
  const second = await chatFile(club, "out/Autumn.csv", "text/csv", "family,owes\nShah,240\n");
  expect(second.version).toBe(2);
  expect(second.next).toContain("nothing to delete");
  expect(ofChat(hub, club)).toMatchObject([{ attachmentId: first.attachmentId }]);
  sent(club, second.attachmentId);
  // Another name, naming the file it corrects by an old version of it.
  const third = await chatFile(club, "autumn updated.csv", "text/csv", "family,owes\nShah,250\n", first.attachmentId);
  expect(third.version).toBe(3);
  sent(club, third.attachmentId);
  const listed = ofChat(hub, club);
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ attachmentId: third.attachmentId, name: "autumn updated.csv" });
  expect(listed[0]!.versions!.map((v) => [v.version, v.attachmentId, v.name])).toEqual([
    [3, third.attachmentId, "autumn updated.csv"],
    [2, second.attachmentId, "Autumn.csv"],
    [1, first.attachmentId, "autumn.csv"],
  ]);
  // Only the newest is found: the old amount isn't in the workspace's answers any more.
  expect(names(await find("210")).files).toEqual([]);
  expect((await find("shah")).files.map((f) => f.file.attachmentId)).toEqual([third.attachmentId]);
  // The same bytes again are the file the chat has, not a version four.
  expect((await chatFile(club, "autumn updated.csv", "text/csv", "family,owes\nShah,250\n")).attachmentId).toBe(third.attachmentId);

  // Another bot's file of that name is its own, and this bot can't replace another's; two pictures share a name freely.
  expect((await chatFile(shop, "autumn.csv", "text/csv", "x\n")).version).toBeUndefined();
  expect(chatFile(shop, "b.csv", "text/csv", "y\n", first.attachmentId)).rejects.toMatchObject({ code: "not_found" });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  sent(club, (await chatFile(club, "shot.png", "image/png", png)).attachmentId);
  expect((await chatFile(club, "shot.png", "image/png", Buffer.concat([png, png]))).version).toBeUndefined();
});

test("a person removes a file with its versions; its bytes go unless another bot has them", async () => {
  const { hub, tools, chatFile, sent, find, refused } = rig();
  const old = await chatFile(club, "rota.csv", "text/csv", "mon,Ann\n");
  sent(club, old.attachmentId);
  const now = await chatFile(club, "rota.csv", "text/csv", "mon,Bob\n");
  sent(club, now.attachmentId);
  copyFor(hub, [now.attachmentId], shop);
  const input = { projectRef: club, attachmentId: now.attachmentId };
  expect((await refused(key("read", { human: true }), "attachment_remove", input)).code).toBe("forbidden");
  expect((await refused(key("operate", { human: true, machines: ["laptop"] }), "attachment_remove", input)).code).toBe("forbidden");
  expect((await refused(key("operate"), "attachment_remove", input)).code).toBe("forbidden");
  expect((await refused(me, "attachment_remove", { ...input, projectRef: shop })).code).toBe("not_found");

  const out = await tools.call(hub, me, "attachment_remove", input);
  expect("output" in out && out.output).toEqual({ ok: true, name: "rota.csv", removed: 2 });
  expect(ofChat(hub, club)).toEqual([]);
  expect([existsSync(join(dir(hub), sha("mon,Ann\n"))), existsSync(join(dir(hub), sha("mon,Bob\n")))]).toEqual([false, true]);
  expect((await find("rota")).files.map((f) => f.projectRef)).toEqual([shop]);
  const said = await refused(me, "attachment_get", { projectRef: club, attachmentId: old.attachmentId });
  expect(said).toMatchObject({ code: "not_found", message: "This file is no longer in this bot: someone removed it, or it was never sent." });
  expect(events(hub).page(0, ["artifacts.changed"]).events.at(-1)).toMatchObject({ type: "artifacts.changed", data: { projectRef: club, file: now.attachmentId, by: "Ann" } });
  expect(JSON.stringify(auditLog(hub).list({ limit: 5 }))).toContain("Removed the file rota.csv");
});

test("a line is the words around the first match, however deep it is", () => {
  const text = `${"filler words here. ".repeat(6000)}The Shah family owes £240 in all. ${"more. ".repeat(50)}`;
  const line = docLine(text, parseWords("shah"))!;
  expect(marked(line.text, line.marks)).toEqual(["Shah"]);
  expect(line.text.length).toBeLessThanOrEqual(160);
  expect(docLine(text, parseWords("absent"))).toBeUndefined();
  expect(reportText("html", "<p>a<script>b</script>c</p><!-- d")).toBe("a c");
  expect(fileText("application/pdf", new Uint8Array(4))).resolves.toBe("");
});
