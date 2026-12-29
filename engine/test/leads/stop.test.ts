// A person's Stop: it reaches the lead's machine within a few seconds, however busy the team's jobs are,
// and chat_stop says the lead stopped only when its machine said so.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { add } from "../../src/chat/messages.ts";
import { addJob } from "../../src/jobs.ts";
import { check } from "../../src/leads/follow.ts";
import { ports } from "../../src/leads/ports.ts";
import { bindSend, ownRequestId } from "../../src/leads/requester.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { database, instance, key, mcpClient, project, type TestDb, team } from "../harness.ts";

const R = { machineId: "m1", projectId: "p1" };
let db: TestDb;
let one: Instance;
let a: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
let interrupted = 0;
let interrupt: () => Promise<{ kind: "done" }>;

const as = async <T>(work: (tx: Bun.SQL) => Promise<T>) => (await db.admin.begin(async (tx) => {
  await tx`select set_config('fleetd.team', ${a}, true)`;
  return await work(tx);
})) as T;
const within = async (done: () => boolean, ms: number) => {
  for (const until = Date.now() + ms; !done() && Date.now() < until; ) await Bun.sleep(25);
  return done();
};

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one");
  const seams = ports(one.service);
  seams.machines = { ...seams.machines, linked: async () => true };
  const call = executors(one.service).call;
  executors(one.service).call = async (...args) => {
    if (args[2] !== "interrupt") return await call(...args);
    interrupted++;
    return await interrupt();
  };
  person = await mcpClient([one.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
  await project(db, a, "m1", "p1", "Shop");
  await as(async (tx) => {
    await tx`update projects set data = ${{ ...R, title: "Shop", workspaceRoot: "/work/p1", kind: "project" }}::jsonb where project_id = 'p1'`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '2030-01-01T00:00:00.000Z', 1)`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-lead', 'p1', '', ${{ status: "running" }}::jsonb)`;
  });
});
beforeEach(async () => {
  interrupted = 0;
  interrupt = async () => ({ kind: "done" });
  await db.admin`delete from jobs where team_id = ${a}`;
});
afterAll(async () => {
  await one?.stop?.();
  await db?.drop?.();
});

test("a Stop reaches the lead's machine at once while two other outside jobs of the team hold both places", async () => {
  // Two agents whose machine is slow to say they are cancelled.
  let held = 0;
  const free = Promise.withResolvers<void>();
  ports(one.service).work = { ...ports(one.service).work, live: async () => [], cancel: async () => { held++; await free.promise; } };
  await one.service.db.transaction(a, async (tx) => {
    for (const taskId of ["T1", "T2"]) await addJob(tx, "leads.cancel_work", { projectRef: R, reason: "its repo was removed", taskIds: [taskId] });
  });
  const running = [one.jobs()];
  expect(await within(() => held === 2, 10_000)).toBe(true);
  try {
    const pressed = person.call("chat_stop", { projectRef: R, clientRequestId: "busy" });
    running.push(one.jobs());
    // The jobs loop's next rounds.
    const stop = await within(() => { if (interrupted === 0) running.push(one.jobs()); return interrupted > 0; }, 4_000);
    expect(stop).toBe(true);
    expect(await pressed).toMatchObject({ stopped: true });
  } finally {
    free.resolve();
    await Promise.allSettled(running);
  }
}, 30_000);

test("chat_stop never says the lead stopped when its machine didn't", async () => {
  interrupt = async () => { throw new Error("the machine didn't answer"); };
  const pressed = await person.call<{ summary?: string; refused?: { message: string } }>("chat_stop", { projectRef: R, clientRequestId: "deaf" });
  await one.jobs();
  expect(pressed.refused?.message ?? pressed.summary).toContain("Couldn't stop it, it's still working");
}, 30_000);

/** A bot whose lead works on what each of `messages` asked: their person and words, oldest first. */
async function shop(name: string, messages: [person: string, text: string][]) {
  const t = await team(db, name);
  await project(db, t, "m1", "p1", "Shop");
  const scoped = async <T>(work: (tx: Bun.SQL) => Promise<T>) => (await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true)`;
    return await work(tx);
  })) as T;
  await scoped(async (tx) => {
    for (const who of new Set(messages.map(([who]) => who))) await tx`insert into people (person_id, name, role, created_ms) values (${`p_${who}`}, ${who}, 'admin', 0)`;
    await tx`update projects set data = ${{ ...R, title: "Shop", workspaceRoot: "/work/p1", kind: "project" }}::jsonb where project_id = 'p1'`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '2030-01-01T00:00:00.000Z', 1)`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-lead', 'p1', '', ${{ status: "running" }}::jsonb)`;
  });
  const say = (who: string, text: string) => scoped((tx) => add(tx as never, { now: () => Date.now() }, R, { author: "human", person: { personId: `p_${who}`, name: who }, text, delivery: "turn" }));
  for (const [who, text] of messages) await say(who, text);
  // The follower reads on from where it first looked.
  await check(one.service, t);
  await one.jobs();
  const devices = new Map<string, typeof person>();
  return {
    say,
    /** `who` presses Stop, on their one device. */
    async stop(who: string, clientRequestId: string, tool = "chat_stop") {
      const client = devices.get(who) ?? (await mcpClient([one.httpPort], name, await key(db, t, who, { role: "admin", human: true, person: `p_${who}` })));
      devices.set(who, client);
      return await client.call<{ stopped?: boolean; summary?: string; refused?: { message: string } }>(tool, { projectRef: R, ...(tool === "chat_stop" ? { clientRequestId } : {}) });
    },
    /** What the lead's thread says it is, as a turn starts or ends. */
    status: (status: "running" | "idle") => scoped((tx) => tx`update threads set data = data || ${{ status }}::jsonb where thread_id = 'th-lead'`),
    /** The message waits for the lead: held in the chat, in its queue, or on its way to its machine. */
    waits: (text: string, how: "held" | "queued" | "handed") => scoped(async (tx) => {
      const [m] = await tx<{ id: string }[]>`select data ->> 'messageId' as id from chat_messages where data ->> 'text' = ${text}`;
      if (how === "held") return void (await tx`update chat_messages set held = 1 where data ->> 'text' = ${text}`);
      await tx`insert into queued_writes (machine_id, thread_id, client_request_id, message, queued_ms, expires_ms, sent_ms) values ('m1', 'th-lead', ${`chat:${m!.id}`}, ${text}, 0, ${Date.now() + 3_600_000}, ${how === "handed" ? Date.now() : null})`;
    }),
    /** The lead answered `texts`, whose requests need their person's own turn: that turn waits. */
    owes: (texts: string[]) => scoped(async (tx) => {
      const ids = (await tx<{ id: string }[]>`select data ->> 'messageId' as id from chat_messages where data ->> 'text' = any(${tx.array(texts, "text")}) order by seq`).map((m) => m.id);
      const { message } = await add(tx as never, { now: () => Date.now() }, R, { author: "lead", text: "I'll do that next." });
      await tx`update chat_messages set data = data || ${{ addressed: ids }}::jsonb where data ->> 'messageId' = ${message.messageId}`;
      const thread = { machineId: "m1", threadId: "th-lead" };
      const request = ownRequestId(ids.at(-1)!);
      await tx`insert into queued_writes (machine_id, thread_id, client_request_id, message, queued_ms, expires_ms) values ('m1', 'th-lead', ${request}, ${texts.join("\n")}, 0, ${Date.now() + 3_600_000})`;
      await bindSend(tx as never, R, thread, request, { kind: "chat", messageIds: ids });
    }),
    held: async () => (await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_messages where team_id = ${t} and held = 1 order by seq`).map((m) => m.text),
    /** The lead's turn ends, and the follower reads it. */
    async ends(type: "thread.interrupted" | "thread.completed") {
      await scoped((tx) => tx`insert into events (created_ms, type, machine_id, data) values (${Date.now()}, ${type}, 'm1', ${{ at: new Date().toISOString(), type, summary: type, machineId: "m1", threadId: "th-lead" }}::jsonb)`);
      await check(one.service, t);
      await one.jobs();
    },
    over: async () => (await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_messages where team_id = ${t} and data @> '{"turnStopped":true}' order by seq`).map((m) => m.text),
    /** What waits to go to the lead, each a turn: which of `messages` it holds. */
    turns: async () => (await db.admin<{ message: string }[]>`select message from queued_writes where team_id = ${t} order by message`).map((w) => messages.map(([, text]) => text).filter((text) => w.message.includes(text))).sort(),
    /** What stays of a Stop: the chat's lines, each with its person, and the audit log's rows. */
    kept: async () => (await db.admin<{ line: string }[]>`select concat_ws(' / ', data ->> 'text', data #>> '{person,name}') as line from chat_messages where team_id = ${t} and data ->> 'author' = 'system' and data @> '{"stop":true}' order by seq`).map((m) => m.line),
    audited: async () => (await db.admin<{ row: string }[]>`select concat_ws(' / ', actor_name, bot_name, target, outcome, summary) as row from audit_log where team_id = ${t} and kind = 'bot.stopped' order by n`).map((l) => l.row),
    lines: async () => (await db.admin<{ kind: string; text: string }[]>`select kind, data ->> 'text' as text from chat_activity where team_id = ${t} order by n`).map((l) => `${l.kind}: ${l.text}`),
  };
}

test("a Stop ends what its presser asked; what others asked is asked again, each person's in one turn, and never twice", async () => {
  const s = await shop("several", [["Ada", "Paint the door blue"], ["Bo", "What does it cost?"], ["Cy", "Where is it made?"], ["Ada", "And hurry"], ["Bo", "Does it ship abroad?"]]);
  expect(await s.stop("Ada", "first")).toMatchObject({ stopped: true, summary: "Ada stopped it" });
  expect(await s.over()).toEqual(["Paint the door blue", "And hurry"]);
  const again = [["What does it cost?", "Does it ship abroad?"], ["Where is it made?"]];
  expect(await s.turns()).toEqual(again);
  // Pressed again before any of those began, by the same person and by one with a request of their own: only that person's is over then.
  await s.status("idle");
  expect((await s.stop("Ada", "second")).summary).toBe("Nothing was running.");
  expect(await s.turns()).toEqual(again);
  expect(await s.stop("Cy", "third")).toMatchObject({ stopped: true, summary: "Cy stopped it" });
  expect(await s.turns()).toEqual([["What does it cost?", "Does it ship abroad?"]]);
  expect(await s.over()).toEqual(["Paint the door blue", "Where is it made?", "And hurry"]);
}, 30_000);

test("a Stop before the turn begins ends the presser's waiting messages alone; one its machine was just handed is stopped there", async () => {
  const s = await shop("waiting", [["Ada", "Held blue"], ["Bo", "Held cost"], ["Ada", "Queued gate"], ["Bo", "Queued price"]]);
  await s.status("idle");
  for (const text of ["Held blue", "Held cost"]) await s.waits(text, "held");
  for (const text of ["Queued gate", "Queued price"]) await s.waits(text, "queued");
  expect(await s.stop("Ada", "waiting")).toMatchObject({ stopped: true, summary: "Ada stopped it" });
  expect(interrupted).toBe(0);
  expect([await s.over(), await s.held(), await s.turns()]).toEqual([["Held blue", "Queued gate"], ["Held cost"], [["Queued price"]]]);
  const handed = await shop("handed", [["Ada", "Paint the door blue"]]);
  await handed.status("idle");
  await handed.waits("Paint the door blue", "handed");
  expect(await handed.stop("Ada", "handed")).toMatchObject({ stopped: true });
  expect([interrupted, await handed.over()]).toEqual([1, ["Paint the door blue"]]);
}, 30_000);

test("a Stop ends its presser's request that waits for a turn of their own, answered already or not; another's still comes, once", async () => {
  const asked: [string, string][] = [["Ada", "Paint the door blue"], ["Ada", "And hurry"], ["Bo", "What does it cost?"]];
  for (const [name, status] of [["own-running", "running"], ["own-idle", "idle"]] as const) {
    const s = await shop(name, asked);
    await s.owes(["Paint the door blue", "And hurry"]);
    await s.owes(["What does it cost?"]);
    await s.status(status);
    expect(await s.stop("Ada", "own")).toMatchObject({ stopped: true });
    expect([await s.over(), await s.turns()]).toEqual([["Paint the door blue", "And hurry"], [["What does it cost?"]]]);
  }
}, 30_000);

test("a Stop by the only person ends all they asked, and nothing is asked again", async () => {
  const s = await shop("alone", [["Ada", "Paint the door blue"], ["Ada", "And the gate"]]);
  expect(await s.stop("Ada", "only")).toMatchObject({ stopped: true });
  expect(await s.over()).toEqual(["Paint the door blue", "And the gate"]);
  expect(await s.turns()).toEqual([]);
}, 30_000);

test("a Stop its machine never answers says so and ends nothing; the turn ending stopped later finishes it, once", async () => {
  const s = await shop("late", [["Ada", "Paint the door blue"], ["Bo", "What does it cost?"]]);
  interrupt = async () => { throw new Error("the machine didn't answer"); };
  for (const tool of ["chat_stop", "project_stop"]) expect((await s.stop("Ada", tool, tool)).refused?.message).toContain("Couldn't stop it, it's still working");
  expect([await s.over(), await s.turns()]).toEqual([[], []]);
  // No line says it stopped, the chat's or one read as a Stop's.
  expect((await s.lines()).filter((line) => /^stop:|Stopped/.test(line))).toEqual([]);
  await s.ends("thread.interrupted");
  expect(await s.over()).toEqual(["Paint the door blue"]);
  expect(await s.turns()).toEqual([["What does it cost?"]]);
  await s.ends("thread.interrupted");
  expect(await s.turns()).toEqual([["What does it cost?"]]);
  expect((await s.lines()).filter((line) => line.startsWith("stop:"))).toEqual(["stop: Ada stopped it"]);
  const missed = "Ada pressed Stop, but it's still working / Ada";
  expect(await s.kept()).toEqual([missed, missed, "Ada stopped it / Ada"]);
  const tried = 'Ada / Shop / Shop / failed / Tried to stop the bot "Shop", which went on working';
  expect(await s.audited()).toEqual([tried, tried, 'Ada / Shop / Shop / ok / Stopped the bot "Shop"']);
}, 30_000);

test("a Stop says once, in the chat and the audit log, who pressed it; one with nothing to stop says nothing there", async () => {
  const s = await shop("said", [["Ada", "Paint the door blue"], ["Bo", "What does it cost?"]]);
  // The same press sent twice stops once.
  for (let sent = 0; sent < 2; sent++) expect(await s.stop("Bo", "said")).toMatchObject({ stopped: true });
  expect([await s.kept(), await s.audited()]).toEqual([["Bo stopped it / Bo"], ['Bo / Shop / Shop / ok / Stopped the bot "Shop"']]);
  const solo = await shop("solo", [["Ada", "Paint the door blue"]]);
  await solo.stop("Ada", "solo");
  expect(await solo.kept()).toEqual(["You stopped it / Ada"]);
  const quiet = await shop("quiet", []);
  await quiet.status("idle");
  expect(await quiet.stop("Ada", "quiet")).toMatchObject({ stopped: false, summary: "Nothing was running." });
  expect([await quiet.kept(), await quiet.audited()]).toEqual([[], []]);
}, 30_000);

test("a Stop that failed is over once the turn ends by itself, and the same press tried again stops it", async () => {
  const s = await shop("retried", [["Ada", "Paint the door blue"], ["Bo", "What does it cost?"]]);
  interrupt = async () => { throw new Error("the machine didn't answer"); };
  await s.stop("Ada", "again");
  await s.ends("thread.completed");
  await s.ends("thread.interrupted");
  expect([await s.over(), (await s.lines()).filter((line) => line.startsWith("stop:"))]).toEqual([[], []]);
  interrupt = async () => ({ kind: "done" });
  expect(await s.stop("Ada", "again")).toMatchObject({ stopped: true, summary: "Ada stopped it" });
  expect(await s.over()).toEqual(["Paint the door blue"]);
}, 30_000);
