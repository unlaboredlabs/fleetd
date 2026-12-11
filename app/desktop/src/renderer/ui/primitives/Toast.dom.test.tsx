// @vitest-environment happy-dom
// The toasts load with the first one, but their place over modals is there from the start: a modal that blurs the app
// (New bot) opened before any toast leaves a toast shown while it is open out of its hold, clear and in reach.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it } from "vitest";
import { underModal } from "../lib/under";
import { preloadToasts, toast, Toaster } from "./Toast";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => preloadToasts());

it("a toast shown while a blurring modal is open stays out of the hold", async () => {
  const host = document.createElement("div");
  host.id = "root";
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(<Toaster><div id="app">app</div></Toaster>));
  const scrim = document.createElement("div");
  document.body.append(scrim);
  const letGo = underModal(scrim);
  expect(host.hasAttribute("inert"), "the page's root isn't held whole").toBe(false);
  expect(document.getElementById("app")?.hasAttribute("inert")).toBe(true);
  act(() => {
    toast({ title: "You still merge" });
  });
  await act(() => Promise.resolve());
  const viewport = document.querySelector("ol[data-over-modal]");
  expect(viewport).not.toBeNull();
  expect(viewport?.closest("[inert], [data-under-modal]")).toBeNull();
  expect(document.body.textContent).toContain("You still merge");
  letGo?.();
  act(() => root.unmount());
  host.remove();
  scrim.remove();
});
