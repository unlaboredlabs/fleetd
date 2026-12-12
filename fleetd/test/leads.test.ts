// The leads area's reads (`lead_state`), and what a fresh lead session is told of the chat before it.
import { expect, test } from "bun:test";
import { chat } from "../src/hub/chat/index.ts";
import { leads, STARTED_AGAIN, STARTED_AGAIN_UNANSWERED } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

test("a message to a lead whose thread is gone starts it fresh, however recently that thread moved", async () => {
  const { hub, clock, done } = testHub();
  start(hub);
  const prompts: string[] = [];
  Object.assign(leadWiring(hub).ports, {
    launch: async (_machineId: string, input: { prompt: string }) => {
      prompts.push(input.prompt);
      return `lead-${prompts.length}`;
    },
    send: async () => false,
  });
  await leads(hub).start(PROJECT);
  const at = isoMs(clock.now());
  const { threadId } = leads(hub).records.leadGet(PROJECT)!;
  const thread = (stale: boolean) =>
    store(hub).threadUpsert({
      thread: { machineId: PROJECT.machineId, threadId, projectId: PROJECT.projectId, title: "lead", status: "idle", headline: "", latestMessageTail: "", lastProgressAt: at, stale, asOf: at } as never,
    });
  thread(false);
  expect(await leads(hub).freshIfDue(PROJECT, "Human: continue")).toBeUndefined();
  // The devbox was rebuilt: its node's snapshot no longer has the lead's session.
  thread(true);
  expect(leads(hub).get(PROJECT)?.state).toBe("stopped");
  const fresh = await leads(hub).freshIfDue(PROJECT, "Human: continue");
  expect(fresh?.threadId).toBe("lead-2");
  expect(prompts[1]).toContain("Human: continue");
  // A wake follows its recent chat: it never says nothing new waits.
  expect(prompts[1]).not.toContain(STARTED_AGAIN);
  hub.shutdown.abort();
  done();
});

test("a lead restarted fresh starts on the chat it carries on, not on the digest alone", async () => {
  const { hub, done } = testHub();
  start(hub);
  const prompts: string[] = [];
  Object.assign(leadWiring(hub).ports, {
    launch: async (_machineId: string, input: { prompt: string }) => {
      prompts.push(input.prompt);
      return `lead-${prompts.length}`;
    },
    send: async () => false,
  });
  await leads(hub).start(PROJECT);
  expect(prompts[0]).not.toContain("## Recent chat");
  // Older chats kept memory changes as system lines. Only project lines belong in the shared recap.
  const shared = { scope: "project" as const, text: "Shared bot rule" };
  const personal = { scope: "user" as const, person: "p_aaaaaaaa", text: "Synthetic preference" };
  chat(hub).add(PROJECT, { author: "system", text: shared.text, remembered: shared });
  chat(hub).add(PROJECT, { author: "system", text: personal.text, remembered: personal });
  chat(hub).add(PROJECT, { author: "system", text: "Mixed refresh", memoryRefreshed: { items: [shared, personal] } });
  chat(hub).add(PROJECT, { author: "human", text: "is the docs page gone?" });
  await leads(hub).restart(PROJECT);
  expect(prompts[1]).toContain(shared.text);
  expect(prompts[1]!.includes(personal.text)).toBe(false);
  expect(prompts[1]!.includes("Mixed refresh")).toBe(false);
  expect(prompts[1]).toMatch(/^Human \([^)]*; unanswered\): is the docs page gone\?$/m);
  // No answer followed it: the new session is told to answer it, not that it was handled.
  expect(prompts[1]!.trimEnd().endsWith(`is the docs page gone?\n\n${STARTED_AGAIN_UNANSWERED}`)).toBe(true);
  hub.shutdown.abort();
  done();
});


test("a lead restarted after a reply marked only for an earlier message carries the newer one as unanswered, and no older one", async () => {
  const { hub, done } = testHub();
  start(hub);
  const prompts: string[] = [];
  Object.assign(leadWiring(hub).ports, {
    launch: async (_machineId: string, input: { prompt: string }) => {
      prompts.push(input.prompt);
      return `lead-${prompts.length}`;
    },
    send: async () => false,
  });
  await leads(hub).start(PROJECT);
  const c = chat(hub);
  const older = c.add(PROJECT, { author: "human", text: "please add timings" }).message;
  c.add(PROJECT, { author: "lead", text: `[${older.messageId}] Timings added.` });
  const a = c.add(PROJECT, { author: "human", text: "is option one worth it?" }).message;
  c.add(PROJECT, { author: "human", text: "separate problem: the docs build is red" });
  const reply = c.add(PROJECT, { author: "lead", text: `[${a.messageId}] Option one is worth it.` }).message;
  expect(reply.addressed).toEqual([a.messageId]);
  expect(reply.text).toBe("Option one is worth it.");
  await leads(hub).restart(PROJECT);
  const open = prompts[1]!.split("\n").filter((l) => l.includes("; unanswered)"));
  expect(open).toEqual([expect.stringMatching(/: separate problem: the docs build is red$/)]);
  expect(prompts[1]!.trimEnd().endsWith(STARTED_AGAIN_UNANSWERED)).toBe(true);
  hub.shutdown.abort();
  done();
});

test("two replies in a row marked only for the earlier message leave the newer one unanswered through each restart, until a reply names it", async () => {
  const { hub, done } = testHub();
  start(hub);
  const prompts: string[] = [];
  Object.assign(leadWiring(hub).ports, {
    launch: async (_machineId: string, input: { prompt: string }) => {
      prompts.push(input.prompt);
      return `lead-${prompts.length}`;
    },
    send: async () => false,
  });
  await leads(hub).start(PROJECT);
  const c = chat(hub);
  const older = c.add(PROJECT, { author: "human", text: "please add timings" }).message;
  c.add(PROJECT, { author: "lead", text: `[${older.messageId}] Timings added.` });
  const a = c.add(PROJECT, { author: "human", text: "is option one worth it?" }).message;
  const b = c.add(PROJECT, { author: "human", text: "separate problem: the docs build is red" }).message;
  c.add(PROJECT, { author: "lead", text: `[${a.messageId}] Option one is worth it.` });
  c.add(PROJECT, { author: "lead", text: `[${a.messageId}] One more detail on option one.` });
  const open = (prompt: string) => prompt.split("\n").filter((l) => l.includes("; unanswered)"));
  await leads(hub).restart(PROJECT);
  await leads(hub).restart(PROJECT);
  for (const prompt of prompts.slice(1)) {
    expect(open(prompt)).toEqual([expect.stringMatching(/: separate problem: the docs build is red$/)]);
    expect(prompt.trimEnd().endsWith(STARTED_AGAIN_UNANSWERED)).toBe(true);
  }
  c.add(PROJECT, { author: "lead", text: `[${b.messageId}] The docs build is green again.` });
  await leads(hub).restart(PROJECT);
  expect(open(prompts[3]!)).toEqual([]);
  expect(prompts[3]!.trimEnd().endsWith(STARTED_AGAIN)).toBe(true);
  hub.shutdown.abort();
  done();
});

test("a lead restarted after a reply naming only the earlier message, with a paragraph of its own, and a check-in offer carries the newer one as unanswered", async () => {
  const { hub, done } = testHub();
  start(hub);
  const prompts: string[] = [];
  Object.assign(leadWiring(hub).ports, {
    launch: async (_machineId: string, input: { prompt: string }) => {
      prompts.push(input.prompt);
      return `lead-${prompts.length}`;
    },
    send: async () => false,
  });
  await leads(hub).start(PROJECT);
  const c = chat(hub);
  const older = c.add(PROJECT, { author: "human", text: "please add timings" }).message;
  c.add(PROJECT, { author: "lead", text: `[${older.messageId}] Timings added.` });
  const a = c.add(PROJECT, { author: "human", text: "is the build green?" }).message;
  c.add(PROJECT, { author: "human", text: "separate: the docs link is broken" });
  const reply = c.add(PROJECT, { author: "lead", text: `[${a.messageId}] Build is green.\n\nAll 12 tests passed.` }).message;
  expect(reply.addressed).toEqual([a.messageId]);
  const offer = c.add(PROJECT, { author: "lead", text: "Still working on this. Want a check-in?", source: "checkin:run-1" }).message;
  expect(offer.addressed).toEqual([]);
  await leads(hub).restart(PROJECT);
  const open = prompts[1]!.split("\n").filter((l) => l.includes("; unanswered)"));
  expect(open).toEqual([expect.stringMatching(/: separate: the docs link is broken$/)]);
  expect(prompts[1]!.trimEnd().endsWith(STARTED_AGAIN_UNANSWERED)).toBe(true);
  hub.shutdown.abort();
  done();
});
