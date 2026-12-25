// This app and today's on one throwaway workspace (accounts.ts): what is changed in one of them shows in the other at
// once. Prints how long each change took, from the press to the words on the other's screen.
//
//   cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless    (in app/desktop) pnpm qa:build
//   WINIT_X11_SCALE_FACTOR=2 xvfb-run -a -s "-screen 0 2600x1700x24" bun app/native/qa/bots-both.ts <out> [light|dark]
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { open } from "./drive.ts";

const [dir, theme = "light"] = process.argv.slice(2);
if (!dir) throw new Error("bots-both.ts <out> [light|dark]");
const out = resolve(dir);
mkdirSync(out, { recursive: true });

const lines = (from: ReadableStream<Uint8Array>) => {
  const reader = from.getReader();
  let rest = "";
  return async (): Promise<any> => {
    for (;;) {
      const end = rest.indexOf("\n");
      if (end >= 0) {
        const line = rest.slice(0, end);
        rest = rest.slice(end + 1);
        if (line.startsWith("{")) return JSON.parse(line);
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("it ended");
      rest += new TextDecoder().decode(value);
    }
  };
};

const service = Bun.spawn(["bun", join(import.meta.dir, "accounts.ts"), "0"], { stdout: "pipe", stderr: "ignore" });
const { accounts, own }: { accounts: string; own: string } = await lines(service.stdout)();
const code = async () => (await fetch(`${accounts}/qa/code?hub=own`, { method: "POST" })).text();

const theirs = Bun.spawn(["node", join(import.meta.dir, "bots-both-today.mts"), own, await code(), theme], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
const said = lines(theirs.stdout);
const today = async (it: object): Promise<number> => {
  theirs.stdin.write(`${JSON.stringify(it)}\n`);
  theirs.stdin.flush();
  const { at, error } = await said();
  if (error) throw new Error(`today's app, ${JSON.stringify(it)}: ${error}`);
  return at;
};

const app = await open(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-both-")), theme, { width: 1280, height: 800 });
try {
  const first = await said();
  if (first.error) throw new Error(`today's app: ${first.error}`);
  await app.tap("signin.own");
  await app.tap("signin.address");
  await app.type(own);
  await app.key("Tab");
  await app.type(await code());
  await app.key("Enter");
  await app.at("new-bot");
  await app.chord(",", "Comma");
  await app.tap("page.Bots");
  await app.tap("bot.devbox/website");

  const took = (what: string, ms: number) => console.log(`${what}: ${String(ms)} ms`);
  /** What is pressed here, until today's app has it. */
  const theirsHas = async (what: string, sign: object, press: () => Promise<unknown>) => {
    const seen = today(sign);
    const at = Date.now();
    await press();
    took(`${what}, here to today's app`, (await seen) - at);
  };
  /** What is pressed in today's app, until this one has it. */
  const oursHas = async (what: string, button: string, seen: () => Promise<unknown>) => {
    const at = await today({ press: button });
    await seen();
    took(`${what}, today's app to here`, Date.now() - at);
  };
  const both = async (name: string) => {
    await app.snap(join(out, `both-${name}-${theme}-native.png`));
    await today({ snap: join(out, `both-${name}-${theme}-today.png`) });
  };
  const of = "for=devbox/website";

  await app.tap("page.BotMemory");
  await today({ go: `#/settings/bot-memory?${of}`, see: "Built-in prompts" });
  await app.tap("text.MEMORY.md.open");
  await app.tap("text.MEMORY.md");
  await app.type("- Ship on Tuesdays.");
  await theirsHas("a line of its memory", { see: "Ship on Tuesdays." }, () => app.tap("save.MEMORY.md"));
  await app.tap("text.MEMORY.md.open");
  await today({ press: "Edit as text" });
  await today({ type: "\n- Never on a Friday." });
  await oursHas("a line of its memory", "Save", () => app.see("Never on a Friday."));
  await both("memory");

  await app.tap("page.Rules");
  await today({ go: `#/settings/rules?${of}`, see: "When unsure" });
  await theirsHas("its approvals", { chosen: "Always" }, () => app.tap("approvals.Always"));
  // Which choice is on is only seen: the picture shows it.
  await today({ press: "Never" });
  await Bun.sleep(1000);
  await both("rules");

  await app.tap("page.BotMemory");
  await app.into("builtin-prompts");
  await app.tap("builtin-prompts");
  await app.into("prompts.The lead");
  await app.tap("prompts.The lead");
  await app.into("prompt.lead.start");
  await app.tap("prompt.lead.start");
  await today({ go: `#/settings/prompts?prompt=lead.start&${of}`, holds: "the" });
  await app.tap("prompt.text");
  await app.type("Say it plainly. ");
  await app.at("prompt.save");
  await app.into("prompt.save", 0.87);
  await theirsHas("a prompt", { holds: "Say it plainly." }, () => app.tap("prompt.save"));
  await today({ type: "\nAnd keep it short." });
  await oursHas("a prompt", "Save", () => app.see("And keep it short."));
  await both("prompt");
} catch (error) {
  console.log(String(error));
  process.exitCode = 1;
} finally {
  theirs.stdin.write("{}\n");
  theirs.stdin.flush();
  await app.end();
  await theirs.exited;
  service.kill();
}
