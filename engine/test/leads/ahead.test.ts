// A new bot's lead started as the bot is made, on two instances: project_add's commit starts the lead on a machine
// that takes a launch with no turn (launch_ahead), with no chat line, and the bot's first message goes into that
// session as a send, also when it comes while the start is still under way: one lead, the message never lost. An early
// start that fails says nothing and the first message starts the lead as before; one whose bot's repos came in after
// it starts fresh at the first message, in the right role; lead_start starts one that hasn't run a turn for real. A
// machine without launch_ahead, and a team whose fleetd computers are held, start nothing early. The machine is the
// fake node of fleetd's own tests with sessions (../tasks/machine.ts): no `claude` runs, and the clock is the test's.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ChatSendOutput, ProjectAddOutput } from "fleetd/contracts";
import { CAP_ASSISTANT, CAP_EXACT_LEAD, CAP_FOLDER_MAKE, CAP_LAUNCH_AHEAD, CAP_ONE_LEAD_MODE, CAP_REPOS, CAP_USAGE_TAGS } from "fleetd/shared/node_link";
import type { SessionCall } from "fleetd/shared/sessions";
import { append } from "../../src/area.ts";
import { add } from "../../src/chat/messages.ts";
import { inspectWith } from "../../src/github/inspect.ts";
import type { Instance } from "../../src/instance.ts";
import { waitingToSwitch } from "../../src/leads/fresh.ts";
import { wakeLead } from "../../src/leads/lead_wakes.ts";
import * as plugs from "../../src/plugs.ts";
import { prompts } from "../../src/leads/prompts.ts";
import { INTRO_JOB, pendingRepo, resumeIntro } from "../../src/projects/intro.ts";
import { begin, WATCH_JOB } from "../../src/projects/clones.ts";
import { add as addRepo } from "../../src/projects/repos.ts";
import { setPick } from "../../src/projects/picks.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { instance, jobsUntil, key, mcpClient, refreshInstances, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online, running, session, snapshot } from "../tasks/machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

type Launch = Extract<SessionCall, { op: "launch" }>;
type Send = Extract<SessionCall, { op: "send" }>;
type Client = Awaited<ReturnType<typeof mcpClient>>;

const AHEAD = [CAP_REPOS, CAP_FOLDER_MAKE, CAP_LAUNCH_AHEAD];

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
// The instances have no timers, so nothing renews their rows while the cases run: on a slow computer the file takes
// longer than an instance may go unseen (src/liveness.ts), and from then on the machine's link counts as gone.
beforeEach(() => refreshInstances(db));
afterAll(() => stopTeamsCluster(teams, db, one, two));

/**
 * A team of its own whose `devbox` (with `capabilities`) is linked to instance one and makes folders, starts each
 * session it is asked for (`launch`; undefined leaves the answer to the test) and takes each message; `person` calls
 * through instance two.
 */
async function a(name: string, capabilities: string[], launch: (call: Launch, m: Machine) => Answer = (call) => ({ kind: "launched", summary: session(call.sessionId, { projectId: call.projectId }) })) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const m = await online(
    t,
    0,
    (call, m): Answer => {
      if (call.op === "subscribe") return snapshot(1, [], [])(call, m);
      if (call.op === "folder_make") return { kind: "folder", path: call.path };
      if (call.op === "project_env") return { kind: "project_env", secrets: [] };
      if (call.op === "repo_inspect") return { kind: "repo_facts", exists: call.path !== "/home/dev/src/books", isGit: call.path === "/home/dev/src/shop" };
      if (call.op === "repo_clone") return undefined;
      if (call.op === "repo_scan") return { err: { code: "invalid", message: "cannot read clone root" } };
      if (call.op === "launch") return launch(call, m);
      // Taken, and no run said to begin: a message stays waiting (queued) until a turn takes it, which these tests
      // don't play.
      if (call.op === "send") return { kind: "sent", runId: call.runId, queued: false };
      if (call.op === "read_file") return undefined;
      if (call.op === "follow") return { kind: "snapshot", summary: session(call.sessionId), runs: [], items: [], messages: [], truncated: false };
      return { kind: "done" };
    },
    { capabilities },
  );
  await until(async () => (await two.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
  const person: Client = await mcpClient([two.httpPort], name, await key(db, t.id, "desk", { role: "admin", human: true }));
  const launches = () => m.calls.filter((c): c is Launch => c.op === "launch");
  const sends = () => m.calls.filter((c): c is Send => c.op === "send");
  return {
    t,
    m,
    person,
    launches,
    sends,
    /** A new bot made through instance two, and its ref. */
    async make(title: string, options: { intro?: boolean } = { intro: false }) {
      const out = await person.call<ProjectAddOutput & { refused?: unknown }>("project_add", { machineId: "devbox", create: true, title, path: `/home/dev/projects/${title.toLowerCase()}`, ...options });
      expect(out.refused).toBeUndefined();
      expect(out.created).toBe(true);
      return { machineId: "devbox", projectId: out.projectId as string };
    },
    async write(r: { machineId: string; projectId: string }, text: string, settle = true) {
      const out = await person.call<ChatSendOutput>("chat_send", { projectRef: r, text, clientRequestId: `c-${text}` });
      if (settle) await jobsUntil(db, [one, two], ["leads.%", "tasks.queue_flush", "chat.follow"]);
      return out;
    },
    lead: async (projectId: string) =>
      (await db.admin<{ thread_id: string; session_generation: string }[]>`select thread_id, session_generation from leads where team_id = ${t.id} and project_id = ${projectId}`)[0],
    lines: async (projectId: string) =>
      (await db.admin<{ author: string; text: string }[]>`select data ->> 'author' as author, data ->> 'text' as text from chat_messages
        where team_id = ${t.id} and project_id = ${projectId} and data ->> 'author' = 'system' order by seq`).map((row) => row.text),
    message: async (text: string) =>
      (await db.admin<{ held: string; delivery: string | null }[]>`select held, data ->> 'delivery' as delivery from chat_messages where team_id = ${t.id} and data ->> 'text' = ${text}`)[0],
  };
}

test("new bots greet once without a repo, using the workspace's first and later prompts", async () => {
  const bot = await a("hello", AHEAD);
  for (const [title, which] of [["Inbox", "the first bot in this workspace"], ["Notes", "a later bot in this workspace"]] as const) {
    const ref = await bot.make(title, {});
    await until(() => bot.lead(ref.projectId), "the intro launched");
    const expected = await one.service.db.transaction(bot.t.id, async (tx) => (await prompts(tx).current(ref)).render("lead.intro", { project: title, which }));
    const launch = bot.launches().find((call) => call.projectId === ref.projectId);
    expect(launch?.ahead).not.toBe(true);
    expect(expected).toContain(which);
    expect(launch?.prompt).toContain(expected.trim());
    await resumeIntro(one.service, bot.t.id, ref);
  }
  expect(bot.launches()).toHaveLength(2);
  expect(bot.sends()).toEqual([]);
});

test("a person's first message stops the hello that hasn't been said yet; one after it, and one to a bot that said it, joins the turn", async () => {
  const bot = await a("hello-stops", AHEAD, (call) => ({ kind: "launched", summary: { ...running(call.sessionId, "hello"), projectId: call.projectId } }));
  const says = async (r: { machineId: string; projectId: string }, text: string) => {
    await bot.write(r, text);
    return bot.sends().find((send) => send.text.includes(text))?.mode;
  };
  const early = await bot.make("Inbox", {});
  await until(() => bot.lead(early.projectId), "the intro launched");
  expect(await says(early, "Sort my invoices")).toBe("now");
  expect(await says(early, "By month, please")).not.toBe("now");
  const greeted = await bot.make("Notes", {});
  await until(() => bot.lead(greeted.projectId), "the second intro launched");
  await one.service.db.transaction(bot.t.id, (tx) => add(tx, clock, greeted, { author: "lead", text: "Hi, I'm Notes." }));
  expect(await says(greeted, "Keep a shopping list")).not.toBe("now");
  // Made without a hello: what its lead does isn't one.
  const quiet = await bot.make("Desk", { intro: false });
  await until(() => bot.lead(quiet.projectId), "the lead started ahead");
  expect(await says(quiet, "Book a table")).not.toBe("now");
  expect(bot.sends()).toHaveLength(4);
});

test("concurrent first creations assign exactly one full greeting", async () => {
  const bot = await a("hello-parallel", AHEAD);
  await Promise.all(["One", "Two"].map((title) => bot.make(title, { intro: true })));
  const rows = await db.admin<{ hello: string }[]>`select data #>> '{data,hello}' as hello from events where team_id = ${bot.t.id} and type = 'project.added'`;
  expect(rows.map((row) => row.hello).sort()).toEqual(["first", "later"]);
});

test("losing the lead's away machine never repeats a greeting", async () => {
  const bot = await a("hello-away", AHEAD);
  const ref = await bot.make("Shop", {});
  await until(() => bot.lead(ref.projectId), "initial greeting");
  await db.admin`insert into machines (team_id, machine_id, data) values (${bot.t.id}, 'away', '{"machineId":"away","status":"offline"}'::jsonb)`;
  await db.admin`update leads set thread_machine = 'away' where team_id = ${bot.t.id} and project_id = ${ref.projectId}`;
  await bot.person.call("machine_remove", { machineId: "away", force: true });
  expect(await bot.lead(ref.projectId)).toBeUndefined();
  await resumeIntro(one.service, bot.t.id, ref);
  expect(bot.launches()).toHaveLength(1);
});

test("a bot waiting for its repo keeps the first greeting when a second bot starts sooner", async () => {
  const bot = await a("hello-repo", AHEAD);
  const first = await bot.make("Shop", { intro: true });
  const later = await bot.make("Notes", {});
  await until(() => bot.lead(later.projectId), "the later bot greeted");
  expect(bot.launches().map((call) => call.projectId)).toEqual([later.projectId]);
  await bot.person.call("project_repo_add", { ...first, path: "/home/dev/src/shop" });
  await until(() => bot.lead(first.projectId), "the first bot greeted after its repo arrived");
  expect(bot.launches().at(-1)?.prompt).toContain("the first bot in this workspace");
  expect(bot.launches()).toHaveLength(2);
});

async function refusedRepo(team: string, ref: { machineId: string; projectId: string }) {
  const seams = { ...STAND_INS, github: { ...STAND_INS.github, inspectRepo: inspectWith(async () => ({ ok: false, status: 404, message: "Not Found" })) } };
  await expect(addRepo({ service: one.service, team, clock, seams }, {
    keyId: "K-desk", name: "desk", prefix: "fld_desk", grants: [{ role: "admin", machines: "*" }], createdAt: new Date(NOW).toISOString(),
  }, { ...ref, url: "acme/secret" })).rejects.toThrow("acme/secret");
}

test("a failed first repo attachment releases the greeting without a repo", async () => {
  const bot = await a("hello-failed", AHEAD);
  const ref = await bot.make("Shop", { intro: true });
  await refusedRepo(bot.t.id, ref);
  await until(() => bot.lead(ref.projectId), "intro after repo failure");
  expect(bot.launches()).toHaveLength(1);
  expect(bot.launches()[0]?.prompt).toContain("the first bot in this workspace");
});

test("a refused clone-root scan releases the greeting without a chat warning", async () => {
  const bot = await a("hello-scan", AHEAD);
  const ref = await bot.make("Docs", { intro: true });
  const out = await bot.person.call<{ refused?: { message: string } }>("project_repo_add", { ...ref, url: "acme/docs" });
  expect(out.refused?.message).toContain("cannot read clone root");
  await resumeIntro(one.service, bot.t.id, ref);
  await until(() => bot.lead(ref.projectId), "intro after scan failure");
  expect(bot.launches()).toHaveLength(1);
});

test("an abandoned attachment retries the greeting at expiry without a reconnect", async () => {
  const bot = await a("hello-abandoned", AHEAD);
  const ref = await bot.make("Books", { intro: true });
  await jobsUntil(db, [one, two], ["leads.%", INTRO_JOB]);
  await pendingRepo(two.service, bot.t.id, ref);
  await two.service.db.transaction(bot.t.id, (tx) => begin(tx, two.service, {
    addId: crypto.randomUUID(), machineId: ref.machineId, repo: "acme/books", path: "/home/dev/src/books",
  }));
  await db.admin`update leases set expires_at = now() - interval '1 second' where team_id = ${bot.t.id} and (name like 'intro-repo:%' or name like 'clone:%')`;
  await db.admin`update jobs set due_at = now() where team_id = ${bot.t.id} and kind in (${WATCH_JOB}, ${INTRO_JOB})`;
  await jobsUntil(db, one, [WATCH_JOB, INTRO_JOB]);
  expect(bot.launches()).toHaveLength(1);
});

test("one refusal waits for the other instance's clone before greeting", async () => {
  const bot = await a("hello-clone", AHEAD);
  const ref = await bot.make("Library", { intro: true });
  const dest = "/home/dev/src/books";
  await bot.person.call("project_repo_add", { ...ref, url: "acme/books", dest });
  const clone = await until(() => bot.m.calls.find((call) => call.op === "repo_clone"), "clone started");
  await refusedRepo(bot.t.id, ref);
  await resumeIntro(one.service, bot.t.id, ref);
  expect(bot.launches()).toEqual([]);
  bot.m.reply(clone, { kind: "repo_facts", exists: true, isGit: true, defaultBranch: "main" });
  await until(() => bot.lead(ref.projectId), "intro after clone");
  expect(bot.launches()).toHaveLength(1);
  expect(bot.launches()[0]?.prompt).toContain(dest);
});

test("a cleared usage pause retries a held greeting without a reconnect", async () => {
  let paused = true;
  const bot = await a("hello-reset", AHEAD, (call) => paused
    ? { err: { code: "invalid", message: "paused" } }
    : { kind: "launched", summary: session(call.sessionId, { projectId: call.projectId }) });
  await jobsUntil(db, [one, two], ["leads.%", "projects.intros"]);
  const ref = await bot.make("Inbox", {});
  await until(async () => (await db.admin`select 1 from chat_activity where team_id = ${bot.t.id} and project_id = ${ref.projectId}`).length > 0, "intro held");
  expect(await bot.lead(ref.projectId)).toBeUndefined();
  paused = false;
  await one.service.db.transaction(bot.t.id, (tx) => append(tx, clock, {
    type: "usage.resumed", machineId: ref.machineId, at: new Date(clock.now()).toISOString(), summary: "reset", data: { breakerCleared: true },
  }));
  await jobsUntil(db, [one, two], ["leads.%", "projects.intros"]);
  await until(() => bot.lead(ref.projectId), "intro retried");
  expect(bot.launches()).toHaveLength(2);
  expect(bot.launches().at(-1)?.prompt).toContain("the first bot in this workspace");
});

test("a model set for a bot's agents after its lead started ahead is what the lead is told at the first message, and one set later at the next", async () => {
  const told = (model: string) => `A person pinned this bot's agents to ${model}, high reasoning: leave \`model\` and \`reasoning\` out of \`spawn_agent\``;
  const bot = await a("ahead-agents", AHEAD);
  const ref = await bot.make("Bench");
  await until(() => bot.lead(ref.projectId), "the lead started ahead");
  const pick = (pick: Parameters<typeof setPick>[4]) => one.service.db.transaction(bot.t.id, (tx) => setPick(tx, clock, ref, "agents", pick));
  /** The lead's session as its machine reports it with no turn under way. */
  const rests = async (seq: number) => {
    const { sessionId } = bot.launches().at(-1)!;
    bot.m.say(seq, { type: "session_updated", ...session(sessionId, { projectId: ref.projectId }) });
    await until(async () => (await db.admin`select 1 from threads where team_id = ${bot.t.id} and thread_id = ${sessionId}`).length > 0, "its session at rest");
  };
  expect(bot.launches()[0]?.prompt).toContain("This bot's agents are on Auto");
  await pick({ model: "claude-sonnet-5-5", reasoning: "high" });
  await bot.write(ref, "Start an agent on the invoices.");
  const first = bot.launches().at(-1)!;
  expect(first.prompt).toContain(told("Sonnet 5.5"));
  expect(first.prompt).not.toContain("This bot's agents are on Auto");
  expect(first.prompt).toContain("Start an agent on the invoices.");
  // Nothing set since: the next message goes into that session.
  const launched = bot.launches().length;
  await rests(2);
  await bot.write(ref, "And the receipts.");
  expect(bot.launches()).toHaveLength(launched);
  expect(bot.sends().at(-1)).toMatchObject({ sessionId: first.sessionId, text: expect.stringContaining("And the receipts.") });
  await pick({ model: "claude-haiku-5-5", reasoning: "high" });
  await bot.write(ref, "Now the letters.");
  expect(bot.launches()).toHaveLength(launched + 1);
  expect(bot.launches().at(-1)?.prompt).toContain(told("Haiku 5.5"));
  await rests(3);
  await pick({ auto: true });
  await bot.write(ref, "You pick now.");
  expect(bot.launches()).toHaveLength(launched + 2);
  expect(bot.launches().at(-1)?.prompt).toContain("This bot's agents are on Auto");
});

/**
 * A new bot's lead started ahead and asleep, each of `changed`'s models set to Sonnet since. `settle` runs what is due;
 * `reached` checks each of `texts` went to one session only, the new one on those models.
 */
async function asleep(changed: readonly ("leads" | "agents")[]) {
  // Its machine starts each session on the model asked for.
  const bot = await a(`asleep-${teams.length}`, [...AHEAD, CAP_EXACT_LEAD], (call) => ({
    kind: "launched", summary: session(call.sessionId, { projectId: call.projectId, model: call.model!, effort: call.effort! }),
  }));
  const ref = await bot.make("Bench");
  const { thread_id: old } = await until(() => bot.lead(ref.projectId), "the lead started ahead");
  bot.m.say(2, { type: "session_updated", ...session(old, { projectId: ref.projectId, asleep: true }) });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${bot.t.id} and thread_id = ${old} and data ->> 'asleep' = 'true'`).length > 0, "the lead asleep");
  const settle = () => jobsUntil(db, [one, two], ["leads.%", "tasks.queue_flush", "chat.follow"]);
  for (const part of changed) {
    await one.service.db.transaction(bot.t.id, (tx) => setPick(tx, clock, ref, part, { model: "claude-sonnet-5-5", reasoning: "high" }));
    await settle();
  }
  // Nothing to do yet: it sleeps on.
  expect(bot.launches()).toHaveLength(1);
  const reached = async (texts: readonly string[]) => {
    const now = (await bot.lead(ref.projectId))!.thread_id;
    expect(now).not.toBe(old);
    const { model, prompt } = bot.launches().find((call) => call.sessionId === now)!;
    if (changed.includes("leads")) expect(model).toBe("claude-sonnet-5-5");
    if (changed.includes("agents")) expect(prompt).toContain("A person pinned this bot's agents to Sonnet 5.5");
    for (const text of texts) {
      const said = [...bot.launches().map((call) => [call.sessionId, call.prompt]), ...bot.sends().map((call) => [call.sessionId, call.text])].filter(([, words]) => words?.includes(text));
      expect(said.map(([session]) => session)).toEqual([now]);
    }
  };
  return { bot, ref, settle, reached };
}

for (const [what, changed, texts, also] of [
  ["lead's and agents' models", ["leads", "agents"], ["Sort my invoices."]],
  ["agents' and then lead's models", ["agents", "leads"], ["Sort my invoices."]],
  ["lead's model", ["leads"], ["Sort my invoices."]],
  ["agents' model", ["agents"], ["Sort my invoices."]],
  ["models, two messages waiting,", ["leads", "agents"], ["Sort my invoices.", "And the receipts."]],
  ["models, started again before the message,", ["leads", "agents"], ["Sort my invoices."], "before"],
  ["models, started again as the message waits,", ["leads", "agents"], ["Sort my invoices."], "after"],
  ["models, its switch kept for fleetd's computers,", ["leads", "agents"], ["Sort my invoices."], "reserved"],
] as const) {
  test(`a sleeping lead that hasn't run a turn, its ${what} changed since, takes what comes once, on the new settings`, async () => {
    const { bot, ref, settle, reached } = await asleep(changed);
    const again = async () => {
      await bot.person.call("project_set", { ...ref, leadRestart: true });
      await settle();
    };
    if (also === "before") await again();
    // As a Google lead on fleetd's computers keeps it (src/leads/fresh.ts `queueSwitch`).
    if (also === "reserved") await db.admin`update leads set switch_due = 0, switch_candidate = gen_random_uuid() where team_id = ${bot.t.id} and project_id = ${ref.projectId}`;
    // What asks for that one's switch: only a worker that knows capacity waits may take it.
    if (also === "reserved") {
      const kinds = await one.service.db.transaction(bot.t.id, async (tx) => {
        await waitingToSwitch(tx, ref, "");
        return await tx<{ kind: string }[]>`delete from jobs where kind like 'leads.switch%' returning kind`;
      });
      expect(kinds.map((job) => job.kind)).toEqual(["leads.switch_wait"]);
    }
    for (const text of texts) await bot.write(ref, text, false);
    if (also === "after") await again();
    await settle();
    // The message's own try again, a minute on, finds it gone in.
    await db.admin`update jobs set due_at = now() where team_id = ${bot.t.id} and kind = 'leads.chat_message'`;
    await settle();
    await reached(texts);
    for (const text of texts) expect((await bot.message(text))?.held).toBe("0");
  });
}

for (const [what, changed, lines] of [
  ["an agent's result, both models", ["leads", "agents"], ["task_result"]],
  ["an automation's finding, both models", ["leads", "agents"], ["request"]],
  ["a merge, both models", ["leads", "agents"], ["train"]],
  ["two wakes, both models", ["agents", "leads"], ["task_result", "train"]],
  ["a wake, its lead's model", ["leads"], ["train"]],
  ["a wake, its agents' model", ["agents"], ["train"]],
] as const) {
  test(`a sleeping lead that hasn't run a turn takes ${what} changed since, once, on the new settings`, async () => {
    const { bot, ref, settle, reached } = await asleep(changed);
    // Its order is done by now: its news still goes in.
    const [order] = await one.service.db.transaction(bot.t.id, (tx) => tx<{ n: string }[]>`
      insert into workstreams (machine_id, project_id, state, data) values (${ref.machineId}, ${ref.projectId}, 'done', '{}') returning n`);
    for (const line of lines) await one.service.db.transaction(bot.t.id, (tx) => wakeLead(tx, clock, ref, { kind: "line", line, text: `- News of ${line}.`, ...(line === "request" ? {} : { workstreamId: `W${order!.n}` }) }));
    // The wake, then its try again half a minute on, and one more that finds nothing left.
    for (let i = 0; i < 3; i++) {
      await db.admin`update jobs set due_at = now() where team_id = ${bot.t.id} and kind = 'leads.wake_flush'`;
      await settle();
    }
    await reached(lines.map((line) => `- News of ${line}.`));
    expect(await db.admin`select 1 from lead_triggers where team_id = ${bot.t.id} and not quiet`).toHaveLength(0);
  });
}

test("the lead of a bot with no repo on a one-lead machine is told of its agents' model when a person set one, and nothing on Auto", async () => {
  const bot = await a("ahead-own-work", [...AHEAD, CAP_ASSISTANT, CAP_ONE_LEAD_MODE]);
  const ref = await bot.make("Letters");
  await until(() => bot.lead(ref.projectId), "the lead started ahead");
  expect(bot.launches()[0]?.prompt).not.toContain("This bot's agents are on Auto");
  expect(bot.launches()[0]?.prompt).not.toContain("pinned this bot's agents");
  await one.service.db.transaction(bot.t.id, (tx) => setPick(tx, clock, ref, "agents", { model: "claude-sonnet-5-5", reasoning: "high" }));
  await bot.write(ref, "Start an agent on the letters.");
  const told = bot.launches().at(-1)?.prompt;
  expect(told).toContain("A person pinned this bot's agents to Sonnet 5.5, high reasoning: leave `model` and `reasoning` out of `spawn_agent`");
  expect(told).not.toContain("Available review choices");
  expect(told).toContain("Start an agent on the letters.");
});

test("opt-in after lead prelaunch, before first chat", async () => {
  const bot = await a("ahead-tags", [...AHEAD, CAP_USAGE_TAGS]);
  const ref = await bot.make("Bench");
  const initial = await until(() => bot.lead(ref.projectId), "the lead started ahead");
  expect(bot.launches()[0]?.usageBotId).toBeUndefined();
  await bot.person.call("project_env_set", { ...ref, set: [{ kind: "plain", name: "CLIPROXY_USAGE_TAGS", value: "1" }] });
  await bot.write(ref, "Start the benchmark.");
  expect(bot.launches().at(-1)?.usageBotId).toBe(ref.projectId);
  expect(bot.sends().some((call) => call.sessionId === initial.thread_id)).toBe(false);
  expect(bot.m.calls).toContainEqual(expect.objectContaining({ op: "stop", sessionId: initial.thread_id }));
});

for (const mode of ["no usage_tags capability", "replacement refused", "first wake refused"]) {
  test(`opt-in after lead prelaunch, before first chat — ${mode}`, async () => {
    const unsupported = mode === "no usage_tags capability";
    const wake = mode === "first wake refused";
    let refuse = true;
    const bot = await a(unsupported ? "old-tags" : wake ? "wake-tags" : "retry-tags", unsupported ? AHEAD : [...AHEAD, CAP_USAGE_TAGS], (call) =>
      call.usageBotId && refuse ? { err: { code: "invalid", message: "replacement refused" } } : { kind: "launched", summary: session(call.sessionId, { projectId: call.projectId }) });
    const ref = await bot.make("Bench");
    const initial = await until(() => bot.lead(ref.projectId), "the lead started ahead");
    await bot.person.call("project_env_set", { ...ref, set: [{ kind: "plain", name: "CLIPROXY_USAGE_TAGS", value: "1" }] });
    const text = "Start the benchmark.";
    const retry = async () => {
      await db.admin`update jobs set due_at = now() where team_id = ${bot.t.id} and kind = ${wake ? "leads.wake_flush" : "leads.chat_message"}`;
      await jobsUntil(db, [one, two], ["leads.%", "tasks.queue_flush", "chat.follow"]);
    };
    if (wake) {
      await one.service.db.transaction(bot.t.id, (tx) => wakeLead(tx, clock, ref, { kind: "line", line: "factory", text }));
      await retry();
    } else await bot.write(ref, text);
    expect(bot.sends().some((call) => call.sessionId === initial.thread_id)).toBe(false);
    if (!wake) expect((await bot.message(text))?.held).toBe("1");
    if (unsupported) return;
    expect(bot.launches().at(-1)?.usageBotId).toBe(ref.projectId);
    refuse = false;
    await retry();
    expect((await bot.lead(ref.projectId))?.thread_id).not.toBe(initial.thread_id);
    expect(bot.launches().at(-1)).toMatchObject({ usageBotId: ref.projectId, prompt: expect.stringContaining(text) });
    if (!wake) expect((await bot.message(text))?.held).toBe("0");
  });
}

test("a first message that comes while the early start is under way waits for it and goes into that session: one lead, never lost", async () => {
  const s = await a("inflight", AHEAD, () => undefined);
  const r = await s.make("Inbox");
  const [launch] = await until(() => (s.launches().length > 0 ? s.launches() : undefined), "the start ahead asked");
  await s.write(r, "Sort my inbox.", false);
  // The message's job runs and waits on the lead's start.
  const settling = jobsUntil(db, [one, two], ["leads.%", "tasks.queue_flush", "chat.follow"]);
  await until(async () => (await db.admin`select 1 from jobs where team_id = ${s.t.id} and kind = 'leads.chat_message' and started_at is not null`).length > 0, "the message's job running");
  expect(s.sends()).toEqual([]);
  s.m.reply(launch as SessionCall, { kind: "launched", summary: session(launch?.sessionId ?? "", { projectId: r.projectId }) });
  await settling;
  await until(() => s.sends().length > 0, "the message sent");
  expect(s.launches()).toHaveLength(1);
  expect(s.sends().map((c) => [c.sessionId, c.text])).toEqual([[launch?.sessionId, expect.stringContaining("Sort my inbox.")]]);
  expect(await db.admin`select 1 from lead_run_inputs where team_id = ${s.t.id} and launch_intents is not null`).toHaveLength(0);
  expect(await s.message("Sort my inbox.")).toEqual({ held: "0", delivery: "queued" });
  expect(await s.lines(r.projectId)).toEqual([]);
});

test("a team whose fleetd computers are held starts nothing early", async () => {
  const s = await a("held", AHEAD);
  // The service has computers for its teams, and holds this one's.
  using _on = standIn(plugs, "providedOn", async () => true);
  using _held = standIn(plugs, "heldAt", async () => "none");
  using _limits = standIn(plugs, "providedLimits", async () => []);
  const r = await s.make("Taxes");
  await Bun.sleep(300);
  expect(s.launches()).toEqual([]);
  expect(await s.lead(r.projectId)).toBeUndefined();
  expect(await s.lines(r.projectId)).toEqual([]);
});
