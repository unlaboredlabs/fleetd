// @vitest-environment happy-dom
// A bot's merge rules, edited while someone else changes them: what you typed stays when theirs arrives, and Save never
// writes over theirs, it brings both together to look at first.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { RiskRules } from "../../../shared/contracts";
import { button, click } from "../dom.test-util";
import { projectPage, projectSnapshot, SETTINGS } from "./projectPage.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

let rules: RiskRules;
const page = projectPage({
  before: () => (rules = { itself: ["docs/**"], person: [] }),
  answer: (tool, input) => {
    if (tool === "hub_info") return Promise.resolve({ ok: true, output: { admin: true, me: { personId: "p-bea", name: "Bea", role: "admin", createdAt: "2026-11-26T10:00:00.000Z" } } });
    if (tool === "project_settings_set") rules = (input as { mergeRules?: RiskRules }).mergeRules ?? rules;
    return undefined;
  },
  settings: () => ({ ...SETTINGS, mergeRules: rules }),
});

const field = (name: string) => {
  const el = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${name}"]`);
  if (!el) throw new Error(`no ${name}`);
  return el;
};
const type = (el: HTMLTextAreaElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("keeps both when someone else saved rules while you typed yours", async () => {
  await page.render(projectSnapshot({ merges: "people" }), "rules");
  await click(button("Rules"));
  type(field("Merges itself"), "docs/**\n*.md");
  // Another person's save.
  rules = { itself: ["docs/**", "tests"], person: ["infra"] };
  await click(button("Save rules"));
  expect(page.sets()).toEqual([]);
  expect(field("Merges itself").value).toBe("docs/**\ntests\n*.md");
  expect(field("Always a person").value).toBe("infra");
  expect(document.body.textContent).toContain("these rules changed since you opened them");
  await click(button("Save rules"));
  expect(rules).toEqual({ itself: ["docs/**", "tests", "*.md"], person: ["infra"] });
  expect(document.body.textContent).not.toContain("Save rules");
});

it("keeps what you typed when the page reads someone else's change by itself", async () => {
  const send = await page.render(projectSnapshot({ merges: "people" }), "rules");
  await click(button("Rules"));
  type(field("Merges itself"), "docs/**\n*.md");
  rules = { itself: ["tests"], person: [] };
  const read = page.calls.length;
  await send({ t: "state", state: { phase: "connecting", hub: "devbox:4710" } } as never);
  await send({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
  await send(projectSnapshot({ merges: "people" }, 2));
  expect(page.calls.slice(read).some((c) => c.tool === "project_settings_get")).toBe(true);
  expect(field("Merges itself").value).toBe("docs/**\n*.md");
});
