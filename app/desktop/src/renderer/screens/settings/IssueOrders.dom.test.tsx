// @vitest-environment happy-dom
// Settings › Projects › Code › Issues are orders over a fake hub: absent while the hub's summary says nothing (no repo
// on GitHub, or an older hub); a flip saves issueOrders with project_settings_set and shows at once; the switch follows
// the summary; a refusal says why and goes back.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { settle } from "../dom.test-util";
import { projectPage, projectSnapshot } from "./projectPage.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const snapshot = (issueOrders: boolean | undefined, cursor = 1) => projectSnapshot(issueOrders === undefined ? {} : { issueOrders }, cursor);

let refuse = false;
const page = projectPage({
  answer: (tool) => (tool === "project_settings_set" && refuse ? Promise.resolve({ ok: false, error: { code: "forbidden", message: "Only its owner changes it." } }) : undefined),
  before: () => {
    refuse = false;
  },
});
const render = (issueOrders: boolean | undefined) => page.render(snapshot(issueOrders));

const label = () => [...document.querySelectorAll("label")].find((l) => l.textContent === "Issues are orders");
const toggle = () => {
  const l = label();
  const sw = l ? document.getElementById(l.htmlFor) : null;
  if (!sw) throw new Error("no Issues are orders switch");
  return sw;
};
const on = () => toggle().getAttribute("aria-checked") === "true";
const sets = page.sets;

it("is absent while the hub says nothing, and on by default once it does", async () => {
  const next = await render(undefined);
  expect(label()).toBeUndefined();
  await next(snapshot(true, 2));
  expect(on()).toBe(true);
});

it("saves a flip at once, and follows the hub", async () => {
  const next = await render(true);
  await act(async () => {
    toggle().click();
    await Promise.resolve();
  });
  expect(on()).toBe(false);
  await settle();
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", issueOrders: false }]);
  await next(snapshot(false, 2));
  expect(on()).toBe(false);
});

it("says why when the hub refuses, and shows the saved state again", async () => {
  refuse = true;
  await render(true);
  await act(async () => {
    toggle().click();
    await Promise.resolve();
  });
  await settle();
  expect(on()).toBe(true);
  expect(document.body.textContent).toContain("Only its owner changes it.");
});
