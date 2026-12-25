// @vitest-environment happy-dom
// Built-in prompts: the unsaved text of each prompt is kept, however many are opened, and the list marks them.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle } from "../dom.test-util";
import type { PromptDetail } from "./contracts";
import { Prompts } from "./Prompts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});
const dom = domRoot();

/** What the workspace has for each prompt. */
const texts: Record<string, string> = { "lead.start": "Lead text.\n", "task.start": "Task text.\n" };
const detail = (id: string): PromptDetail => {
  const version = { ref: `${id}@${String(texts[id]?.length ?? 0).padEnd(10, "0")}`, text: texts[id] ?? "" };
  return { id, title: id, kind: "start", group: "lead", sentWhen: "start", perProject: true, default: version, scope: "default", effective: version, placeholders: [], safetyRules: [], warnings: [] };
};

async function open() {
  const sets: { id: string; text?: string; dryRun?: boolean }[] = [];
  const { hub, push } = fakeHub((tool, input) => {
    const asked = input as { id?: string };
    if (tool === "prompt_set") {
      const set = input as { id: string; text: string; dryRun?: boolean };
      if (!set.dryRun) {
        sets.push(set);
        texts[set.id] = set.text;
      }
      return Promise.resolve({ ok: true, output: { warnings: [] } });
    }
    if (tool !== "prompt_get") return Promise.resolve({ ok: true, output: {} });
    if (asked.id !== undefined) return Promise.resolve({ ok: true, output: { prompt: detail(asked.id) } });
    const prompts = Object.keys(texts).map((id) => ({ id, title: id, kind: "start", group: "lead", sentWhen: "start", scope: "global", stale: false, defaultRef: detail(id).default.ref }));
    return Promise.resolve({ ok: true, output: { prompts } });
  });
  const layer = createDataLayer(hub);
  const show = async (prompt: string | null, on = true) => {
    await dom.render(
      <UiProvider>
        <DataProvider layer={layer}>{on ? <Prompts where="hub" route={{ tab: "prompts", prompt, for: null }} /> : null}</DataProvider>
      </UiProvider>,
    );
    await settle();
    await settle();
  };
  await show(null);
  await act(async () => {
    push(LIVE);
    push(snapshot(1));
    await Promise.resolve();
  });
  await settle();
  return { show, sets };
}

const editor = () => {
  const el = document.querySelector("textarea");
  if (!el) throw new Error("no editor");
  return el;
};
const type = (value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(editor(), value);
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });

it("keeps the unsaved text of each prompt while others are opened and the page is left", async () => {
  const { show, sets } = await open();
  await show("lead.start");
  type("Lead text, mine.\n");
  await show("task.start");
  // No question asked, and the other prompt's own text.
  expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
  expect(editor().value).toBe("Task text.\n");
  type("Task text, mine.\n");
  await show(null, false);
  await show(null);
  expect(document.body.textContent.match(/not saved/gu)?.length).toBe(2);
  await show("lead.start");
  expect(editor().value).toBe("Lead text, mine.\n");
  const save = [...document.querySelectorAll("button")].find((b) => b.textContent === "Save");
  act(() => save?.click());
  await settle();
  await settle();
  expect(sets.map((x) => [x.id, x.text])).toEqual([["lead.start", "Lead text, mine.\n"]]);
  await show("task.start");
  expect(editor().value).toBe("Task text, mine.\n");
  await show("lead.start");
  expect(editor().value).toBe("Lead text, mine.\n");
});
