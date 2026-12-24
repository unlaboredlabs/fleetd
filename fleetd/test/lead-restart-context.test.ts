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
