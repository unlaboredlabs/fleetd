// The web app under a finger, in Safari's engine at an iPhone's and an iPad's size: `node scripts/web-touch-check.ts`
// after `pnpm build:web`, `pnpm fixtures` and `playwright install webkit` (--dir: another build's out/web). It opens a fixture's workspace signed in
// (perf/web.ts --serve) and goes the way a person does: on a phone the list alone, a tap to a chat, its panel, and Back
// from each (the browser's own closes what is open over the page first), and Settings; on a tablet the list beside the
// chat. Nothing may reach past the screen's side, and nothing throw. A real iPhone's keyboard and bars no
// emulation has: src/web/touch.test.ts keeps the numbers measured on one.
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
  // A keyboard comes up (touch.ts marks the page so) after a touch in the chat: its last message stays over the box.
  const log = page.getByLabel("Conversation with the bot");
  await log.tap({ position: { x: 200, y: 300 } });
  await page.evaluate("document.documentElement.toggleAttribute('data-covered', true); document.documentElement.style.setProperty('--window-h', '384px')");
  const under = () => log.evaluate((el: { scrollHeight: number; clientHeight: number; scrollTop: number }) => [el.clientHeight, el.scrollHeight - el.clientHeight - el.scrollTop] as const);
  await page.waitForTimeout(300);
  const [height, below] = await under();
  if (height !== 384 || below > 1) found.push(`${at}, a chat over the keyboard: ${String(height)} px tall, its end ${String(below)} px below the view`);
  // The keyboard goes, and an answer comes in the same moment: the end stays in view for a reader who was at it.
  const pad = (row: 0 | -1, side: "Top" | "Bottom", px: string) => page.evaluate(`[...document.querySelectorAll("main [data-index]")].at(${String(row)}).style.padding${side} = "${px}"`);
  await pad(0, "Top", "600px");
  await page.waitForTimeout(300);
  await page.evaluate("document.documentElement.toggleAttribute('data-covered', false); document.documentElement.style.removeProperty('--window-h')");
  await page.waitForTimeout(50);
  await pad(-1, "Bottom", "200px");
  await page.waitForTimeout(300);
  const [, after] = await under();
  if (after > 1) found.push(`${at}, a chat once the keyboard went: what comes next ends ${String(after)} px below the view`);
  await pad(0, "Top", "");
  await pad(-1, "Bottom", "");
  // What the empty box says while its bot works is longer than a phone's row: it stays on one.
  const boxes = await page.locator(CHAT).evaluate((el: { placeholder: string; clientHeight: number }) => {
    const [words, one] = [el.placeholder, el.clientHeight];
    el.placeholder = "Message storefront. It reads this at its next step, or as soon as it can";
    const long = el.clientHeight;
    el.placeholder = words;
    return [one, long];
  });
  if (boxes[0] !== boxes[1]) found.push(`${at}, the empty message box: ${String(boxes[1])} px tall with a long line in it, ${String(boxes[0])} with a short one`);
  // A message's menu: a tap beside it closes that and presses nothing under it.
  await page.locator("main [data-context-menu]", { hasText: "Two calls" }).dispatchEvent("contextmenu", { clientX: 150, clientY: 250 });
  await page.locator('[role="menu"]').waitFor();
  const kept = page.evaluate<boolean>("new Promise((done) => window.addEventListener('touchend', (e) => done(e.defaultPrevented), { once: true }))");
  await page.touchscreen.tap(327, 577);
  if (!(await kept)) found.push(`${at}, a tap beside a menu presses what is under it`);
  await page.locator('[role="menu"]').waitFor({ state: "detached" });
  await page.locator('[data-opens="panel"]').first().tap();
  await page.locator(CHAT).waitFor({ state: "hidden" });
  await expect(page, `${at}, the chat's panel`, false, false);
  await page.getByRole("button", { name: "Back", exact: true }).tap();
  await page.locator(CHAT).waitFor();
  await expect(page, `${at}, back to the chat`, false, true);
  await page.getByRole("button", { name: "Back", exact: true }).tap();
  await page.locator(BOT).first().waitFor();
  await expect(page, `${at}, back to the list`, true, false);
  // Something open over a page: the browser's Back closes it, and the next one is the page's.
  const OPEN = '[role="dialog"][data-state="open"]';
  await page.getByRole("button", { name: "Search", exact: true }).tap();
  await page.locator(OPEN).waitFor();
  if ((await page.locator(`${OPEN} kbd >> visible=true`).count()) > 0 || (await page.getByText("Esc closes").isVisible())) found.push(`${at}, Search: it tells a finger which keys to press`);
  await page.goBack();
  await page.locator(OPEN).waitFor({ state: "detached" }).catch(() => found.push(`${at}, Search: Back leaves it open`));
  await expect(page, `${at}, Back with Search open`, true, false);
  // Two quick ones with a page open inside it: one step each, and the app stays.
  await page.locator('[data-opens="connections"]').tap();
  await page.locator(OPEN).getByRole("button", { name: "Add", exact: true }).tap();
  await page.getByRole("button", { name: "Back to Connections", exact: true }).waitFor();
  await page.goBack();
  await page.waitForTimeout(100);
  await page.goBack();
  await page.locator(OPEN).waitFor({ state: "detached" }).catch(() => found.push(`${at}, Connections: two quick Backs leave it open`));
  await expect(page, `${at}, two quick Backs in Connections`, true, false);
  await page.locator(BOT).first().tap();
  await page.locator(CHAT).waitFor();
  await page.goBack();
  await page.locator(BOT).first().waitFor();
  await expect(page, `${at}, Back in a chat`, true, false);
};
/** A few choices side by side on a small Android phone: each on one line, in its own box. */
const choices = async () => {
  const at = "360 px wide, Rules & access";
  const page = await open("iPhone 15");
  await page.setViewportSize({ width: 360, height: 720 });
  await page.evaluate("location.hash = '#/settings/rules'");
  const choice = page.getByRole("button", { name: "Merge, then verify", exact: true });
  await choice.waitFor();
  const [box, words] = await choice.evaluate((el: { offsetHeight: number; scrollHeight: number }) => [el.offsetHeight, el.scrollHeight] as const);
  if (box < 36) found.push(`${at}: a choice ${String(box)} px tall, too little for a finger`);
  if (words > box) found.push(`${at}: a choice's words are ${String(words)} px tall in a box of ${String(box)}`);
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
  const done = await Promise.allSettled([phone(), choices(), settings(), tablet()]);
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
