// A restarted or switched lead keeps its context (W844): a restart mid-turn marks the person's messages it left
// unanswered and waits (bounded) for the stopped turn's end to be followed; a new session's first state is clean of
// the old session's wake cutoff, which a failed fresh start keeps; the recap keeps whole messages, ids, orders, replies,
// system and approval lines and blocks by their caption; and the lead's state flags open orders idle past 30 minutes.
import { afterEach, expect, test } from "bun:test";
import { run } from "../src/hub/chat/flow.ts";
import { sendRunId } from "../src/hub/executor/ids.ts";
import { executors } from "../src/hub/executor/index.ts";
import { bindInput, chatInput, runInput } from "../src/hub/leads/inputs.ts";
import { leads } from "../src/hub/leads/index.ts";
import { ownAgain } from "../src/hub/leads/own_turn.ts";
import { link } from "../src/hub/link/server.ts";
import type { RunInfo } from "../src/shared/sessions.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { chat } from "../src/hub/chat/index.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import type { ThreadRef } from "../src/shared/contracts.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

/** A hub with a started lead and fake ports: the prompts its leads were launched with. */
async function rig() {
  const t = testHub();
  cleanups.push(() => {
    t.hub.shutdown.abort();
    t.done();
  });
  start(t.hub);
  const prompts: string[] = [];
  const interrupted: string[] = [];
  Object.assign(leadWiring(t.hub).ports, {
    launch: async (_machineId: string, input: { prompt: string }) => {
      prompts.push(input.prompt);
      return `lead-${prompts.length}`;
    },
    send: async () => false,
    interrupt: async (thread: ThreadRef) => void interrupted.push(thread.threadId),
  });
  await leads(t.hub).start(PROJECT);
  return { ...t, prompts, interrupted };
}

/** The lead's thread as its node last reported it. */
function threadIs(t: Awaited<ReturnType<typeof rig>>, status: "idle" | "running" | "interrupted") {
  const { threadId } = leads(t.hub).records.leadGet(PROJECT)!;
  const at = isoMs(t.clock.now());
  store(t.hub).threadUpsert({
    thread: { machineId: PROJECT.machineId, threadId, projectId: PROJECT.projectId, title: "lead", status, headline: "", latestMessageTail: "", lastProgressAt: at, stale: false, asOf: at } as never,
  });
  return threadId;
}

const until = async (what: () => boolean) => {
  for (let i = 0; i < 400 && !what(); i++) await Bun.sleep(5);
  expect(what()).toBe(true);
};

test("Restart lead mid-turn starts the new session once the stopped turn's end was followed, not before", async () => {
  const t = await rig();
  executors(t.hub).views.messages = async () => [];
  executors(t.hub).views.runs = async () => [];
  void run(t.hub);
  await Bun.sleep(20);
  const old = threadIs(t, "running");
  let endedAtLaunch: boolean | undefined;
  const ended = () => events(t.hub).page(0).events.some((e) => e.type === "thread.interrupted" && e.threadId === old);
  const ports = leadWiring(t.hub).ports;
  const launch = ports.launch;
  ports.launch = async (...args) => {
    endedAtLaunch = ended();
    return launch(...args);
  };
  // The node stops the turn a moment after it is asked, as a real one does.
  ports.interrupt = async () => {
    setTimeout(() => {
      threadIs(t, "interrupted");
      events(t.hub).append({ at: isoMs(t.clock.now()), type: "thread.interrupted", machineId: PROJECT.machineId, threadId: old, summary: "" });
    }, 40);
  };
  await leads(t.hub).switchSoon(PROJECT);
  await until(() => t.prompts.length === 2);
  expect(endedAtLaunch).toBe(true);
});

test("a request that waits for its own turn, not sent yet, goes to the fresh session, which is not asked for it twice", async () => {
  const t = await rig();
  const old = { machineId: PROJECT.machineId, threadId: threadIs(t, "idle") };
  const { message } = chat(t.hub).add(PROJECT, { author: "human", text: "email the invoice", person: { personId: "p_ada", name: "Ada" } });
  const request = `chat:${message.messageId}:again:own`;
  bindInput(t.hub, PROJECT, old, sendRunId(old, request), chatInput(message));
  writeQueue(t.hub).firstTurn(old, "Ada's own turn", request);
  const { threadId } = await leads(t.hub).restart(PROJECT);
  const next = { machineId: PROJECT.machineId, threadId };
  expect(t.hub.db.all("SELECT thread_id AS thread, client_request_id AS id, message FROM queued_writes")).toEqual([{ thread: threadId, id: request, message: "Ada's own turn" }]);
  expect(runInput(t.hub, PROJECT, next, sendRunId(next, request))).toEqual(chatInput(message));
  expect(t.prompts.at(-1)).toContain("email the invoice");
  expect(t.prompts.at(-1)).not.toContain("unanswered");
});

/** Ada's request waiting for its own turn on the lead's session `old`; `run` is that turn as the lead's computer has it. */
async function ownRequest(status: "running" | "idle") {
  const t = await rig();
  t.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ada', 'Ada', 'member', 0)");
  const old = { machineId: PROJECT.machineId, threadId: threadIs(t, status) };
  const { message } = chat(t.hub).add(PROJECT, { author: "human", text: "email the invoice", person: { personId: "p_ada", name: "Ada" } });
  const request = `chat:${message.messageId}:again:own`;
  const run = { id: sendRunId(old, request), status: "running", ordinal: 2, queuedAt: isoMs(t.clock.now()) } as RunInfo;
  bindInput(t.hub, PROJECT, old, run.id, chatInput(message));
  executors(t.hub).views.runs = async () => [{ ...run, id: "earlier", status: "completed", ordinal: 1 }, { ...run }];
  executors(t.hub).views.messages = async () => [];
  executors(t.hub).views.actions = async () => [];
  leads(t.hub).settleMs = 5;
  const stop = async () => {
    run.status = "interrupted";
    threadIs(t, "interrupted");
  };
  Object.assign(leadWiring(t.hub).ports, { interrupt: stop, halt: stop, retire: async () => {} });
  const queued = () => t.hub.db.all<{ thread: string; id: string }>("SELECT thread_id AS thread, client_request_id AS id FROM queued_writes ORDER BY write_id");
  return { t, old, message, request, run, stop, queued };
}

test("Restart lead isn't called off by the hub's usage pause when the request waiting for its own turn is on its person's account", async () => {
  const { t, old, message, request, queued } = await ownRequest("running");
  const payers: unknown[] = [];
  const { ports, hooks } = leadWiring(t.hub);
  hooks.usageGate = (_r, _machine, _model, payer) => (payer && "person" in payer && payer.person === "p_ada" ? undefined : "paused");
  const launch = ports.launch;
  ports.launch = async (machine, input, ...rest) => {
    payers.push(input.payer);
    return launch(machine, input, ...rest);
  };
  await leads(t.hub).switchSoon(PROJECT);
  const { threadId } = leads(t.hub).records.leadGet(PROJECT)!;
  expect(threadId).not.toBe(old.threadId);
  expect(payers).toEqual([{ person: "p_ada" }]);
  expect(queued()).toEqual([{ thread: threadId, id: `${request}:2` }]);
  expect(runInput(t.hub, PROJECT, { ...old, threadId }, sendRunId({ ...old, threadId }, `${request}:2`))).toEqual(chatInput(message));
});

test("a request whose turn Restart lead stopped goes to the old session again, as a turn it can run, when the restart is called off", async () => {
  const { t, old, message, request, run, stop, queued } = await ownRequest("running");
  leadWiring(t.hub).ports.interrupt = async () => {
    await stop();
    leadWiring(t.hub).hooks.usageGate = () => "paused";
  };
  const sent: string[] = [];
  const queue = writeQueue(t.hub);
  Object.assign(queue.writer, { isConnected: () => true, sendWith: async (_thread: ThreadRef, _text: string, id: string) => (sent.push(id), { queued: false }) });
  await leads(t.hub).switchSoon(PROJECT);
  await until(() => sent.length > 0);
  expect(leads(t.hub).records.leadGet(PROJECT)!.threadId).toBe(old.threadId);
  // A computer answers a request it knows with the run it has, stopped here: this one is new to it, and still Ada's.
  expect(sent).toEqual([`${request}:2`]);
  expect(sendRunId(old, sent[0]!)).not.toBe(run.id);
  expect(runInput(t.hub, PROJECT, old, sendRunId(old, sent[0]!))).toEqual(chatInput(message));
  await until(() => queued().length === 0);
});

test("nothing queued behind a request that waits for the new session goes ahead of it", async () => {
  const { t, old, request, queued } = await ownRequest("idle");
  const sent: string[] = [];
  const queue = writeQueue(t.hub);
  leads(t.hub).records.leadSwitchSet(PROJECT, "asked");
  Object.assign(queue.writer, { isConnected: () => true, sendWith: async (_thread: ThreadRef, _text: string, id: string) => (sent.push(id), { queued: false }) });
  queue.firstTurn(old, "Ada's own turn", request);
  queue.firstTurn(old, "A later turn", "fleetd-later");
  await Bun.sleep(50);
  expect(sent).toEqual([]);
  leads(t.hub).records.leadSwitchSet(PROJECT, false);
  queue.startFlusher(old.machineId);
  await until(() => queued().length === 0);
  expect(sent).toEqual([request, "fleetd-later"]);
});

test("a model change tried again after a failed launch asks the new session for the request once, in its person's turn", async () => {
  const { t, request, queued } = await ownRequest("running");
  chat(t.hub).add(PROJECT, { author: "lead", text: "On it." });
  leads(t.hub).records.leadSwitchSet(PROJECT, "model");
  Object.assign(link(t.hub), { lacks: () => false });
  const { ports } = leadWiring(t.hub);
  const launch = ports.launch;
  let tries = 0;
  ports.launch = async (...args) => {
    if (++tries === 1) throw new Error("the computer went away");
    return launch(...args);
  };
  await leads(t.hub).switchIfDue(PROJECT);
  expect(tries).toBe(1);
  await leads(t.hub).switchIfDue(PROJECT);
  expect(queued()).toEqual([{ thread: leads(t.hub).records.leadGet(PROJECT)!.threadId, id: `${request}:2` }]);
});

test("a request that reached the old session as it was stopped goes to the new one too, unless a turn ended after it", async () => {
  const { t, old, request, run, queued } = await ownRequest("idle");
  const cut = { ...run, status: "interrupted" as const };
  // An earlier stop's, long done with: a turn completed since.
  expect(ownAgain(t.hub, PROJECT, old, [], [cut, { ...run, id: "later", status: "completed", ordinal: 3 }]).size).toBe(0);
  expect(queued()).toEqual([]);
  expect([...ownAgain(t.hub, PROJECT, old, [], [cut])]).toEqual([run.id]);
  // Read again: it waits already.
  expect([...ownAgain(t.hub, PROJECT, old, [cut], [cut])]).toEqual([run.id]);
  expect(queued()).toEqual([{ thread: old.threadId, id: `${request}:2` }]);
});

test("a request on its second turn on the old session is asked of the next one in its person's turn alone", async () => {
  const { t, old, message, request, run, queued } = await ownRequest("running");
  chat(t.hub).add(PROJECT, { author: "lead", text: "On it." });
  // A restart cut the first turn off and was called off: the request ran again here, and a model change stops that too.
  const second = { ...run, id: sendRunId(old, `${request}:2`), ordinal: 3 };
  run.status = "interrupted";
  bindInput(t.hub, PROJECT, old, second.id, chatInput(message));
  executors(t.hub).views.runs = async () => [{ ...run, id: "earlier", status: "completed", ordinal: 1 }, { ...run }, { ...second }];
  leadWiring(t.hub).ports.halt = async () => {
    second.status = "interrupted";
    threadIs(t, "interrupted");
  };
  leads(t.hub).records.leadSwitchSet(PROJECT, "model");
  Object.assign(link(t.hub), { lacks: () => false });
  await leads(t.hub).switchIfDue(PROJECT);
  const { threadId } = leads(t.hub).records.leadGet(PROJECT)!;
  expect(threadId).not.toBe(old.threadId);
  expect(queued()).toEqual([{ thread: threadId, id: `${request}:3` }]);
});

test("a request that waited for the new session goes out when the restart is called off, whatever else its machine waits for", async () => {
  const { t, old, request } = await ownRequest("idle");
  const sent: string[] = [];
  const queue = writeQueue(t.hub);
  let parked = 0;
  Object.assign(queue.writer, {
    isConnected: (_machine: string, threadId?: string) => threadId === old.threadId,
    awaitLive: (_machine: string, signal: AbortSignal) => new Promise<void>((resolve) => {
      parked += 1;
      signal.addEventListener("abort", () => resolve(), { once: true });
    }),
    sendWith: async (_thread: ThreadRef, _text: string, id: string) => (sent.push(id), { queued: false }),
  });
  leads(t.hub).records.leadSwitchSet(PROJECT, "asked");
  queue.firstTurn(old, "Ada's own turn", request);
  // Another thread's program is logged out there: the queue waits for it.
  queue.firstTurn({ ...old, threadId: "logged-out" }, "Hello", "fleetd-other");
  await until(() => parked > 0);
  await Bun.sleep(20);
  expect(sent).toEqual([]);
  leadWiring(t.hub).hooks.usageGate = () => "paused";
  await leads(t.hub).switchIfDue(PROJECT).catch(() => {});
  await until(() => sent.length > 0);
  expect(sent).toEqual([request]);
});
