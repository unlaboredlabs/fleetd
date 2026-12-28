// `/app` across two instances: the key in the upgrade or a frame, ready and the snapshot, events written through
// one instance reaching a socket on the other in order, tool calls through the registry, presence, frames handed
// to a socket another instance holds, and a drain the app resumes from on the other instance with nothing lost or
// doubled. One team's sockets never see another's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeApp, type Frame } from "fleetd/fakes/app";
import type { ProjectRef } from "fleetd/contracts";
import { appChannel } from "../../src/app/area.ts";
import { slotsHere } from "../../src/app/slots.ts";
import { eventsList } from "../../src/app/events_tools.ts";
import type { Instance } from "../../src/instance.ts";
import { callerOf } from "../../src/keys/index.ts";
import { BASE_DOMAIN, database, event, instance, key, limitBot, mcpClient, personKey, project, streaming, type TestDb, team, stopCluster, waitUntil } from "../harness.ts";

let now = Date.UTC(2026, 0, 5, 9);
const clock = { now: () => now };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let aKey: string;

const open = (port: number, teamName: string, headers: Record<string, string> = {}) => new FakeApp(`ws://127.0.0.1:${port}/app`, { Host: `${teamName}.${BASE_DOMAIN}`, ...headers });

/** A socket that sent its key in an `auth` frame and has its `ready`. */
async function authed(port: number, teamName: string, secret: string): Promise<{ app: FakeApp; ready: Frame }> {
  const app = open(port, teamName);
  await app.send({ t: "auth", key: secret });
  return { app, ready: await app.tag("ready") };
}

/** The `event` frames to come, `n` of them, in the order they arrive. */
async function events(app: FakeApp, n: number): Promise<Frame[]> {
  const got: Frame[] = [];
  for (let i = 0; i < n; i++) got.push(await app.tag("event"));
  return got;
}

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
  aKey = await key(db, a, "ada", { role: "admin", human: true, person: "p_aaaaaaaa" });
  await project(db, a, "devbox", "site");
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
});
afterAll(() => stopCluster(db, one, two));

test("before auth nothing but auth is answered; malformed frames are refused", async () => {
  const app = open(one.httpPort, "a");
  await app.send({ t: "events", cursor: 0 });
  expect(await app.tag("error")).toMatchObject({ code: "forbidden", message: "Not authenticated." });
  await app.send("not json");
  expect(await app.tag("error")).toMatchObject({ code: "invalid" });
  app.close();
});

test("filtered Activity seeks past other bots and unrelated event types, even with repeated filters", async () => {
  const id = await team(db, "activity");
  const secret = await key(db, id, "reader", { role: "read" });
  await db.admin`insert into events (team_id, seq, created_ms, machine_id, type, data)
    select ${id}, num, num, 'devbox', case when num % 2 = 0 then 'task.completed' else 'review.verdict' end,
      jsonb_build_object('machineId', 'devbox', 'projectId', case when num % 2 = 0 or num < 10 then 'site' else 'other' end)
    from generate_series(1, 4000) num`;
  await db.admin`insert into events (team_id, seq, created_ms, machine_id, type, data) values
    (${id}, 4001, 4001, null, 'key.paired', '{}'),
    (${id}, 4002, 4002, 'devbox', 'chat.activity', '{"machineId":"devbox","projectId":"site","data":{"kind":"stop"}}')`;
  await db.admin`analyze events`;
  await one.service.db.transaction(id, async (tx) => {
    const caller = await callerOf(tx, secret, now);
    const reads = async () => Number((await tx`select seq_tup_read + idx_tup_fetch as rows from pg_stat_xact_user_tables where relname = 'events'`)[0]?.rows);
    const before = await reads();
    const projectRef = { machineId: "devbox", projectId: "site" };
    const page = await eventsList(tx, caller!, { projectRef, types: ["review.verdict", "task.failed", "review.verdict"], before: 3000, limit: 3 });
    expect(page.events.map((event) => event.seq)).toEqual([9, 7, 5]);
    expect(page.more).toBe(true);
    expect(await reads() - before).toBeLessThan(20);
    const mixed = await eventsList(tx, caller!, { projectRef, hubWide: true, types: ["review.verdict", "task.completed", "key.paired", "chat.activity"], limit: 4 });
    expect(mixed.events.map((event) => event.seq)).toEqual([4002, 4001, 4000, 3998]);
    expect((await eventsList(tx, caller!, { projectRef, types: [] })).events).toEqual([]);
    expect((await eventsList(tx, caller!, { projectRef, limit: 2 })).events.map((event) => event.seq)).toEqual([4002, 4000]);
  });
});

test("events_wait in a loop under steady writes gets every event once, none skipped", async () => {
  // A team of its own: the loop's calls count against a team's requests a minute, and the test's
  // clock never turns the minute.
  const d = await team(db, "d");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${d}, 'p_dddddddd', 'Dee', 'owner', 0)`;
  const dKey = await key(db, d, "dee", { role: "admin", human: true, person: "p_dddddddd" });
  const from = await event(db, d, "test.loop-start");
  const total = 300;
  // Six writers on their own connections, so events commit while a wait is between its reads.
  const writing = Promise.all(
    Array.from({ length: 6 }, async (_, w) => {
      for (let i = 0; i < total / 6; i++) await event(db, d, `test.loop-${w}`);
    }),
  );
  const waiter = await mcpClient([one.httpPort, two.httpPort], "d", dKey);
  const seen: number[] = [];
  let cursor = from;
  let finished = false;
  void writing.then(() => (finished = true));
  for (let rounds = 0; rounds < 2000; rounds++) {
    const page = await waiter.call<{ events: { type: string; seq: number }[]; cursor: number }>("events_wait", { cursor, timeoutSec: 1 });
    seen.push(...page.events.filter((e) => e.type.startsWith("test.loop-") && e.type !== "test.loop-start").map((e) => e.seq));
    cursor = page.cursor;
    if (finished && seen.length >= total) break;
  }
  await writing;
  expect(seen.length).toBe(total);
  expect(new Set(seen).size).toBe(total);
  expect([...seen].sort((x, y) => x - y)).toEqual(seen);
});

test("removing a person or signing out a device on one instance closes their sockets on the other", async () => {
  const desk = await mcpClient([one.httpPort], "a", aKey);
  const made = await desk.call<{ code: string; invite: { person: { personId: string } } }>("invite_create", { name: "Rae", role: "admin" });
  const paired = await fetch(`http://127.0.0.1:${one.httpPort}/pair`, { method: "POST", headers: { Host: `a.${BASE_DOMAIN}`, "content-type": "application/json" }, body: JSON.stringify({ code: made.code }) });
  const raeKey = ((await paired.json()) as { key: string }).key;
  const far = await authed(two.httpPort, "a", raeKey);
  const near = await authed(one.httpPort, "a", raeKey);
  expect(near.ready).toMatchObject({ me: made.invite.person.personId });
  await desk.call("person_remove", { personId: made.invite.person.personId });
  // The removal's event wakes instance two, which checks its sockets' keys: no beat needed.
  // It says so, so the app can tell them they were removed rather than ask for a new code.
  expect(await far.app.closed).toMatchObject({ code: 4401, reason: "You're no longer in this workspace." });
  expect(await near.app.closed).toMatchObject({ code: 4401, reason: "You're no longer in this workspace." });

  const spare = await key(db, a, "spare", { role: "admin", human: true, person: "p_aaaaaaaa" });
  const held = await authed(two.httpPort, "a", spare);
  const listed = await desk.call<{ devices: { keyId: string; name: string }[] }>("people_list");
  const keyId = listed.devices.find((d) => d.name === "spare")?.keyId as string;
  await desk.call("device_revoke", { keyId });
  expect(await held.app.tag("error")).toMatchObject({ code: "forbidden" });
  expect(await held.app.closed).toMatchObject({ code: 4401, reason: "unauthorized" });
});

test("the slot board names no bot its person can't see, gives a hidden one no row of the fifty, and counts every agent", async () => {
  const id = await team(db, "board");
  const calKey = await personKey(db, id, "Cal", "p_cccccccc", { role: "member" });
  for (const bot of ["secret", "site"]) await project(db, id, "devbox", bot);
  const secret = { machineId: "devbox", projectId: "secret" } as ProjectRef;
  const { ws } = await streaming(one.httpPort, "board", calKey);
  type Board = { used: number; queued: number; perProject: { projectRef: ProjectRef; running: number }[]; perMachine: { machineId: string; running: number }[] };
  /** The board as this instance sends it now, with nothing checking its sockets first. */
  const board = async () => {
    const from = ws.frames.length;
    expect(await slotsHere(one.service, id)).toBe(1);
    const sent = () => ws.frames.slice(from).findLast((f) => f.t === "live" && f.slots !== undefined);
    await waitUntil(async () => sent() !== undefined);
    return sent()!.slots as Board;
  };
  const named = (b: Board) => b.perProject.map((p) => p.projectRef.projectId);
  const claim = (holder: string, state: string, order: number, bot = "secret") => db.admin`insert into slot_claims (team_id, holder, machine_id, project_id, priority, state, order_n)
    values (${id}, ${holder}, 'devbox', ${bot}, 'normal', ${state}, ${order})`;
  await db.admin`insert into slot_machine_caps (team_id, machine_id, name, auto, why) values (${id}, 'devbox', 'devbox', 10, 'measured')`;

  // Taken off it with the change's notice lost: the next board has the counts, and nothing else of it.
  await limitBot(db, id, secret, ["p_cccccccc"]);
  await claim("T1", "held", 1);
  expect(named(await board())).toEqual(["secret"]);
  await limitBot(db, id, secret, ["p_aaaaaaaa"], false);
  await claim("T2", "queued", 2);
  const cut = await board();
  expect(cut).toMatchObject({ used: 1, queued: 1, perProject: [], perMachine: [{ machineId: "devbox", running: 1 }] });
  for (const name of ["secret", "T1", "T2"]) expect(JSON.stringify(cut)).not.toContain(name);

  // Fifty busier hidden ones take no place from the one Cal sees.
  await claim("T3", "held", 3, "site");
  await db.admin`insert into slot_claims (team_id, holder, machine_id, project_id, priority, state, order_n)
    select ${id}, 'H' || n || '-' || k, 'devbox', 'hidden' || n, 'normal', 'held', 10 + n from generate_series(1, 50) n, generate_series(1, 2) k`;
  for (let n = 1; n <= 50; n++) await limitBot(db, id, { machineId: "devbox", projectId: `hidden${n}` }, ["p_aaaaaaaa"], false);
  const full = await board();
  expect(named(full)).toEqual(["site"]);
  expect(full).toMatchObject({ used: 102, queued: 1 });
  ws.close();
});

test("an app on another instance is told nothing of a bot its person was taken off, and has it back when they are added", async () => {
  const secret = { machineId: "devbox", projectId: "secret" } as ProjectRef;
  await project(db, a, "devbox", "secret");
  const calKey = await personKey(db, a, "Cal", "p_cccccccc", { role: "member" });
  const [near, far] = [await streaming(one.httpPort, "a", aKey), await streaming(two.httpPort, "a", calKey)];
  const bots = (f: Frame) => (f.projects as ProjectRef[]).map((p) => p.projectId).sort();
  const write = (r: ProjectRef, summary: string) => event(db, a, "task.updated", { at: "", summary, ...r, taskId: "T1" });
  const site = { machineId: "devbox", projectId: "site" } as ProjectRef;
  const send = (text: string, bot?: ProjectRef) => appChannel(one.service).sendToApps(a, { t: "typing", text }, undefined, bot);
  expect(await send("to all", secret)).toBe(2);

  await limitBot(db, a, secret, ["p_aaaaaaaa"]);
  // The change reaches the other instance as its event; nothing beats here.
  expect(bots(await far.ws.tag("snapshot"))).toEqual(["site"]);
  await write(secret, "hidden");
  await write(site, "shown");
  expect((await far.ws.next((f) => f.t === "event" && f.type === "task.updated")).summary).toBe("shown");
  expect((await near.ws.next((f) => f.t === "event" && f.type === "task.updated")).summary).toBe("hidden");
  // Sent from this instance to the other's socket, which checks it there.
  expect(await send("to those on it", secret)).toBe(1);
  expect(await send("to all again")).toBe(2);
  await far.ws.next((f) => f.t === "typing" && f.text === "to all again");
  expect(far.ws.frames.filter((f) => f.t === "typing").map((f) => f.text)).toEqual(["to all", "to all again"]);
  expect(far.ws.frames.some((f) => JSON.stringify(f).includes("hidden"))).toBe(false);

  await limitBot(db, a, secret, ["p_aaaaaaaa", "p_cccccccc"]);
  expect(bots(await far.ws.tag("snapshot"))).toEqual(["secret", "site"]);

  // Taken off with its event lost: the instance's own check of its sockets finds it.
  await limitBot(db, a, secret, ["p_aaaaaaaa"], false);
  await appChannel(two.service).recheck(a);
  expect(bots(await far.ws.tag("snapshot"))).toEqual(["site"]);
  await limitBot(db, a, secret);
  near.ws.close();
  far.ws.close();
});

test("a drain closes app sockets with 1001, and the app resumes on the other instance with nothing lost or doubled", async () => {
  const three = await instance(db, "three", { clock });
  const { app } = await authed(three.httpPort, "a", aKey);
  const start = await event(db, a, "test.start");
  await app.send({ t: "events", cursor: start - 1 });
  const seen = [(await app.tag("event")).seq as number];
  const stopping = three.stop();
  expect((await app.closed).code).toBe(1001);
  await stopping;
  // Written while the app was away.
  const missed = [await event(db, a, "test.gap1"), await event(db, a, "test.gap2")];
  const back = await authed(one.httpPort, "a", aKey);
  await back.app.send({ t: "events", cursor: seen.at(-1) as number });
  const got = await events(back.app, 2);
  expect(got.map((f) => f.seq)).toEqual(missed);
  back.app.close();
});
