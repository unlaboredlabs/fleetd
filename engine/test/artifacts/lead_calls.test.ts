// A lead's calls on artifacts, skills and its chat's files, through the leads area's dispatcher, on two instances and
// two teams, with the files in the S3 stand-in, a skill source from a stand-in of GitHub's tarballs, and the open
// repo's fake node answering a file read: a report published twice is two versions, with no line in the chat,
// and read back on the other instance; a skill saved and installed is the project's, with its chat line; a file from
// the lead's session is an upload by its lead, unshown; another bot of the team reads a report by <bot>/<name>; and
// another team reads none of it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { SessionCall } from "fleetd/shared/sessions";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { skillSources } from "../../src/artifacts/skill_source.ts";
import type { Instance } from "../../src/instance.ts";
import { OPS } from "../../src/leads/calls.ts";
import { instance, project, type TestDb, envPatch, startPair, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online } from "../tasks/machine.ts";
import { s3StandIn } from "./s3.ts";
import { tarball } from "./tarball.ts";
import { executors } from "../../src/tasks/executor/index.ts";

const s3 = s3StandIn();
const P1 = { machineId: "devbox", projectId: "p1" };
const C1 = "1".repeat(40);
const md = (name: string, description = `Does ${name}.`) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

let db: TestDb;
let one: Instance;
let two: Instance;
let a: TestTeam;
let b: TestTeam;
let m: Machine;
let restoreEnv: () => void = () => {};
/** While set, the node keeps its answers to file reads for the test to send. */
let holding = false;
/** What the node answers a file read with: the screenshot, unless a test serves a file of its own. */
let serve: (call: SessionCall) => Answer = () => shot;

const github = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/owner/repo/tar.gz/HEAD") return new Response(tarball(C1, [{ path: "skills/alpha/SKILL.md", text: md("alpha") }]));
    return new Response("Not Found", { status: 404 });
  },
});

const lead: LeadCaller = { projectRef: P1, by: "lead:devbox/p1", agent: { kind: "lead" } };
const task: LeadCaller = { projectRef: P1, by: "lead:devbox/p1", agent: { kind: "task", taskId: "T5" } };
type Out = Record<string, unknown>;
async function call(inst: Instance, team: TestTeam, caller: LeadCaller, op: string, args: Record<string, unknown>): Promise<Out> {
  const handler = (OPS as Record<string, (s: unknown, t: string, c: LeadCaller, call: unknown) => Promise<Out>>)[op];
  if (!handler) throw new Error(`no ${op}`);
  return await handler(inst.service, team.id, caller, { op, ...args });
}
const shot = { kind: "image", name: "shot.png", mime: "image/png", bytes: PNG.length, dataB64: PNG.toString("base64") } as const;
const refusal = (p: Promise<unknown>) => p.then(() => undefined, (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }));

beforeAll(async () => {
  clock.at = NOW;
  restoreEnv = envPatch(s3.env());
  ({ db, one, two } = await startPair({ clock }));
  for (const inst of [one, two]) {
    skillSources(inst.service).codeload = `http://127.0.0.1:${github.port}`;
    fetchSeam(inst.service).allow = (address) => address === "127.0.0.1";
  }
  a = await fresh(db, "arta", [one.httpPort, two.httpPort], one);
  b = await fresh(db, "artb", [one.httpPort, two.httpPort], one);
  for (const t of [a, b]) {
    await project(db, t.id, "devbox", "p1", "Ship the cloud");
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${t.id}, true)`;
      await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox', 'p1', 'th-lead', '2031-01-01T00:00:00.000Z', 1)`;
    });
  }
  // Team a's machine, linked to instance one: its node hands over the lead's screenshot.
  m = await online(a, 0, (c) => (c.op === "read_image" && !holding ? serve(c) : undefined));
  await until(() => executors(one.service).liveHere(a.id, "devbox"), "devbox followed");
});
afterAll(async () => {
  m.node.close();
  await Promise.all([a.stop(), b.stop()]);
  await stopCluster(db, one, two);
  github.stop();
  restoreEnv();
  s3.stop();
});

test("a task's publish is refused while a newer version is there than the one it read, and goes through once it reads it", async () => {
  const P4 = { machineId: "devbox", projectId: "p4" };
  const { workstreamId } = await project(db, a.id, "devbox", "p4", "Sweep the hub");
  const ns = await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a.id}, true)`;
    return await tx<{ n: string }[]>`insert into tasks (machine_id, project_id, workstream_id, state, data) values
      ('devbox', 'p4', ${workstreamId}, 'running', ${{ title: "Profile the hub" }}::jsonb),
      ('devbox', 'p4', ${workstreamId}, 'running', ${{ title: "Profile the train" }}::jsonb) returning n`;
  });
  const taskOf = (n: string | undefined): LeadCaller => ({ projectRef: P4, by: "lead:devbox/p4", agent: { kind: "task", taskId: `T${n}` } });
  const [ta, tb] = [taskOf(ns[0]?.n), taskOf(ns[1]?.n)];
  const lead4: LeadCaller = { projectRef: P4, by: "lead:devbox/p4", agent: { kind: "lead" } };
  const publish = (inst: Instance, caller: LeadCaller, content: string, name = "performance-sweep") =>
    call(inst, a, caller, "artifact_publish", { name, title: "Performance sweep", content });
  const read = async (inst: Instance, caller: LeadCaller, version?: number) =>
    ((await call(inst, a, caller, "artifact_read", { name: "performance-sweep", ...(version === undefined ? {} : { version }) })).artifact as { version: number }).version;
  const fixOf = (p: Promise<unknown>) => p.then(() => undefined, (error: { fix?: string }) => error.fix);

  // The lead's first publish of a new name goes through; both tasks read it, on either instance, and A publishes.
  expect(await publish(one, lead4, "# Sweep")).toMatchObject({ version: 1 });
  expect([await read(one, ta), await read(two, tb)]).toEqual([1, 1]);
  expect(await publish(two, ta, "# Sweep\n\nA's findings")).toMatchObject({ version: 2 });
  // B built from version 1: refused, told version 2 is there, who published it, and what to do.
  expect(await refusal(publish(one, tb, "# Sweep\n\nB's findings"))).toEqual({
    code: "invalid",
    message: "Not published: performance-sweep has version 2, by Profile the hub, which you haven't read (you last saw version 1). Publishing now would drop its sections.",
  });
  expect(await fixOf(publish(one, tb, "# Sweep\n\nB's findings"))).toBe("Read it with artifact_read (name performance-sweep), merge its sections into yours, and publish again.");
  expect(await read(one, lead4)).toBe(2);
  // B reads version 2 and publishes version 3; reading an older one after forgets nothing, and its own again goes through.
  expect(await read(two, tb)).toBe(2);
  expect(await read(one, tb, 1)).toBe(1);
  expect(await publish(one, tb, "# Sweep\n\nA's findings\n\nB's findings")).toMatchObject({ version: 3 });
  expect(await publish(two, tb, "# Sweep\n\nall of it")).toMatchObject({ version: 4 });
  // A task that never read an existing name is refused; its first publish of a new name, and the lead's, go through.
  const tc: LeadCaller = { projectRef: P4, by: "lead:devbox/p4", agent: { kind: "task", taskId: "T999999" } };
  expect((await refusal(publish(one, tc, "# Sweep")))?.message).toBe(
    "Not published: performance-sweep has version 4, by Profile the train, which you haven't read. Publishing now would drop its sections.",
  );
  expect(await publish(one, tc, "# Notes", "notes")).toMatchObject({ version: 1 });
  expect(await publish(two, lead4, "# Sweep\n\nthe lead's")).toMatchObject({ version: 5 });
  // What the refusals kept: nothing.
  const kept = await db.admin<{ version: string }[]>`select version from artifact_versions where team_id = ${a.id} and project_id = 'p4' and name = 'performance-sweep' order by version`;
  expect(kept.map((r) => Number(r.version))).toEqual([1, 2, 3, 4, 5]);
});

test("a lead reads another bot's report of its workspace by <bot>/<name>, by id or title, logged; another workspace or an archived bot reads none", async () => {
  const P2 = { machineId: "devbox", projectId: "p2" };
  const theirs: LeadCaller = { projectRef: P2, by: "lead:devbox/p2", agent: { kind: "lead" } };
  await project(db, a.id, "devbox", "p2");
  await db.admin`update projects set data = jsonb_set(data, '{title}', '"Harbor Labs"') where team_id = ${a.id} and project_id = 'p2'`;
  await call(one, a, theirs, "artifact_publish", { name: "vat-notes", title: "VAT notes", content: "# One" });
  await call(one, a, theirs, "artifact_publish", { name: "vat-notes", title: "VAT notes", content: "# Two" });
  // By its id or its title as hyphen-words, either version, on either instance: the answer says whose it is.
  expect(await call(two, a, lead, "artifact_read", { name: "p2/vat-notes" })).toMatchObject({ name: "vat-notes", content: "# Two", versions: [2, 1], bot: "Harbor Labs" });
  expect(await call(one, a, task, "artifact_read", { name: "harbor-labs/vat-notes", version: 1 })).toMatchObject({ content: "# One", bot: "Harbor Labs" });
  // Its own bot's name before the slash is its own read.
  expect(await call(one, a, theirs, "artifact_read", { name: "harbor-labs/vat-notes" })).not.toHaveProperty("bot");
  const lines = await db.admin<{ actor_name: string; bot_name: string; target: string; summary: string; data: Record<string, unknown> }[]>`
    select actor_name, bot_name, target, summary, data from audit_log where team_id = ${a.id} and kind = 'bot.read' order by n`;
  expect(lines).toEqual([
    { actor_name: "p1's lead", bot_name: "Harbor Labs", target: "vat-notes", summary: "Read vat-notes of Harbor Labs from p1", data: { fromMachineId: "devbox", fromProjectId: "p1", artifact: "vat-notes" } },
    { actor_name: "p1's lead", bot_name: "Harbor Labs", target: "vat-notes", summary: "Read vat-notes of Harbor Labs from p1", data: { fromMachineId: "devbox", fromProjectId: "p1", artifact: "vat-notes", version: 1 } },
  ]);
  expect(await refusal(call(one, a, lead, "artifact_read", { name: "p2/nope" }))).toEqual({ code: "not_found", message: "No artifact nope in Harbor Labs." });
  const fixOf = (p: Promise<unknown>) => p.then(() => undefined, (error: { fix?: string }) => error.fix);
  // Its newest are listed as the caller named the bot, so a copy of one reads it.
  expect(await fixOf(call(one, a, lead, "artifact_read", { name: "harbor-labs/nope" }))).toBe("The newest artifacts of Harbor Labs: harbor-labs/vat-notes.");
  // Another workspace has no such bot, by id or title.
  expect(await refusal(call(two, b, lead, "artifact_read", { name: "harbor-labs/vat-notes" }))).toEqual({ code: "not_found", message: "No bot harbor-labs in this workspace." });
  expect(await refusal(call(two, b, lead, "artifact_read", { name: "p2/vat-notes" }))).toEqual({ code: "not_found", message: "No bot p2 in this workspace." });
  // Two bots of one title are named by id; an archived bot's reports aren't readable.
  await project(db, a.id, "devbox", "p3");
  await db.admin`update projects set data = jsonb_set(data, '{title}', '"Harbor labs!"') where team_id = ${a.id} and project_id = 'p3'`;
  expect(await refusal(call(one, a, lead, "artifact_read", { name: "harbor-labs/vat-notes" }))).toEqual({ code: "invalid", message: "2 bots are called harbor-labs." });
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a.id}, 'devbox', 'p2', ${NOW})`;
  expect(await refusal(call(one, a, lead, "artifact_read", { name: "p2/vat-notes" }))).toEqual({
    code: "forbidden",
    message: "Harbor Labs is archived, or its people can't see it from this bot: its items aren't readable here.",
  });
  expect((await db.admin`select 1 from audit_log where team_id = ${a.id} and kind = 'bot.read'`).length).toBe(2);
});

test("a long report keeps its default cut but reads whole by byte ranges and for a local save", async () => {
  const name = "long-report";
  const content = "\uFEFF# A\n" + "📄ab".repeat(17_000);
  await call(one, a, lead, "artifact_publish", { name, title: "Long report", content });
  const preview = await call(two, a, lead, "artifact_read", { name });
  expect(preview.content).toBe(`${content.slice(1, 1 + 64 * 1024)}\n\n[cut at 64 KB of 67 KB]`);
  expect(preview.truncated).toBe(true);
  expect(preview).not.toHaveProperty("next");

  const total = Buffer.byteLength(content);
  let joined = "";
  let offset = 0;
  for (;;) {
    const page = await call(two, a, lead, "artifact_read", { name, offset, length: 4096 });
    expect(page.offset).toBe(offset);
    expect(page.total).toBe(total);
    const size = Buffer.byteLength(page.content as string);
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(4096);
    joined += page.content;
    const end = offset + size;
    expect(page.next).toBe(end < total ? end : null);
    expect(!!page.truncated).toBe(end < total);
    if (page.next === null) break;
    offset = page.next as number;
  }
  expect(joined).toBe(content);

  await project(db, a.id, "devbox", "p6");
  const reader: LeadCaller = { projectRef: { machineId: "devbox", projectId: "p6" }, by: "lead:devbox/p6", agent: { kind: "lead" } };
  const full = await call(two, a, reader, "artifact_read", { name: `p1/${name}`, save: true });
  expect(full.content).toBe(content);
  expect(full.artifact).toMatchObject({ bytes: total });
  expect(full).not.toHaveProperty("truncated");
});

test("a skill installed and its activity line are kept together: an activity line refused keeps neither, and a report, which posts none, is kept", async () => {
  await db.admin.unsafe(`create function refuse_chat() returns trigger language plpgsql as $$ begin raise exception 'chat refused'; end $$`);
  await db.admin.unsafe(`create trigger refuse_chat before insert on chat_activity for each row when (new.team_id = '${a.id}') execute function refuse_chat()`);
  try {
    expect(await call(one, a, lead, "artifact_publish", { name: "lone-report", title: "Lone", content: "# Lone" })).toMatchObject({ name: "lone-report", version: 1 });
    expect(await refusal(call(one, a, lead, "skill_install", { scope: "project", source: "owner/repo" }))).toBeDefined();
  } finally {
    await db.admin.unsafe("drop trigger refuse_chat on chat_activity");
    await db.admin.unsafe("drop function refuse_chat()");
  }
  const versions = await db.admin`select 1 from artifact_versions where team_id = ${a.id} and name = 'lone-report'`;
  const skills = await db.admin`select 1 from skills where team_id = ${a.id} and name = 'alpha'`;
  const events = await db.admin`select 1 from events where team_id = ${a.id} and type = 'artifacts.changed' and data #>> '{data,name}' = 'lone-report'`;
  expect({ versions: versions.length, skills: skills.length, events: events.length }).toEqual({ versions: 1, skills: 0, events: 1 });
});

const MiB = 1024 * 1024;
const sha = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
/** A zip's first bytes, then bytes that don't repeat in a part. */
function zipOf(length: number, seed = 7): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  out.set([0x50, 0x4b, 0x03, 0x04], 0);
  return out;
}
/** The node's answers for `file` in pieces of a MiB; `swap` gives other bytes for a piece on a read of it after the first. */
function pieces(file: Uint8Array, swap?: { offset: number; bytes: Uint8Array }): (call: SessionCall) => Answer {
  const asked = new Map<number, number>();
  return (call) => {
    const offset = (call as { offset?: number }).offset ?? 0;
    asked.set(offset, (asked.get(offset) ?? 0) + 1);
    const piece = swap && offset === swap.offset && (asked.get(offset) ?? 0) > 1 ? swap.bytes : file.subarray(offset, offset + MiB);
    return { kind: "image", name: "big.zip", mime: "application/zip", bytes: file.length, dataB64: Buffer.from(piece).toString("base64") } as Answer;
  };
}

test("a file that changes between the reads is refused in the hub's words, its write aborted: no object, no row", async () => {
  const file = zipOf(12 * MiB, 9);
  serve = pieces(file, { offset: 11 * MiB, bytes: new Uint8Array(MiB).fill(1) });
  const from = s3.log.length;
  const [before] = await db.admin<{ n: number }[]>`select count(*)::int as n from attachments where team_id = ${a.id}`;
  try {
    expect(await refusal(call(two, a, lead, "chat_file", { path: "big.zip" }))).toEqual({ code: "failed", message: "big.zip changed while it was read." });
  } finally {
    serve = () => shot;
  }
  const key = `t/${a.id}/attachments/${sha(file)}`;
  // Parts went before the change was found at the end; the write was aborted, never completed.
  const steps = s3.log.slice(from).filter((l) => l.key === key).map((l) => l.step);
  expect([steps[0], steps.includes("part"), steps.includes("abort"), steps.includes("complete")]).toEqual(["create", true, true, false]);
  expect(s3.objects.has(key)).toBe(false);
  expect(s3.uploads.size).toBe(0);
  expect(await db.admin`select count(*)::int as n from attachments where team_id = ${a.id}`).toEqual([before]);
  expect(await db.admin`select 1 from stored_objects where team_id = ${a.id} and path = ${`attachments/${sha(file)}`}`).toEqual([]);
});

test("a task's chat file is read where its session runs: an agent spilled off its bot's computer uploads from its own", async () => {
  // Its bot is on devbox; its thread runs on another machine (fleetd's computers, for an agent that spilled), which
  // has the session. devbox has no such session, and says so as a node does.
  const P5 = { machineId: "devbox", projectId: "p5" };
  const { workstreamId } = await project(db, a.id, "devbox", "p5", "Spill over");
  const threadRef = { machineId: "elsewhere", threadId: "th-spilled" };
  const [row] = await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a.id}, true)`;
    return await tx<{ n: string }[]>`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values
      ('devbox', 'p5', ${workstreamId}, 'running', ${threadRef.threadId}, ${{ title: "Screenshot the board", threadRef }}::jsonb) returning n`;
  });
  const spilled: LeadCaller = { projectRef: P5, by: "lead:devbox/p5", agent: { kind: "task", taskId: `T${row?.n}` } };
  serve = (c) => ("sessionId" in c && c.sessionId === "th-lead" ? shot : { err: { code: "not_found", message: `no session ${(c as { sessionId: string }).sessionId} on this machine` } });
  const there = await online(a, 0, (c) => (c.op === "read_image" && c.sessionId === threadRef.threadId ? shot : undefined), { machineId: threadRef.machineId });
  try {
    await until(() => executors(one.service).liveHere(a.id, threadRef.machineId), `${threadRef.machineId} followed`);
    const out = await call(one, a, spilled, "chat_file", { path: "shot.png" });
    expect(out).toMatchObject({ mime: "image/png", bytes: PNG.length });
    expect(String(out.attachmentId)).toMatch(/^F\d+$/);
    expect(there.calls.filter((c) => c.op === "read_image").map((c) => ("sessionId" in c ? c.sessionId : undefined))).toEqual([threadRef.threadId]);
    expect(m.calls.some((c) => c.op === "read_image" && c.sessionId === threadRef.threadId)).toBe(false);
  } finally {
    serve = () => shot;
    there.node.close();
  }
});
