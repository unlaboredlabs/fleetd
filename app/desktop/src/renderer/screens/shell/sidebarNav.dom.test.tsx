// @vitest-environment happy-dom
// The places to go (W530, W1105): Screens, the Factory and Connections, rows in the menu your picture at the sidebar's
// foot opens (they were three small icons beside it: the foot is your picture alone), and Settings in it too, with no
// Administration row (D211). Time is the Factory's Agent time tab and Machines is reached from the hub's card, so
// neither has a place of its own.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import type { Screen } from "./routes";
import { Sidebar } from "./Sidebar";
import { resetSidebarView } from "./sidebarLayout";

vi.hoisted(() => {
  (window as unknown as { fleetd: object }).fleetd = {
    platform: "linux",
    fixture: null,
    copy: () => Promise.resolve(),
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let went: Screen[];

const hub: HubApi = {
  call: () => Promise.resolve({ ok: true, output: {} }),
  subscribe: () => () => undefined,
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

beforeEach(() => {
  resetSidebarView();
  went = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const me = () => host.querySelector<HTMLElement>("[data-opens='you']");
/** Opens the menu under your picture (a menu opens from the keys as from a press); returns its rows. */
const navRows = (): HTMLElement[] => {
  if (document.querySelector("[role='menu'][aria-label='You']") === null) act(() => void me()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  return [...document.querySelectorAll<HTMLElement>("[role='menu'][aria-label='You'] [role='menuitem']")];
};
const words = (r: HTMLElement) => r.querySelector("[data-text]")?.textContent ?? "";
const labels = () => navRows().map(words);
const row = (label: string): HTMLElement => {
  const found = navRows().find((r) => words(r) === label);
  if (found === undefined) throw new Error(`no ${label} in: ${labels().join(", ")}`);
  return found;
};

describe("the Screens row", () => {
  const counted = async (count: { live: number; asking: number }, features: readonly string[] = ["browser_sessions", "screen_thumbs"]) => {
    const calls: string[] = [];
    let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
    const counting: HubApi = {
      ...hub,
      call: (tool) => {
        calls.push(tool);
        return Promise.resolve({ ok: true, output: tool === "screens_count" ? count : {} });
      },
      subscribe: (l) => ((send = l), () => undefined),
    };
    act(() =>
      root.render(
        <UiProvider>
          <DataProvider layer={createDataLayer(counting)}>
            <Sidebar projects={[]} screen={{ id: "home", at: "hub" }} jumpHints={false} factory go={(s) => went.push(s)} />
          </DataProvider>
        </UiProvider>,
      ),
    );
    act(() => {
      send(live(features));
      send(snapshot(1));
    });
    for (let i = 0; i < 6; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
    return calls;
  };

  it("asks a hub without the count for nothing", async () => {
    const calls = await counted({ live: 3, asking: 1 }, ["browser_sessions"]);
    expect(row("Screens").getAttribute("aria-label")).toBe("Screens");
    expect(row("Screens").querySelector("[data-want='you']")).toBeNull();
    expect(me()?.querySelector("[class*=meMark]")).toBeNull();
    expect(calls).not.toContain("screens_count");
    expect(calls).not.toContain("browser_sessions");
  });
});
