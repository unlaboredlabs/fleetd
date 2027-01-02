import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { holdView, launch, setView, settle } from "./harness.ts";
import { sizes, type FixtureName, type SizeName } from "./registry.ts";

test.describe.configure({ mode: "parallel" });

// Every kind of card that asks for something (fixtures/inline/asks.json), answered in the real app: its height is
// recorded at each layout from before the first press to after the hub's answer, so one that is taller only while it
// sends fails too, and what stands under it may not move.

/** Kinds whose yes asks once more, needs something typed first, or opens a form first. */
const YES = /^(Approve|Allow this site|Click it|Send it|Delete it|Share it|Pay.*|Do it|Approve anyway|Import.*|Ask again|Save secret|Fill it in|Sign in|Yes, .*)$/u;
const NO = /^(Deny|Not now|Don.t.*|Keep it blocked|Dismiss|Skip)$/u;
const CARD = "[data-request], [data-vault-import], [data-screen-card]";

// Taller than the chat's rows together, so every card is drawn; the second as narrow as the web app gets.
const views = { "a wide window": { width: 1400, height: 9000 }, "a window with its panels": { width: 1100, height: 9000 }, "the narrowest chat": { width: 360, height: 14_000 } };

const idsOf = (page: Page) =>
  page.locator(CARD).evaluateAll((cards) => cards.map((c) => c.getAttribute("data-request") ?? c.getAttribute("data-vault-import") ?? c.getAttribute("data-screen-card") ?? ""));

// Opens the chat tall enough that its virtual list mounts every card. On macOS a late native resize can snap the
// viewport back to the screen's height and unmount the upper cards, so holdView restores the tall size before checking.
async function openAsks(app: ElectronApplication, page: Page, size: { width: number; height: number }) {
  (sizes as Record<string, { width: number; height: number }>)["asks"] = size;
  await setView(app, page, "asks" as SizeName, "light");
  await page.evaluate(() => (window.location.hash = "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22"));
  await expect
    .poll(
      async () => {
        await holdView(page);
        return (await idsOf(page)).length;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThan(25);
  await settle(page);
  await holdView(page);
}

for (const [where, size] of Object.entries(views))
  for (const [how, fixture, words] of [
    ["approved", "inline-asks", YES],
    ["denied", "inline-asks", NO],
    ["not getting through", "inline-asks-failed", YES],
  ] as const satisfies readonly (readonly [string, FixtureName, RegExp])[])
    test(`no card that asks changes height when it is answered: ${how}, in ${where}`, async () => {
      // On Linux, compositing these 9,000–14,000 px windows through SwiftShader can stall a click for 30 s.
      // Let Chromium composite in software directly. Keep the full layout, real clicks and every height sample.
      const { app, page, settled, close } = await launch(fixture, undefined, { softwareCompositing: true });
      try {
        await settled();
        await openAsks(app, page, size);
        await expect(page.locator('[data-request="Q101"]')).toBeVisible();
        await expect(page.locator('[data-request="Q124"]')).toBeVisible();
        const ids = await idsOf(page);
        expect(ids.length).toBeGreaterThan(25);
        const moved: string[] = [];
        let answered = 0;
        for (const id of ids) {
          await holdView(page);
          const card = page.locator(`[data-request="${id}"], [data-vault-import="${id}"], [data-screen-card="${id}"]`);
          for (const input of await card.locator('input:not([type="checkbox"])').all()) await input.fill("made-up");
          const press = card.getByRole("button", { name: words });
          if ((await press.count()) === 0) continue;
          await card.evaluate((el) => {
            const seen: number[] = [];
            (window as unknown as { seen: number[] }).seen = seen;
            const look = () => {
              if ((window as unknown as { seen: number[] }).seen !== seen) return;
              seen.push(Math.round(el.getBoundingClientRect().height * 2) / 2);
              requestAnimationFrame(look);
            };
            look();
          });
          answered += 1;
          // A yes that asks once more is pressed twice.
          for (let i = 0; i < 2 && (await press.count()) > 0 && (i === 0 || (await press.first().textContent())?.startsWith("Yes") === true); i++) {
            await press.last().click();
            await page.waitForTimeout(250);
          }
          await page.waitForTimeout(250);
          const heights = [...new Set(await page.evaluate(() => (window as unknown as { seen: number[] }).seen))];
          if (heights.length !== 1) moved.push(`${id}: ${heights.join(" → ")}`);
        }
        expect(answered).toBeGreaterThan(20);
        expect(moved).toEqual([]);
      } finally {
        await close();
      }
    });

// The page's picture stands as high on its way and failed as it does there, so nothing under it moves when it comes.
test("a final click's card is as high before its picture loads, with it and without", async () => {
  const heights: number[] = [];
  for (const fixture of ["inline-asks", "inline-asks-failed"] as const satisfies readonly FixtureName[]) {
    const { app, page, settled, close } = await launch(fixture);
    try {
      await settled();
      await openAsks(app, page, views["a wide window"]);
      const card = page.locator('[data-request="Q107"]');
      if (fixture === "inline-asks") await expect(card.locator("img")).toBeVisible();
      else await expect(card.locator('[aria-busy="false"]')).toBeVisible();
      heights.push(await card.evaluate((el) => el.getBoundingClientRect().height));
    } finally {
      await close();
    }
  }
  expect(heights[0]).toBeGreaterThan(140);
  expect(heights[1]).toBe(heights[0]);
});
