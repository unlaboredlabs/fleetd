// @vitest-environment happy-dom
// A bot's Daily check-in, a preset of New automation rather than a switch of its own: offered in the menu until the bot
// has one, it makes the check-in when picked; once made, it is the first row of Automations, its switch pausing it.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Automation } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { projectSnapshot } from "../settings/projectPage.test-util";
import { chooseFromAdd, menuItems } from "../settings/rowMenu.testing";
import { Automations } from "./Automations";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const p1 = { machineId: "devbox", projectId: "p1" };
const daily: Automation = {
  automationId: "a1",
  name: "Daily check-in",
  prompt: "Daily check-in",
  projectRef: p1,
  paused: false,
  createdAt: AT,
  createdBy: "Sam",
  updatedAt: AT,
  nextRunAt: "2026-12-10T08:00:00.000Z",
  webhook: false,
  watch: { kind: "checkin", every: "day" },
};

let automations: Automation[] = [];
let calls: Call[] = [];
const dom = domRoot({
  before: () => {
    automations = [];
    calls = [];
  },
});

const render = async () => {
  const { hub, push } = fakeHub((tool) => {
    if (tool === "hub_info") return Promise.resolve({ ok: true, output: { admin: true, me: { personId: "p-sam", name: "Sam", role: "admin", createdAt: AT } } });
    if (tool === "automation_list") return Promise.resolve({ ok: true, output: { automations } });
    if (tool === "automation_create") {
      automations = [daily];
      return Promise.resolve({ ok: true, output: { automation: daily } });
    }
    return Promise.resolve({ ok: true, output: {} });
  }, calls);
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <Automations route={{ tab: "automations", prompt: null, for: "devbox/p1" }} />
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

const checkInRow = () => document.querySelector("[data-group='checkin']");

it("offers Daily check-in under New automation, and makes it when picked", async () => {
  await render();
  expect(checkInRow()).toBeNull();
  await chooseFromAdd("New automation", "Daily check-in");
  await settle();
  await settle();
  expect(calls.find((c) => c.tool === "automation_create")?.input).toMatchObject({ projectRef: p1, name: "Daily check-in", watch: { kind: "checkin", every: "day" } });
  expect(checkInRow()?.textContent).toContain("Daily check-in");
});

it("shows a bot's check-in as the first row, and no longer offers another", async () => {
  automations = [daily];
  await render();
  expect(checkInRow()?.querySelector("[role='switch']")?.getAttribute("aria-checked")).toBe("true");
  await expect(chooseFromAdd("New automation", "Daily check-in")).rejects.toThrow();
  expect(menuItems()).toEqual(["Your own…"]);
});
