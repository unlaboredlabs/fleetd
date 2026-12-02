// @vitest-environment happy-dom
// A text between this bot's lead and another's shows folded, as a centred label ("Sent to Company") with nothing of the
// text, that opens to the whole text and folds again; and a lead bubble quotes the message of yours it answers, where the hub set one, the
// quote going to that message when pressed.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import type { ChatMessage } from "../../src/data/chat-contract";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { project as PROJECT } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { BubbleActionsContext, type BubbleActions } from "./actions";
import { MessageView } from "./Bubble";
import { answersOf } from "./bubbles";
import { SystemLine } from "./SystemLine";
import { textLabel } from "./systemLines";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const shown: string[] = [];
const actions: BubbleActions = { project: PROJECT, send: () => undefined, reply: () => undefined, show: (id) => shown.push(id) };
const HUB: HubApi = {
  call: () => Promise.resolve({ ok: true, output: {} } as never),
  subscribe: () => () => undefined,
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

beforeEach(() => {
  shown.length = 0;
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const mount = (i: ChatItem) => {
  const row = { kind: "message", key: i.id, item: i, run: true, end: true, head: true, history: false } as const;
  const label = textLabel(i.message);
  // As the chat draws it (ChatList.tsx): a lead text as its label, opening to its bubbles.
  const view = <MessageView row={label === undefined ? row : { ...row, head: false, run: false }} mineLatest={false} />;
  act(() =>
    root.render(
      <DataProvider layer={createDataLayer(HUB)}>
        <TooltipProvider>
          <BubbleActionsContext.Provider value={actions}>
            {label === undefined ? (
              view
            ) : (
              <SystemLine id={i.id} label={label.label} at="9:00 AM" entry="lead-text" wide>
                {view}
              </SystemLine>
            )}
          </BubbleActionsContext.Provider>
        </TooltipProvider>
      </DataProvider>,
    ),
  );
};

const AT = "2026-11-29T09:00:00.000Z";
const TEXT = "Hand-off 1 of 2: the company work is now yours.\n\nFACTS. Registered in Delaware.";
const SENT: ChatMessage = { messageId: "m4", projectRef: PROJECT, seq: 4, author: "agent", state: "final", text: TEXT, createdAt: AT, by: "Lead", lead: { handle: "N4", to: "Company" } };
const sent: ChatItem = {
  id: "m4",
  author: "agent",
  kind: "message",
  text: TEXT,
  at: AT,
  attachments: [],
  state: "sent",
  message: SENT,
};

it("names whom a lead text went to or came from, and nothing else", () => {
  expect(textLabel(SENT)?.label).toBe("Sent to Company");
  expect(textLabel({ ...SENT, by: "Company", lead: { handle: "N5" } })?.label).toBe("Text from Company");
  const { lead: _, ...plain } = SENT;
  expect(textLabel(plain)).toBeUndefined();
});

it("folds a lead text to a label with none of its words, which opens to the whole text and folds again", () => {
  mount(sent);
  const row = host.querySelector<HTMLButtonElement>("[data-system-line] button[aria-expanded]");
  expect(row?.getAttribute("aria-expanded")).toBe("false");
  expect(row?.textContent).toBe("Sent to Company9:00 AM");
  expect(host.textContent).not.toContain("Hand-off");
  expect(host.querySelector("[data-bubble]")).toBeNull();
  expect(host.textContent).not.toContain("FACTS");
  act(() => row?.click());
  expect(row?.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelectorAll("[data-bubble]")).toHaveLength(1);
  expect(host.textContent).toContain("FACTS. Registered in Delaware.");
  act(() => row?.click());
  expect(host.querySelector("[data-bubble]")).toBeNull();
});

it("quotes the message of yours a lead bubble answers, and goes to it when pressed", () => {
  const text = "Merged an hour ago.\n\nCI is green.";
  const message: ChatMessage = {
    messageId: "m9",
    projectRef: PROJECT,
    seq: 9,
    author: "lead",
    state: "final",
    text,
    createdAt: AT,
    parts: [
      { start: 0, end: 19, answers: { messageId: "m6", quote: "is the dates PR merged?" } },
      { start: 21, end: 33 },
    ],
  };
  const reply: ChatItem = {
    id: "m9",
    author: "lead",
    kind: "message",
    text,
    at: AT,
    attachments: [],
    state: "sent",
    message,
  };
  expect(answersOf(reply, "0")).toEqual({ messageId: "m6", quote: "is the dates PR merged?" });
  expect(answersOf(reply, "1")).toBeUndefined();
  mount(reply);
  const quotes = host.querySelectorAll<HTMLButtonElement>("[data-answers]");
  expect(quotes).toHaveLength(1);
  expect(quotes[0]?.textContent).toBe("is the dates PR merged?");
  act(() => quotes[0]?.click());
  expect(shown).toEqual(["m6"]);
  // In a chat more than one person writes in, the hub names the writer: their first name goes before the quote.
  const named: ChatMessage = { ...message, parts: [{ start: 0, end: 19, answers: { by: "Dana", messageId: "m6", quote: "is the dates PR merged?" } }, { start: 21, end: 33 }] };
  mount({ ...reply, message: named });
  expect(host.querySelector("[data-answers]")?.textContent).toBe("Danais the dates PR merged?");
  expect(host.querySelector("[data-answers]")?.getAttribute("aria-label")).toBe("Answering Dana: is the dates PR merged?");
  // A message of one bubble carries it on the message itself.
  const { parts: _, ...whole } = message;
  const one: ChatItem = { ...reply, text: "Merged.", message: { ...whole, text: "Merged.", answers: { messageId: "m6", quote: "is the dates PR merged?" } } };
  expect(answersOf(one, "0")?.messageId).toBe("m6");
});
