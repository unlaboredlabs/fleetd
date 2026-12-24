// @vitest-environment happy-dom
// The Machine chip for a cloud team with no machine of its own: left out, unless one is still picked from before.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UiProvider } from "../../ui";
import { FilterBar } from "./FilterBar";
import type { Filters } from "./filters";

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
const show = (filters: Filters) => {
  act(() => {
    root.render(
      <UiProvider>
        <FilterBar filters={filters} order={undefined} names={{ machines: [], projects: [], orders: new Map() } as never} nowMs={0} onFilters={onFilters} onOrder={() => undefined} />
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
