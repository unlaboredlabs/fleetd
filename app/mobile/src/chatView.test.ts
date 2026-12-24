import { expect, it } from "vitest";
import { chatStarters, openAskParts, selectThread, threadRows, withScreens } from "./chatView";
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

it("offers a coder's questions only for a bot with a remote repo out of Simple view", () => {
  const shop = { repoId: "shop", name: "shop", path: "/home/l/shop", checkout: { machineId: "devbox", projectId: "shop" }, repoKey: "github.com/acme/shop" };
  const { repoKey: _, ...folder } = shop;
  expect(chatStarters({ repos: [shop] })).toContain("What failed in CI?");
  for (const bot of [undefined, { repos: [] }, { repos: [folder] }, { repos: [shop], simpleMode: true }])
    expect(chatStarters(bot)).toEqual(["Draft a launch checklist", "Remind me every Friday to plan my week", "Help me plan a project"]);
});
