// @vitest-environment happy-dom
// History over a hub that keeps a log: it opens on what was asked, decided, merged and failed; Everything has the rest,
// from the bot's beginning on.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EventsListInput, HubEvent } from "../../../shared/contracts";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, settle } from "../dom.test-util";
import { ActivityPane } from "./ActivityPane";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));
const page = domRoot();
const host = () => page.host;
beforeEach(() => {
  window.localStorage.clear();
  // The list draws the rows its height has room for.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
});
afterEach(() => vi.restoreAllMocks());

const ours = (seq: number, type: HubEvent["type"], summary: string, data: unknown = {}): HubEvent => ({ seq, at: new Date(Date.now() - (100 - seq) * 60_000).toISOString(), type, summary, ...project, data });
const workspace = (seq: number, deviceName: string): HubEvent => {
  const { machineId: _m, projectId: _p, ...e } = ours(seq, "key.paired", "A device paired", { deviceName });
  return e;
};
const agent = { taskId: "T7" };
const LOG = [
  workspace(1, "devbox-old"),
  ours(2, "project.added", "Storefront added", { created: true }),
  workspace(3, "devbox-new"),
  ours(4, "workstream.created", "New intent W1: Gift cards", { workstreamId: "W1" }),
  ours(5, "task.started", "T7: Write the gift card page", agent),
  ours(6, "task.completed", "T7: Write the gift card page", agent),
  ours(7, "task.started", "T7: Write the gift card page", agent),
  ours(8, "decision.recorded", "D1 checkout.currency = EUR"),
  ours(9, "pr.merged", "Merged", { repo: "acme/shop", prNumber: 31, base: "main" }),
  ours(10, "task.failed", "T8: Send the receipts", { taskId: "T8" }),
];

async function mount(log: readonly HubEvent[]) {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const layer = createDataLayer({
    call: (tool, input) => {
      if (tool === "decisions_list") return Promise.resolve({ ok: true, output: { decisions: [] } });
      if (tool !== "events_list") return Promise.resolve({ ok: true, output: {} });
      const { types, hubWide, before = Infinity } = input as EventsListInput;
      const events = log
        .filter((e) => e.seq < before && (types?.includes(e.type) ?? true) && (hubWide === true || e.projectId !== undefined))
        .toSorted((a, b) => b.seq - a.seq);
      return Promise.resolve({ ok: true, output: { events, more: false } });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  });
  act(() =>
    page.root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <ActivityPane project={project} />
        </DataProvider>
      </UiProvider>,
    ),
  );
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
}

const seqs = () => [...host().querySelectorAll<HTMLElement>("[data-event]")].map((r) => Number(r.dataset["event"]));
const press = async (name: string) => {
  const b = [...host().querySelectorAll("button")].find((x) => x.textContent === name);
  if (b === undefined) throw new Error(`no button ${name} in: ${host().textContent}`);
  act(() => b.click());
  await settle();
};

it("opens on what was asked, decided, merged and failed, and keeps the rest under Everything from the bot's start", async () => {
  await mount(LOG);
  expect(seqs()).toEqual([10, 9, 8, 4]);
  expect(host().textContent).not.toContain("devbox");
  await press("Show everything");
  expect(seqs()).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2]);
  expect(host().textContent).toContain("devbox-new");
  expect(host().textContent).not.toContain("devbox-old");
});

it("says a new bot has nothing yet, whatever the workspace did before it", async () => {
  await mount(LOG.slice(0, 3));
  expect(host().textContent).toContain("Nothing asked, decided or merged yet");
});

it("keeps the workspace's older events for a bot whose start is past the log", async () => {
  await mount(LOG.filter((e) => e.type !== "project.added"));
  await press("Show everything");
  expect(seqs()).toContain(1);
});
