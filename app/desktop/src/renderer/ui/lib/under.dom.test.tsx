// @vitest-environment happy-dom
/// <reference types="node" />
import { expect, it } from "vitest";
import { underModal } from "./under";

it("holds what comes before a modal at every level up to the body, and lets go of only what it held", () => {
  document.body.innerHTML = `<div id="root"><div id="shell"><div id="app"></div><div id="was" inert></div><div id="scrim"></div><div id="after"></div></div></div><div id="portal"><div id="overlay"></div></div>`;
  const at = (id: string) => document.getElementById(id);
  const held = () => [...document.querySelectorAll("[data-under-modal]")].map((el) => el.id);

  // Settings: its scrim in the shell, after the app.
  const letGo = underModal(at("scrim"));
  expect(held()).toEqual(["app"]);
  expect(at("app")?.hasAttribute("inert")).toBe(true);
  expect(at("after")?.hasAttribute("inert")).toBe(false);
  letGo?.();
  expect(held()).toEqual([]);
  expect(at("app")?.hasAttribute("inert")).toBe(false);
  expect(at("was")?.hasAttribute("inert"), "one inert before stays so").toBe(true);

  // New bot: its overlay in a portal on the body, after the app's root.
  const letGoPortal = underModal(at("overlay"));
  expect(held()).toEqual(["root"]);
  letGoPortal?.();
  expect(held()).toEqual([]);
  expect(underModal(null)).toBeUndefined();
});
