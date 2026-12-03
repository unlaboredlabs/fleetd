// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./Menu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const open = () => act(() => void host.querySelector("button")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
const menu = () => document.querySelector<HTMLElement>("[role='menu']");

it("names a menu by its own label, not its trigger's words", () => {
  act(() =>
    root.render(
      <Menu>
        <MenuTrigger>Personal, another workspace needs you</MenuTrigger>
        <MenuContent aria-label="Workspaces">
          <MenuItem>Acme</MenuItem>
        </MenuContent>
      </Menu>,
    ),
  );
  open();
  expect(menu()?.getAttribute("aria-label")).toBe("Workspaces");
  expect(menu()?.hasAttribute("aria-labelledby")).toBe(false);
});

it("names a menu without a label of its own after its trigger, as Radix does", () => {
  act(() =>
    root.render(
      <Menu>
        <MenuTrigger>Sort</MenuTrigger>
        <MenuContent>
          <MenuItem>Newest</MenuItem>
        </MenuContent>
      </Menu>,
    ),
  );
  open();
  const trigger = host.querySelector("button");
  expect(menu()?.getAttribute("aria-labelledby")).toBe(trigger?.id);
});
