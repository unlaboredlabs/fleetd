// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiPreset, ChatSendInput } from "../../../shared/contracts";
import { chatItems } from "../../src/data/chat";
import { chatOf, projectKey } from "../../src/data/store";
import { project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { button, click, domRoot, fakeHub, settle } from "../dom.test-util";
import { Presets } from "../settings/Presets";
import { ChatComposer } from "./Composer";
import { Message } from "./text";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const dom = domRoot({ before: () => window.localStorage.clear() });
const models = [
  { model: "astra", name: "Astra", efforts: ["medium", "high"], speeds: ["fast"] },
  { model: "opus", name: "Opus", efforts: ["high"], speeds: [] },
];
const review: AiPreset = { name: "review", model: "opus", effort: "high" };

async function mount({ settings = false, quote }: { settings?: boolean; quote?: string } = {}) {
  let presets: AiPreset[] = settings ? [] : [review, { ...review, name: "unavailable", speed: "ultrafast" }];
  const fake = fakeHub((tool, input) => {
    if (tool === "ai_preset_add") presets = [input as AiPreset];
    if (tool === "ai_preset_rename") presets = presets.map((preset) => ({ ...preset, name: (input as { newName: string }).newName }));
    if (tool === "ai_preset_delete") presets = [];
    if (tool === "chat_send") return Promise.resolve({ ok: false, error: { code: "offline", message: "Offline" } });
    const output = tool === "ai_chip_catalog" ? { models } : tool.startsWith("ai_preset") ? { presets } : {};
    return Promise.resolve({ ok: true, output });
  });
  const layer = createDataLayer(fake.hub);
  await dom.render(
    <UiProvider>
      <DataProvider layer={layer}>
        {settings ? <Presets /> : null}
        <ChatComposer project={project} replyTo={quote ? { id: "msg", part: 0, quote } : undefined} />
      </DataProvider>
    </UiProvider>,
  );
  act(() => {
    fake.push({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features: ["ai_chips"] } });
    fake.push(snapshot(1));
  });
  await settle();
  await settle();
  const box = dom.host.querySelector("textarea");
  if (!box) throw new Error("Missing chat composer");
  const type = (data: string, inputType = "insertText") => act(() => {
    box.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, data, inputType }));
    const caret = box.selectionStart + data.length;
    box.setRangeText(data);
    box.setSelectionRange(caret, caret);
    box.dispatchEvent(new InputEvent("input", { bubbles: true, data, inputType }));
  });
  const key = (key: string) => act(() => { box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  const rows = () => [...dom.host.querySelectorAll('[role="option"]')].map((row) => row.textContent);
  return { box, type, key, rows, calls: fake.calls, layer };
}

it("refreshes a cached empty catalogue on the next slash", async () => {
  const { type, rows, layer } = await mount();
  layer.queryClient.setQueryData(["call", "ai_chip_catalog", {}], { models: [] });
  layer.queryClient.setQueryData(["call", "ai_presets_get", {}], { presets: [] });
  await settle();
  type("/");
  await vi.waitFor(() => expect(rows()).toContain("Astra"));
});

it.each(["Review with Opus high", "Implement with Opus high", "Implement with Opus high today"])("drops chips inside a selection replaced with %s", async (replacement) => {
  const { box, type, key, rows, calls } = await mount();
  type("Implement with ");
  type("/");
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  key("Enter");
  expect(dom.host.querySelector("[data-composer-chip]")).not.toBeNull();
  box.select();
  type(replacement, "insertFromPaste");
  key("Enter");
  const sent = calls.find(({ tool }) => tool === "chat_send")?.input as ChatSendInput;
  expect(sent.text).toBe(replacement);
  expect(sent.chips).toBeUndefined();
});

it("keeps selected chips when undo or redo edits only the text after them", async () => {
  const { box, type, key, rows, calls } = await mount();
  type("Implement with ");
  type("/");
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  key("Enter");
  const original = box.value;
  type("x");
  box.select();
  type(original, "historyUndo");
  expect(dom.host.querySelector("[data-composer-chip]")?.textContent).toBe("Opus high");
  box.select();
  type(`${original}x`, "historyRedo");
  key("Enter");
  const sent = calls.find(({ tool }) => tool === "chat_send")?.input as ChatSendInput;
  expect(sent.chips).toEqual([{ model: "opus", effort: "high", start: 15, end: original.length }]);
});

it("only opens on an inserted slash at a word boundary and closes on Escape or no matches", async () => {
  const { box, type, key, rows, calls } = await mount();
  type("/", "insertFromPaste");
  type("api");
  type("/");
  type("v1 https:");
  type("/");
  type("/");
  expect(calls.some(({ tool }) => tool === "ai_chip_catalog")).toBe(false);
  type(" ");
  type("/");
  await vi.waitFor(() => expect(rows()).toHaveLength(3));
  key("Escape");
  expect(rows()).toEqual([]);
  expect(box.value).toBe("/api/v1 https:// /");
  type(" ");
  type("/");
  type("api");
  expect(rows()).toEqual([]);
  type("/v1");
  key("Enter");
  expect(calls.find(({ tool }) => tool === "chat_send")?.input).not.toHaveProperty("chips");
});

it("filters model and effort, inserts a preset, deletes whole chips and sends only the picked spans", async () => {
  const { box, type, key, rows, calls, layer } = await mount();
  type("  🪴 implement with ");
  type("/");
  await vi.waitFor(() => expect(rows()).toEqual(["reviewOpus high", "Astra", "Opus"]));
  type("astr hi");
  expect(rows()).toEqual(["Astra"]);
  key("Tab");
  expect(rows()).toEqual(["high"]);
  key("Enter");
  expect(rows()).toEqual(["Standard", "fast"]);
  key("ArrowDown");
  key("Enter");
  type(", review with ");
  type("/");
  key("Enter");
  expect(dom.host.querySelectorAll("[data-composer-chip]")).toHaveLength(2);
  key("Backspace");
  expect(box.value).toBe("  🪴 implement with Astra high fast, review with ");
  type("/");
  type("opu");
  key("ArrowDown");
  key("Enter");
  key("Enter");
  expect(rows()).toEqual([]);
  type(". Opus high", "insertFromPaste");
  key("Enter");
  const sent = calls.find(({ tool }) => tool === "chat_send")?.input as ChatSendInput;
  expect(sent.text).toBe("🪴 implement with Astra high fast, review with Opus high. Opus high");
  const first = sent.text.indexOf("Astra");
  const second = sent.text.indexOf("Opus");
  expect(sent.chips).toEqual([
    { model: "astra", effort: "high", speed: "fast", start: first, end: first + 15 },
    { model: "opus", effort: "high", start: second, end: second + 9 },
  ]);
  const state = layer.store.getState();
  const bot = projectKey(project);
  const [item] = chatItems(chatOf(state, bot), state.chatSends[bot] ?? []);
  expect(item?.chips).toEqual(sent.chips);
  await dom.render(<Message text={sent.text} chipMessage={item} />);
  await vi.waitFor(() => expect([...dom.host.querySelectorAll("[data-model-chip]")].map((node) => node.textContent)).toEqual(["Astra high fast", "Opus high"]));
});

it("keeps skipped settings absent and positions chips after the quote and before existing text", async () => {
  const { box, type, key, rows, calls } = await mount({ quote: "Astra?" });
  type(" please");
  box.setSelectionRange(0, 0);
  type("/");
  type("astr");
  await vi.waitFor(() => expect(rows()).toEqual(["Astra"]));
  key("Enter");
  key("ArrowUp");
  key("Tab");
  key("Enter");
  expect(box.value).toBe("Astra please");
  expect(box.selectionStart).toBe(5);
  key("Enter");
  const sent = calls.find(({ tool }) => tool === "chat_send")?.input as ChatSendInput;
  expect(sent.text).toBe("> Astra?\n\nAstra please");
  expect(sent.chips).toEqual([{ model: "astra", start: 10, end: 15 }]);
});

it("adds, renames and deletes personal presets and uses the updated list in chat", async () => {
  const { type, key, rows, box, calls, layer } = await mount({ settings: true });
  const name = (value: string) => act(() => {
    const input = dom.host.querySelector('input[aria-label="Preset name"]');
    if (!input) throw new Error("Missing name field");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(button("Add preset").disabled).toBe(false));
  await click(button("Add preset"));
  name("hard");
  await click(button("Save"));
  expect(calls.find(({ tool }) => tool === "ai_preset_add")?.input).toEqual({ name: "hard", model: "astra" });
  await click(button("Rename"));
  name("build");
  await click(button("Save"));
  type("/");
  expect(rows()[0]).toBe("buildAstra");
  key("Enter");
  expect(box.value).toBe("Astra");
  await click(button("Delete"));
  await settle();
  expect(layer.queryClient.getQueryData(["call", "ai_presets_get", {}])).toEqual({ presets: [] });
  expect(calls.find(({ tool }) => tool === "ai_preset_delete")?.input).toEqual({ name: "build" });
  await vi.waitFor(() => expect(dom.host.querySelector('[aria-label="build"]')).toBeNull());
  type(" ");
  type("/");
  await vi.waitFor(() => expect(rows()).toEqual(["Astra", "Opus"]));
});
