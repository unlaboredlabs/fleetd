// @vitest-environment happy-dom
// What a Settings draft holds back: a reload waits for it, but not once the bot it is over was removed (kept.ts).
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { heldOnReload } from "../../src/held";
import { domRoot } from "../dom.test-util";
import { useKeptAll } from "./kept";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const dom = domRoot();

/** The hub's snapshot once its one bot was removed. */
const without = (): HubFrame => {
  const frame = snapshot(2);
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  return { ...frame, snapshot: { ...frame.snapshot, projects: [] } };
};

function mount() {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const api: HubApi = {
    call: () => Promise.resolve({ ok: true, output: {} }),
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const page = { kept: undefined as ReturnType<typeof useKeptAll<string>> | undefined, send: (f: HubFrame) => act(() => send(f)) };
  const Page = () => {
    page.kept = useKeptAll<string>();
    return null;
  };
  act(() =>
    dom.root.render(
      <DataProvider layer={createDataLayer(api)}>
        <Page />
      </DataProvider>,
    ),
  );
  return page;
}

it.each(["memory/devbox/storefront/MEMORY.md", "memory/devbox/storefront/style.md#lines", "rules/devbox/storefront/itself", "prompt/devbox/storefront/lead"])(
  "lets a reload go on once the bot that %s is over was removed",
  (key) => {
    const page = mount();
    page.kept?.set(key, "typed");
    expect(heldOnReload(), "the bots are not read yet").toBe(true);
    page.send(live());
    page.send(snapshot(1));
    expect(heldOnReload(), "the bot is there").toBe(true);
    page.send(without());
    expect(heldOnReload(), "the bot was removed").toBe(false);
  },
);

it.each(["memory/user/style.md", "prompt/hub/lead/system"])("still waits for %s, which is no bot's", (key) => {
  const page = mount();
  page.kept?.set(key, "typed");
  page.send(live());
  page.send(without());
  expect(heldOnReload()).toBe(true);
  page.kept?.set(key, null);
  expect(heldOnReload()).toBe(false);
});
