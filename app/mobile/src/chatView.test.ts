import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { bubbles, openAskParts, selectThread, threadRows, withScreens } from "./chatView";
import { chatItems, emptyChat, type ChatItem, type ChatMessage } from "./desktop";

it.each(["10:01", "10:03"])("updates the streaming reply without losing a changed ask, unread marker or screen at %s", (time) => {
  const ask: ChatMessage = {
    messageId: "ask", projectRef: { machineId: "devbox", projectId: "shop" }, seq: 1,
    author: "lead", text: "Which?", state: "final", createdAt: "2026-10-28T10:00:00Z",
    parts: [{ start: 0, end: 6, block: { v: 1, kind: "ask", question: "Which?", options: ["Yes", "No"] } }],
  };
  const reply: ChatMessage = { ...ask, messageId: "reply", seq: 2, state: "streaming", parts: [], text: "A", createdAt: "2026-10-28T10:02:00Z" };
  const screens = [{ id: "live", at: `2026-10-28T${time}:00Z` }];
  const select = selectThread(undefined, 1, "owner", screens, false);
  const check = (items: readonly ChatItem[]) => {
    const actual = select(items);
    expect(actual.newestFirst).toEqual(withScreens(threadRows(items, undefined, 1, {}, "owner"), screens, false).reverse());
    expect(actual.openAsks).toEqual(openAskParts(items));
    expect(actual.linksReports).toBe(items.some((item) => item.author !== "human" && item.text.includes("artifact:")));
    return actual;
  };
  const [question, stream] = chatItems({ ...emptyChat, messages: [ask, reply] }, []);
  const before = check([question!, stream!]);
  const longer = { ...stream!, text: "Answer" };
  const after = check([question!, longer]);
  expect(after.arrivalItems).toBe(before.arrivalItems);
  expect(after.newestFirst.at(-1)).toBe(before.newestFirst.at(-1));
  expect(before.newestFirst.find((row) => row.t === "item")).toMatchObject({ item: { text: "A" } });
  expect(after.openAsks.get("ask")).toEqual(new Set([0]));
  check([question!, { ...longer, text: "[Results](artifact:results)" }]);
  check([question!, longer]);
  check([{ ...question!, text: "artifact:earlier" }, longer]);
  check([{ ...question!, author: "human", text: "artifact:earlier" }, longer]);
  const dismissed = { ...question!, message: { ...ask, parts: [] } };
  expect(check([dismissed, longer]).openAsks.size).toBe(0);
  const final = [dismissed, { ...longer, state: "sent" as const }];
  expect(check(final).arrivalItems).toBe(final);
});

it("shows an ask for a service as its Connect button until it is connected, and choices whole", () => {
  const ask = (part: object) => {
    const block = { v: 1, kind: "ask", question: "To mail your report", connect: "google" };
    const text = "ask";
    return bubbles({ text, message: { parts: [{ start: 0, end: 3, block, ...part }] } } as never)[0];
  };
  expect(ask({})).toMatchObject({ kind: "ask", connect: "google" });
  expect(ask({ dismissed: true, connected: true })).toMatchObject({ connect: "google", connected: true });
  // The choices' buttons grow with their words, in the chat and on the bot's page.
  const source = (file: string) => readFileSync(path.join(import.meta.dirname, file), "utf8");
  expect(source("screens/Chat.tsx")).toMatch(/bubble\.options\.map\([^]{0,120}\bwrap\b/u);
  expect(source("screens/manage/SimpleInfo.tsx")).not.toContain("numberOfLines");
});
