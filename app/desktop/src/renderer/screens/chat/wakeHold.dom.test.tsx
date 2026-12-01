// @vitest-environment happy-dom
// The bot in the reply's place never blinks and never moves the chat (shared/wakeHold.ts): the lead's own turns show
// no bot; your message brings its slot at once and the bot in it SHOW_AFTER_MS on; once shown it stays MIN_SHOWN_MS;
// it holds its place through a quiet turn until the hub asks the lead again; the reply takes its place; and
// "Writing… N words" counts on in place, never rising in again for each word.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Activity } from "../../../shared/contracts";
import { MIN_SHOWN_MS, SHOW_AFTER_MS } from "../../../shared/wakeHold";
import type { HubApi } from "../../src/data/queries";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { event, live, liveLane, project, snapshot } from "../../src/data/fixtures.test-util";
import { leadLaneId } from "../../src/data/selectors";
import { projectKey } from "../../src/data/store";
import { AppFrame, TopBar } from "../../ui/layout/Layout";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { ChatScreen } from "./ChatScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

let root: Root | undefined;
const host = document.createElement("div");
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.restoreAllMocks();
});

// happy-dom has no layout: the list's scroller is 600 px tall and each row 50 px, so every row renders.
const layout = () => {
  const heightOf = (el: Element) => (el.getAttribute("role") === "list" ? 600 : el instanceof HTMLElement && el.dataset["index"] !== undefined ? 50 : 0);
  const proto = HTMLElement.prototype;
  const realRect = proto.getBoundingClientRect.bind(proto);
  vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const h = heightOf(this);
    return h ? new DOMRect(0, 0, 400, h) : realRect.call(this);
  });
  vi.spyOn(proto, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return heightOf(this);
  });
};

const T0 = Date.now() - 60_000;
const ago = (ms: number) => new Date(T0 + ms).toISOString();
const message = (seq: number, author: "human" | "lead" | "system", text: string, state = "final", createdAt = ago(seq * 1000), endsWait?: true) => ({
  messageId: `m${String(seq)}`,
  projectRef: project,
  seq,
  author,
  state,
  text,
  createdAt,
  ...(endsWait ? { endsWait } : {}),
});
const ANSWERED = [message(1, "human", "Is the receipts fix out?"), message(2, "lead", "Yes, #84 merged at 9:12.")];
const flush = async () => {
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};
const pass = (ms: number) => act(() => new Promise((done) => setTimeout(done, ms)));

/** A chat whose newest message is `messages`' last, its lead at work or not. */
const mount = async (messages: readonly unknown[], chatState: Record<string, unknown> = {}) => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const answers: Readonly<Record<string, unknown>> = {
    status_get: { rows: [{ projectRef: project, title: "storefront", asOf: ago(0), agentsRunning: 0, state: "working" }] },
    orders_board: { orders: [] },
    chat_history: { messages, moreBefore: false, moreAfter: false, state: { projectRef: project, needsYou: false, lastSeq: messages.length, ...chatState } },
  };
  const hub: HubApi = {
    call: (tool) => Promise.resolve({ ok: true, output: answers[tool] ?? {} } as never),
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  layer.chat.open(projectKey(project));
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <AppFrame topBar={<TopBar />}>
            <ChatScreen project={project} />
          </AppFrame>
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await flush();
  let seq = messages.length + 1;
  const n = {
    lead: async (activity: Activity | undefined) => {
      const lane = activity === undefined ? liveLane(leadLaneId(project), "idle") : liveLane(leadLaneId(project), "working", { activity: { activity, since: ago(0) } });
      act(() => send({ t: "live", frame: { at: new Date().toISOString(), full: true, lanes: [lane] } }));
      await flush();
    },
    working: async (on: boolean) => {
      act(() => send(event(seq++, "chat.waiting", { projectRef: project, needsYou: false, leadWorking: on, lastSeq: messages.length, ...(on ? {} : { leadIdleAt: new Date().toISOString() }) })));
      await flush();
    },
    say: async (m: ReturnType<typeof message>) => {
      act(() => send(event(seq++, "chat.message", { projectRef: project, messageId: m.messageId, seq: m.seq, author: m.author, state: m.state, message: m })));
      await flush();
    },
  };
  return n;
};

const wake = () => host.querySelector<HTMLElement>("[data-wake]");

it("the lead's own turn, an agent's news it reads and ends quietly, shows no bot in the chat", async () => {
  layout();
  const n = await mount(ANSWERED);
  await n.working(true);
  await n.lead({ kind: "thinking" });
  await pass(SHOW_AFTER_MS + 100);
  expect(wake()).toBeNull();
  await n.lead({ kind: "read", path: "src/a.ts" });
  await pass(SHOW_AFTER_MS + 100);
  expect(wake()).toBeNull();
  await n.working(false);
  await n.lead(undefined);
  expect(wake()).toBeNull();
});

it("your message brings the bot's slot at once, the bot in it a moment on, and the reply takes its place", async () => {
  layout();
  const n = await mount(ANSWERED);
  await n.say(message(3, "human", "Why is checkout slow on phones?", "final", new Date().toISOString()));
  // The slot, empty, comes with your message: the two move the chat once.
  expect(wake()?.dataset["wake"]).toBe("slot");
  await n.working(true);
  await n.lead({ kind: "thinking" });
  expect(wake()?.dataset["wake"]).toBe("slot");
  await pass(SHOW_AFTER_MS + 100);
  expect(wake()?.dataset["wake"]).toBe("thinking");
  // The reply lands: the bot goes in the same render, and the lead working on after it shows no bot.
  await n.say(message(4, "lead", "The photos load at full size on phones.", "final", new Date().toISOString()));
  expect(wake()).toBeNull();
  expect(host.textContent).toContain("The photos load at full size on phones.");
  await n.lead({ kind: "read", path: "src/checkout/photos.ts" });
  await pass(SHOW_AFTER_MS + 100);
  expect(wake()).toBeNull();
});

it("a reply quicker than the delay lands with no bot before it", async () => {
  layout();
  const n = await mount(ANSWERED);
  await n.say(message(3, "human", "Thanks!", "final", new Date().toISOString()));
  await n.working(true);
  await n.lead({ kind: "thinking" });
  await pass(SHOW_AFTER_MS / 4);
  expect(wake()?.dataset["wake"]).toBe("slot");
  await n.say(message(4, "lead", "Any time.", "final", new Date().toISOString()));
  expect(wake()).toBeNull();
  await pass(SHOW_AFTER_MS);
  expect(wake()).toBeNull();
});

// A turn that ends quietly on your message (no reply, or only `(quiet)`): the hub asks the lead again a few seconds on
// (hub chat/unanswered.ts). The bot holds your message's place through the gap: it never goes, giving its slot back,
// only to come again alone with the next turn.
it("through a quiet turn on your message the bot holds its place until the hub's ask again, and its reply takes it", async () => {
  layout();
  const n = await mount(ANSWERED);
  await n.say(message(3, "human", "Why is checkout slow on phones?", "final", new Date().toISOString()));
  await n.working(true);
  await n.lead({ kind: "thinking" });
  await pass(SHOW_AFTER_MS + MIN_SHOWN_MS + 100);
  const bot = wake();
  expect(bot?.dataset["wake"]).toBe("thinking");
  // In that turn the lead saves a memory, a line of fleetd's that answers nothing ("Remembered: …"), then ends with no
  // reply.
  await n.say(message(4, "system", "Remembered: checkout photos load at full size.", "final", new Date().toISOString()));
  expect(wake()).toBe(bot);
  await n.working(false);
  await n.lead(undefined);
  for (const ms of [50, MIN_SHOWN_MS + 200]) {
    await pass(ms);
    expect(wake(), `${String(ms)} ms after the quiet end`).toBe(bot);
    expect(wake()?.dataset["wake"]).toBe("thinking");
  }
  // The hub's ask again: the same bot, never a slot of its own coming back.
  await n.working(true);
  await n.lead({ kind: "thinking" });
  expect(wake()).toBe(bot);
  await pass(SHOW_AFTER_MS + 100);
  expect(wake()).toBe(bot);
  await n.say(message(5, "lead", "The photos load at full size on phones.", "final", new Date().toISOString()));
  expect(wake()).toBeNull();
});

it("once shown, the bot stays its least time after the hub says the lead ended without replying, then goes", async () => {
  layout();
  const n = await mount(ANSWERED);
  await n.say(message(3, "human", "Stop that writer.", "final", new Date().toISOString()));
  await n.working(true);
  await n.lead({ kind: "thinking" });
  await pass(SHOW_AFTER_MS + 50);
  expect(wake()?.dataset["wake"]).toBe("thinking");
  // The turn ends with no reply a moment after the bot showed, and the hub says so in the chat at once: it stays, as
  // it last was, its least time.
  await n.working(false);
  await n.lead(undefined);
  await n.say(message(4, "system", "The lead ended its turn without replying to your message. Write again if you still need an answer.", "final", new Date().toISOString(), true));
  expect(wake()?.dataset["wake"]).toBe("thinking");
  await pass(MIN_SHOWN_MS / 2);
  expect(wake()?.dataset["wake"]).toBe("thinking");
  await pass(MIN_SHOWN_MS / 2 + 100);
  expect(wake()).toBeNull();
});

// "When it writes 'Writing x words' it starts to flash": each count was a new line rising in over the last.
it("'Writing… N words' counts on in place: one line, never rising in again for each word", async () => {
  layout();
  const n = await mount([...ANSWERED, message(3, "human", "Write up the plan.", "final", new Date().toISOString())], { leadWorking: true });
  await n.say(message(4, "lead", "", "streaming", new Date().toISOString()));
  await n.lead({ kind: "writing", words: 5 });
  await pass(500);
  expect(wake()?.dataset["wake"]).toBe("writing");
  const line = [...(wake()?.querySelectorAll("span") ?? [])].find((el) => el.textContent === "Writing… 5 words" && el.children.length > 0);
  expect(line).toBeDefined();
  for (const words of [12, 30, 61]) {
    await n.lead({ kind: "writing", words });
    expect(line?.isConnected).toBe(true);
    expect(line?.textContent).toBe(`Writing… ${String(words)} words`);
    // No old count leaving beside it.
    expect(wake()?.querySelector("[data-leaving]")).toBeNull();
  }
});
