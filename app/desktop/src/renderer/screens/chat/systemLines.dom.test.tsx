// @vitest-environment happy-dom
// The chat's lines that aren't messages, as the chat draws them (SystemLine.tsx): folded by default, a centred label
// that says what the line is and nothing of its content, with no chevron; pressed, it opens to its content with Undo,
// and pressed again it folds. A run of them with nothing between is one line of labels, one per kind, each opening
// only its own content.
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
const calls: Array<{ tool: string; input: unknown }> = [];
beforeAll(async () => {
  await import("../../ui/markdown/MarkdownBody");
});
beforeEach(() => {
  calls.length = 0;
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
  author: "system",
  state: "final",
  text: `message ${String(seq)}`,
  createdAt: AT,
  ...patch,
});
const RULE = "Never re-record what is in the snapshot.";
const MESSAGES = [
  msg(1, { author: "human", text: "never re-record the snapshot" }),
  msg(2, { text: `Remembered: ${RULE}`, remembered: { scope: "project", text: RULE } }),
  msg(3, { author: "lead", text: "Saved the rule." }),
  msg(4, { text: "Remembered for every bot: Keep answers short.", remembered: { scope: "user", text: "Keep answers short." } }),
  msg(5, { text: "Added the repo api", setupChanged: { kind: "repo_added", names: ["api"] } }),
  msg(6, { text: "Saved a new skill, restore-fixtures", skillSaved: { name: "restore-fixtures", version: 1, created: true, why: "how to restore the recorded orders" } }),
  msg(7, { author: "lead", text: "Done: short answers, and the api repo." }),
];

const mount = async () => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const page = { messages: MESSAGES, moreBefore: false, moreAfter: false, state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: MESSAGES.length } };
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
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
  await vi.waitFor(() => expect(host.querySelectorAll("[data-system-line]").length).toBe(2));
};

const lines = () => [...host.querySelectorAll<HTMLElement>("[data-system-line]")];
/** A system line's labels, by their words (the time beside them aside). */
const labels = (line: HTMLElement) => [...line.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")];
const words = (b: HTMLButtonElement) => b.firstElementChild?.textContent ?? "";
const label = (name: string) => {
  const b = lines()
    .flatMap(labels)
    .find((l) => words(l) === name);
  if (b === undefined) throw new Error(`no label "${name}"`);
  return b;
};
const press = (b: HTMLButtonElement) => act(() => b.click());

it("shows each line folded: a label saying what it is, nothing of its content, no chevron", async () => {
  await mount();
  const [single, run] = lines();
  expect(single?.dataset["entry"]).toBe("event");
  expect(labels(single as HTMLElement).map(words)).toEqual(["Remembered"]);
  expect(host.textContent).not.toContain(RULE);
  expect(host.textContent).not.toContain("Keep answers short.");
  expect(host.textContent).not.toContain("restore-fixtures");
  for (const line of lines()) {
    expect(line.querySelector("svg")).toBeNull();
    for (const b of labels(line)) expect(b.getAttribute("aria-expanded")).toBe("false");
  }
  // Undo and the rest wait inside: folded, a line is only its labels.
  expect(host.querySelector("[data-system-line] button:not([aria-expanded])")).toBeNull();
  expect(run?.dataset["entry"]).toBe("fold");
  // The bubbles stay as they are.
  expect(host.querySelectorAll('[data-entry="message"]').length).toBe(3);
});

it("opens a line to its content with Undo when pressed, and folds it again when pressed again", async () => {
  await mount();
  const remembered = label("Remembered");
  press(remembered);
  expect(remembered.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).toContain(RULE);
  const undo = [...(lines()[0]?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Undo");
  expect(undo).toBeDefined();
  act(() => undo?.click());
  expect(calls.find((c) => c.tool === "memory_undo")?.input).toMatchObject({ messageId: "m2" });
  press(remembered);
  expect(remembered.getAttribute("aria-expanded")).toBe("false");
  expect(host.textContent).not.toContain(RULE);
});

it("folds a run of lines into one line of labels, one per kind, each opening only its own", async () => {
  await mount();
  const run = lines()[1] as HTMLElement;
  expect(labels(run).map(words)).toEqual(["Remembered for every bot", "Repo added", "Skill saved"]);
  const repo = label("Repo added");
  press(repo);
  expect(run.textContent).toContain("api");
  expect(run.textContent).not.toContain("Keep answers short.");
  expect(run.textContent).not.toContain("restore-fixtures");
  // Another part opens in its place: one at a time, under the one line.
  const skill = label("Skill saved");
  press(skill);
  expect(repo.getAttribute("aria-expanded")).toBe("false");
  expect(skill.getAttribute("aria-expanded")).toBe("true");
  expect(run.textContent).toContain("restore-fixtures");
  expect(run.textContent).not.toContain("api");
  press(skill);
  expect(labels(run).every((b) => b.getAttribute("aria-expanded") === "false")).toBe(true);
  expect(run.textContent).not.toContain("restore-fixtures");
});
