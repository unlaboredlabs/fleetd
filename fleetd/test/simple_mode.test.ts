import { expect, test } from "bun:test";
import { questionParts } from "../../app/desktop/src/shared/chatQuestions.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import type { ChatHistoryOutput } from "../src/shared/contracts.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

test("Simple is a reversible, per-bot choice that survives node refreshes", async () => {
  const { hub, done } = testHub();
  try {
    const tools = new Registry();
    registerAll(tools);
    const change = (simpleMode: boolean, human = true) => tools.call(hub, caller("operate", human), "project_settings_set", { ...PROJECT, simpleMode });
    const initial = store(hub).projectGet(PROJECT)!;
    const second = { ...initial, projectId: "other" };
    store(hub).projectsUpsertMany(PROJECT.machineId, [initial, second]);
    expect(initial.simpleMode).toBe(false);
    await change(true, false);
    expect(store(hub).projectGet(PROJECT)?.simpleMode).toBe(false);
    await change(true);
    store(hub).projectsUpsertMany(PROJECT.machineId, [initial, { ...second, simpleMode: true }]);
    expect(store(hub).projectGet(PROJECT)).toEqual({ ...initial, simpleMode: true });
    expect(store(hub).projectGet(second)?.simpleMode).toBe(false);
    await change(false);
    expect(store(hub).projectGet(PROJECT)).toEqual(initial);
  } finally {
    done();
  }
});

test("a reply to a plain question leaves a separate choice waiting", () => {
  const { hub, done } = testHub();
  try {
    const thread = chat(hub);
    const milk = thread.add(PROJECT, { author: "lead", text: '```fleetd-block\n{"v":1,"kind":"ask","question":"Add milk?","options":["Yes","No"]}\n```' }).message;
    const day = thread.add(PROJECT, { author: "lead", text: "Which day?" }).message;
    const pending = () => thread.waitingPage(PROJECT, undefined, undefined, 50).messages.map((message) => message.messageId);
    expect(pending()).toEqual([milk.messageId, day.messageId]);
    thread.add(PROJECT, { author: "human", text: "Friday", replyTo: { messageId: day.messageId, part: 0 } });
    expect(pending()).toEqual([milk.messageId]);
    expect(thread.state(PROJECT, false).needsYou).toBe(true);
    thread.add(PROJECT, { author: "human", text: "Yes", replyTo: { messageId: milk.messageId, part: 0 } });
    expect(pending()).toEqual([]);
    expect(thread.state(PROJECT, false).needsYou).toBe(false);
  } finally {
    done();
  }
});

test("answering one plain question leaves the next bubble at its original part", () => {
  const { hub, done } = testHub();
  try {
    const thread = chat(hub);
    const { messageId } = thread.add(PROJECT, { author: "lead", text: "[reply:ask] Which day?\n\n[reply:ask] How many people?" }).message;
    const pending = () => thread.waitingPage(PROJECT, undefined, undefined, 50).messages.flatMap((message) =>
      questionParts(message.text, message.parts).map(({ part }) => [message.messageId, part]));
    expect(pending()).toEqual([[messageId, 0], [messageId, 1]]);
    thread.add(PROJECT, { author: "human", text: "Friday", replyTo: { messageId, part: 0 } });
    expect(pending()).toEqual([[messageId, 1]]);
    expect(thread.state(PROJECT, false).needsYou).toBe(true);
    thread.add(PROJECT, { author: "human", text: "Two", replyTo: { messageId, part: 1 } });
    expect(pending()).toEqual([]);
    expect(thread.state(PROJECT, false).needsYou).toBe(false);
  } finally {
    done();
  }
});

test.each([0, 99])("answering one choice after %i updates keeps the remaining reply targets", (updates) => {
  const { hub, done } = testHub();
  try {
    const thread = chat(hub);
    const choice = (question: string) => '```fleetd-block\n' + JSON.stringify({ v: 1, kind: "ask", question, options: ["Yes", "No"] }) + '\n```';
    const { messageId } = thread.add(PROJECT, { author: "lead", text: [choice("Add milk?"), choice("Add sugar?")].join("\n\n") }).message;
    const pending = () => thread.waitingPage(PROJECT, undefined, undefined, 50).messages.flatMap((message) =>
      questionParts(message.text, message.parts).map(({ part }) => [message.messageId, part]));
    for (let index = 0; index < updates; index++) thread.add(PROJECT, { author: "lead", text: `Update ${index}.` });
    expect(pending()).toEqual([[messageId, 0], [messageId, 1]]);
    thread.add(PROJECT, { author: "human", text: "Yes", replyTo: { messageId, part: 0 } });
    expect(pending()).toEqual([[messageId, 1]]);
    expect(thread.state(PROJECT, false).needsYou).toBe(true);
    const other = thread.add(PROJECT, { author: "lead", text: choice("A biscuit?") }).message;
    for (let index = 0; index < updates; index++) thread.add(PROJECT, { author: "lead", text: `More news ${index}.` });
    expect(pending()).toEqual([[messageId, 1], [other.messageId, 0]]);
    thread.add(PROJECT, { author: "human", text: "No", replyTo: { messageId: other.messageId, part: 0 } });
    expect(pending()).toEqual([[messageId, 1]]);
    expect(thread.state(PROJECT, false).needsYou).toBe(true);
    thread.add(PROJECT, { author: "human", text: "Yes", replyTo: { messageId, part: 1 } });
    expect(pending()).toEqual([]);
    expect(thread.state(PROJECT, false).needsYou).toBe(false);
  } finally {
    done();
  }
});

test("the waiting page includes older questions and approvals beyond the chat state's preview", async () => {
  const { hub, done } = testHub();
  try {
    const tools = new Registry();
    registerAll(tools);
    const read = async (before?: number) => {
      const result = await tools.call(hub, caller("read", true), "chat_history", { projectRef: PROJECT, waiting: true, limit: 20, ...(before && { before }) });
      return (result as { output: ChatHistoryOutput }).output;
    };
    const thread = chat(hub);
    thread.add(PROJECT, { author: "lead", text: "Tea?" });
    thread.add(PROJECT, { author: "human", text: "Yes" });
    const early = thread.add(PROJECT, { author: "lead", text: "Milk?" }).message;
    for (let index = 1; index <= 21; index++) {
      thread.add(PROJECT, { author: "lead", item: { kind: "command_approval", requestId: `Q${index}`, state: "open", machineId: PROJECT.machineId } });
    }
    thread.add(PROJECT, { author: "lead", text: "Sugar?" });
    thread.add(PROJECT, { author: "lead", text: "I found the teapot." });
    const recent = await read();
    expect(recent.messages.at(-1)?.text).toBe("Sugar?");
    expect(recent.moreBefore).toBe(true);
    const older = await read(recent.messages[0]!.seq);
    expect(older.moreBefore).toBe(false);
    expect(older.messages[0]?.messageId).toBe(early.messageId);
    expect([...older.messages, ...recent.messages].filter((message) => message.item)).toHaveLength(21);
    thread.add(PROJECT, { author: "human", text: "Neither" });
    expect((await read()).messages.every((message) => message.item)).toBe(true);
  } finally {
    done();
  }
});
