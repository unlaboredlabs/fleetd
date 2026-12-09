// @vitest-environment happy-dom
// A bot's Which profile for what: a key the hub lets change the bot types into it; one it lets only read the bot
// (project_settings_get's readOnly) reads it with nothing to type into.
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { SETTINGS, projectSnapshot } from "./projectPage.test-util";
import { BotGuide } from "./ProfileGuide";

const dom = domRoot({
  before: () => vi.stubGlobal("fleetd", { platform: "linux" }),
  after: () => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  },
});

async function render(readOnly: boolean) {
  const calls: Call[] = [];
  const { hub, push } = fakeHub((tool) => {
    if (tool === "profiles_list") return Promise.resolve({ ok: true, output: { profiles: [], efforts: [], models: [], guide: "medium: renames.\nhigh: the rest." } });
    if (tool === "project_settings_get") return Promise.resolve({ ok: true, output: readOnly ? { settings: SETTINGS, readOnly: true } : { settings: SETTINGS } });
    return Promise.resolve({ ok: true, output: {} });
  }, calls);
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <BotGuide projectRef={{ machineId: "devbox", projectId: "p1" }} />
      </DataProvider>
    </UiProvider>,
  );
  await act(async () => {
    push(LIVE);
    push(projectSnapshot({}));
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
  return document.querySelector<HTMLTextAreaElement>('[data-guide="bot"] textarea');
}

describe("a bot's Which profile for what", () => {
  it("is open to a key that can change the bot, the workspace's text greyed in it", async () => {
    const box = await render(false);
    expect(box).not.toBeNull();
    expect(box?.readOnly).toBe(false);
    expect(box?.placeholder).toBe("medium: renames.\nhigh: the rest.");
  });

  it("is read-only to a key that can only read the bot", async () => {
    const box = await render(true);
    expect(box).not.toBeNull();
    expect(box?.readOnly).toBe(true);
  });
});
