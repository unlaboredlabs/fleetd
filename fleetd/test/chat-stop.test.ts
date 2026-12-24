// A person's Stop in a chat others write in too: it is over for who pressed it, goes on for the others, and stays in the
// chat with the name. One the bot's computer never confirmed says so instead.
import { expect, test } from "bun:test";
import type { Trigger } from "../src/hub/api/lead_lines.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { auditLog } from "../src/hub/audit/store.ts";
import { run } from "../src/hub/chat/flow.ts";
import { dueAskOf } from "../src/hub/chat/unanswered.ts";
import { chat } from "../src/hub/chat/index.ts";
import { isAsk, setFact } from "../src/hub/chat/asks.ts";
import { isChatVisible, visibleChatSql } from "../src/hub/chat/rules.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { bindInput, chatInput } from "../src/hub/leads/inputs.ts";
import { ownTurn } from "../src/hub/leads/own_turn.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isChatVisible as isVisibleInApps } from "../../app/desktop/src/shared/chatActivity.ts";
import type { ThreadMessage } from "../src/shared/sessions.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { nodeTurn } from "./lead-input.ts";

const THREAD = { ...PROJECT, threadId: "lead-1" };
const ADA = { personId: "ada", name: "Ada" };
const MAX = { personId: "max", name: "Max" };
const NOT_STOPPED = "Couldn't stop it, it's still working.";

/** Ada's and Max's bot, its lead's computer answering an interrupt as `interrupt` does. */
async function rig(interrupt: () => Promise<unknown> = async () => ({ kind: "done" })) {
  const t = testHub();
  const { hub, clock } = t;
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('ada', 'Ada', 'admin', 1), ('max', 'Max', 'member', 2)");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: THREAD.threadId, startedAt: "2026-11-08T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const said: ThreadMessage[] = [];
  executors(hub).views.messages = async () => said;
  executors(hub).views.runs = async () => [];
  executors(hub).call = async (_machine, op) => {
    expect(op).toBe("interrupt");
    return (await interrupt()) as never;
  };
  const wakes: Trigger[] = [];
  leads(hub).wakes.trigger = (r, trigger) => {
    wakes.push(trigger);
    const due = isAsk(trigger) ? dueAskOf(hub, r, false) : undefined;
    if (due) setFact(hub, r, due.ids, "asked");
  };
  void run(hub);
  await Bun.sleep(20);
  const at = () => new Date((clock.ms += 1000)).toISOString();
  const event = (type: "thread.started" | "thread.completed" | "thread.interrupted") => events(hub).append({ at: at(), type, machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD.threadId, summary: type });
  const status = (is: "idle" | "running") => store(hub).threadUpsert({ thread: { ...THREAD, status: is, model: "claude-opus-5-5", lastProgressAt: at() } as never });
  const ends = async (type: "thread.completed" | "thread.interrupted") => {
    status("idle");
    event(type);
    await Bun.sleep(60);
  };
  const asks = (person: typeof ADA, text: string) => {
    at();
    return chat(hub).add(PROJECT, { author: "human", person, text, delivery: "turn" }).message.messageId;
  };
  const lead = (text: string) => said.push({ id: `a${said.length}`, role: "assistant", text, createdAt: at() });
  const tools = new Registry();
  registerAll(tools);
  const call = async (key: ReturnType<typeof caller>, tool: string, input: Record<string, unknown>) => {
    const out = (await tools.call(hub, key, tool, input)) as { output?: any; error?: { kind: string; error?: Error; message?: string } };
    if (out.error) throw new Error(out.error.error?.message ?? out.error.message ?? out.error.kind);
    return out.output;
  };
  const press = (person: typeof ADA, tool: "chat_stop" | "project_stop" = "chat_stop") => call(caller("operate", true, person), tool, { projectRef: PROJECT, ...(tool === "chat_stop" ? { clientRequestId: "stop" } : {}) });
  /** The chat's own lines, as a person sees them after a reload. */
  const kept = async () => ((await call(caller("read"), "chat_history", { projectRef: PROJECT })).messages as { author: string; text: string }[]).filter((m) => m.author === "system").map((m) => m.text);
  const logged = () => auditLog(hub).list({ kind: "bot.stopped" }).events.map((e) => [e.actor.name, e.outcome]);
  const activity = () => events(hub).page(0).events.filter((e) => e.type === "chat.activity").map((e) => e.data as { label: string; endsWait?: true; tone?: string });
  const stopped = (id: string) => chat(hub).byId(id)?.turnStopped === true;
  event("thread.started");
  status("running");
  return { ...t, wakes, asks, lead, ends, press, kept, logged, activity, stopped };
}

test("Max's Stop ends what Max asked and not what Ada did, whose request the lead is given again by itself", async () => {
  const k = await rig();
  try {
    const ada = k.asks(ADA, "Write the price list");
    const max = k.asks(MAX, "Rename every page");
    // The turn had written nothing yet.
    expect((await k.press(MAX)).stopped).toBe(true);
    expect(await k.kept()).toEqual(["Max stopped it"]);
    // The status that goes with it has the same words, so the apps show them once.
    expect(k.activity().at(-1)).toMatchObject({ kind: "stop", label: "Max stopped it", endsWait: true });
    expect(k.logged()).toEqual([["Max", "ok"]]);
    await k.ends("thread.interrupted");
    expect([ada, max].map(k.stopped)).toEqual([false, true]);
    expect(k.wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining(`[${ada}]`) }]);
    expect(JSON.stringify(k.wakes)).not.toContain(max);
    k.lead(`[${ada}] The price list is written.`);
    await k.ends("thread.completed");
    // Max's stays over, also once Ada has the answer.
    expect(k.wakes).toHaveLength(1);
    expect(k.stopped(max)).toBe(true);
    expect(await k.kept()).toEqual(["Max stopped it"]);
  } finally {
    k.done();
  }
});

test("a turn queued for the messages that joined the stopped one goes when others press Stop, asked once, and not when their writer does", async () => {
  for (const presser of [MAX, ADA]) {
    const k = await rig();
    try {
      const { hub } = k;
      executors(hub).isConnected = () => false;
      const said = [k.asks(ADA, "Email the price list"), k.asks(ADA, "And the terms")].map((id) => chat(hub).byId(id)!);
      bindInput(hub, PROJECT, THREAD, "wake", { kind: "background" });
      bindInput(hub, PROJECT, THREAD, "joined", chatInput(...said));
      nodeTurn(hub, THREAD, ["wake", "joined"]);
      expect(ownTurn(hub, PROJECT, THREAD.threadId)?.message).toContain("began as background work");
      const queued = () => hub.db.all("SELECT client_request_id AS id FROM queued_writes");
      const own = [{ id: `chat:${said[1]!.messageId}:again:own` }];
      expect(queued()).toEqual(own);
      expect((await k.press(presser)).stopped).toBe(true);
      // The queued turn answers both, so neither is asked again beside it.
      expect(k.wakes).toEqual([]);
      expect(queued()).toEqual(presser === MAX ? own : []);
      expect(said.map((m) => k.stopped(m.messageId))).toEqual(presser === MAX ? [false, false] : [true, true]);
    } finally {
      k.done();
    }
  }
});

test("project_stop keeps the same line and spares the others' requests too", async () => {
  const k = await rig();
  try {
    const ada = k.asks(ADA, "Write the price list");
    k.asks(MAX, "Rename every page");
    await k.press(MAX, "project_stop");
    expect(await k.kept()).toEqual(["Max stopped it"]);
    expect(k.stopped(ada)).toBe(false);
    expect(k.wakes).toHaveLength(1);
  } finally {
    k.done();
  }
});

test("a Stop the computer doesn't confirm is an error that says so, keeps saying so in the chat, and stops nobody's request", async () => {
  const k = await rig(async () => {
    throw new Error("the agent did not stop");
  });
  try {
    const asked = [k.asks(ADA, "Write the price list"), k.asks(MAX, "Rename every page")];
    await expect(k.press(MAX)).rejects.toThrow(NOT_STOPPED);
    expect(await k.kept()).toEqual(["Max pressed Stop, but it's still working"]);
    expect(k.activity()).toEqual([expect.objectContaining({ label: "Max pressed Stop, but it's still working", tone: "warning" })]);
    expect(k.activity()[0]!.endsWait).toBeUndefined();
    expect(asked.map(k.stopped)).toEqual([false, false]);
    // It went on to its end: nothing says it was stopped.
    k.lead(`[${asked[0]}] Written. [${asked[1]}] Renamed.`);
    await k.ends("thread.completed");
    expect(await k.kept()).toEqual(["Max pressed Stop, but it's still working"]);
  } finally {
    k.done();
  }
});

test("a turn that ends stopped after its computer was slow to say so is stopped like any other", async () => {
  const k = await rig(async () => {
    throw new Error("the machine didn't answer");
  });
  try {
    const ada = k.asks(ADA, "Write the price list");
    const max = k.asks(MAX, "Rename every page");
    await expect(k.press(MAX)).rejects.toThrow(NOT_STOPPED);
    await k.ends("thread.interrupted");
    expect(await k.kept()).toEqual(["Max pressed Stop, but it's still working", "Max stopped it"]);
    expect(k.logged()).toEqual([["Max", "ok"], ["Max", "failed"]]);
    expect([ada, max].map(k.stopped)).toEqual([false, true]);
    expect(k.wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining(`[${ada}]`) }]);
    expect(k.activity().at(-1)).toMatchObject({ kind: "stop", endsWait: true });
  } finally {
    k.done();
  }
});

test("the line of a Stop shows, by the row's SQL as by the rule and the apps'", async () => {
  const k = await rig();
  try {
    for (const message of [{ author: "system" as const, stop: true as const }, { author: "system" as const }]) {
      const { v } = k.hub.db.conn.query<{ v: number }, [string]>(`SELECT ${visibleChatSql("d")} AS v FROM (SELECT ?1 AS d)`).get(JSON.stringify(message))!;
      const shows = "stop" in message;
      expect([isChatVisible(message), isVisibleInApps(message), v === 1]).toEqual([shows, shows, shows]);
    }
  } finally {
    k.done();
  }
});
