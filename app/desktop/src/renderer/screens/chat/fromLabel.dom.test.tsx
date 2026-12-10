// @vitest-environment happy-dom
// Texts between bots' leads render as just the centred quiet "Message to/from" label until clicked to expand in place,
// clearly apart from ordinary lead bubbles; an agent or integration message still shows its FromLabel over an ordinary
// bubble. (Texts back to back with one bot group into one line: systemLines.test.ts.)
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../src/data/chat-contract";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { ChatScreen } from "./ChatScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

// happy-dom has no layout: the list is 2000 px tall and every row 40 px, so every row renders.
const isList = (el: Element): boolean => el.getAttribute("role") === "list";
const proto = HTMLElement.prototype;

let host: HTMLDivElement;
let root: Root | undefined;
beforeAll(async () => {
  await import("../../ui/markdown/MarkdownBody");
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
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: function (this: HTMLElement) { return isList(this) ? 2000 : this.dataset["index"] !== undefined ? 40 : 0; } });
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

const msg = (seq: number, patch: Partial<ChatMessage>): ChatMessage => ({
  messageId: `m${String(seq)}`,
  projectRef: project,
  seq,
  author: "agent",
  state: "final",
  text: `message ${String(seq)}`,
  createdAt: AT,
  ...patch,
});
const MESSAGES = [
  msg(1, { by: "Shop", lead: { handle: "N1" }, text: "Heads up: the webhook changed shape." }),
  msg(2, { by: "Billing", lead: { handle: "N2" }, text: "Your checkout test pins the old one." }),
  msg(3, { author: "lead", text: "Thanks, updating the fixture." }),
  msg(4, { by: "storefront", lead: { handle: "N3", reply: "N2", to: "Shop" }, text: "Done: checkout reads the new shape." }),
  msg(5, { by: "sandbox-watch", text: "The sandbox is back to normal." }),
];

const mount = async () => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const page = { messages: MESSAGES, moreBefore: false, moreAfter: false, state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: MESSAGES.length } };
  const hub: HubApi = {
    call: (tool) => {
      const output = tool === "chat_history" ? page : tool === "hub_info" ? { busy: [] } : tool === "requests_list" ? { requests: [] } : {};
      return Promise.resolve({ ok: true, output } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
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
    send(live());
    send(snapshot(1));
    layer.chat.open("devbox/storefront");
  });
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
  await vi.waitFor(() => expect(host.querySelectorAll('[data-entry="message"]').length).toBe(MESSAGES.length));
};

it("renders bot-to-bot texts as collapsible relay rows with both bots and keeps FromLabel for non-lead agents", async () => {
  await mount();
  const rows = [...host.querySelectorAll<HTMLElement>('[data-entry="message"]')].map((el) => {
    const relay = el.querySelector<HTMLElement>("[data-bot-relay]");
    if (relay !== null) {
      const btn = relay.querySelector<HTMLButtonElement>("button[aria-expanded]");
      return `relay:${relay.getAttribute("data-bot-relay") ?? ""} ${btn?.getAttribute("aria-label") ?? ""} [${btn?.getAttribute("aria-expanded") ?? ""}]`;
    }
    const label = el.querySelector("[data-from]");
    const words = [...el.querySelectorAll('[data-bubble="text"]')].map((b) => b.textContent.trim()).join(" | ");
    return `${label === null ? "-" : `${label.getAttribute("data-from") ?? ""} ${label.textContent}`}: ${words}`;
  });
  expect(rows).toEqual([
    "relay:from Message from Shop [false]",
    "relay:from Message from Billing [false]",
    "-: Thanks, updating the fixture.",
    "relay:to Message to Shop [false]",
    "from Message fromsandbox-watch: The sandbox is back to normal.",
  ]);
  // Collapsed shows only the label (no preview text); clicking expands it in place and clicking again collapses.
  const firstRelay = host.querySelector<HTMLElement>('[data-bot-relay="from"]');
  const toggle = firstRelay?.querySelector<HTMLButtonElement>("button[aria-expanded]");
  expect(firstRelay?.textContent).not.toContain("Heads up: the webhook changed shape.");
  expect(toggle).not.toBeNull();
  act(() => {
    toggle?.click();
  });
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(firstRelay?.textContent).toContain("Heads up: the webhook changed shape.");
  act(() => {
    toggle?.click();
  });
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(firstRelay?.textContent).not.toContain("Heads up: the webhook changed shape.");
});
