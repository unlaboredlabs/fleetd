// @vitest-environment happy-dom
// An answer given in the inbox reaches the hub once, whatever the link does and even after Undo or a restart of the app;
// the next question opens by itself only while nobody types; and the switch in Settings is there only where it is served.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InboxItem } from "../../../shared/contracts";
import { project, snapshot } from "../../src/data/fixtures.test-util";
import type { ChatItem } from "../../src/data/chat";
import { createDataLayer, type DataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { draftsOf } from "../chat/drafts";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub } from "../dom.test-util";
import { General } from "../settings/General";
import { Inbox } from "./inbox";
import { about } from "./ItemView";
import { inboxView, withoutReplies } from "./on";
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
