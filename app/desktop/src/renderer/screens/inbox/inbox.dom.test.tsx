// @vitest-environment happy-dom
// An answer given in the inbox reaches the hub once, whatever the link does and even after Undo or a restart of the app;
// the next question opens by itself only while nobody types; and the switch in Settings is there only where it is served.
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { ChatMessage, InboxItem } from "../../../shared/contracts";
import { project, snapshot } from "../../src/data/fixtures.test-util";
import { emptyChat, openWindow, pageItem, type ChatItem } from "../../src/data/chat";
import { selectChat } from "../../src/data/selectors";
import { createDataLayer, type DataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { RowView } from "../chat/ChatList";
import { draftsOf } from "../chat/drafts";
import { UiProvider } from "../../ui";
import * as notifications from "../../ui/primitives/Toast";
import { click, domRoot, fakeHub } from "../dom.test-util";
import { General } from "../settings/General";
import { Inbox } from "./inbox";
import { about, ItemView } from "./ItemView";
import { useKeys } from "./keys";
import { inboxView, useResumeInbox, withoutReplies } from "./on";
import { lineOf } from "./words";

vi.hoisted(() =>
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    app: { presence: () => Promise.resolve(false) },
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
  }),
);

const dom = domRoot();
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame", "cancelAnimationFrame"] }));
afterEach(() => {
  inboxView.setState({ view: undefined });
  window.localStorage.clear();
  vi.useRealTimers();
});

const KEY = "devbox/storefront";
const ask = (id: string, minute: number): InboxItem => ({ id, kind: "question", at: `2026-12-28T10:0${String(minute)}:00Z`, text: `${id}?`, messageId: id, part: 0 });
const cut = { ok: false, error: { code: "disconnected", message: "" } } as const;
const later = () => ({ ok: true, output: { held: { text: "", until: new Date(Date.now() + 7000).toISOString() } } }) as const;

const up = (hub: ReturnType<typeof fakeHub>, features: string[]) => {
  hub.push({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, me: "sam", features } });
  hub.push(snapshot(1));
};

/** An inbox with two questions, on a hub whose answers `say` gives. */
const inboxOn = async (say: (tool: string) => unknown) => {
  const hub = fakeHub((tool) => Promise.resolve(say(tool)) as never);
  const layer: DataLayer = createDataLayer(hub.hub);
  layer.start();
  up(hub, []);
  await vi.advanceTimersByTimeAsync(100);
  const inbox = new Inbox(layer, KEY, project);
  inbox.feed([ask("one", 2), ask("two", 1)], 0);
  const sent = () => hub.calls.filter((c) => c.tool.startsWith("inbox_")).map((c) => [c.tool, (c.input as { clientRequestId?: string }).clientRequestId]);
  return { inbox, layer, sent };
};

it("sends an answer again under the same id after the link broke, and Undo brings the words back", async () => {
  const says = [cut, later()];
  const { inbox, layer, sent } = await inboxOn((tool) => (tool === "inbox_answer" ? says.shift() : { ok: true, output: {} }));
  inbox.answer("one", { text: "my words", own: true });
  expect(inbox.entry("one")?.state).toBe("held");
  await vi.advanceTimersByTimeAsync(600);
  expect(sent()).toHaveLength(2);
  expect(new Set(sent().map(([, id]) => id)).size).toBe(1);
  inbox.undo("one");
  await vi.advanceTimersByTimeAsync(1);
  expect(sent().at(-1)?.[0]).toBe("inbox_undo");
  expect(inbox.entry("one")?.state).toBe("waiting");
  expect(draftsOf(layer).get(inbox.draftKey("one")).text).toBe("my words");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sent()).toHaveLength(3);
});

it("gives an answer the hub never confirmed again after a restart, under the same id", async () => {
  const before = await inboxOn(() => cut);
  before.inbox.answer("one", { text: "Yes" });
  await vi.advanceTimersByTimeAsync(1);
  const after = await inboxOn(() => later());
  await vi.advanceTimersByTimeAsync(1);
  expect(after.inbox.entry("one")?.said?.text).toBe("Yes");
  expect(after.sent()).toEqual([before.sent()[0]]);
});

it("undoes only the answer on screen, also after the list refreshed and a second window answered", async () => {
  const { inbox, sent, layer } = await inboxOn((tool) => (tool === "inbox_answer" ? later() : { ok: true, output: {} }));
  inbox.answer("one", { text: "First" });
  await vi.advanceTimersByTimeAsync(1);
  const first = sent()[0]?.[1] as string;
  const held = (text: string, clientRequestId?: string) => ({
    ...ask("one", 2),
    held: { text, until: new Date(Date.now() + 7000).toISOString(), ...(clientRequestId === undefined ? {} : { clientRequestId }) },
  });
  inbox.feed([held("First", first)], 1);
  expect(inbox.undoLast()).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent().at(-1)).toEqual(["inbox_undo", first]);
  expect(inbox.now().count).toBe(1);
  inbox.answer("one", { text: "Second" });
  await vi.advanceTimersByTimeAsync(1);
  expect(sent().at(-1)?.[1]).not.toBe(first);
  inbox.feed([held("Other window", "other")], 2);
  expect(inbox.undoLast()).toBe(false);
  inbox.undo("one");
  await vi.advanceTimersByTimeAsync(1);
  expect(sent().at(-1)).toEqual(["inbox_undo", "other"]);
  expect(draftsOf(layer).get(inbox.draftKey("one")).text).toBe("Other window");
  inbox.feed([held("")], 3);
  expect(inbox.entry("one")?.undoId).toBeUndefined();
  inbox.undo("one");
  expect(sent()).toHaveLength(4);
});

it("opens the next one by itself, unless the person goes on typing", async () => {
  const { inbox } = await inboxOn(() => later());
  inbox.toggle();
  expect(inboxView.getState().view?.id).toBe("one");
  inbox.answer("one", { text: "Yes" });
  await vi.advanceTimersByTimeAsync(700);
  expect(inboxView.getState().view?.id).toBe("two");
  inbox.undo("one");
  expect(inboxView.getState().view?.id).toBe("one");
  inbox.answer("one", { text: "Yes" });
  inbox.stay();
  await vi.advanceTimersByTimeAsync(3000);
  expect(inboxView.getState().view?.id).toBe("one");
});

it("keeps a second window’s pending answer through a send and a reload", async () => {
  const first = await inboxOn(() => cut);
  const second = await inboxOn(() => later());
  first.inbox.answer("one", { text: "First" });
  second.inbox.dismiss("two");
  await vi.advanceTimersByTimeAsync(1);
  const again = await inboxOn(() => later());
  await vi.advanceTimersByTimeAsync(1);
  expect(again.sent()).toEqual([first.sent()[0]]);
});

it("follows a remote answer, cancels on Undo, and keeps new arrivals out from under the pointer", async () => {
  const { inbox } = await inboxOn(() => later());
  const one = ask("one", 2);
  const two = ask("two", 1);
  const three = ask("three", 3);
  inbox.toggle();
  inbox.hover(true);
  inbox.feed([one, two, three], 1);
  expect(inbox.now().rows.map((r) => r.id)).toEqual(["one", "two"]);
  inbox.hover(false);
  expect(inbox.now().rows.map((r) => r.id)).toEqual(["three", "one", "two"]);
  const held = { ...one, held: { text: "Yes", until: new Date(Date.now() + 7000).toISOString() } };
  inbox.feed([held, two, three], 2);
  inbox.feed([one, two, three], 3);
  await vi.advanceTimersByTimeAsync(800);
  expect(inboxView.getState().view?.id).toBe("one");
  inbox.feed([held, two, three], 4);
  await vi.advanceTimersByTimeAsync(800);
  expect(inboxView.getState().view?.id).toBe("two");
});

it("shows a question with what led to it and what was said about it since", () => {
  const said = (id: string, author: "human" | "lead", text: string, more: object = {}) => ({ id, author, text, message: more }) as unknown as ChatItem;
  const chat = [
    said("other", "lead", "Blue or red?"),
    said("ready", "lead", "Two designs."),
    said("q", "lead", "Which one?"),
    said("talk", "human", "how is the weather"),
    said("sunny", "lead", "Sunny."),
    said("mine", "human", "> Which one?\n\nWhat does it cost?"),
    said("cost", "lead", "Nothing."),
    said("answer", "human", "The first", { inbox: true, replyTo: { messageId: "q" } }),
  ];
  const ids = (items: readonly ChatItem[]) => items.map((i) => i.id).join(" ");
  expect(ids(about(chat, "q", "Which one?", new Set(["other"])))).toBe("ready q mine cost");
  expect(ids(withoutReplies(chat))).toBe("other ready q talk sunny mine cost");
  expect(withoutReplies(chat.slice(0, 7))).toHaveLength(7);
  expect(lineOf({ text: "Which one?", line: "Two designs." })).toBe("Two designs. Which one?");
  expect(lineOf({ text: "Which one?", line: "Two designs.", job: { title: "Pricing" } as never })).toBe("Which one?");
});

it("has a switch in Settings only where the hub has an inbox, and turns it on at once", async () => {
  vi.useRealTimers();
  const open = async (features: string[]) => {
    const hub = fakeHub((tool) => Promise.resolve({ ok: true, output: tool === "inbox_set" ? { on: true } : {} }) as never);
    const layer = createDataLayer(hub.hub);
    layer.start();
    up(hub, features);
    await dom.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <General />
        </DataProvider>
      </UiProvider>,
    );
    return { hub, toggle: () => dom.host.querySelector<HTMLElement>('[role="switch"][aria-label="Inbox"]') ?? [...dom.host.querySelectorAll<HTMLElement>('[role="switch"]')].at(-1) };
  };
  await open([]);
  expect(dom.host.textContent).not.toContain("Experimental");
  const { hub, toggle } = await open(["inbox"]);
  expect(dom.host.textContent).toContain("Experimental");
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  await click(toggle() as HTMLElement);
  expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  expect(hub.calls.filter((c) => c.tool.startsWith("inbox_"))).toEqual([{ tool: "inbox_set", input: { on: true } }]);
});

it.each(["offline", "disconnected"])("keeps a replacement when the first answer never reached the hub (%s)", async (code) => {
  const says = [{ ok: false, error: { code, message: "" } }, later()];
  const { inbox, sent } = await inboxOn((tool) => tool === "inbox_undo" ? { ok: false, error: { code: "invalid", reason: "sent" } } : says.shift());
  inbox.answer("one", { text: "First" });
  await vi.advanceTimersByTimeAsync(1);
  inbox.undo("one");
  inbox.answer("one", { text: "Instead", own: true });
  await vi.advanceTimersByTimeAsync(600);
  const answers = sent().filter(([t]) => t === "inbox_answer");
  expect(answers).toHaveLength(2);
  expect(answers[1]?.[1]).not.toBe(answers[0]?.[1]);
  expect(inbox.entry("one")?.said?.text).toBe("Instead");
});

it("doesn't turn a draft answer into a chat message when another window answers first", async () => {
  const { inbox, layer } = await inboxOn(() => later());
  inbox.toggle();
  const aim = inboxView.getState().view?.aim;
  if (aim === undefined) throw new Error("Missing open question");
  const drafts = draftsOf(layer);
  drafts.type(aim.draftKey, "Tomorrow");
  inbox.feed([{ ...ask("one", 2), held: later().output.held }, ask("two", 1)], 1);
  expect(aim.answers("Tomorrow")).toBe("closed");
  expect(drafts.get(aim.draftKey).text).toBe("Tomorrow");
  drafts.type(aim.draftKey, "");
  drafts.type(aim.draftKey, "A new thought");
  expect(aim.answers("A new thought")).toBeUndefined();
});

it("resumes unsent answers at hub startup without opening their bot", async () => {
  const before = await inboxOn(() => cut);
  before.inbox.answer("one", { text: "Yes" });
  await vi.advanceTimersByTimeAsync(1);
  const hub = fakeHub(() => Promise.resolve(later()));
  const layer = createDataLayer(hub.hub);
  layer.start();
  up(hub, ["inbox"]);
  function Watch() {
    useResumeInbox();
    return null;
  }
  await dom.render(<DataProvider layer={layer}><Watch /></DataProvider>);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(10);
  expect(hub.calls.filter((c) => c.tool === "inbox_answer")).toMatchObject([{ input: { projectRef: project, clientRequestId: before.sent()[0]?.[1] } }]);
});

it("opens the list first on narrow screens and returns to it from a question", async () => {
  const { inbox } = await inboxOn(() => later());
  inbox.toggle(true);
  expect(inboxView.getState().view?.list).toBe(true);
  inbox.show("two", true);
  expect(inboxView.getState().view?.list).toBe(false);
  inbox.backToList();
  expect(inboxView.getState().view?.list).toBe(true);
  expect(inboxView.getState().view?.id).toBe("two");
});

it("keeps follow-ups with their exact question and part across a gap in history", () => {
  const said = (id: string, author: "human" | "lead", text: string, more: object = {}) => ({ id, author, text, ...more }) as ChatItem;
  const history = [
    said("m1", "lead", "Which?"),
    said("m2", "lead", "Which?"),
    said("m3", "human", "> Which?\n\nCost?", { message: { replyTo: { messageId: "m2", part: 0 } } }),
    said("m4", "lead", "Wrong job"),
    said("legacy", "human", "> Which?\n\nAmbiguous"),
  ];
  const live = [
    said("m5", "human", "> Which?\n\nCost?", { clientRequestId: "follow-m1.1-abc" }),
    said("m6", "lead", "Right job"),
    said("m7", "lead", "Another reply", { message: { addressed: ["m3"] } }),
  ];
  expect(about(history, "m1", "Which?", new Set(["m2"]), 0, live).map((i) => i.id)).toEqual(["m1"]);
  expect(about(history, "m1", "Which?", new Set(["m2"]), 1, live).map((i) => i.id)).toEqual(["m1", "m5", "m6"]);
});

it("keeps keyboard Undo for the last dismissal after returning to chat", async () => {
  const { inbox, sent } = await inboxOn((tool) => tool === "inbox_answer" ? later() : { ok: true, output: {} });
  function Keys() {
    useKeys(inbox, inbox.open);
    return <div data-composer=""><textarea /></div>;
  }
  inbox.feed([{ ...ask("one", 2), kind: "failure" }], 1);
  inbox.toggle();
  inbox.dismiss("one");
  await vi.advanceTimersByTimeAsync(3000);
  expect(inbox.open).toBe(false);
  await dom.render(<Keys />);
  const box = dom.host.querySelector("textarea");
  if (box === null) throw new Error("Missing composer");
  const undo = () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
  box.value = "draft";
  expect(undo()).toBe(true);
  box.value = "";
  expect(undo()).toBe(false);
  expect(sent().at(-1)?.[0]).toBe("inbox_undo");
});

it.each([false, true])("only reports a late Undo as sent if the hub had accepted the request (accepted: %s)", async (accepted) => {
  const notice = vi.spyOn(notifications, "toast").mockReturnValue(() => undefined);
  onTestFinished(() => notice.mockRestore());
  const { inbox, sent } = await inboxOn((tool) => {
    if (tool === "inbox_undo") return { ok: false, error: { code: "invalid", reason: "sent", message: "Too late" } };
    return accepted ? later() : { ok: false, error: { code: "offline", message: "" } };
  });
  inbox.answer("one", { text: "Monday" });
  await vi.advanceTimersByTimeAsync(1);
  inbox.undo("one");
  await vi.advanceTimersByTimeAsync(600);
  expect(sent()[1]).toEqual(["inbox_undo", sent()[0]?.[1]]);
  if (accepted) expect(notice).toHaveBeenCalledWith(expect.objectContaining({ title: "Already sent" }));
  else {
    expect(inbox.entry("one")?.state).toBe("waiting");
    expect(notice).not.toHaveBeenCalled();
  }
});

it("undoes the offline answer another tab restored before retrying with the replacement", async () => {
  const calls = [{ ok: false, error: { code: "offline", message: "" } }, { ok: true, output: {} }, later()];
  const first = await inboxOn(() => calls.shift());
  first.inbox.answer("one", { text: "Monday" });
  await vi.advanceTimersByTimeAsync(1);
  const other = await inboxOn(() => later());
  await vi.advanceTimersByTimeAsync(1);
  expect(other.sent()).toEqual(first.sent());
  const clientRequestId = other.sent()[0]?.[1] as string;
  first.inbox.feed([{ ...ask("one", 2), held: { ...later().output.held, text: "Monday", clientRequestId } }], 1);
  first.inbox.undo("one");
  first.inbox.answer("one", { text: "Tuesday" });
  await vi.advanceTimersByTimeAsync(600);
  expect(first.sent()[1]).toEqual(["inbox_undo", clientRequestId]);
  expect(first.sent()[2]).toEqual(["inbox_answer", expect.any(String)]);
  expect(first.inbox.entry("one")?.said?.text).toBe("Tuesday");
});

const message = (seq: number, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  messageId: `m${String(seq)}`, projectRef: project, seq, author: "lead", state: "final", text, createdAt: new Date().toISOString(), ...extra,
});

it("leaves out updates explicitly addressed to nobody while a follow-up waits", () => {
  const items = [
    message(1, "Which?"),
    message(2, "Cost?", { author: "human", clientRequestId: "key:follow-m1.0-abc" }),
    message(3, "Other job finished", { addressed: [] }),
    message(4, "Two pounds", { addressed: ["m2"] }),
  ].map(pageItem);
  expect(about(items, "m1", "Which?", new Set()).map((i) => i.id)).toEqual(["m1", "m2", "m4"]);
});

it("shows the live exchange in an inbox opened over a distant search hit", async () => {
  const { inbox, layer } = await inboxOn(() => later());
  inbox.toggle();
  const view = inboxView.getState().view;
  const question = message(1, "one?", { messageId: "one" });
  const follow = message(210, "Cost?", { author: "human", clientRequestId: "key:follow-one.0-abc" });
  const reply = message(211, "Two pounds", { addressed: ["m210"] });
  layer.store.setState({
    chats: { [KEY]: { ...emptyChat, loaded: true, messages: [follow, reply] } },
    chatWindows: { [KEY]: openWindow("one", { messages: [question], moreBefore: false, moreAfter: true }) },
  });
  const chat = selectChat(KEY)(layer.store.getState());
  if (view === undefined || chat === undefined) throw new Error("Missing open question");
  expect(chat.items.map((i) => i.id)).toEqual(["one"]);
  await dom.render(
    <DataProvider layer={layer}>
      <UiProvider>
        <ItemView RowView={RowView} view={view} active input={{ ...chat, nowMs: Date.now() }} actions={{ project, send: vi.fn(), show: vi.fn(), reply: vi.fn() }} />
      </UiProvider>
    </DataProvider>,
  );
  expect(dom.host.textContent).toContain("Cost?");
  expect(dom.host.textContent).toContain("Two pounds");
});
