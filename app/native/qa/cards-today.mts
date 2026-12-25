// Today's app with the same cards as the scenes `cards-…`, for pictures side by side: every card of one fixture in a
// window tall enough for them.
//
//   (in app/desktop) pnpm fixtures && pnpm qa:build
//   xvfb-run -a node app/native/qa/cards-today.mts <out> [light|dark] [fixture…]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [dir, theme = "light", ...only] = process.argv.slice(2);
if (!dir) throw new Error("cards-today.mts <out> [light|dark] [fixture…]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const harness = resolve(import.meta.dirname, "../../desktop/qa/harness.ts");
const { launch } = (await import(pathToFileURL(harness).href)) as typeof import("../../desktop/qa/harness.ts");
for (const name of only.length > 0 ? only : ["inline-asks", "inline-bots", "inline-hidden", "inline-google"]) {
  const app = await launch(name as never);
  try {
    const { page } = app;
    page.setDefaultTimeout(8_000);
    await app.app.evaluate(({ nativeTheme }, to) => void (nativeTheme.themeSource = to), theme as "light" | "dark");
    await page.emulateMedia({ colorScheme: theme as "light" | "dark", reducedMotion: "reduce" });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1250, height: 3900, deviceScaleFactor: 2, mobile: false });
    // The cards are in this bot's chat.
    await page.locator("nav, aside, body").getByText("storefront", { exact: true }).first().click();
    await app.settled();
    // A chat with something unread opens there: its end is where the last cards are.
    const latest = page.getByRole("button", { name: "Latest" });
    if (await latest.isVisible()) await latest.click();
    await app.settled();
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(out, `today-${name}-${theme}.png`), Buffer.from(data, "base64"));
    // The page a click is on stands further up; its picture opens large in the viewer.
    const page107 = page.locator('[data-request="Q107"]');
    if (name === "inline-asks") {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1250, height: 900, deviceScaleFactor: 2, mobile: false });
      for (let up = 0; up < 40 && !(await page107.isVisible()); up++) {
        await page.mouse.move(600, 400);
        await page.mouse.wheel(0, -600);
        await page.waitForTimeout(80);
      }
      await page107.scrollIntoViewIfNeeded();
      await page107.locator("img").first().waitFor();
      await page.waitForTimeout(300);
      await page107.screenshot({ path: join(out, `today-click-${theme}.png`) });
      await page107.locator("img").first().click({ force: true });
      await page.waitForTimeout(600);
      await page.screenshot({ path: join(out, `today-click-large-${theme}.png`) });
    }
  } catch (error) {
    console.log(`${name}: ${String(error).split("\n").slice(0, 6).join("\n")}`);
    await app.page.screenshot({ path: join(out, `today-failed-${theme}.png`) }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}
