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

/** The hub's snapshot with its one bot on `machineId`, or with that bot removed (null). */
const botOn = (machineId: string | null): HubFrame => {
  const frame = snapshot(machineId === null ? 2 : 1);
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  const projects = machineId === null ? [] : frame.snapshot.projects.map((p) => ({ ...p, machineId }));
  return { ...frame, snapshot: { ...frame.snapshot, projects } };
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

it.each([
  ["devbox", "memory/devbox/storefront/MEMORY.md"],
  ["devbox", "memory/devbox/storefront/style.md#lines"],
  ["devbox", "rules/devbox/storefront/itself"],
  ["devbox", "prompt/devbox/storefront/lead.start"],
  // Machines may have these names too.
  ["hub", "prompt/hub/storefront/lead.start"],
  ["user", "memory/user/storefront/MEMORY.md"],
])("lets a reload go on once the bot on %s that %s is over was removed", (machineId, key) => {
  const page = mount();
  page.kept?.set(key, "typed");
  expect(heldOnReload(), "the bots are not read yet").toBe(true);
  page.send(live());
  page.send(botOn(machineId));
  expect(heldOnReload(), "the bot is there").toBe(true);
  page.send(botOn(null));
  expect(heldOnReload(), "the bot was removed").toBe(false);
});

it.each(["memory/user/style.md", "prompt/hub/lead.start"])("still waits for %s, which is no bot's", (key) => {
  const page = mount();
  page.kept?.set(key, "typed");
  page.send(live());
  page.send(botOn(null));
  expect(heldOnReload()).toBe(true);
  page.kept?.set(key, null);
  expect(heldOnReload()).toBe(false);
});
