// @vitest-environment happy-dom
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

const setBoxValue = (box: HTMLTextAreaElement, value: string, caret = value.length) => {
  const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  desc?.set?.call(box, value);
  box.setSelectionRange(caret, caret);
  box.dispatchEvent(new Event("input", { bubbles: true }));
};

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

it("reads who @ can name as the box gets the focus, so the first @ lists them without a call", async () => {
  let frame: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const asked: string[] = [];
  const page = { messages: [], moreBefore: false, moreAfter: false, state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: 0 } };
  const hub: HubApi = {
    call: (tool) => {
      asked.push(tool);
      const output = tool === "chat_history" ? page : tool === "hub_info" ? { busy: [], me: { ...SAM, role: "member", createdAt: AT } } : tool === "chat_mentions" ? { bots: [{ ...BILLING_REF, title: "Billing" }], people: [SAM] } : {};
      return Promise.resolve({ ok: true, output } as never);
    },
    subscribe: (fn) => {
      frame = fn;
      return () => undefined;
    },
    resync: () => Promise.resolve(),
    chat: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    retryNow: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const settled = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  root = createRoot(host);
  act(() => root?.render(<DataProvider layer={layer}><TooltipProvider><ChatScreen project={project} /></TooltipProvider></DataProvider>));
  await settled();
  const box = host.querySelector("textarea");
  if (box === null) throw new Error("no box");
  // Focused as the chat opened, before the connection was up: nothing to ask yet.
  act(() => box.focus());
  expect(asked).not.toContain("chat_mentions");
  act(() => {
    frame(live(["chat_mentions"]));
    frame(snapshot(1));
  });
  await settled();
  const reads = () => asked.filter((tool) => tool === "chat_mentions").length;
  expect(reads()).toBe(1);
  act(() => box.blur());
  act(() => box.focus());
  await settled();
  expect(reads()).toBe(1);
  act(() => setBoxValue(box, "@"));
  // In the frame after the key, with no answer to wait for.
  await act(() => Promise.resolve());
  expect(document.body.textContent).toContain("Billing");
  expect(reads()).toBe(1);
});
