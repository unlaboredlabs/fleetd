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
import type { Routed } from "./navigation";
import type { Screen } from "./routes";
import { Sidebar } from "./Sidebar";
import { resetSidebarView } from "./sidebarLayout";
import { closeConnections, useConnectionsOpen } from "../connections/state";

vi.hoisted(() => {
  (window as unknown as { fleetd: object }).fleetd = {
    platform: "linux",
    fixture: null,
    copy: () => Promise.resolve(),
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Whether the Connections sheet is open, as the shell reads it. */
function Sheet() {
  return <span data-testid="connections" data-open={String(useConnectionsOpen())} />;
}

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

const mount = (o: { factory?: boolean; screen?: Routed } = {}) =>
  act(() =>
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <Sidebar
            projects={[]}
            screen={o.screen ?? { id: "home", at: "hub" }}
            jumpHints={false}
            factory={o.factory ?? true}
            go={(s) => went.push(s)}
          />
          <Sheet />
        </DataProvider>
      </UiProvider>,
    ),
  );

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
/** Picks a row of your menu. */
const pick = (label: string) => {
  const r = row(label);
  act(() => r.click());
};
const row = (label: string): HTMLElement => {
  const found = navRows().find((r) => words(r) === label);
  if (found === undefined) throw new Error(`no ${label} in: ${labels().join(", ")}`);
  return found;
};
/** Opens the menu under your picture and picks Settings. */
const settings = () => pick("Settings");

describe("the sidebar's places, rows in your menu", () => {
  it("are Screens, Factory and Connections, first in it, with no Status, Time or Machines; the foot is your picture alone", () => {
    mount();
    expect(host.querySelector("[class*=foot]")?.querySelectorAll("button")).toHaveLength(1);
    expect(labels().slice(0, 3)).toEqual(["Screens", "Factory", "Connections"]);
    expect(labels().join(" ")).not.toMatch(/Status|Time|Machines/u);
  });

  it("open Connections as a sheet, the screen under it as it was", () => {
    mount();
    pick("Connections");
    expect(host.querySelector("[data-testid='connections']")?.getAttribute("data-open")).toBe("true");
    expect(went).toEqual([]);
    act(() => closeConnections());
  });

  it("open the Factory on Output, Settings from your card, and the Agent time for a hub without metrics", () => {
    mount();
    pick("Factory");
    settings();
    expect(went).toEqual([
      { id: "factory", project: null },
      { id: "settings", tab: "general" },
    ]);
    went = [];
    mount({ factory: false });
    pick("Factory");
    expect(went).toEqual([{ id: "time", orderId: null }]);
  });

  it("mark the Factory as the page you're on from either tab", () => {
    mount({ screen: { id: "time", orderId: "W8", at: "hub" } });
    expect(row("Factory").getAttribute("aria-current")).toBe("page");
    mount({ screen: { id: "factory", project: null, at: "hub" } });
    expect(row("Factory").getAttribute("aria-current")).toBe("page");
    expect(row("Screens").getAttribute("aria-current")).toBeNull();
  });
});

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

  it("says how many are live from one hub-wide count, never a bot's list", async () => {
    const calls = await counted({ live: 3, asking: 0 });
    expect(row("Screens").getAttribute("aria-label")).toBe("Screens, 3 live");
    expect(calls.filter((t) => t === "screens_count")).toHaveLength(1);
    expect(calls).not.toContain("browser_sessions");
  });

  it("is marked when one asks for you, and so is your picture, its words in its label", async () => {
    await counted({ live: 3, asking: 1 });
    expect(me()?.getAttribute("aria-label")).toBe("You, a screen needs you");
    expect(me()?.querySelector("[class*=meMark]")).not.toBeNull();
    expect(row("Screens").getAttribute("aria-label")).toBe("Screens, 3 live, a screen needs you");
    expect(row("Screens").querySelector("[data-want='you']")).not.toBeNull();
  });

  it("asks a hub without the count for nothing", async () => {
    const calls = await counted({ live: 3, asking: 1 }, ["browser_sessions"]);
    expect(row("Screens").getAttribute("aria-label")).toBe("Screens");
    expect(row("Screens").querySelector("[data-want='you']")).toBeNull();
    expect(me()?.querySelector("[class*=meMark]")).toBeNull();
    expect(calls).not.toContain("screens_count");
    expect(calls).not.toContain("browser_sessions");
  });
});
