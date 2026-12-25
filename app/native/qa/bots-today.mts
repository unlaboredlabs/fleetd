// Today's app at the same steps, sizes and data as bots.ts, for pictures side by side.
//
//   (in app/desktop) pnpm fixtures && pnpm qa:build
//   QA_SCALE=2 node app/native/qa/bots-today.mts <out> [light|dark] [wide|narrow] [step…]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { storefront, write } from "./bots-data.mts";

const [dir, theme = "light", width = "wide", ...only] = process.argv.slice(2);
if (!dir) throw new Error("bots-today.mts <out> [light|dark] [wide|narrow] [step…]");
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

/** A row by its words, in sight. */
const into = async (page: Page, words: string) => {
  await page.getByText(words, { exact: true }).last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
};
const of = `${storefront.machineId}/${storefront.projectId}`;

const steps: Record<string, [fixture: string, Step]> = {
  list: [
    "bots",
    async (page, snap) => {
      await go(page, "#/settings/projects");
      await page.getByRole("searchbox").or(page.getByPlaceholder("Search bots")).first().waitFor();
      await snap("list");
      await page.getByPlaceholder("Search bots").fill("api");
      await snap("list-found");
    },
  ],
  general: [
    "bots",
    async (page, snap) => {
      await go(page, `#/settings/projects?for=${of}`);
      await page.getByText("Bot profile").first().waitFor();
      await snap("general");
      for (const [words, name] of [["Environment variables", "code"], ["Computer image", "computer"], ["Delete bot…", "foot"]] as const) {
        await into(page, words);
        await snap(`general-${name}`);
      }
    },
  ],
  rules: [
    "bots",
    async (page, snap) => {
      await go(page, `#/settings/rules?for=${of}`);
      await page.getByText("Who merges", { exact: true }).first().waitFor();
      await snap("rules");
      await into(page, "Browser sign-ins");
      await snap("rules-foot");
    },
  ],
  memory: [
    "bots",
    async (page, snap) => {
      await go(page, `#/settings/bot-memory?for=${of}`);
      await page.getByText("Waiting for an admin", { exact: true }).first().waitFor();
      await snap("memory");
      await into(page, "Public repo: nothing private in PRs or docs.");
      await snap("memory-entries");
      const tidied = page.getByRole("button", { name: /Memory tidied/ }).first();
      await tidied.scrollIntoViewIfNeeded();
      await tidied.click();
      await snap("memory-changes");
      await into(page, "Built-in prompts");
      await snap("memory-foot");
    },
  ],
  topic: [
    "bots",
    async (page, snap) => {
      await go(page, `#/settings/bot-memory?for=${of}`);
      await page.getByRole("button", { name: /^Edit “No npm here/ }).first().click();
      await snap("memory-edit");
      await page.keyboard.press("Escape");
      await page.getByText("Edit as text", { exact: true }).first().click();
      await snap("memory-text");
      await page.getByText("Show entries", { exact: true }).first().click();
      await page.getByText("deploys", { exact: true }).last().click();
      await snap("memory-topic");
    },
  ],
  prompts: [
    "bots",
    async (page, snap) => {
      await go(page, `#/settings/prompts?for=${of}`);
      await page.getByText("Edited", { exact: true }).first().waitFor();
      await snap("prompts");
      const kind = page.getByRole("button", { name: /^The lead/ }).first();
      await kind.scrollIntoViewIfNeeded();
      await kind.click();
      await snap("prompts-kind");
      await go(page, `#/settings/prompts?prompt=router&for=${of}`);
      await page.getByRole("button", { name: /Delete/ }).first().waitFor();
      await snap("prompt-retired");
      await page.getByRole("button", { name: /Delete/ }).first().click();
      await snap("prompt-retired-delete");
      await page.keyboard.press("Escape");
      await go(page, `#/settings/prompts?prompt=task.brief.write&for=${of}`);
      const text = page.getByRole("textbox", { name: /: text$/ }).first();
      await text.waitFor();
      await snap("prompt");
      await text.click();
      await page.keyboard.type("Be quick. {{who}} ");
      await page.waitForTimeout(700);
      await page.getByRole("button", { name: /^Save/ }).first().scrollIntoViewIfNeeded();
      await snap("prompt-typed");
    },
  ],
  defaults: [
    "bots",
    async (page, snap) => {
      await go(page, "#/settings/hub/agents");
      await page.getByText("Built-in prompts", { exact: true }).first().waitFor();
      await snap("defaults");
      await go(page, "#/settings/hub/prompts");
      await page.getByText("Edited", { exact: true }).first().waitFor();
      await snap("defaults-prompts");
      await go(page, "#/settings/hub/prompts?prompt=lead.start");
      const reset = page.getByRole("button", { name: /^(Reset|Use the new built-in)/ }).first();
      await reset.waitFor();
      await snap("defaults-stale");
      await reset.scrollIntoViewIfNeeded();
      await snap("defaults-stale-foot");
      await reset.click();
      await snap("defaults-reset");
    },
  ],
  mine: [
    "bots",
    async (page, snap) => {
      await go(page, "#/settings/your-memory");
      await page.getByText("Import from another assistant").first().waitFor();
      await snap("mine");
      await page.getByText("Import…", { exact: true }).first().click();
      await into(page, "Add to Memory");
      await snap("mine-import");
    },
  ],
  member: [
    "bots-member",
    async (page, snap) => {
      await go(page, `#/settings/rules?for=${of}`);
      await page.getByText("Only admins can change this.").first().waitFor();
      await snap("member-rules");
      await go(page, `#/settings/bot-memory?for=${of}`);
      await page.getByText("Waiting for an admin", { exact: true }).first().waitFor();
      await snap("member-memory");
    },
  ],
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
