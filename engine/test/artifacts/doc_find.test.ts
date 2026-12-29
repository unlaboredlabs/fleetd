// `workspace_find` and the index of reports and files it reads, on two teams with bots on two machines: two people of
// one team find what is in the bots each may read and nothing of the others, not even that there is something; a report
// or file by its newest version, by its title or its words; what the index hasn't read yet is said and then found,
// whoever wrote it; and what goes (a file, a bot, a machine) is found no more.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AttachmentId, ProjectRef } from "fleetd/contracts";
import type { Caller } from "../../src/area.ts";
import { keepVersion } from "../../src/artifacts/artifacts.ts";
import { claim } from "../../src/artifacts/attachments.ts";
import { DOC_FIND_JOB } from "../../src/artifacts/doc_find.ts";
import { workspaceFind } from "../../src/artifacts/find.ts";
import { add, ensure } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { moveBots } from "../../src/machines/move.ts";
import { forget } from "../../src/machines/forget.ts";
import { byKey, bySystem, viewing } from "../../src/viewer.ts";
import { database, instance, jobsUntil, key, limitBot, mcpClient, project, type TestDb, team, envPatch, stopCluster } from "../harness.ts";
import { s3StandIn } from "./s3.ts";

let now = Date.UTC(2031, 4, 6, 7, 0);
const clock = { now: () => now };
const s3 = s3StandIn();
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let a: string;
let b: string;
let desk: Client;
let theirs: Client;
let restoreEnv: () => void = () => {};

const SHOP: ProjectRef = { machineId: "devbox", projectId: "shop" };
const BOOKS: ProjectRef = { machineId: "laptop", projectId: "books" };
const person = (machines: string[] | "*") => ({ keyId: "k", name: "desk", prefix: "", createdAt: "", kind: "human", grants: [{ role: "read", machines }], person: { personId: "P", name: "Ada" } }) as unknown as Caller;
/** Reads every bot. */
const ada = person("*");
/** Reads the shop's machine alone. */
const ben = person(["devbox"]);

const find = (caller: Caller, words: string, limit?: number, of = a, near?: ProjectRef) =>
  one.service.db.transaction(of, (tx) => workspaceFind({ tx, team: of, caller }, { words, ...(limit === undefined ? {} : { limit }), ...(near ? { near } : {}) }));
const names = async (caller: Caller, words: string, of = a) => {
  const { reports, files, messages } = await find(caller, words, undefined, of);
  return { reports: reports.map((r) => r.name), files: files.map((f) => f.file.name), messages: messages.length };
};
const NONE = { reports: [], files: [], messages: 0 };
const report = (r: ProjectRef, name: string, title: string, content: string, format: "md" | "html" = "md", of = a) =>
  viewing(bySystem("a test's report"), () => keepVersion(one.service, of, r, name, { title, format, by: "lead", content, atMs: (now += 1000) }));
async function file(client: Client, of: string, r: ProjectRef, name: string, bytes: string | Uint8Array, mime = "text/plain"): Promise<AttachmentId> {
  now += 1000;
  const { attachmentId } = await client.call<{ attachmentId: AttachmentId }>("attachment_put", { name, mime, dataB64: Buffer.from(bytes as string).toString("base64") });
  await one.service.db.transaction(of, (tx) => claim(tx, [attachmentId], r));
  return attachmentId;
}
const say = (of: string, r: ProjectRef, text: string) =>
  one.service.db.transaction(of, async (tx) => {
    await ensure(tx, clock, r, async () => []);
    return await add(tx, clock, r, { author: "lead", createdMs: (now += 1000), text } as never);
  });
const indexed = () => jobsUntil(db, one, [DOC_FIND_JOB]);

beforeAll(async () => {
  restoreEnv = envPatch(s3.env());
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock });
  desk = await mcpClient([one.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
  theirs = await mcpClient([one.httpPort], "b", await key(db, b, "desk", { role: "admin", human: true }));
  await project(db, a, "devbox", "shop");
  await project(db, a, "laptop", "books");
  await project(db, b, "devbox", "shop");
});
afterAll(async () => {
  await stopCluster(db, one);
  restoreEnv();
  s3.stop();
});

test("each person finds what the bots they may read hold, and nothing says there is more; another team's never shows", async () => {
  await report(BOOKS, "salaries", "Zeppelin salaries", "# Pay\n\nWho earns what.");
  await file(desk, a, BOOKS, "zeppelin.txt", "Bonus table");
  await say(a, BOOKS, "The zeppelin numbers are in");
  await report(SHOP, "prices", "Zeppelin prices", "Ten a month.");
  await report(SHOP, "prices", "Theirs: zeppelin", "Another workspace's.", "md", b);
  await file(theirs, b, SHOP, "zeppelin-b.txt", "Another workspace's");
  await say(b, SHOP, "zeppelin over there");
  await indexed();
  expect(await names(ada, "zeppelin")).toEqual({ reports: ["prices", "salaries"], files: ["zeppelin.txt"], messages: 1 });
  expect(await find(ben, "zeppelin")).toEqual({
    messages: [],
    reports: [expect.objectContaining({ projectRef: SHOP, name: "prices", version: 1, title: "Zeppelin prices", titleMarks: [[0, 8]], format: "md" })],
    files: [],
  });
  expect(await names(person([]), "zeppelin")).toEqual(NONE);
  expect(await names(ada, "zeppelin", b)).toEqual({ reports: ["prices"], files: ["zeppelin-b.txt"], messages: 1 });
  // What only the other machine's bot has isn't even said to be still being read.
  await report(BOOKS, "salaries", "Zeppelin salaries", "Quietly corrected.");
  await db.admin`delete from doc_find_words where team_id = ${a} and project_id = 'books'`;
  expect(await find(ben, "quietly")).toEqual({ messages: [], reports: [], files: [] });
  await indexed();
  expect((await find(ada, "quietly")).reports).toMatchObject([{ name: "salaries", version: 2, line: { text: "Quietly corrected.", marks: [[0, 7]] } }]);
});

test("a person's own upload that no chat shows is in nobody's search", async () => {
  await desk.call("attachment_put", { name: "diary-xylophone.txt", mime: "text/plain", dataB64: Buffer.from("xylophone").toString("base64") });
  await indexed();
  expect(await names(ada, "xylophone")).toEqual(NONE);
});

test("title matches come first, then the newest; every word must be there, in the title and text together, whatever the case or accents", async () => {
  await report(SHOP, "menu-old", "Café menu", "Soup and bread.");
  await report(SHOP, "menu-text", "Lunch", "The cafe menu, with soup.");
  await report(SHOP, "menu-new", "CAFE menu again", "Bread.");
  expect((await names(ada, "cafe menu")).reports).toEqual(["menu-new", "menu-old", "menu-text"]);
  expect((await names(ada, "lunch sou")).reports).toEqual(["menu-text"]);
  expect((await names(ada, "lunch bread")).reports).toEqual([]);
  expect((await find(ada, "cafe menu", 1)).reports).toHaveLength(1);
  expect(await names(ada, "  ")).toEqual(NONE);
  // Only the newest version is found.
  await report(SHOP, "menu-old", "Dinner", "Fish.");
  expect((await names(ada, "cafe menu")).reports).toEqual(["menu-new", "menu-text"]);
  expect((await names(ada, "soup bread")).reports).toEqual([]);
});

test("the words in a row come before the words apart, and among equals the open bot's come first", async () => {
  await say(a, BOOKS, "The kayak race is on");
  await say(a, SHOP, "Our kayak race, then lunch");
  await say(a, SHOP, "A race for the kayak");
  await say(a, BOOKS, "Race day: bring a kayak");
  await report(SHOP, "inside", "Summer plans", `A race, and a kayak.\n\n${"Nothing more. ".repeat(60)}\n\nThe kayak race starts at nine.`);
  await report(BOOKS, "titled", "Kayak race", "In June.");
  await report(SHOP, "apart", "Race by kayak", "Later.");
  await report(BOOKS, "apart-too", "Kayak, or race", "Later still.");
  await file(desk, a, SHOP, "race-kayak.txt", "Nothing");
  await file(desk, a, BOOKS, "kayak-race.txt", "Nothing");
  await file(desk, a, BOOKS, "race a kayak.txt", "Nothing");
  await indexed();
  const order = async (near?: ProjectRef, limit?: number, words = "kayak race", caller = ada) => {
    const { messages, reports, files } = await find(caller, words, limit, a, near);
    return { messages: messages.map((m) => m.hit.text), reports: reports.map((r) => r.name), files: files.map((f) => f.file.name) };
  };
  const [theirRace, ourRace, ourApart, theirApart] = ["The kayak race is on", "Our kayak race, then lunch", "A race for the kayak", "Race day: bring a kayak"] as const;
  expect(await order()).toEqual({
    messages: [ourRace, theirRace, theirApart, ourApart],
    reports: ["titled", "inside", "apart-too", "apart"],
    files: ["kayak-race.txt", "race a kayak.txt", "race-kayak.txt"],
  });
  expect(await order(BOOKS)).toMatchObject({ messages: [theirRace, ourRace, theirApart, ourApart], reports: ["titled", "inside", "apart-too", "apart"] });
  expect(await order(SHOP)).toEqual({
    messages: [ourRace, theirRace, ourApart, theirApart],
    reports: ["titled", "inside", "apart", "apart-too"],
    files: ["kayak-race.txt", "race-kayak.txt", "race a kayak.txt"],
  });
  // The best are kept, not the newest, and typing the last word finds them already.
  expect(await order(BOOKS, 1, "kayak ra")).toEqual({ messages: [theirRace], reports: ["titled"], files: ["kayak-race.txt"] });
  // One word: the open bot's, then the newest.
  expect((await order(SHOP, 2, "kayak")).messages).toEqual([ourApart, ourRace]);
  // A bot they may not read is no open bot of theirs.
  expect((await order(BOOKS, undefined, "kayak race", ben)).messages).toEqual([ourRace, ourApart]);
  // The line is where the words are in a row, however far in.
  expect((await find(ada, "kayak race")).reports.find((r) => r.name === "inside")?.line?.text).toContain("The kayak race starts at nine");
});

test("a file is found by its words once they are read: a table's and a page's; a PDF by its name alone", async () => {
  await file(desk, a, SHOP, "stock.csv", "item,amount\nmarmalade,12\n", "text/csv");
  await file(desk, a, SHOP, "marmalade-label.pdf", "%PDF-1.4\n%quince\n", "application/pdf");
  await report(SHOP, "page", "A page", "<style>.quince{}</style><h1>Marmalade &amp; toast</h1>", "html");
  // Before the job: what is there is found, and the answer says more is coming.
  expect(await find(ada, "marmalade")).toMatchObject({ files: [], indexing: true });
  await indexed();
  const found = await find(ada, "marmalade");
  expect(found).not.toHaveProperty("indexing");
  expect(found.files.map((f) => f.file.name)).toEqual(["marmalade-label.pdf", "stock.csv"]);
  expect(found.files[1]?.line?.text).toContain("marmalade");
  expect(found.reports.map((r) => [r.name, r.line?.text])).toEqual([["page", "Marmalade & toast"]]);
  expect(await names(ada, "quince")).toEqual(NONE);
});

test("what the release before writes is found too: the search sees it missing and has it read", async () => {
  const [old] = await db.admin<{ n: string }[]>`select n from attachments where team_id = ${a} and name = 'stock.csv'`;
  // As the old release's rows: a report's next version and a file shown, with no word to the index.
  await db.admin`insert into artifact_versions (team_id, machine_id, project_id, name, version, title, format, by_name, content, bytes, at_ms)
    select team_id, machine_id, project_id, name, version + 1, 'Kumquat page', format, by_name, '<p>Kumquat</p>', 14, ${now} from artifact_versions where team_id = ${a} and name = 'page'`;
  await db.admin`update attachments set name = 'kumquat.csv' where team_id = ${a} and n = ${old?.n ?? null}`;
  await db.admin`delete from doc_find_words where team_id = ${a} and kind = 'file'`;
  expect(await find(ada, "kumquat")).toMatchObject({ reports: [], files: [], indexing: true });
  // Its old words find nothing meanwhile.
  expect((await names(ada, "toast")).reports).toEqual([]);
  await indexed();
  expect(await names(ada, "kumquat")).toEqual({ reports: ["page"], files: ["kumquat.csv"], messages: 0 });
});

test("an archived bot is in no answer, nor one being deleted; a removed machine's bot is found where it went, and a forgotten machine's not at all", async () => {
  await say(a, SHOP, "kumquat for lunch");
  expect((await names(ada, "kumquat")).messages).toBe(1);
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'devbox', 'shop', 1)`;
  expect(await names(ada, "kumquat")).toEqual(NONE);
  await db.admin`update project_settings set archived_ms = null where team_id = ${a}`;
  await db.admin`insert into project_erases (team_id, machine_id, project_id, asked_ms) values (${a}, 'devbox', 'shop', 1)`;
  expect(await names(ada, "kumquat")).toEqual(NONE);
  await db.admin`delete from project_erases where team_id = ${a}`;

  const hits = await names(ada, "kumquat");
  expect(hits).toEqual({ reports: ["page"], files: ["kumquat.csv"], messages: 1 });
  await one.service.db.transaction(a, (tx) => moveBots(tx, clock, "devbox"));
  expect(await names(ben, "kumquat")).toEqual(NONE);
  // Its words went with it: nothing is read again.
  expect(await names(ada, "kumquat")).toEqual(hits);
  expect(await find(ada, "kumquat")).not.toHaveProperty("indexing");
  expect((await db.admin`select 1 from doc_find_words where team_id = ${b}`).length).toBe(2);

  await one.service.db.transaction(a, (tx) => forget(tx, "laptop"));
  expect(await db.admin`select 1 from doc_find_words where team_id = ${a} and machine_id = 'laptop'`).toEqual([]);
});

test("the search's function finds nothing for a session with no team, and only that team's otherwise", async () => {
  const [row] = await db.admin<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from doc_find_words where team_id = ${a} limit 1`;
  const q = "'kumquat'";
  const asked = (of: string) =>
    db.admin.begin(async (tx) => {
      await tx.unsafe("set local role fleetd_service");
      await tx`select set_config('fleetd.team', ${of}, true), set_config('fleetd.hidden', '{}', true)`;
      return await tx`select key from fleetd_doc_find_best(array[${`${row?.machine_id}/${row?.project_id}`}]::text[], '', 'report', ${q}::tsquery, null, ${q}::tsquery, 10)`;
    });
  expect(await asked(a)).toEqual([{ key: "page" }]);
  expect(await asked("")).toEqual([]);
  expect(await asked(b)).toEqual([]);
});

test("the apps' tool finds for each person what they may read, and the other team its own", async () => {
  const [pantry, cellar] = [{ machineId: "devbox", projectId: "pantry" }, { machineId: "attic", projectId: "cellar" }];
  for (const r of [pantry, cellar]) await project(db, a, r.machineId, r.projectId);
  await say(a, pantry, "a quince for tea");
  await report(cellar, "quinces", "Quince prices", "# Quince");
  await indexed();
  type Found = { messages: unknown[]; reports: { name: string }[]; files: unknown[] };
  const as = async (of: string, client: Client) => {
    const out = await client.call<Found>("workspace_find", { words: "quince" });
    return [of, out.messages.length, out.reports.map((r) => r.name), out.files.length];
  };
  const reader = async (name: string, machines?: string[]) => mcpClient([one.httpPort], "a", await key(db, a, name, { role: "read", human: true, ...(machines ? { machines } : {}) }));
  expect(await as("all", await reader("all"))).toEqual(["all", 1, ["quinces"], 0]);
  expect(await as("one machine", await reader("some", ["devbox"]))).toEqual(["one machine", 1, [], 0]);
  expect(await as("theirs", theirs)).toEqual(["theirs", 0, [], 0]);
});

test("a bot limited to chosen people is in the search of those people alone, and nothing says it holds more", async () => {
  const r: ProjectRef = { machineId: "devbox", projectId: "payroll" };
  await project(db, a, "devbox", "payroll");
  await report(r, "wages", "Persimmon wages", "# Persimmon");
  await file(desk, a, r, "persimmon.txt", "persimmon");
  await say(a, r, "The persimmon is ripe");
  await indexed();
  const on = { ...ada, person: { personId: "p_on", name: "On" } } as Caller;
  const off = { ...ada, person: { personId: "p_off", name: "Off" } } as Caller;
  const as = (caller: Caller, words: string, near?: ProjectRef) => viewing(byKey(caller), () => find(caller, words, undefined, a, near));
  const all = await as(off, "persimmon");
  expect([all.reports.length, all.files.length, all.messages.length]).toEqual([1, 1, 1]);
  await limitBot(db, a, r, ["p_on"]);
  expect(await as(on, "persimmon", r)).toEqual(all);
  // The very answer of words nobody wrote, also when its bot is named as the open one, and while a report waits to be read.
  await report(r, "raises", "Persimmon raises", "# Persimmon raises");
  await db.admin`delete from doc_find_words where team_id = ${a} and project_id = 'payroll' and key = 'raises'`;
  const none = await as(off, "nobodywrotethis");
  expect(none).toEqual({ messages: [], reports: [], files: [] });
  expect(await as(off, "persimmon")).toEqual(none);
  expect(await as(off, "persimmon", r)).toEqual(none);
  expect((await as(on, "persimmon")).indexing).toBe(true);
  await limitBot(db, a, r);
  await indexed();
  expect((await as(off, "persimmon")).reports.map((x) => x.name).sort()).toEqual(["raises", "wages"]);
});
