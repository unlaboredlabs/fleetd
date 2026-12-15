import { expect, it } from "vitest";
import type { Automation, ChatMessage, ProjectChatState } from "./contracts";
import { readWaiting, requestsForMe, showBlock, upcoming } from "./simpleBot";

const projectRef = { machineId: "devbox", projectId: "olive" };
const waiting: ProjectChatState = { projectRef, needsYou: true, lastSeq: 4, leadWorking: false };
const ask: ChatMessage = {
  projectRef, messageId: "ask", author: "lead", text: "No deposit.", state: "final", createdAt: "2026-12-15T12:00:00Z", seq: 4,
  parts: [{ start: 0, end: 11 }, { start: 11, end: 11, block: { v: 1, kind: "ask", question: "Book a table?", options: ["Book it", "No"] } }],
};

it("keeps an unanswered question beside older or off-page requests, never another person's", () => {
  const state: ProjectChatState = { ...waiting, openItems: [
    { kind: "command_approval", messageId: "old" },
    { kind: "secret_request", messageId: "other", for: "someone" },
    { kind: "memory_hold", messageId: "memo", for: "me" },
  ] };
  const lines = requestsForMe(state, [ask], "me");
  expect(lines.map((line) => line.id)).toEqual(["old", "memo", "ask"]);
  expect(lines.at(-1)).toMatchObject({ title: "Book a table?", context: "No deposit.", options: ["Book it", "No"] });
  expect(requestsForMe({ ...waiting, needsYouFor: ["someone"] }, [ask], "me")).toEqual([]);
  expect(requestsForMe(waiting, [ask, { ...ask, author: "human" }], "me")).toEqual([]);
});

it("keeps every waiting question across pages and points each choice at its own bubble", async () => {
  const second = { ...ask, messageId: "second", seq: 6, parts: [...(ask.parts ?? []), ...(ask.parts?.slice(1) ?? [])] };
  const messages = await readWaiting(projectRef, ({ before }) => Promise.resolve({
    ok: true,
    output: { messages: before === 6 ? [ask] : [second], moreBefore: before === undefined, moreAfter: before !== undefined, state: waiting },
  }));
  const lines = requestsForMe(waiting, [second], "me", false, messages);
  expect(lines.map(({ id, part, options }) => [id, part, options?.[0]])).toEqual([["ask", 1, "Book it"], ["second", 1, "Book it"], ["second", 2, "Book it"]]);
  expect(requestsForMe(waiting, [ask], "me", false, [])).toEqual([]);
});

it("hides engineering cards, not questions or files, only while Simple is on", () => {
  const kinds = ["ask", "pr", "agent", "checklist", "file", "diff", "image"];
  expect(kinds.filter((kind) => showBlock(kind, true))).toEqual(["ask", "file", "image"]);
  expect(kinds.filter((kind) => showBlock(kind, false))).toEqual(kinds);
});

it("points to the original secure card for a sign-in or purchase and clears resolved requests", () => {
  const purchase = { ...ask, messageId: "buy", parts: undefined, text: "", item: { kind: "command_approval", state: "open", purchase: { shop: { name: "Luma" }, total: { currency: "GBP", amount: "45" } } } } as unknown as ChatMessage;
  const login = { ...purchase, messageId: "login", item: { kind: "secret_request", state: "open", secureInput: { signIn: {}, site: { name: "Mail" } } } } as unknown as ChatMessage;
  expect(requestsForMe(waiting, [login, purchase], "me")).toEqual([
    { id: "login", title: "Sign in to Mail", action: "Review in chat" },
    { id: "buy", title: "Luma · 45 GBP", action: "Review purchase" },
  ]);
  expect(requestsForMe({ ...waiting, needsYou: false }, [login, purchase], "me")).toEqual([]);
});

it("sorts the next runs and omits completed, paused and engineering watches", () => {
  const first = { name: "Reminder", nextRunAt: "2026-12-15T16:00:00Z" } as Automation;
  const next = { ...first, name: "Calendar", nextRunAt: "2026-12-16T08:00:00Z", schedule: { cron: "0 8 * * *", tz: "UTC" } };
  const list = upcoming([next, { ...first, paused: true }, { ...first, watch: { kind: "main_ci", every: "hour" } }, first, { ...first, doneAt: ask.createdAt }], Date.parse(ask.createdAt));
  expect(list.map(({ entry, repeats }) => [entry.name, repeats])).toEqual([["Reminder", false], ["Calendar", true]]);
});
