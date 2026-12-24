// A bot's pages of Settings in the real app, on the data today's app shows (replay.ts); bots-today.mts takes today's.
//
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   WINIT_X11_SCALE_FACTOR=2 xvfb-run -a -s "-screen 0 2600x1700x24" bun app/native/qa/bots.ts <out> [light|dark] [wide|narrow] [step…]
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { storefront, write } from "./bots-data.mts";
import { open } from "./drive.ts";
import { replay } from "./replay.ts";

const [dir, theme = "light", width = "wide", ...only] = process.argv.slice(2);
if (!dir) throw new Error("bots.ts <out> [light|dark] [wide|narrow] [step…]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });
const size = width === "narrow" ? { width: 900, height: 600 } : { width: 1280, height: 800 };

const paired = async (fixture: string) => {
  const hub = replay(join(out, "data", `${fixture}.json`));
  const app = await open(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-bots-")), theme, size);
  await app.tap("signin.own");
  await app.tap("signin.address");
  await app.type(hub.url);
  await app.key("Tab");
  await app.type(hub.code);
  await app.key("Enter");
  // Not the list of bots, which a narrow window puts away.
  await app.at("send");
  await app.chord(",", "Comma");
  return { hub, app, snap: (step: string) => app.snap(join(out, `${step}-${theme}-${width}.png`)) };
};

type Drive = Awaited<ReturnType<typeof paired>>;
const row = `bot.${storefront.machineId}/${storefront.projectId}`;
const page = async ({ app }: Drive, name: string) => {
  await app.tap("page.Bots");
  await app.tap(row);
  if (name !== "Bot") await app.tap(`page.${name}`);
};
const steps: Record<string, [fixture: string, (at: Drive) => Promise<void>]> = {
  list: [
    "bots",
    async ({ app, snap }) => {
      await app.tap("page.Bots");
      await app.at(row);
      await snap("list");
      await app.tap("bots.search");
      await app.type("api");
      await snap("list-found");
    },
  ],
  general: [
    "bots",
    async (at) => {
      const { app, snap } = at;
      await page(at, "Bot");
      await app.at("projects.look");
      await snap("general");
      for (const [key, name] of [["projects.repos", "code"], ["projects.computer", "computer"], ["projects.delete", "foot"]] as const) {
        await app.into(key);
        await snap(`general-${name}`);
      }
      await app.into("repo.add");
      await app.tap("repo.add");
      await app.at("repo.from");
      await snap("general-add");
      await app.key("Escape");
      await app.tap("repo.storefront-api");
      await app.at("repo.remove");
      await snap("general-repo");
      await app.tap("repo.remove");
      await app.at("repo.go");
      await snap("general-repo-remove");
    },
  ],
  rules: [
    "bots",
    async (at) => {
      const { app, snap } = at;
      await page(at, "Rules");
      await app.at("projects.merges");
      await snap("rules");
      await app.tap("merges.rules");
      await app.at("rules.itself");
      await snap("rules-edit");
      await app.tap("merges.rules");
      await app.into("pay.pick");
      await app.tap("pay.pick");
      await app.into("projects.payments");
      await snap("rules-card");
      await app.tap("pay.pick");
      await app.into("signins.forget");
      await snap("rules-foot");
      await app.tap("signins.forget");
      await app.at("signins.go");
      await snap("rules-forget");
    },
  ],
  memory: [
    "bots",
    async (at) => {
      const { app, snap } = at;
      await page(at, "BotMemory");
      await app.at("memory-held");
      await snap("memory");
      await app.into("topic.deploys");
      await snap("memory-entries");
      await app.into("change.m30");
      await app.tap("change.m30.fold");
      await snap("memory-changes");
      await app.into("builtin-prompts");
      await snap("memory-foot");
    },
  ],
  topic: [
    "bots",
    async (at) => {
      const { app, snap } = at;
      await page(at, "BotMemory");
      await app.into("memory");
      await app.tap("line.MEMORY.md.1.- No npm here: use pnpm..edit");
      await app.at("words.MEMORY.md.- No npm here: use pnpm.");
      await snap("memory-edit");
      await app.key("Escape");
      await app.tap("text.MEMORY.md.open");
      await app.at("text.MEMORY.md");
      await snap("memory-text");
      await app.tap("text.MEMORY.md.open");
      await app.into("topic.deploys");
      await app.tap("topic.deploys");
      await app.at("text.deploys.md.open");
      await snap("memory-topic");
    },
  ],
  prompts: [
    "bots",
    async (at) => {
      const { app, snap } = at;
      await page(at, "BotMemory");
      await app.into("builtin-prompts");
      await app.tap("builtin-prompts");
      await app.at("prompt.task.brief.write");
      await snap("prompts");
      await app.into("prompts.The lead");
      await app.tap("prompts.The lead");
      await app.into("prompt.lead.start");
      await snap("prompts-kind");
      await app.into("prompt.router");
      await app.tap("prompt.router");
      await app.at("prompt.delete");
      await snap("prompt-retired");
      await app.tap("prompt.delete");
      await app.at("prompt.go");
      await snap("prompt-retired-delete");
      await app.tap("prompt.keep");
      await app.tap("settings.back");
      await app.tap("prompt.task.brief.write");
      await app.at("prompt.text");
      await snap("prompt");
      await app.tap("prompt.text");
      await app.type("Be quick. {{who}} ");
      await app.at("prompt.save");
      await app.into("prompt.save", width === "narrow" ? 0.97 : 0.87);
      await snap("prompt-typed");
    },
  ],
  defaults: [
    "bots",
    async ({ app, snap }) => {
      await app.tap("page.Bots");
      await app.tap("bots.defaults");
      await app.at("builtin-prompts");
      await snap("defaults");
      await app.tap("builtin-prompts");
      await app.at("prompt.lead.start");
      await snap("defaults-prompts");
      await app.tap("prompt.lead.start");
      await app.at("prompt.theirs");
      await snap("defaults-stale");
      await app.into("prompt.save", width === "narrow" ? 0.97 : 0.87);
      await snap("defaults-stale-foot");
      await app.tap("prompt.reset");
      await app.at("prompt.go");
      await snap("defaults-reset");
    },
  ],
  mine: [
    "bots",
    async ({ app, snap }) => {
      await app.tap("page.Memory");
      await app.at("import-memory");
      await snap("mine");
      await app.into("import.open");
      await app.tap("import.open");
      await app.into("import.answer.box");
      await snap("mine-import");
    },
  ],
  member: [
    "bots-member",
    async (at) => {
      await page(at, "Rules");
      await at.app.at("projects.merges");
      await at.snap("member-rules");
      await at.app.tap("page.BotMemory");
      await at.app.at("memory-held");
      await at.snap("member-memory");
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
