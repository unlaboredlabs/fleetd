// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { displayKeys } from "../../../shared/shortcuts";
import { installKeymap } from "./keymap";
import { registerCommands } from "./registry";

let off: () => void = () => undefined;
afterEach(() => off());

it("runs New bot on ⌘N, wherever the focus is", () => {
  const run = vi.fn();
  const gone = registerCommands([{ id: "go:projects.add", title: "New bot…", group: "actions", run }]);
  const keys = installKeymap("darwin", () => false);
  off = () => (gone(), keys());
  const field = document.body.appendChild(document.createElement("input"));
  const press = (metaKey: boolean) => {
    const e = new KeyboardEvent("keydown", { key: "n", code: "KeyN", metaKey, bubbles: true, cancelable: true });
    field.dispatchEvent(e);
    return e.defaultPrevented;
  };
  expect([press(false), run.mock.calls.length]).toEqual([false, 0]);
  expect([press(true), run.mock.calls.length]).toEqual([true, 1]);
});

it("says the plus of a chord as a key", () => {
  expect([displayKeys("Mod++", "darwin"), displayKeys("Mod++", "linux"), displayKeys("Mod+Shift+G", "darwin")]).toEqual(["⌘+", "Ctrl++", "⇧⌘G"]);
});
