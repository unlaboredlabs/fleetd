// @vitest-environment happy-dom
// A bot's Automations: an automation's runs, and a new automation's form, each open as a page of their own in the
// list's place (ListDetail.tsx), never unfolded in the list; Back finds the list again.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Automation } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { DetailHost } from "../settings/ListDetail";
import { projectSnapshot } from "../settings/projectPage.test-util";
import { chooseFromAdd } from "../settings/rowMenu.testing";
import { Automations } from "./Automations";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const p1 = { machineId: "devbox", projectId: "p1" };
const weekly: Automation = {
  automationId: "a2",
  name: "Weekly dependency check",
  prompt: "Check the dependencies.",
  projectRef: p1,
  paused: false,
  createdAt: AT,
  createdBy: "Sam",
  updatedAt: AT,
  nextRunAt: "2026-12-14T08:00:00.000Z",
  webhook: false,
};

let calls: Call[] = [];
const dom = domRoot({
  before: () => {
    calls = [];
  },
});

const render = async () => {
  const { hub, push } = fakeHub((tool) => {
    if (tool === "hub_info") return Promise.resolve({ ok: true, output: { admin: true, me: { personId: "p-sam", name: "Sam", role: "admin", createdAt: AT } } });
    if (tool === "automation_list") return Promise.resolve({ ok: true, output: { automations: [weekly] } });
    if (tool === "automation_runs") return Promise.resolve({ ok: true, output: { runs: [] } });
    return Promise.resolve({ ok: true, output: {} });
  }, calls);
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <DetailHost>
          <Automations route={{ tab: "automations", prompt: null, for: "devbox/p1" }} />
        </DetailHost>
      </DataProvider>
    </UiProvider>,
  );
  await act(async () => {
    push(LIVE);
    push(projectSnapshot({}, 1, AT));
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
};

const list = () => document.querySelector<HTMLElement>("ul[aria-label='Automations']");
const page = (screen: string) => document.querySelector<HTMLElement>(`[data-screen='${screen}']`);
const press = async (name: string) => {
  const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === name || x.getAttribute("aria-label") === name);
  if (b === undefined) throw new Error(`no button ${name}`);
  await act(async () => {
    b.click();
    await Promise.resolve();
  });
  await settle();
};

it("opens an automation's runs as their own page in the list's place, and Back finds the list", async () => {
  await render();
  expect(list()?.closest("[hidden]")).toBeNull();
  await press("Runs");
  expect(page("settings.automations.runs")).not.toBeNull();
  expect([...document.querySelectorAll("h1")].filter((h) => h.closest("[hidden]") === null).map((h) => h.textContent)).toEqual(["Weekly dependency check: runs"]);
  expect(list()?.closest("[hidden]")).not.toBeNull();
  await press("Back to Automations");
  expect(page("settings.automations.runs")).toBeNull();
  expect(list()?.closest("[hidden]")).toBeNull();
});

it("opens a new automation's form as its own page, not above the list", async () => {
  await render();
  await chooseFromAdd("New automation", "Your own…");
  expect(page("settings.automations.editor")).not.toBeNull();
  expect([...document.querySelectorAll("h1")].map((h) => h.textContent)).toContain("New automation");
  expect(list()?.closest("[hidden]")).not.toBeNull();
  await press("Back to Automations");
  expect(page("settings.automations.editor")).toBeNull();
});
