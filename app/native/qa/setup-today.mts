// Today's app at the same steps, sizes and data as setup.ts, for pictures side by side.
//
//   (in app/desktop) pnpm fixtures && pnpm qa:build
//   QA_SCALE=2 node app/native/qa/setup-today.mts <out> [light|dark] [wide|narrow] [step…]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { answered, asked, write } from "./setup-data.mts";

const [dir, theme = "light", width = "wide", ...only] = process.argv.slice(2);
if (!dir) throw new Error("setup-today.mts <out> [light|dark] [wide|narrow] [step…]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const desktop = resolve(import.meta.dirname, "../../desktop");
process.env.FLEETD_CHECK_FIXTURES = join(out, "data");
const { launch } = (await import(pathToFileURL(join(desktop, "qa/harness.ts")).href)) as typeof import("../../desktop/qa/harness.ts");
type Page = Awaited<ReturnType<typeof launch>>["page"];
const size = width === "narrow" ? { width: 900, height: 600 } : { width: 1280, height: 800 };
const scale = Number(process.env.QA_SCALE ?? "1");

type Step = (page: Page, snap: (name: string) => Promise<void>) => Promise<void>;
const go = (page: Page, route: string) => page.evaluate((to) => void (location.hash = to), route);

const steps: Record<string, [fixture: string, Step]> = {
  newbot: [
    "typical",
    async (page, snap) => {
      await go(page, "#/projects/add");
      await page.getByRole("textbox", { name: "Name" }).waitFor();
      await snap("newbot-open");
      await page.getByRole("button", { name: "Add a repo" }).click();
      await page.getByRole("option").first().waitFor();
      await snap("newbot-found");
      await page.keyboard.type("ledger");
      await snap("newbot-typed");
      await page.keyboard.press("Enter");
      await page.getByRole("textbox", { name: "Name" }).fill("Checkout");
      await snap("newbot-repos");
    },
  ],
  manage: [
    "bot-unsaved",
    async (page, snap) => {
      // Its sidebar hides itself in a narrow window.
      if (width === "narrow") await page.keyboard.press("Control+b");
      const row = page.locator("nav, aside, body").getByText("storefront", { exact: true }).first();
      await row.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Rename…" }).waitFor();
      await snap("bot-menu");
      await page.getByRole("menuitem", { name: "Rename…" }).click();
      await page.getByRole("dialog").getByRole("textbox").waitFor();
      await snap("bot-rename");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await row.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Delete…" }).click();
      await page.getByRole("dialog").getByRole("checkbox").waitFor();
      await snap("bot-delete");
      await page.getByRole("dialog").getByRole("checkbox").click();
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByText("storefront deleted").waitFor();
      await snap("bot-deleted");
    },
  ],
  first: [
    "first-start",
    async (page, snap) => {
      await go(page, "#/start");
      const repo = page.getByRole("button", { name: /checkout/ }).first();
      await repo.waitFor();
      await snap("first-repo");
      await repo.click();
      const start = page.getByRole("button", { name: "Start", exact: true });
      await start.waitFor();
      await snap("first-start");
      await start.click();
      const field = page.getByRole("textbox", { name: /Message/ });
      await field.waitFor();
      await snap("first-chat");
      await field.fill(asked);
      await page.keyboard.press("Enter");
      await page.getByRole("list").getByText(answered).waitFor();
      await snap("first-answer");
    },
  ],
  making: [
    "projects-cloning",
    async (page, snap) => {
      await go(page, "#/projects/add");
      await page.getByRole("textbox", { name: "Name" }).fill("Checkout");
      for (const repo of ["acme/checkout-v2", "acme/ledger-ui"]) {
        await page.getByRole("button", { name: "Add a repo" }).click();
        await page.getByRole("combobox", { name: "Repo to add" }).fill(repo);
        await page.keyboard.press("Enter");
        await page.getByRole("combobox", { name: "Repo to add" }).waitFor({ state: "detached" });
      }
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.locator('[role="progressbar"][aria-valuenow="42"]').waitFor();
      await snap("newbot-making");
    },
  ],
  automations: [
    "typical",
    async (page, snap) => {
      await go(page, "#/settings/automations?for=devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22");
      const more = page.getByRole("button", { name: "Weekday dependency check: more" });
      await more.waitFor();
      await snap("automations-list");
      await more.click();
      await page.getByRole("menuitem", { name: "Edit" }).waitFor();
      await snap("automations-menu");
      await page.getByRole("menuitem", { name: "Edit" }).click();
      await page.getByRole("textbox", { name: "Prompt" }).waitFor();
      await snap("automations-edit");
      await page.getByRole("button", { name: "Cancel" }).click();
      await page.locator('[data-automation="au_fixtureDeps1"]').getByRole("button", { name: "Runs" }).click();
      await page.getByRole("list", { name: "Runs" }).waitFor();
      await snap("automations-runs");
      await page.getByRole("button", { name: "Back to Automations" }).click();
      await more.click();
      await page.getByRole("menuitem", { name: "Delete" }).click();
      await page.getByRole("button", { name: "Keep it" }).waitFor();
      await snap("automations-delete");
      await page.getByRole("button", { name: "Keep it" }).click();
      await page.getByRole("button", { name: "New watcher" }).click();
      await page.getByLabel("How often").first().waitFor();
      await snap("automations-watch");
      await page.getByRole("button", { name: "Cancel" }).click();
      await page.getByRole("button", { name: "New automation" }).click();
      const own = page.getByRole("menuitem", { name: "Your own…" });
      await own.click();
      await page.getByRole("textbox", { name: "Name" }).fill("Weekly digest");
      await snap("automations-new");
      await page.getByText("Once", { exact: true }).click();
      await snap("automations-once");
      await page.getByText("Repeats", { exact: true }).click();
      await snap("automations-cron");
    },
  ],
  skills: [
    "skills",
    async (page, snap) => {
      await go(page, "#/settings/bot-memory?for=devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22");
      const add = page.getByRole("button", { name: "Add a skill" });
      await add.waitFor();
      await add.scrollIntoViewIfNeeded();
      await page.getByText("checkout-qa", { exact: true }).first().scrollIntoViewIfNeeded();
      await snap("skills-list");
      await add.click();
      await page.getByRole("menuitem", { name: "New skill…" }).click();
      await page.getByRole("dialog").getByRole("textbox").fill("Release notes");
      await snap("skills-new");
      await page.keyboard.press("Escape");
      await add.click();
      await page.getByRole("menuitem", { name: "Install from a source…" }).click();
      await page.getByRole("dialog").getByRole("textbox").first().waitFor();
      await snap("skills-install");
      await page.keyboard.press("Escape");
      await page.getByText("checkout-qa", { exact: true }).first().click();
      const inPanel = page.getByRole("button", { name: "History, restore or turn off" });
      await inPanel.waitFor();
      await inPanel.scrollIntoViewIfNeeded();
      await snap("skills-unfolded");
      await inPanel.click();
      await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
      await snap("skills-one");
      await page.getByText("History", { exact: false }).last().click();
      await page.getByText("Version 3", { exact: false }).first().waitFor();
      await snap("skills-history");
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.getByRole("textbox", { name: "SKILL.md" }).waitFor();
      await snap("skills-edit");
    },
  ],
  // Get started's steps are today's own samples, named as the native app's scenes (examples/scenes/start.rs).
  start: [
    "typical",
    async (page, snap) => {
      for (const [scene, sample] of Object.entries(started)) {
        await go(page, `#/start?sample=${sample}`);
        await page.getByRole("heading", { level: 1 }).waitFor();
        await snap(`start-${scene}`);
      }
    },
  ],
};
const started: Record<string, string> = {
  repo: "repo",
  "repo-pick": "repo-pick",
  "repo-none": "repo-none",
  model: "model",
  "model-testing": "model-testing",
  start: "start",
  "without-repo": "start-without-repo",
  member: "start-member",
  held: "start-held",
  paying: "start-checkout",
  paid: "start-paid-already",
  failed: "start-failed",
  adding: "start-adding",
  own: "start-own",
  "own-offline": "start-own-offline",
  "own-ready": "start-own-ready",
  "self-model": "self-model",
  "self-start": "self-start",
  team: "teammate-open",
};

const wanted = Object.entries(steps).filter(([name]) => only.length === 0 || only.includes(name));
write(join(out, "data"), wanted.map(([, [fixture]]) => fixture));
const one = async ([name, [fixture, step]]: (typeof wanted)[number]) => {
  const app = await launch(fixture as never);
  app.page.setDefaultTimeout(12_000);
  try {
    await app.app.evaluate(({ nativeTheme }, to) => void (nativeTheme.themeSource = to), theme as "light" | "dark");
    const cdp = await app.page.context().newCDPSession(app.page);
    await cdp.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: scale, mobile: false });
    await app.page.emulateMedia({ colorScheme: theme as "light" | "dark", reducedMotion: "reduce" });
    await step(app.page, async (shot) => {
      await app.page.waitForTimeout(400);
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(out, `${shot}-${theme}-${width}-today.png`), Buffer.from(data, "base64"));
    });
  } catch (error) {
    console.log(`${name}: ${String(error).split("\n").slice(0, 6).join("\n")}`);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
};
// Two at once, each on its own hub: a fixture's timed frames run from the launch.
const left = wanted.slice();
const lane = async () => {
  for (let next = left.shift(); next; next = left.shift()) await one(next);
};
await Promise.all([lane(), lane()]);
