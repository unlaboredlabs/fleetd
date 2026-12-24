import { expect, it } from "vitest";
import { openAskParts, selectThread, threadRows, typedOffset, withScreens } from "./chatView";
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

it("keeps a card's field and its answers between the bar and the composer while the keyboard is up", () => {
  const room = { top: 100, end: 400 };
  // Moved off the top by the keyboard and iOS both: back down, the field under the bar.
  expect(typedOffset(0, -300, { field: -60, end: 40 }, room)).toBe(160);
  // Its answers under the composer: up by what they are covered.
  expect(typedOffset(200, -300, { field: 350, end: 460 }, room)).toBe(140);
  // In view already, or as far as the thread goes.
  expect(typedOffset(200, -300, { field: 250, end: 390 }, room)).toBeUndefined();
  expect(typedOffset(-300, -300, { field: 350, end: 460 }, room)).toBeUndefined();
  // Too tall for the room: the field, over its answers.
  expect(typedOffset(500, -300, { field: 150, end: 700 }, room)).toBe(450);
});
