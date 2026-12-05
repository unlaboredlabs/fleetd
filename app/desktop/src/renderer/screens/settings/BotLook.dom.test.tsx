// @vitest-environment happy-dom
// Settings › Projects › Look over a fake hub: Pebble and grey are picked while the hub names none, an earlier color name
// (lilac) as the color it became; a shape picks its body at once and saves it; a swatch picks its color at
// once and saves it with project_settings_set; the Icon's bot wears the color the hub's summary names; the arrow keys
// move the pick; a refusal says why and goes back to the saved color.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { settle } from "../dom.test-util";
import { projectPage, projectSnapshot } from "./projectPage.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const snapshot = (avatarColor: string | undefined, cursor = 1, avatarShape?: string) =>
  projectSnapshot({ ...(avatarColor === undefined ? {} : { avatarColor }), ...(avatarShape === undefined ? {} : { avatarShape }) }, cursor);

let refuse = false;
const page = projectPage({
  answer: (tool) => (tool === "project_settings_set" && refuse ? Promise.resolve({ ok: false, error: { code: "forbidden", message: "Only its owner changes it." } }) : undefined),
  before: () => {
    refuse = false;
  },
});
const render = (avatarColor: string | undefined) => page.render(snapshot(avatarColor));

const group = (label: "Color" | "Shape") => {
  const el = document.querySelector<HTMLElement>(`section[aria-label="Look"] [role="radiogroup"][aria-label="${label}"]`);
  if (el === null) throw new Error(`no ${label} in the Look setting`);
  return el;
};
const row = () => group("Color");
const swatch = (name: string) => {
  const el = row().querySelector<HTMLButtonElement>(`[role="radio"][aria-label="${name}"]`);
  if (el === null) throw new Error(`no ${name} swatch`);
  return el;
};
const shapeRadio = (name: string) => {
  const el = group("Shape").querySelector<HTMLButtonElement>(`[role="radio"][aria-label="${name}"]`);
  if (el === null) throw new Error(`no ${name} shape`);
  return el;
};
const checked = () => [...row().querySelectorAll('[role="radio"][aria-checked="true"]')].map((el) => el.getAttribute("aria-label"));
const checkedShape = () => [...group("Shape").querySelectorAll('[role="radio"][aria-checked="true"]')].map((el) => el.getAttribute("aria-label"));
const iconBot = () => document.querySelector('section[aria-label="Icon"] [data-bot][data-color]')?.getAttribute("data-color");
const iconShape = () => document.querySelector('section[aria-label="Icon"] [data-bot][data-shape]')?.getAttribute("data-shape");
const sets = page.sets;

it("offers the palette, grey picked while the hub names none, and the Icon's bot in it", async () => {
  await render(undefined);
  expect([...row().querySelectorAll('[role="radio"]')].map((el) => el.getAttribute("aria-label"))).toEqual(["Mono", "Brown", "Red", "Orange", "Amber", "Green", "Teal", "Blue", "Purple", "Pink", "Grey"]);
  expect(checked()).toEqual(["Grey"]);
  expect(swatch("Grey").tabIndex).toBe(0);
  expect(swatch("Green").tabIndex).toBe(-1);
  expect(iconBot()).toBe("grey");
});

it("offers the five shapes, Pebble picked while the hub names none, each a small bot in the bot's color", async () => {
  await render("pink");
  expect([...group("Shape").querySelectorAll('[role="radio"]')].map((el) => el.getAttribute("aria-label"))).toEqual(["Pebble", "Ghost", "Kitty", "Bunny", "Toast"]);
  expect(checkedShape()).toEqual(["Pebble"]);
  expect([...group("Shape").querySelectorAll("[data-bot]")].map((el) => [el.getAttribute("data-shape"), el.getAttribute("data-color")])).toEqual([
    ["pebble", "pink"],
    ["ghost", "pink"],
    ["kitty", "pink"],
    ["bunny", "pink"],
    ["toast", "pink"],
  ]);
  expect(iconShape()).toBe("pebble");
});

it("picks a shape at once, saves it, and the bot wears what the hub's summary names; one it doesn't know is Pebble", async () => {
  const next = await render(undefined);
  await act(async () => {
    shapeRadio("Ghost").click();
    await Promise.resolve();
  });
  expect(checkedShape()).toEqual(["Ghost"]);
  await settle();
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", avatarShape: "ghost" }]);
  await next(snapshot(undefined, 2, "ghost"));
  expect(checkedShape()).toEqual(["Ghost"]);
  expect(iconShape()).toBe("ghost");
  await next(snapshot(undefined, 3, "dragon"));
  expect(checkedShape()).toEqual(["Pebble"]);
  expect(iconShape()).toBe("pebble");
});

it("shows an earlier name (an older app's lilac) as the color it became", async () => {
  await render("lilac");
  expect(checked()).toEqual(["Purple"]);
  expect(iconBot()).toBe("purple");
});

it("picks a color at once, saves it, and the bot wears what the hub's summary names", async () => {
  const next = await render(undefined);
  await act(async () => {
    swatch("Green").click();
    await Promise.resolve();
  });
  expect(checked()).toEqual(["Green"]);
  await settle();
  expect(sets()).toEqual([{ machineId: "devbox", projectId: "p1", avatarColor: "green" }]);
  await next(snapshot("green", 2));
  expect(checked()).toEqual(["Green"]);
  expect(iconBot()).toBe("green");
  // The one picked again sends nothing.
  await act(async () => {
    swatch("Green").click();
    await Promise.resolve();
  });
  expect(sets()).toHaveLength(1);
});

it("moves the pick with the arrow keys, round the ends", async () => {
  await render("grey");
  await act(async () => {
    swatch("Grey").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();
  });
  await settle();
  expect(sets().at(-1)).toEqual({ machineId: "devbox", projectId: "p1", avatarColor: "mono" });
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Mono");
});

it("says why when the hub refuses, and shows the saved color again", async () => {
  refuse = true;
  await render("blue");
  await act(async () => {
    swatch("Red").click();
    await Promise.resolve();
  });
  await settle();
  expect(checked()).toEqual(["Blue"]);
  expect(document.querySelector('section[aria-label="Look"] [role="alert"]')?.textContent).toContain("Only its owner changes it.");
});
