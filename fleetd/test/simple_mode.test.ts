import { expect, test } from "bun:test";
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
