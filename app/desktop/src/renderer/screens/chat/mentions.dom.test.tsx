// @vitest-environment happy-dom
// End-to-end desktop `@` mentions: typing `@` opens the picker from `chat_mentions` (bots and people who can see this
// bot), keyboard selection inserts an inline mention chip and sends structured `mentions` on `chat_send`, sent bubbles
// render inline mention chips and `"Sent to"` bot links, mirrored replies show their direct sender, and bubbles
// mentioning `me` are subtly marked.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage, ChatSendInput } from "../../src/data/chat-contract";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { ChatScreen } from "./ChatScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const isList = (el: Element): boolean => el.getAttribute("role") === "list";
const proto = HTMLElement.prototype;

let host: HTMLDivElement;
let root: Root | undefined;

beforeAll(async () => {
  await Promise.all([import("../../ui/markdown/MarkdownBody"), import("./MentionPicker"), import("./MentionLine"), import("./BotRelay")]);
});
beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(proto, "clientHeight", {
    configurable: true,
    get: function (this: HTMLElement) {
      return isList(this) ? 2000 : this.dataset["index"] !== undefined ? 60 : 0;
    },
  });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 600 });
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.stubGlobal("fleetd", { platform: "darwin", fixture: null });
});

const SAM = { personId: "P1", name: "Sam Ortiz" };
const PRIYA = { personId: "P2", name: "Priya Nair" };
const BILLING_REF = { machineId: "devbox", projectId: "billing" };

const msg = (seq: number, patch: Partial<ChatMessage>): ChatMessage => ({
  messageId: `m${String(seq)}`,
  projectRef: project,
  seq,
  author: "human",
  state: "final",
  text: "",
  createdAt: AT,
  ...patch,
});

const MESSAGES: ChatMessage[] = [
  msg(1, {
    person: PRIYA,
    text: "Hey @Sam Ortiz, can you check @nobody on the webhook?",
    mentions: [{ kind: "person", personId: SAM.personId, name: SAM.name }],
  }),
  msg(2, {
    person: SAM,
    text: "@Billing please check the webhook payload.",
    mentions: [{ kind: "bot", machineId: BILLING_REF.machineId, projectId: BILLING_REF.projectId, title: "Billing" }],
  }),
  msg(3, { author: "agent", by: "Billing", lead: { handle: "N1" }, text: "Can you check this?" }),
  msg(4, {
    author: "agent",
    by: "Billing",
    text: "Checked — webhook v2 is live on staging.",
    mentionFrom: { machineId: BILLING_REF.machineId, projectId: BILLING_REF.projectId, title: "Billing", messageId: "mb-9" },
  }),
  msg(5, { person: SAM, text: "Check the other webhook too.", mentionFrom: { ...BILLING_REF, title: "Billing", messageId: "mb-10" } }),
];

const setBoxValue = (box: HTMLTextAreaElement, value: string, caret = value.length) => {
  const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  desc?.set?.call(box, value);
  box.setSelectionRange(caret, caret);
  box.dispatchEvent(new Event("input", { bubbles: true }));
};

it("opens the @ picker, inserts inline chips, sends structured mentions, and marks bubbles mentioning you", async () => {
  let sendFrame: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const sentInputs: ChatSendInput[] = [];
  const page = {
    messages: MESSAGES,
    moreBefore: false,
    moreAfter: false,
    state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: MESSAGES.length },
  };
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "chat_send") {
        const i = input as ChatSendInput;
        sentInputs.push(i);
        return Promise.resolve({
          ok: true,
          output: {
            message: msg(6, {
              person: SAM,
              text: i.text,
              clientRequestId: `key:${i.clientRequestId}`,
              mentions: [{ kind: "bot", machineId: BILLING_REF.machineId, projectId: BILLING_REF.projectId, title: "Billing" }],
            }),
          },
        } as never);
      }
      const output =
        tool === "chat_history"
          ? page
          : tool === "hub_info"
            ? { busy: [], me: { ...SAM, role: "member", createdAt: AT } }
            : tool === "chat_mentions"
              ? {
                  bots: [{ machineId: BILLING_REF.machineId, projectId: BILLING_REF.projectId, title: "Billing" }],
                  people: [PRIYA, SAM],
                }
              : tool === "requests_list"
                ? { requests: [] }
                : tool === "skills_list"
                  ? { skills: [] }
                  : {};
      return Promise.resolve({ ok: true, output } as never);
    },
    subscribe: (l) => ((sendFrame = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };

  const layer = createDataLayer(hub);
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <ChatScreen project={project} />
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    const liveFrame = live();
    sendFrame(liveFrame.t === "state" && liveFrame.state.phase === "live" ? { t: "state", state: { ...liveFrame.state, features: ["chat_mentions"] } } : liveFrame);
    sendFrame(snapshot(1));
    layer.chat.open("devbox/storefront");
  });
  await vi.waitFor(() => expect(host.querySelectorAll('[data-entry="message"]').length).toBe(MESSAGES.length));
  // Who `me` is comes with hub_info, which can land after the history: the mark waits for it.
  await vi.waitFor(() => expect(host.querySelector('[data-entry="message"] [data-mentioned]')).not.toBeNull());

  // 1. Teammate bubble mentioning `me` is subtly marked and chips only structured mentions (not plain `@nobody`).
  // Who you are comes from hub_info, which may answer after the messages render.
  await vi.waitFor(() => expect(host.querySelector('[data-entry="message"] [data-mentioned]')).not.toBeNull());
  const rows = [...host.querySelectorAll<HTMLElement>('[data-entry="message"]')];
  expect(rows[0]?.querySelector("[data-mentioned]")).not.toBeNull();
  const row0Chips = [...(rows[0]?.querySelectorAll("[data-mention]") ?? [])].map((el) => el.textContent);
  expect(row0Chips).toEqual(["@Sam Ortiz"]);

  // 2. Sent bubble mentioning a bot shows its `@Billing` chip and a `"Sent to Billing"` link.
  expect(rows[1]?.querySelector('[data-mention="bot"]')?.textContent).toBe("@Billing");
  await vi.waitFor(() => {
    expect(rows[1]?.querySelector("[data-sent-to]")?.textContent).toContain("Sent to");
    expect(rows[1]?.querySelector("[data-sent-to]")?.textContent).toContain("Billing");
  });

  const direct = rows[3]?.querySelector("[data-direct]");
  expect(direct?.textContent).toContain("Direct message");
  expect(direct?.querySelector("a")?.textContent).toBe("Billing");
  expect(direct?.querySelector("a")?.getAttribute("href")).toContain("message=mb-9");
  expect(direct?.querySelector('[data-avatar="bot"]')?.getAttribute("aria-hidden")).toBe("true");
  expect(rows[3]?.querySelector("[data-from]")).toBeNull();
  const relay = rows[2]?.querySelector<HTMLButtonElement>("[data-bot-relay] button[aria-expanded]");
  act(() => relay?.click());
  expect(relay?.getAttribute("aria-expanded")).toBe("true");
  expect(rows[4]?.querySelector("[data-mention-from] a")?.getAttribute("href")).toContain("message=mb-10");
  expect(host.querySelectorAll("[data-direct]")).toHaveLength(1);

  // 4. Typing `@` opens the picker with Bots then People; Enter picks Billing as an inline chip; Enter sends structured data.
  const box = host.querySelector<HTMLTextAreaElement>("[data-composer] textarea");
  if (box === null) throw new Error("expected composer textarea");
  act(() => setBoxValue(box, "Ask @"));
  await vi.waitFor(() => expect(host.querySelector("[data-mention-picker]")).not.toBeNull());
  const optionNames = [...host.querySelectorAll("[data-mention-option]")].map((el) => el.textContent);
  expect(optionNames).toEqual(["Billing", "Priya Nair", "Sam Ortiz"]);

  // Filter to Billing and pick with Enter.
  act(() => setBoxValue(box, "Ask @bi"));
  await vi.waitFor(() => expect(host.querySelectorAll("[data-mention-option]").length).toBe(1));
  act(() => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(box.value).toBe("Ask @Billing ");
  expect(host.querySelector('[data-composer-mention="bot"]')?.textContent).toBe("@Billing");

  // Finish the sentence and send with Enter -> `chat_send` carries structured `mentions`.
  act(() => setBoxValue(box, "Ask @Billing to check retries"));
  act(() => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(sentInputs.length).toBe(1));
  expect(sentInputs[0]?.text).toBe("Ask @Billing to check retries");
  expect(sentInputs[0]?.mentions).toEqual([{ kind: "bot", machineId: BILLING_REF.machineId, projectId: BILLING_REF.projectId }]);
});

it("restores structured mentions and inline chips when clicking Edit on a refused send", async () => {
  let sendFrame: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const sentInputs: ChatSendInput[] = [];
  let failNext = true;
  const page = {
    messages: [],
    moreBefore: false,
    moreAfter: false,
    state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: 0 },
  };
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "chat_send") {
        const i = input as ChatSendInput;
        sentInputs.push(i);
        if (failNext) {
          failNext = false;
          return Promise.resolve({ ok: false, error: { code: "forbidden", message: "Refused" } } as never);
        }
        return Promise.resolve({
          ok: true,
          output: {
            message: msg(1, {
              person: SAM,
              text: i.text,
              clientRequestId: `key:${i.clientRequestId}`,
              mentions: [{ kind: "bot", machineId: BILLING_REF.machineId, projectId: BILLING_REF.projectId, title: "Billing" }],
            }),
          },
        } as never);
      }
      const output =
        tool === "chat_history"
          ? page
          : tool === "hub_info"
            ? { busy: [], me: { ...SAM, role: "member", createdAt: AT } }
            : tool === "chat_mentions"
              ? { bots: [{ machineId: BILLING_REF.machineId, projectId: BILLING_REF.projectId, title: "Billing" }], people: [SAM] }
              : tool === "requests_list"
                ? { requests: [] }
                : tool === "skills_list"
                  ? { skills: [] }
                  : {};
      return Promise.resolve({ ok: true, output } as never);
    },
    subscribe: (l) => ((sendFrame = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };

  const layer = createDataLayer(hub);
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <ChatScreen project={project} />
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    const liveFrame = live();
    sendFrame(liveFrame.t === "state" && liveFrame.state.phase === "live" ? { t: "state", state: { ...liveFrame.state, features: ["chat_mentions"] } } : liveFrame);
    sendFrame(snapshot(1));
    layer.chat.open("devbox/storefront");
  });
  await vi.waitFor(() => expect(host.querySelector("[data-composer] textarea")).not.toBeNull());

  const box = host.querySelector<HTMLTextAreaElement>("[data-composer] textarea");
  if (box === null) throw new Error("expected composer textarea");
  act(() => setBoxValue(box, "@bi"));
  await vi.waitFor(() => expect(host.querySelectorAll("[data-mention-option]").length).toBe(1));
  act(() => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  act(() => setBoxValue(box, "@Billing please deploy"));
  act(() => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  // First send is refused: receipt offers Edit.
  await vi.waitFor(() => expect(host.querySelector('[data-receipt="failed"]')).not.toBeNull());
  const editBtn = [...host.querySelectorAll<HTMLButtonElement>('[data-receipt="failed"] button')].find((b) => b.textContent === "Edit");
  if (editBtn === undefined) throw new Error("expected Edit button on failed receipt");
  act(() => editBtn.click());

  // Words AND inline mention chip are restored, and re-sending preserves structured `mentions`.
  expect(box.value).toBe("@Billing please deploy");
  expect(host.querySelector('[data-composer-mention="bot"]')?.textContent).toBe("@Billing");
  act(() => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(sentInputs.length).toBe(2));
  expect(sentInputs[1]?.mentions).toEqual([{ kind: "bot", machineId: BILLING_REF.machineId, projectId: BILLING_REF.projectId }]);
});
