// @vitest-environment happy-dom
// New bot says who gets the bot, once: everyone in the workspace. Alone in it, there is nobody to say it of.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { domRoot } from "../dom.test-util";
import { AddProjectScreen } from "./AddProjectScreen";
import { closeAddProject, openAddProject } from "./store";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null, system: { hostName: () => Promise.resolve("devbox") } }));

const dom = domRoot({
  after: () => {
    act(() => closeAddProject());
  },
});

async function open(people: number) {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const answers: Record<string, unknown> = {
    hub_info: { version: "0.9.0", protocol: 1, busy: [], people },
    project_discover: { machines: [{ machineId: "devbox", online: true, repos: [], projectsRoot: "/w" }], best: "devbox", github: { owners: [], repos: [] } },
  };
  const hub: HubApi = {
    call: (tool) => Promise.resolve((tool in answers ? { ok: true, output: answers[tool] } : { ok: false, error: { code: "unknown_tool", message: "no" } }) as never),
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  openAddProject();
  act(() => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <AddProjectScreen />
        </DataProvider>
      </UiProvider>,
    );
  });
  await act(async () => {
    send(live());
    send(snapshot(1));
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 4; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
}

it.each([
  [3, 1],
  [1, 0],
])("with %i in the workspace, says %i times that everyone can use the bot", async (people, times) => {
  await open(people);
  expect(document.body.textContent).toContain("New bot");
  expect(document.body.textContent.match(/Everyone in .+? can use this bot\./g) ?? []).toHaveLength(times);
});
