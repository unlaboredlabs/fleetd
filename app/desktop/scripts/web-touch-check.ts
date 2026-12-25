// The web app under a finger, in Safari's engine at an iPhone's and an iPad's size: `node scripts/web-touch-check.ts`
// after `pnpm build:web`, `pnpm fixtures` and `playwright install webkit` (--dir: another build's out/web). It opens a fixture's workspace signed in
// (perf/web.ts --serve) and goes the way a person does: on a phone the list alone, a tap to a chat, its panel, and Back
// from each, and Settings; on a tablet the list beside the chat. Nothing may reach past the screen's side, and nothing throw. A real
// iPhone's keyboard and bars no emulation has: src/web/touch.test.ts keeps the numbers measured on one.
import { spawn } from "node:child_process";
import path from "node:path";
import { devices, type Page, webkit } from "@playwright/test";

const PORT = "4787";
const server = spawn(process.execPath, ["perf/web.ts", "--serve", "chat", "--port", PORT, ...process.argv.slice(2)], { cwd: path.resolve(import.meta.dirname, ".."), stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>((resolve, reject) => {
  server.stdout.once("data", () => resolve());
  server.once("exit", (code) => reject(new Error(`perf/web.ts --serve ended (${String(code)})`)));
});

const found: string[] = [];
const LIST = "#sidebar";
const CHAT = "main textarea";
/** The first bot's row in the list. */
const BOT = "#sidebar [data-reorder-row] button";

/** What shows of the named parts, and what sticks out past the window's side. In the page, as text: this script's types are Node's. */
const seen = (page: Page) =>
  page.evaluate<{ list: boolean; chat: boolean; over: number }>(`(() => {
    const shows = (at) => { const el = document.querySelector(at); return el !== null && el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 0; };
    return { list: shows(${JSON.stringify(LIST)}), chat: shows(${JSON.stringify(CHAT)}), over: document.documentElement.scrollWidth - window.innerWidth };
  })()`);

const expect = async (page: Page, where: string, list: boolean, chat: boolean) => {
  const now = await seen(page);
  if (now.list !== list) found.push(`${where}: the list of bots ${list ? "doesn't show" : "still shows"}`);
  if (now.chat !== chat) found.push(`${where}: the message box ${chat ? "doesn't show" : "still shows"}`);
  if (now.over > 0) found.push(`${where}: the page is ${String(now.over)} px wider than the screen`);
};

const browser = await webkit.launch();
const open = async (device: string): Promise<Page> => {
  const context = await browser.newContext({ ...devices[device], ignoreHTTPSErrors: true, serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  // Safari's word for a measure taken again on the next frame, not an error.
  page.on("pageerror", (e) => /ResizeObserver loop/u.test(e.message) || found.push(`${device}: ${e.message}`));
  await page.goto(`https://localhost:${PORT}/`);
  await page.locator(BOT).first().waitFor();
  return page;
};
const phone = async () => {
  const at = "iPhone 15";
  const page = await open(at);
  await expect(page, `${at}, opened`, true, false);
  await page.locator(BOT).first().tap();
  await page.locator(CHAT).waitFor();
  await expect(page, `${at}, a chat`, false, true);
  await page.locator('[data-opens="panel"]').first().tap();
  await page.locator(CHAT).waitFor({ state: "hidden" });
  await expect(page, `${at}, the chat's panel`, false, false);
  await page.getByRole("button", { name: "Back", exact: true }).tap();
  await page.locator(CHAT).waitFor();
  await expect(page, `${at}, back to the chat`, false, true);
  await page.getByRole("button", { name: "Back", exact: true }).tap();
  await page.locator(BOT).first().waitFor();
  await expect(page, `${at}, back to the list`, true, false);
};
/** Settings on the tallest iPhone: the whole screen; and on its side the list marks the page beside it. */
const settings = async () => {
  const at = "iPhone 15 Pro Max";
  const page = await open(at);
  await page.setViewportSize({ width: 430, height: 844 });
  await page.evaluate("location.hash = '#/settings'");
  const sheet = '[role="dialog"][aria-label="Settings"]';
  const current = `${sheet} [aria-current="page"]`;
  await page.locator(current).waitFor();
  const height = await page.evaluate<number>(`document.querySelector(${JSON.stringify(sheet)}).offsetHeight`);
  if (height !== 844) found.push(`${at}, Settings: ${String(height)} px of the screen's 844`);
  const marked = `getComputedStyle(document.querySelector(${JSON.stringify(current)})).backgroundColor !== "rgba(0, 0, 0, 0)"`;
  if (await page.evaluate<boolean>(marked)) found.push(`${at}, Settings: its list marks a page that isn't open`);
  await page.setViewportSize({ width: 852, height: 393 });
  await page.waitForFunction(marked, undefined, { timeout: 3_000 }).catch(() => found.push(`${at} on its side, Settings: the list doesn't mark the page beside it`));
};
const tablet = async () => {
  for (const at of ["iPad Pro 11", "iPad Pro 11 landscape"]) {
    const page = await open(at);
    await page.locator(BOT).first().tap();
    await page.locator(CHAT).waitFor();
    await expect(page, `${at}, a chat`, true, true);
  }
};
try {
  const done = await Promise.allSettled([phone(), settings(), tablet()]);
  for (const each of done) if (each.status === "rejected") found.push(each.reason instanceof Error ? each.reason.message : String(each.reason));
} finally {
  await browser.close();
  server.kill();
}
if (found.length > 0) {
  console.error(`The web app by touch, in Safari's engine:\n${found.join("\n")}`);
  process.exit(1);
}
console.log("The web app opens and works by touch in Safari's engine: an iPhone, an iPad upright and sideways");
process.exit(0);
