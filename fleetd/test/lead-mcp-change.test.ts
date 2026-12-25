// A bot's MCP connections changed while its lead is idle (one added, turned off, removed): the lead's next turn is a
// fresh session that has them, keeping its chat, with no Restart lead (as a Lead model pick, D690). Whatever the lead
// runs on: an Antigravity lead's servers are fixed at its session's start, as a Claude lead's are. Fake ports: no node.
import { afterEach, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { registerLeadCalls } from "../src/hub/chat/calls.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { setApprovals } from "../src/hub/project_lead/checker.ts";
import { picks } from "../src/hub/projects/picks.ts";
import { type SendOpts, WriteQueue } from "../src/hub/queue/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const ADMIN = caller("admin", true, { personId: "p_ada", name: "Ada" });
const SCOPE = { kind: "project", ...PROJECT } as const;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

function withLead() {
  const t = testHub();
  cleanups.push(t.done);
  const launches: string[] = [];
  const sends: string[] = [];
  const systems: string[] = [];
  t.hub.area(
    "write_queue",
    (h) =>
      new WriteQueue(h, {
        isConnected: () => true,
        awaitLive: async () => {},
        sendWith: async (_thread, text: string, _crid: string, _opts: SendOpts) => {
          sends.push(text);
          return {};
        },
      }),
  );
  start(t.hub);
  Object.assign(leadWiring(t.hub).ports, {
    launch: async (_m: string, input: { prompt: string; systemPrompt: string }) => {
      launches.push(input.prompt);
      systems.push(input.systemPrompt);
      return `lead-${launches.length}`;
    },
  });
  registerLeadCalls(t.hub);
  const tools = new Registry();
  registerAll(tools);
  const call = async (tool: string, input: unknown) => {
    const out = (await tools.call(t.hub, ADMIN, tool, input)) as { output?: any; error?: { kind: string; error?: Error; message?: string } };
    if (out.error) throw new Error(out.error.error?.message ?? out.error.message ?? out.error.kind);
    return out.output;
  };
  /** The lead's thread as its node reports it once its turn ended, or while one is under way. */
  const idle = (status: "idle" | "running" = "idle") => {
    const lead = leads(t.hub).records.leadGet(PROJECT)!;
    const at = isoMs(t.hub.clock.now());
    store(t.hub).threadUpsert({
      thread: { machineId: PROJECT.machineId, threadId: lead.threadId, projectId: PROJECT.projectId, title: "lead", status, headline: "", latestMessageTail: "", lastProgressAt: at, stale: false, asOf: at } as never,
    });
  };
  let n = 0;
  const say = (text: string) => call("chat_send", { projectRef: PROJECT, text, clientRequestId: `c${++n}` });
  const server = (enabled: boolean) =>
    call("mcp_server_set", { scope: SCOPE, name: "deepwiki", enabled, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "stdio", command: "deepwiki-mcp" }, env: [], headers: [] });
  /** The servers the lead's current session started with, by name. */
  const sessionHas = () => {
    const lead = leads(t.hub).records.leadGet(PROJECT)!;
    return Object.keys((leads(t.hub).records.leadMcpGet(PROJECT, lead.threadId) as { servers: Record<string, string> }).servers);
  };
  const activities = () =>
    events(t.hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity")
      .map((e) => (e.data as { label: string }).label);
  const lines = () => chat(t.hub).page(PROJECT, undefined, undefined, 50).messages.filter((m) => m.author === "system").map((m) => m.text);
  return { ...t, launches, systems, sends, call, idle, say, server, sessionHas, lines, activities };
}

test("a connection turned off or removed while the lead is idle leaves its next session", async () => {
  const t = withLead();
  await t.server(true);
  await t.say("hello");
  expect(t.sessionHas()).toEqual(["deepwiki"]);
  t.idle();
  await t.server(false);
  await t.say("and now?");
  expect(t.launches.length).toBe(2);
  expect(t.sessionHas()).toEqual([]);
  t.idle();
  await t.server(true);
  await t.say("on again");
  expect(t.launches.length).toBe(3);
  expect(t.sessionHas()).toEqual(["deepwiki"]);
  t.idle();
  await t.call("mcp_server_remove", { scope: SCOPE, name: "deepwiki" });
  await t.say("gone?");
  expect(t.launches.length).toBe(4);
  expect(t.sessionHas()).toEqual([]);
  // Nothing changed since: the next message goes into the same session.
  t.idle();
  await t.say("thanks");
  expect(t.launches.length).toBe(4);
  expect(t.sends.length).toBe(1);
});


/** The bot's "Ask me before it acts", as `project_approvals_set` saves a person's choice: Always, When unsure, Never. */
const mode = (t: ReturnType<typeof withLead>, m: "ask" | "checker" | "yolo") => setApprovals(t.hub.db.conn, PROJECT, m);
/** What the lead's current session is recorded to have started with, as stored. */
const started = (t: ReturnType<typeof withLead>) => {
  const lead = leads(t.hub).records.leadGet(PROJECT)!;
  return leads(t.hub).records.leadMcpGet(PROJECT, lead.threadId) as Record<string, unknown>;
};

test("a change of Ask me before it acts reaches a lead with a custom connection at its next turn, in a fresh session that keeps its chat", async () => {
  const t = withLead();
  mode(t, "yolo");
  // As the Custom MCP form saves it: with no `integration`.
  await t.server(true);
  await t.say("the first thing I said");
  expect(t.launches.length).toBe(1);
  // On Never the session is recorded as it was before the setting counted: nothing a later read could differ on.
  expect(Object.keys(started(t))).toEqual(["userServers", "servers"]);
  t.idle();
  await t.say("still Never");
  expect([t.launches.length, t.sends.length]).toEqual([1, 1]);

  // Never to Always while the lead sleeps: its session was started with the whole connection allowed, so its next turn
  // is a fresh one that asks, and the chat so far goes with it.
  t.idle();
  mode(t, "ask");
  await t.say("send it to Ada");
  expect([t.launches.length, t.sends.length]).toEqual([2, 1]);
  expect(t.launches[1]).toContain("the first thing I said");
  expect(t.launches[1]).toContain("send it to Ada");
  expect(started(t).asking).toEqual(["deepwiki"]);
  expect(t.sessionHas()).toEqual(["deepwiki"]);

  // Always to When unsure: both ask, so the session stays.
  t.idle();
  mode(t, "checker");
  await t.say("and again");
  expect([t.launches.length, t.sends.length]).toEqual([2, 2]);

  // Changed while a turn is under way: the turn isn't cut, the message goes into it, and the turn after it is fresh.
  t.idle("running");
  mode(t, "yolo");
  await t.say("while you work");
  expect([t.launches.length, t.sends.length]).toEqual([2, 3]);
  t.idle();
  await t.say("now that you're done");
  expect([t.launches.length, t.sends.length]).toEqual([3, 3]);
  expect(t.launches[2]).toContain("while you work");
  expect(Object.keys(started(t))).toEqual(["userServers", "servers"]);
  // No connection was added: nothing says one was.
  expect(t.activities().filter((label) => label.startsWith("Connected"))).toEqual([]);
});

/** A connection with rules of its own: its reads marked, as the connect screen saves one. */
const wiki = (t: ReturnType<typeof withLead>, roles = { lead: true, writers: false, reviewers: false }) =>
  mcpServers(t.hub).put({
    name: "wiki",
    scope: SCOPE,
    enabled: true,
    roles,
    transport: { type: "stdio", command: "wiki-mcp" },
    integration: { readTools: ["list_pages"] },
    updatedAt: isoMs(t.hub.clock.now()),
  } as never);

test("a change of Ask me before it acts reaches a lead whose connections all have rules of their own too: its next turn is a fresh session that is asked for them", async () => {
  const t = withLead();
  mode(t, "yolo");
  wiki(t);
  await t.say("the first thing I said");
  expect(Object.keys(started(t))).toEqual(["userServers", "servers"]);
  // Never to Always: the session was started with no ask rule for the connection, so a settings file in its folder
  // could allow a send of it. The next turn is a fresh one that has the rule, and the chat so far goes with it.
  t.idle();
  mode(t, "ask");
  await t.say("send it to Ada");
  expect([t.launches.length, t.sends.length]).toEqual([2, 0]);
  expect(t.launches[1]).toContain("the first thing I said");
  expect(started(t).asking).toEqual(["wiki"]);
  // Always to When unsure: both ask, so the session stays.
  t.idle();
  mode(t, "checker");
  await t.say("and again");
  expect([t.launches.length, t.sends.length]).toEqual([2, 1]);
  // Back to Never: fresh once more, recorded as it was before the setting counted.
  t.idle();
  mode(t, "yolo");
  await t.say("and now");
  expect([t.launches.length, t.sends.length]).toEqual([3, 1]);
  expect(Object.keys(started(t))).toEqual(["userServers", "servers"]);
});

test("a lead the release before started on Always with only a custom connection starts afresh once, to get its ask rule", async () => {
  const t = withLead();
  mode(t, "ask");
  await t.server(true);
  await t.say("first");
  const lead = leads(t.hub).records.leadGet(PROJECT)!;
  // As the release before recorded such a lead: its custom connections under `asking`, and its session had no ask
  // rule for them, so an allow rule in a settings file of its folder still let a send through.
  const { askRules, ...before } = started(t);
  expect([askRules, before]).toEqual([true, { userServers: true, servers: { deepwiki: expect.any(String) }, asking: ["deepwiki"] }]);
  leads(t.hub).records.leadMcpPut(PROJECT, lead.threadId, before);
  t.idle();
  await t.say("after the update");
  expect([t.launches.length, t.sends.length]).toEqual([2, 0]);
  expect(t.launches[1]).toContain("first");
  expect(started(t)).toMatchObject({ asking: ["deepwiki"], askRules: true });
  // Once: the next message goes into that session.
  t.idle();
  await t.say("and again");
  expect([t.launches.length, t.sends.length]).toEqual([2, 1]);
  // No connection was added: nothing says one was.
  expect(t.activities().filter((label) => label.startsWith("Connected"))).toEqual([]);
});

test("a change of Ask me before it acts restarts no lead without a connection", async () => {
  // No connection at all, a custom one turned off, and one that only the bot's agents have.
  const cases: ((t: ReturnType<typeof withLead>) => Promise<unknown> | void)[] = [
    () => {},
    (t) => t.server(false),
    (t) => wiki(t, { lead: false, writers: true, reviewers: true }),
  ];
  for (const [i, setup] of cases.entries()) {
    const t = withLead();
    mode(t, "yolo");
    await setup(t);
    await t.say("hello");
    const before = JSON.stringify(started(t));
    expect([i, Object.keys(started(t))]).toEqual([i, ["userServers", "servers"]]);
    for (const m of ["ask", "checker", "yolo", "ask"] as const) {
      t.idle();
      mode(t, m);
      await t.say(`now ${m}`);
      expect([i, m, t.launches.length, JSON.stringify(started(t))]).toEqual([i, m, 1, before]);
    }
    expect([i, t.sends.length]).toEqual([i, 4]);
  }
});

const PIN = { model: "claude-sonnet-5-5", reasoning: "high" } as const;
const TOLD = "A person pinned this bot's agents to Sonnet 5.5, high reasoning: leave `model` and `reasoning` out of `spawn_agent`, and name another only when the person asks for it.";
const AUTO = "This bot's agents are on Auto";

test("a model set for a bot's agents after its lead started reaches the lead at its next turn, in a fresh session that keeps its chat", async () => {
  const t = withLead();
  await t.say("the first thing I said");
  expect(t.systems[0]).toContain(AUTO);

  // Set while the lead sleeps: its session was told it picks each agent's model, so its next turn is one told of the pin.
  t.idle();
  picks(t.hub).set(PROJECT, "agents", PIN);
  await t.say("start an agent on it");
  expect([t.launches.length, t.sends.length]).toEqual([2, 0]);
  expect(t.systems[1]).toContain(TOLD);
  expect(t.systems[1]).not.toContain(AUTO);
  expect(t.launches[1]).toContain("the first thing I said");

  // The same model again, or another for the workspace that this bot's own pick wins over: the session stays.
  t.idle();
  picks(t.hub).set(PROJECT, "agents", PIN);
  picks(t.hub).set(undefined, "agents", { model: "claude-opus-5-5", reasoning: "high" });
  await t.say("and again");
  expect([t.launches.length, t.sends.length]).toEqual([2, 1]);

  // Back to Auto: the lead picks again.
  t.idle();
  picks(t.hub).set(PROJECT, "agents", { auto: true });
  await t.say("you pick now");
  expect([t.launches.length, t.sends.length]).toEqual([3, 1]);
  expect(t.systems[2]).toContain(AUTO);
  // No connection was added: nothing says one was.
  expect(t.activities().filter((label) => label.startsWith("Connected"))).toEqual([]);
});

test("a workspace's model for agents, set after a lead started, reaches a bot that follows it the same way", async () => {
  const t = withLead();
  await t.say("hello");
  t.idle();
  picks(t.hub).set(undefined, "agents", PIN);
  await t.say("start an agent");
  expect(t.launches.length).toBe(2);
  expect(t.systems[1]).toContain(TOLD);
});

test("the lead of a bot with no repo on a one-lead machine is told of its agents' model when a person set one, and nothing on Auto", async () => {
  const t = withLead();
  Object.assign(leadWiring(t.hub).ports, { oneLeadMode: () => true });
  await t.say("hello");
  expect(t.systems[0]).not.toContain(AUTO);
  expect(t.systems[0]).not.toContain("pinned this bot's agents");
  t.idle();
  picks(t.hub).set(PROJECT, "agents", PIN);
  await t.say("start an agent");
  expect(t.launches.length).toBe(2);
  expect(t.systems[1]).toContain(TOLD);
  expect(t.systems[1]).not.toContain("Available review choices");
});
