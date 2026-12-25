// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { AT, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { SimplePanel } from "./SimplePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));
const dom = domRoot();

const show = async (items: unknown[], automations: unknown[]) => {
  const state = { projectRef: project, lastSeq: 0, needsYou: false, leadWorking: false };
  const answers: Record<string, unknown> = {
    orders_board: { orders: [] },
    chat_history: { messages: [], moreBefore: false, moreAfter: false, state },
    checklist_get: { projectRef: project, items, updatedAt: AT },
    automation_list: { automations },
  };
  const { hub, push } = fakeHub((tool) => Promise.resolve(tool in answers ? { ok: true as const, output: answers[tool] } : { ok: false as const, error: { code: "not_found", message: tool } }));
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <SimplePanel project={project} files={false} />
      </DataProvider>
    </UiProvider>,
  );
  act(() => {
    push(live());
    push(snapshot(1));
  });
  for (let i = 0; i < 6; i++) await settle();
};

it("shows what the bot promised: its open to-dos, and the daily check it makes", async () => {
  const todo = (id: number, state: string, text: string) => ({ id, state, text, updatedAt: AT });
  await show(
    [todo(1, "todo", "Book the hall"), todo(2, "doing", "Compare caterers"), todo(3, "done", "Pick a date")],
    [{ automationId: "a1", projectRef: project, name: "Check the ticket prices", paused: false, nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), watch: { kind: "other", every: "day" } }],
  );
  expect([...dom.host.querySelectorAll("[data-todo]")].map((x) => x.textContent)).toEqual(["Compare caterers", "Book the hall"]);
  expect(dom.host.textContent).not.toContain("Pick a date");
  expect(dom.host.textContent).toContain("Coming up");
  expect(dom.host.textContent).toContain("Check the ticket prices");
  expect(dom.host.textContent).not.toContain("Nothing pending");
});
