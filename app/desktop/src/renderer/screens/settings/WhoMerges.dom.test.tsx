// @vitest-environment happy-dom
// Settings › Bot › Who merges over a fake hub: an older hub's silence reads fleetd; a pick saves merges with
// project_settings_set and shows at once; while You, Rules opens the risk rules, saved one a line; a refusal says why.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { button, click } from "../dom.test-util";
import { projectPage, projectSnapshot, SETTINGS } from "./projectPage.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const snapshot = (merges: "people" | "fleetd" | undefined, cursor = 1) => projectSnapshot(merges === undefined ? {} : { merges }, cursor);

let refuse = false;
const page = projectPage({
  answer: (tool) => {
    if (tool === "project_settings_set" && refuse) {
      return Promise.resolve({ ok: false, error: { code: "forbidden", message: "Only a person picks who merges a bot's PRs." } });
    }
    if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [], project: [], userServers: true } });
    return undefined;
  },
  settings: () => ({ ...SETTINGS, mergeRules: { itself: ["docs", "tests"], person: ["migrations"] } }),
  before: () => {
    refuse = false;
  },
});
const render = (merges: "people" | "fleetd" | undefined) => page.render(snapshot(merges));

const group = () => document.querySelector('[role="group"][aria-label="Who merges"]');
const pressed = () => [...(group()?.querySelectorAll("button") ?? [])].find((b) => b.getAttribute("aria-pressed") === "true")?.textContent;
const sets = page.sets;

it("reads fleetd while the hub says nothing, saves a pick at once, and follows the hub", async () => {
  const next = await render(undefined);
  expect(pressed()).toBe("fleetd");
  // The picked choice says what it does in one line, under the title (the longer words stay in the hover).
  expect(document.body.textContent).toContain("fleetd: the merge train merges each PR once it's reviewed and green.");
  // Rules are for a bot whose people merge.
  expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Rules")).toBe(false);
  await click(button("You"));
  expect(pressed()).toBe("You");
  expect(document.body.textContent).toContain("You: fleetd reviews each PR and keeps it ready; you merge it on GitHub.");
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", merges: "people" }]);
  await next(snapshot("people", 2));
  expect(pressed()).toBe("You");
});

it("opens the rules while You, and saves them one a line", async () => {
  await render("people");
  await click(button("Rules"));
  const itself = document.querySelector('textarea[aria-label="Merges itself"]') as HTMLTextAreaElement;
  expect(itself.value).toBe("docs\ntests");
  expect((document.querySelector('textarea[aria-label="Always a person"]') as HTMLTextAreaElement).value).toBe("migrations");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(itself, "docs\n\n  site/**  ");
    itself.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  await click(button("Save rules"));
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", mergeRules: { itself: ["docs", "site/**"], person: ["migrations"] } }]);
});

it("says why when the hub refuses, and shows the saved pick again", async () => {
  refuse = true;
  await render("people");
  await click(button("fleetd"));
  expect(pressed()).toBe("You");
  expect(document.body.textContent).toContain("Only a person picks who merges a bot's PRs.");
  // The refusal takes the line's place until the next pick.
  expect(document.body.textContent).not.toContain("You: fleetd reviews each PR");
});
