// Making a bot, the first start, automations and skills in the real app, on the data today's app shows (replay.ts).
//
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   WINIT_X11_SCALE_FACTOR=2 xvfb-run -a -s "-screen 0 2600x1700x24" bun app/native/qa/setup.ts <out> [light|dark] [wide|narrow] [step…]
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { open } from "./drive.ts";
import { replay } from "./replay.ts";
import { answered, asked, write } from "./setup-data.mts";

const [dir, theme = "light", width = "wide", ...only] = process.argv.slice(2);
if (!dir) throw new Error("setup.ts <out> [light|dark] [wide|narrow] [step…]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const nap = (ms: number) => new Promise((done) => setTimeout(done, ms));
const size = width === "narrow" ? { width: 900, height: 600 } : { width: 1280, height: 800 };

const paired = async (fixture: string) => {
  const hub = replay(join(out, "data", `${fixture}.json`));
  const app = await open(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-setup-")), theme, size);
  await app.tap("signin.own");
  await app.tap("signin.address");
  await app.type(hub.url);
  await app.key("Tab");
  await app.type(hub.code);
  await app.key("Enter");
  return { hub, app, snap: (step: string) => app.snap(join(out, `${step}-${theme}-${width}.png`)) };
};

type Drive = Awaited<ReturnType<typeof paired>>;
const steps: Record<string, [fixture: string, (at: Drive) => Promise<void>]> = {
  newbot: [
    "typical",
    async ({ app, snap }) => {
      await app.tap("new-bot");
      await app.at("newbot.name");
      await snap("newbot-open");
      await app.tap("newbot.plus");
      await app.at("newbot.found.0");
      await snap("newbot-found");
      await app.type("ledger");
      await snap("newbot-typed");
      await app.key("Enter");
      await app.tap("newbot.name");
      await app.type("Checkout");
      await snap("newbot-repos");
    },
  ],
  manage: [
    "bot-unsaved",
    async ({ app, snap }) => {
      const row = "row.devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22";
      await app.menu(row);
      await app.at("menu-5");
      await snap("bot-menu");
      await app.tap("menu-5");
      await app.at("bot.name");
      await snap("bot-rename");
      await app.key("Escape");
      await app.menu(row);
      await app.tap("menu-11");
      await app.at("bot.folder");
      await nap(200);
      await snap("bot-delete");
      await app.tap("bot.folder");
      await app.tap("bot.go");
      await app.see("storefront deleted");
      await snap("bot-deleted");
    },
  ],
  // From an empty workspace to the first answer: nothing here is a shortcut a person doesn't have.
  first: [
    "first-start",
    async ({ app, snap }) => {
      await app.at("start.repo.1");
      await snap("first-repo");
      await app.tap("start.repo.1");
      await app.at("start.go");
      await snap("first-start");
      await app.tap("start.go");
      await app.at("composer");
      await snap("first-chat");
      await app.tap("composer");
      await app.type(asked);
      await app.key("Enter");
      await app.see(answered);
      await snap("first-answer");
    },
  ],
  making: [
    "projects-cloning",
    async ({ app, snap }) => {
      await app.tap("new-bot");
      await app.at("newbot.name");
      await app.type("Checkout");
      for (const repo of ["acme/checkout-v2", "acme/ledger-ui"]) {
        await app.tap("newbot.plus");
        await app.type(repo);
        await app.key("Enter");
      }
      await app.tap("newbot.create");
      await app.see("42%", 15);
      await snap("newbot-making");
    },
  ],
};

const wanted = Object.entries(steps).filter(([name]) => only.length === 0 || only.includes(name));
write(join(out, "data"), wanted.map(([, [fixture]]) => fixture));
const one = async ([name, [fixture, step]]: (typeof wanted)[number]) => {
  const at = await paired(fixture);
  try {
    await step(at);
    console.log(`ok   ${name}`);
  } catch (error) {
    await at.snap(`${name}-failed`).catch(() => undefined);
    console.log(`FAIL ${name}: ${String(error)}`);
    process.exitCode = 1;
  } finally {
    await at.app.end();
    await at.hub.stop();
  }
};
// Two at once: more make a small computer miss a step's time.
const left = wanted.slice();
const lane = async () => {
  for (let next = left.shift(); next; next = left.shift()) await one(next);
};
await Promise.all([lane(), lane()]);
process.exit();
