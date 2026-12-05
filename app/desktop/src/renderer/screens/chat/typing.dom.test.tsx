// @vitest-environment happy-dom
// Typing renders the composer and nothing else: not the chat's list, its bubbles, the lead's turn line or the screen
// around them. A key that renders more than the box does work the animations wait for (W95).
import { renders } from "../../ui/lib/renders.test-util";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { AT, liveLane, project } from "../../src/data/fixtures.test-util";
import { leadLaneId } from "../../src/data/selectors";
import { chatScreen, layout } from "./chatScreen.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

/** What a key may render: the box's own component and its words under the tools. */
const COMPOSER = new Set(["ChatComposer", "Text"]);
/** Rendered as the screen mounts, and never again for a key. */
const EXPENSIVE = ["ChatScreen", "AttentionLine", "ChatList", "RowView", "MessageView", "Markdown", "Island"];

const { host, mount: open } = chatScreen();

/** The chat of a project whose lead is at work on your newest message, with a few messages either way. */
const mount = async () => {
  const messages = Array.from({ length: 9 }, (_, i) => ({
    messageId: `m${i + 1}`,
    projectRef: project,
    seq: i + 1,
    author: i % 2 === 0 ? "human" : "lead",
    state: "final",
    text: i % 2 === 0 ? `Round the cart totals, step ${i + 1}.` : `On it: the writers split step ${i} into **three** PRs.`,
    createdAt: AT,
  }));
  const answers: Readonly<Record<string, unknown>> = {
    status_get: { rows: [{ projectRef: project, title: "storefront", asOf: AT, agentsRunning: 3, state: "working" }] },
    orders_board: { orders: [] },
    chat_history: { messages, moreBefore: false, moreAfter: false, state: { projectRef: project, needsYou: false, leadWorking: true, lastSeq: messages.length } },
  };
  await open({
    answers,
    frames: [{ t: "live", frame: { at: AT, full: true, lanes: [liveLane(leadLaneId(project), "working", { activity: { activity: { kind: "edit", path: "src/a.ts" }, since: AT } })] } }],
  });
};

const type = (box: HTMLTextAreaElement, text: string) => {
  for (const key of text) {
    act(() => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, box.value + key);
      box.selectionStart = box.selectionEnd = box.value.length;
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
    });
  }
};

it("renders the composer and nothing else while you type", async () => {
  layout();
  renders.reset();
  await mount();
  // The screen is all there, so a render of any of it below would count.
  for (const name of EXPENSIVE) expect(renders.counts.get(name), name).toBeGreaterThan(0);
  expect(host.querySelectorAll("[data-index]").length).toBeGreaterThanOrEqual(8);
  // The lead at work on your message: its bot at the chat's end says its step (WakeRow.tsx), which typing mustn't draw
  // again either.
  expect(host.querySelector("[data-wake]")).not.toBeNull();

  const box = host.querySelector<HTMLTextAreaElement>("textarea[aria-label^='Message']");
  if (box === null) throw new Error("no composer");
  // The first key makes the message sendable, which draws Send enabled once.
  type(box, "T");
  renders.reset();
  const words = "he writer ran the tests again";
  type(box, words);
  expect(box.value).toBe(`T${words}`);

  const rendered = Object.fromEntries(renders.counts);
  for (const name of EXPENSIVE) expect(rendered[name], `${name} rendered while you typed`).toBeUndefined();
  expect(Object.keys(rendered).filter((name) => !COMPOSER.has(name)), "rendered while you typed, besides the composer").toEqual([]);
  // One render of the box per key, two at most (an echo of the caret).
  expect(rendered["ChatComposer"] ?? 0).toBeLessThanOrEqual(words.length * 2);
});
