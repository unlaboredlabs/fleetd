// Live updates and who may see the bot they are about: two people's apps on one workspace, one of them not on the bot,
// over every kind of event there is; and access given and taken while they are open.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { HubEvent, PersonId } from "fleetd/contracts";
import defs from "fleetd/contracts/schema/defs.json";
import type { AppChannel } from "../../src/app/channel.ts";
import { eventsList, eventsWait, Waits } from "../../src/app/events_tools.ts";
import { connect, type Db } from "../../src/db.ts";
import { BOT_OR_WORKSPACE, BY_THREAD, missingBots, NO_BOT } from "../../src/event_bots.ts";
import { hiddenHere } from "../../src/hidden.ts";
import { sha256, verifyIn } from "../../src/keys/index.ts";
import { byPerson, bySystem, viewing } from "../../src/viewer.ts";
import { database, team, type TestDb } from "../harness.ts";
import { bots, channel, clockAt, event, instanceRow, limit, open, person, ref, type Socket, until } from "./sockets.ts";

const KINDS = (defs.$defs.HubEventType.oneOf as { const?: string; enum?: string[] }[]).flatMap((kind) => kind.enum ?? [kind.const!]);
/** Kinds told to one person alone. */
const OWN = ["sidebar.order", "chat.pins", "chat.reads", "chat.sections", "inbox.changed", "personal_computer.changed"];
const ANN = "p_aaaaaaaa";
const BOB = "p_bbbbbbbb";

let db: TestDb;
let service: Db;
let t: string;
let annKey: string;
let bobKey: string;
let app: AppChannel;
let teams = 0;
let clock: ReturnType<typeof clockAt>;
const own = <T>(work: Parameters<typeof service.transaction<T>>[1]) => viewing(bySystem("this test"), () => service.transaction(t, work));
const newest = async () => (await own((tx) => tx<{ value: string }[]>`select value from counters where name = 'events'`)).map((row) => Number(row.value))[0] ?? 0;

beforeAll(async () => {
  db = await database();
  service = connect(db.pooledUrl, { max: 4, prepare: true });
  await instanceRow(db);
});
afterAll(async () => {
  await service.close();
  await db.drop();
});
beforeEach(async () => {
  t = await team(db, `live-${++teams}`);
  annKey = await person(db, t, ANN, "owner");
  bobKey = await person(db, t, BOB);
  await bots(db, t, "open", "secret");
  clock = clockAt(1_000_000);
  app = channel(service, clock);
});

/** Both apps, once every event so far has been read for them. */
async function read(...sockets: Socket[]): Promise<void> {
  await app.events(t, new Set(["task.updated"]));
  const top = await newest();
  await until(() => sockets.every((s) => (s.conn.stream?.cursor ?? 0) >= top && s.conn.snapping === 0));
}
const projects = (s: Socket) => s.snapshots().at(-1)!.projects.map((p) => p.projectId).sort();
const summaries = (s: Socket) => s.events().map((e) => e.summary);

/** `secret`'s thread runs on the cloud's computer, in a folder that is a project of its own there; so does `open`'s. */
const threads = () => own(async (tx) => {
  for (const bot of ["open", "secret"]) {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', ${bot}, ${`lead-${bot}`}, '', 0)`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values ('m1', ${bot}, 'W1', 'running', ${`task-${bot}`}, '{}')`;
    await tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, node_project_id, workspace_root, updated_ms) values ('m1', ${bot}, 'cloud', ${`folder-${bot}`}, '/w', 1)`;
  }
});

test("every kind of event is in one of the lists or names its bot, and no list holds a kind twice", () => {
  const listed = [NO_BOT, BOT_OR_WORKSPACE, BY_THREAD].flatMap((list) => Object.keys(list));
  expect(new Set(listed).size).toBe(listed.length);
  expect(listed.filter((kind) => !KINDS.includes(kind))).toEqual([]);
});

test("every kind of event about a bot reaches only those who may see it", async () => {
  await threads();
  await own((tx) => limit(tx, ref("secret"), [ANN]));
  const [ann, bob] = [await open(app, service, t, annKey), await open(app, service, t, bobKey)];
  await own(async (tx) => {
    for (const [i, bot] of ["open", "secret"].entries()) {
      const message = { messageId: `m${i + 1}`, projectRef: ref(bot), seq: 1, author: "lead", state: "final", text: bot, createdAt: "" };
      await tx`insert into chat_messages (n, machine_id, project_id, seq, created_ms, data) values (${i + 1}, 'm1', ${bot}, 1, 1, ${message}::jsonb)`;
    }
    for (const type of KINDS) {
      for (const [i, bot] of ["open", "secret"].entries()) {
        const projectRef = ref(bot);
        // As its writers name it: in the row, or in `data` alone; a thread by where it runs.
        await event(tx, type, { ...projectRef, summary: `${bot} ${type}`, data: { personId: ANN, scope: "project", messageId: `m${i + 1}` } });
        if (type in NO_BOT || type in BY_THREAD) continue;
        await event(tx, type, { machineId: "m1", summary: `${bot} ${type} data`, data: { projectRef } as never });
      }
      if (type in BY_THREAD) {
        for (const bot of ["open", "secret"]) {
          for (const thread of [`lead-${bot}`, `task-${bot}`]) await event(tx, type, { machineId: "cloud", projectId: `folder-${bot}`, threadId: thread, summary: `${bot} ${type} ${thread}` });
          await event(tx, type, { machineId: "cloud", threadId: `task-${bot}`, summary: `${bot} ${type} bare` });
          // A thread nobody holds any more is told by the folder it ran in.
          await event(tx, type, { machineId: "cloud", projectId: `folder-${bot}`, threadId: "forgotten", summary: `${bot} ${type} forgotten` });
        }
        // The other bot's folder, this one's thread.
        await event(tx, type, { machineId: "cloud", projectId: "folder-open", threadId: "task-secret", summary: `secret ${type} elsewhere` });
        await event(tx, type, { machineId: "cloud", projectId: "nowhere", threadId: "unknown", summary: `secret ${type} unknown` });
      }
    }
  });
  await read(ann, bob);
  const [anns, bobs] = [summaries(ann), summaries(bob)];
  // What isn't about a bot, or is one person's own, goes as it did.
  const about = (list: string[], bot: string) => list.filter((s) => s.startsWith(`${bot} `) && !(s.split(" ")[1]! in NO_BOT)).map((s) => s.slice(bot.length + 1));
  expect(about(bobs, "secret")).toEqual([]);
  expect(new Set(about(anns, "secret").map((s) => s.split(" ")[0]))).toEqual(new Set(about(anns, "open").map((s) => s.split(" ")[0])));
  expect(about(bobs, "open")).toEqual(about(anns, "open").filter((s) => !OWN.includes(s)));
  // Two kinds are for no app at all.
  expect(KINDS.filter((kind) => !(kind in NO_BOT) && !about(bobs, "open").some((s) => s.split(" ")[0] === kind)).sort()).toEqual(["memory.private_session", "review.cause_sent"]);
  for (const kind of Object.keys(NO_BOT)) expect(bobs.some((s) => s === `secret ${kind}`)).toBe(!OWN.includes(kind));
});

test("an event of the whole workspace reaches everyone, and one whose bot can't be told nobody a bot is hidden from", async () => {
  await own((tx) => limit(tx, ref("secret"), [ANN]));
  const [ann, bob] = [await open(app, service, t, annKey), await open(app, service, t, bobKey)];
  const said = spyOn(console, "error").mockImplementation(() => {});
  try {
    await own(async (tx) => {
      for (const type of Object.keys(BOT_OR_WORKSPACE)) await event(tx, type, { summary: type });
      await event(tx, "vault.changed", { summary: "too big", data: { projectRef: ref("secret"), more: "x".repeat(3000) } as never });
      await event(tx, "a.newer_kind", { summary: "newer" });
      await event(tx, "a.newer_kind", { summary: "newer again" });
      await event(tx, "a.newer_kind", { ...ref("open"), summary: "newer, open" });
    });
    // Said once, by its kind alone.
    expect(said.mock.calls).toEqual([["events: a.newer_kind was written without its bot: nobody a bot is hidden from gets it (src/event_bots.ts)"]]);
    expect(missingBots().has("a.newer_kind")).toBe(true);
  } finally {
    said.mockRestore();
  }
  await read(ann, bob);
  // A memory that names no bot is a person's: only that it changed is told.
  const everyone = Object.keys(BOT_OR_WORKSPACE).map((kind) => (kind === "memory.changed" ? "user.md changed" : kind));
  expect(summaries(ann)).toEqual([...everyone, "too big", "newer", "newer again", "newer, open"]);
  expect(summaries(bob)).toEqual([...everyone, "newer, open"]);
});

test("a repo two bots hold is told to whoever sees one of them", async () => {
  await bots(db, t, "shared", "alone");
  await own(async (tx) => {
    for (const [bot, repo] of [["open", "shared"], ["secret", "shared"], ["secret", "alone"]] as const)
      await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) values ('m1', ${bot}, ${repo}, 'm1', ${repo})`;
    await limit(tx, ref("secret"), [ANN]);
  });
  const [ann, bob] = [await open(app, service, t, annKey), await open(app, service, t, bobKey)];
  await own(async (tx) => {
    for (const repo of ["shared", "alone"]) await event(tx, "repo.advanced", { ...ref(repo), summary: repo });
  });
  await read(ann, bob);
  expect(summaries(ann)).toEqual(["shared", "alone"]);
  expect(summaries(bob)).toEqual(["shared"]);
});

test("a workspace that limits no bot sends every app every event in order, and no snapshot of its own", async () => {
  const [ann, bob] = [await open(app, service, t, annKey), await open(app, service, t, bobKey)];
  await own(async (tx) => {
    for (let n = 0; n < 250; n++) await event(tx, "task.updated", { ...ref(n % 2 ? "open" : "secret"), summary: `${n}` });
  });
  await read(ann, bob);
  clock.ms += 60_000;
  await app.beat();
  for (const s of [ann, bob]) {
    expect(summaries(s)).toEqual(Array.from({ length: 250 }, (_, n) => `${n}`));
    expect(s.frames.filter((f) => f.t !== "event").map((f) => f.t)).toEqual(["ready", "snapshot"]);
  }
});

test("ready names the member whose key it is, before any snapshot", async () => {
  const [ann, bob] = [await open(app, service, t, annKey), await open(app, service, t, bobKey)];
  expect(ann.frames[0]).toMatchObject({ t: "ready", me: ANN });
  expect(bob.frames[0]).toMatchObject({ t: "ready", me: BOB });
});

test("access taken away while the app is open: the bot goes with one fresh snapshot, and its events stop", async () => {
  const [ann, bob] = [await open(app, service, t, annKey), await open(app, service, t, bobKey)];
  expect(projects(bob)).toEqual(["open", "secret"]);
  await own(async (tx) => {
    await event(tx, "task.updated", { ...ref("secret"), summary: "before" });
    await limit(tx, ref("secret"), [ANN]);
    await event(tx, "task.updated", { ...ref("secret"), summary: "after" });
  });
  // As the notice has it.
  await app.events(t, new Set(["task.updated", "project.access"]));
  await until(() => bob.snapshots().length === 2);
  await read(ann, bob);
  expect(projects(bob)).toEqual(["open"]);
  // Read as one page after the change: what came just before it isn't told either.
  expect(summaries(bob)).toEqual([]);
  expect(summaries(ann)).toEqual(["before", "The bot is for chosen people", "after"]);
  clock.ms += 60_000;
  await app.beat();
  await read(ann, bob);
  expect([ann.snapshots().length, bob.snapshots().length]).toEqual([1, 2]);
});

test("access taken away with its event lost: the check of the sockets' keys finds it within 15 seconds", async () => {
  const [ann, bob] = [await open(app, service, t, annKey), await open(app, service, t, bobKey)];
  await app.beat();
  await own((tx) => limit(tx, ref("secret"), [ANN], false));
  clock.ms += 14_000;
  await app.beat();
  expect(bob.snapshots().length).toBe(1);
  clock.ms += 1_000;
  await app.beat();
  await until(() => bob.snapshots().length === 2);
  expect(projects(bob)).toEqual(["open"]);
  expect(ann.snapshots().length).toBe(1);
});

test("a person put on a bot sees it without loading again, and a bot opened to everyone shows to all", async () => {
  await own((tx) => limit(tx, ref("secret"), [ANN]));
  const [ann, bob] = [await open(app, service, t, annKey), await open(app, service, t, bobKey)];
  expect([projects(ann), projects(bob)]).toEqual([["open", "secret"], ["open"]]);
  await own((tx) => limit(tx, ref("secret"), [ANN, BOB]));
  await app.events(t, new Set(["project.access"]));
  await until(() => bob.snapshots().length === 2);
  expect(projects(bob)).toEqual(["open", "secret"]);
  await own((tx) => event(tx, "task.updated", { ...ref("secret"), summary: "now" }));
  await read(ann, bob);
  expect(summaries(bob)).toContain("now");
  await own((tx) => limit(tx, ref("secret"), [ANN]));
  await app.events(t, new Set(["project.access"]));
  await until(() => bob.snapshots().length === 3);
  expect(projects(bob)).toEqual(["open"]);
  // The last limit of the workspace goes.
  await own((tx) => limit(tx, ref("secret"), undefined));
  await app.events(t, new Set(["project.access"]));
  await until(() => bob.snapshots().length === 4);
  expect(projects(bob)).toEqual(["open", "secret"]);
  expect(ann.snapshots().length).toBe(1);
});

test("a snapshot any call answers is sent without what is hidden, its board and what waits included", async () => {
  await threads();
  await own((tx) => limit(tx, ref("secret"), [ANN]));
  const rows = ["open", "secret"].map((bot) => ({ projectRef: ref(bot), maxAgents: 1, queued: 0, running: 0 }));
  const waits = ["open", "secret"].map((bot, i) => ({ seq: i + 1, at: "", type: "thread.failed", machineId: "cloud", projectId: `folder-${bot}`, threadId: `task-${bot}`, summary: bot }) as HubEvent);
  // As the status area answers, before it leaves anything out by itself.
  const output = { machines: [], projects: ["open", "secret"].map((bot) => ref(bot)), attention: waits, cursor: 0, chats: rows, slots: { cap: 1, queued: 0, used: 0, perProject: rows } };
  const all = channel(service, clock, {
    serves: () => true,
    call: async (_team, _caller, _tool, _input, options) => ({ output: await service.transaction(t, async (tx) => (options!.onCaller!(await options!.verify!(tx)), output)) }),
  });
  const [ann, bob] = [await open(all, service, t, annKey, false), await open(all, service, t, bobKey, false)];
  const seen = (s: Socket) => {
    const { projects, attention, chats, slots } = s.frames.find((f) => f.t === "snapshot") as never as typeof output;
    const live = s.frames.find((f) => f.t === "live") as never as { slots: typeof output.slots };
    return [projects.map((p) => p.projectId), attention.map((e) => e.summary), ...[chats, slots.perProject, live.slots.perProject].map((list) => list.map((row) => row.projectRef.projectId))];
  };
  expect(seen(ann)).toEqual(Array(5).fill(["open", "secret"]));
  expect(seen(bob)).toEqual(Array(5).fill(["open"]));
  // The board on its own, and a frame about a bot.
  for (const s of [ann, bob]) s.frames.length = 0;
  expect(all.deliverSlots(t, () => output.slots as never)).toBe(2);
  expect(all.deliver(t, { t: "live", about: "secret" }, undefined, ref("secret"))).toBe(1);
  expect(all.deliver(t, { t: "live", about: "open" }, undefined, ref("open"))).toBe(2);
  expect(all.deliver(t, { t: "live", about: "all" })).toBe(2);
  expect(bob.frames.map((f) => f.about ?? (f.slots as typeof output.slots).perProject.length)).toEqual([1, "open", "all"]);
  expect(ann.frames.map((f) => f.about ?? (f.slots as typeof output.slots).perProject.length)).toEqual([2, "secret", "open", "all"]);
});

test("an app that signs in as someone else while a call and a snapshot are under way stays theirs", async () => {
  await own((tx) => limit(tx, ref("secret"), [ANN]));
  let asked = 0;
  let go = () => {};
  const gate = new Promise<void>((done) => (go = done));
  // Each is checked against the key it came with, and ends after the app has signed in again.
  const held = channel(service, clock, {
    serves: () => true,
    call: async (_team, _caller, _tool, _input, options) => {
      const fresh = await service.transaction(t, options!.verify!);
      if (++asked > 1) await gate;
      options!.onCaller!(fresh);
      return { output: { machines: [], projects: [ref("open"), ref("secret")], attention: [], cursor: 0, chats: [] } };
    },
  });
  const socket = await open(held, service, t, annKey);
  const snapshot = held.message(socket.conn, JSON.stringify({ t: "snapshot" }));
  await held.message(socket.conn, JSON.stringify({ t: "call", id: "1", tool: "any", input: {} }));
  await until(() => asked === 3);
  await held.message(socket.conn, JSON.stringify({ t: "auth", key: bobKey }));
  await held.recheck(t);
  socket.frames.length = 0;
  go();
  await snapshot;
  await until(() => socket.frames.some((f) => f.t === "result"));
  expect(socket.conn.caller?.person?.personId).toBe(BOB as PersonId);
  expect(socket.snapshots()).toEqual([]);
  await own(async (tx) => {
    for (const bot of ["secret", "open"]) await event(tx, "project.settings", { ...ref(bot), summary: bot });
  });
  await held.events(t, new Set(["project.settings"]));
  await until(() => summaries(socket).includes("open"));
  expect(summaries(socket)).toEqual(["open"]);
});

test("a snapshot being cut when a bot is hidden from its reader goes without it, and not at all once someone else signed in", async () => {
  await own((tx) => limit(tx, ref("secret"), [ANN]));
  let hold: Promise<void> | undefined;
  let waits = false;
  // The next transaction after `hold` is set waits for it: the one that asks whose the snapshot's events are.
  const slow: Db = {
    ...service,
    transaction: async (team, work) => {
      const held = hold;
      hold = undefined;
      waits ||= held !== undefined;
      await held;
      return await service.transaction(team, work);
    },
  };
  let go = () => {};
  const arm = () => {
    waits = false;
    hold = new Promise<void>((done) => (go = done));
  };
  let armed = false;
  const waiting = { seq: 1, at: "", type: "task.failed", ...ref("open"), summary: "open" } as HubEvent;
  const app = channel(slow, clock, {
    serves: () => true,
    call: async (_team, _caller, _tool, _input, options) => {
      options!.onCaller!(await service.transaction(t, options!.verify!));
      if (armed) arm();
      armed = false;
      return { output: { machines: [], projects: [ref("open"), ref("secret")], attention: [waiting], cursor: 0, chats: [] } };
    },
  });
  const bob = await open(app, service, t, bobKey, false);
  expect(projects(bob)).toEqual(["open"]);
  const next = async (meanwhile: () => Promise<unknown>) => {
    bob.frames.length = 0;
    armed = true;
    const made = app.message(bob.conn, JSON.stringify({ t: "snapshot" }));
    await until(() => waits);
    await meanwhile();
    go();
    await made;
  };
  await next(async () => {
    await own((tx) => limit(tx, ref("open"), [ANN]));
    await app.recheck(t);
  });
  expect(bob.snapshots().map((s) => [s.projects, s.attention])).toEqual([[[], []]]);
  await next(() => app.recheck(t).then(() => app.message(bob.conn, JSON.stringify({ t: "auth", key: annKey }))));
  expect(bob.snapshots()).toEqual([]);
});

test("a frame about a bot goes to another instance with the bot's name", async () => {
  const other = "00000000-0000-4000-8000-000000000002";
  await instanceRow(db, other, "http://127.0.0.1:2");
  await db.admin`insert into connections (team_id, connection_id, instance_id, kind, subject) values (${t}, '00000000-0000-4000-8000-0000000000aa', ${other}, 'app', 'k')`;
  const sent: unknown[] = [];
  const here = channel(service, clock, { peer: async (...asked) => (sent.push(asked), { sent: 1 }) });
  expect(await here.sendToApps(t, { t: "live" }, undefined, ref("secret"))).toBe(1);
  await here.sendToApps(t, { t: "live" });
  const body = { team: t, frame: { t: "live" }, connections: ["00000000-0000-4000-8000-0000000000aa"] };
  expect(sent).toEqual([["http://127.0.0.1:2", "/app/send", { ...body, bot: ref("secret") }], ["http://127.0.0.1:2", "/app/send", body]]);
});

test("a handler of app messages can ask whether its socket sees a bot, and a screen on a hidden bot counts for nothing", async () => {
  await own((tx) => limit(tx, ref("secret"), [ANN]));
  const saw: boolean[][] = [];
  const all = channel(service, clock, { handler: (kind) => (kind === "watch" ? (from) => void saw.push(["open", "secret", "nowhere"].map((bot) => from.sees!(ref(bot)))) : undefined) });
  for (const secret of [annKey, bobKey]) {
    const s = await open(all, service, t, secret);
    await all.message(s.conn, JSON.stringify({ t: "watch" }));
    await all.message(s.conn, JSON.stringify({ t: "presence", focused: true, input: true, project: ref("secret") }));
  }
  expect(saw).toEqual([[true, true, true], [true, false, true]]);
  const recorded = await own((tx) => tx<{ by: string }[]>`select data #>> '{data,by}' as by from events where type = 'app.presence'`);
  expect(recorded.map((row) => row.by)).toEqual([ANN]);
});

test("events_wait and events_list leave out a hidden bot, asked for by name too", async () => {
  await threads();
  const from = await newest();
  await own(async (tx) => {
    await limit(tx, ref("secret"), [ANN]);
    for (const bot of ["open", "secret"]) {
      await event(tx, "task.updated", { ...ref(bot), summary: bot });
      await event(tx, "thread.failed", { machineId: "cloud", projectId: `folder-${bot}`, threadId: `task-${bot}`, summary: `${bot}'s thread` });
    }
    // Another bot's thread in the open one's folder, and one its task had before it was handed on.
    await tx`insert into task_threads (machine_id, thread_id, n) select 'm1', 'before-secret', n from tasks where thread_id = 'task-secret'`;
    await event(tx, "thread.failed", { ...ref("open"), threadId: "task-secret", summary: "secret's thread in open" });
    await event(tx, "thread.failed", { ...ref("open"), threadId: "before-secret", summary: "secret's thread before in open" });
    await event(tx, "usage.key_fallback", { ...ref("open"), threadId: "task-secret", summary: "secret's key in open" });
    // A session the open bot's lead had before this one.
    await event(tx, "thread.completed", { ...ref("open"), threadId: "lead-before", summary: "open's lead before" });
    await event(tx, "decision.recorded", { summary: "everyone's" });
  });
  const got = async (key: string, id: string) => {
    const caller = await verifyIn(service, t, sha256(key), 1, false);
    const wait = await eventsWait(service, new Waits(), t, caller, { cursor: from, timeoutSec: 0 }, clock);
    const list = (bot: string, more = {}) => viewing(byPerson(id as PersonId), () => service.transaction(t, async (tx) => {
      const before = await hiddenHere(tx);
      const listed = await eventsList(tx, caller, { projectRef: ref(bot), ...more });
      // Whose threads they were was looked up past what is hidden, which is hidden again.
      expect(await hiddenHere(tx)).toEqual(before);
      return listed;
    }));
    const says = (events: HubEvent[]) => events.map((e) => e.summary);
    return { wait: says(wait.events), open: says((await list("open")).events), secret: says((await list("secret")).events), typed: says((await list("secret", { types: ["task.updated"], hubWide: true })).events), gone: says((await list("nowhere")).events) };
  };
  expect(await got(annKey, ANN)).toEqual({
    wait: ["The bot is for chosen people", "open", "open's thread", "secret", "secret's thread", "secret's thread in open", "secret's thread before in open", "secret's key in open", "open's lead before", "everyone's"],
    open: ["open's lead before", "secret's key in open", "secret's thread before in open", "secret's thread in open", "open"],
    secret: ["secret", "The bot is for chosen people"],
    typed: ["secret"],
    gone: [],
  });
  expect(await got(bobKey, BOB)).toEqual({ wait: ["open", "open's thread", "open's lead before", "everyone's"], open: ["open's lead before", "open"], secret: [], typed: [], gone: [] });
});
