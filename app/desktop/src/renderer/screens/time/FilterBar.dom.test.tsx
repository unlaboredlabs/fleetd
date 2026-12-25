// @vitest-environment happy-dom
// The Machine chip for a cloud team with no machine of its own: left out, unless one is still picked from before. And the
// Work menu, which lists the picked bot's own work.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UiProvider } from "../../ui";
import { FilterBar } from "./FilterBar";
import type { Filters } from "./filters";
import { NO_NAMES, type Names } from "./format";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../../src/data/react", () => ({ useNoOwnMachine: () => true }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const onFilters = vi.fn<(f: Filters) => void>();
const show = (filters: Filters, names: Partial<Names> = {}) => {
  act(() => {
    root.render(
      <UiProvider>
        <FilterBar filters={filters} order={undefined} names={{ ...NO_NAMES, ...names }} nowMs={0} onFilters={onFilters} onOrder={() => undefined} />
      </UiProvider>,
    );
  });
};
const chip = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label);

it("leaves the Machine chip out with no machine, and keeps it to clear one picked before the last went", () => {
  show({ range: "week", compare: false });
  expect(chip("All machines")).toBeUndefined();

  show({ range: "week", compare: false, machine: "devbox" });
  const picked = chip("devbox");
  expect(picked).toBeDefined();
  act(() => {
    picked?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  });
  const all = [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find((i) => i.textContent === "All machines");
  act(() => {
    all?.click();
  });
  expect(onFilters).toHaveBeenCalledWith({ range: "week", compare: false, machine: undefined });
});

it("lists only the picked bot's work when another bot has the same name, and drops a machine that narrows nothing there", () => {
  const [mine, other] = [{ machineId: "devbox", projectId: "a" }, { machineId: "devbox", projectId: "b" }];
  const names: Partial<Names> = {
    machines: ["devbox"],
    projects: [{ ...mine, title: "storefront" }, { ...other, title: "storefront" }],
    orders: new Map([
      ["W1", { title: "Mine", project: "storefront", ref: mine }],
      ["W2", { title: "The other bot's", project: "storefront", ref: other }],
    ]),
  };
  show({ range: "week", compare: false, project: mine, machine: "devbox" }, names);
  act(() => {
    chip("All work")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  });
  const listed = [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].map((i) => i.textContent);
  expect(listed.some((x) => x.includes("Mine"))).toBe(true);
  expect(listed.some((x) => x.includes("The other bot's"))).toBe(false);
  // The figures are the bot's on every machine, so the chip can't say they are one machine's.
  expect(chip("All machines")?.disabled).toBe(true);
});
