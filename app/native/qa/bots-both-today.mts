// Today's app for bots-both.ts: paired with the workspace it is given, then told what to do by one JSON line at a time.
//   {"go":"#/settings/…"} opens a page · {"see":"words"} says when they show · {"gone":"words"} when they no longer do ·
//   {"chosen":"name"} when that choice is · {"holds":"words"} when a field has them · {"press":"name"} a button ·
//   {"type":"words"} at the end of the page's text field · {"snap":"file"} · {} ends it. Each answers {"at": the time, in ms}.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const [url = "", code = "", theme = "light"] = process.argv.slice(2);
const harness = resolve(import.meta.dirname, "../../desktop/qa/harness.ts");
const { launch } = (await import(pathToFileURL(harness).href)) as typeof import("../../desktop/qa/harness.ts");
const app = await launch(undefined, undefined, { realClock: true });
const { page } = app;
page.setDefaultTimeout(8000);
await app.app.evaluate(({ nativeTheme }, to) => void (nativeTheme.themeSource = to), theme as "light" | "dark");
const cdp = await page.context().newCDPSession(page);
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
const say = (it: unknown) => void process.stdout.write(`${JSON.stringify(it)}\n`);
type Told = { go?: string; see?: string; gone?: string; chosen?: string; holds?: string; press?: string; type?: string; snap?: string };

const run = async (it: Told) => {
  if (it.go) await page.evaluate((to) => void (location.hash = to), it.go);
  if (it.see) await page.getByText(it.see).first().waitFor();
  if (it.gone) await page.getByText(it.gone).first().waitFor({ state: "detached" });
  if (it.chosen) await page.getByRole("button", { name: it.chosen, pressed: true }).first().waitFor();
  if (it.holds) await page.waitForFunction((words) => [...document.querySelectorAll("textarea")].some((one) => one.value.includes(words)), it.holds);
  let at = Date.now();
  if (it.press) {
    // When the button got the press, not when Playwright began to look for it.
    const pressed = page.evaluate(() => new Promise<number>((done) => addEventListener("click", () => done(Date.now()), { capture: true, once: true })));
    await page.getByRole("button", { name: it.press }).first().click();
    at = await pressed;
  }
  if (it.type) {
    // The chat behind has a field too.
    await page.getByRole("dialog").locator("textarea").first().press("ControlOrMeta+End");
    await page.keyboard.type(it.type);
  }
  if (it.snap) {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(it.snap, Buffer.from(data, "base64"));
  }
  return at;
};

try {
  const address = page.getByRole("textbox", { name: "Workspace address" });
  if (!(await address.isVisible().catch(() => false))) await page.getByText(/your own workspace|own address|self-hosted/iu).first().click({ timeout: 6000 }).catch(() => undefined);
  await address.fill(url);
  await page.getByRole("textbox", { name: "Pairing code" }).fill(code);
  await page.keyboard.press("Enter");
  await page.getByText("Website").first().waitFor();
  say({ at: Date.now() });
  for await (const line of createInterface({ input: process.stdin })) {
    const it = JSON.parse(line) as Told;
    if (Object.keys(it).length === 0) break;
    say(await run(it).then((at) => ({ at }), async (error: unknown) => {
      await page.screenshot({ path: `${process.env.TMPDIR ?? "/tmp"}/today-stuck.png` }).catch(() => undefined);
      return { error: String(error).split("\n")[0] };
    }));
  }
} catch (error) {
  await page.screenshot({ path: `${process.env.TMPDIR ?? "/tmp"}/today-stuck.png` }).catch(() => undefined);
  say({ error: String(error).split("\n").slice(0, 4).join(" ") });
} finally {
  // Words not saved would hold its window open.
  await Promise.race([app.close(), new Promise((done) => setTimeout(done, 3000))]);
  app.app.process().kill("SIGKILL");
}
process.exit(0);
