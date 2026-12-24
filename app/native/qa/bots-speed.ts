// How long a bot's pages of Settings take from the press until they stand there, in this app and in today's: both as they
// ship, on the same made-up workspace, watched from outside (bench/probe). This one's data comes over a real connection
// (replay.ts), today's app has it in its own process.
//
//   cargo build --release -p fleetd-native -p probe      cargo build -p fleetd-native --features rune/tooling,rune/json,rune/headless
//   (in app/desktop) pnpm build:test
//   xvfb-run -a -s "-screen 0 1920x1200x24" bun app/native/qa/bots-speed.ts [rounds] [native|today]
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { write } from "./bots-data.mts";
import { open } from "./drive.ts";
import { replay } from "./replay.ts";

const [rounds = "3", only] = process.argv.slice(2);
const root = resolve(import.meta.dir, "..");
const desktop = resolve(root, "../desktop");
const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-speed-"));
const file = join(home, "fixtures/bots.json");
write(join(home, "fixtures"), ["bots"]);
// With no bot at work, and both with less motion: what moves would never let a page settle.
const fixture = JSON.parse(readFileSync(file, "utf8"));
fixture.frames = fixture.frames.slice(0, 1);
for (const bot of fixture.frames[0].snapshot.projects) bot.threads.running = 0;
for (const chat of fixture.frames[0].snapshot.chats) chat.leadWorking = false;
writeFileSync(file, JSON.stringify(fixture));
mkdirSync(join(home, ".config"));
writeFileSync(join(home, ".config/kdeglobals"), "[KDE]\nAnimationDurationFactor=0\n[General]\nColorScheme=BreezeLight\n");

/** Only what a window needs, never the caller's own variables. */
const environment = (more: Record<string, string>) => ({
  ...Object.fromEntries(["PATH", "USER", "TMPDIR", "DISPLAY", "XAUTHORITY"].flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]]))),
  HOME: home, XDG_RUNTIME_DIR: home, LANG: "en_US.UTF-8", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent", ...more,
});
const probe = async (parts: string[], program: string[], env: Record<string, string>): Promise<Record<string, number>> => {
  const run = Bun.spawn([join(root, "target/release/probe"), ...parts, "--", ...program], { cwd: home, env: environment(env), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code !== 0) throw new Error(err.trim().split("\n").slice(-3).join(" | "));
  return JSON.parse(out);
};
// Settings, the list of bots, a bot in it, and its pages by their names at the side. Today's window has a menu above.
const parts = (down: number) => [
  "open:ctrl+,:settings",
  ...Object.entries({ bots: [228, 385], general: [600, 275], memory: [228, 256], rules: [228, 324] }).map(([name, [x = 0, y = 0]]) => `open:${x},${y + down}:${name}`),
];
const show = async (name: string, presses: string[], program: string[], env: Record<string, string>) => {
  const all: Record<string, number>[] = [];
  for (let i = 0; i < Number(rounds); i++) all.push(await probe(presses, program, env));
  const median = (k: string) => all.map((n) => n[k] ?? Number.NaN).toSorted((a, b) => a - b)[Math.floor(all.length / 2)];
  for (const page of presses.map((p) => p.split(":").at(-1)))
    console.log(`${name} ${page}: first ${median(`${page}FirstMs`)} ms, whole ${median(`${page}Ms`)} ms, ${median(`${page}CpuMs`)} ms of processor`);
};

if (only !== "today") {
  const hub = replay(file);
  const app = await open(home, "light", { width: 1400, height: 900 });
  await app.tap("signin.own");
  await app.tap("signin.address");
  await app.type(hub.url);
  await app.key("Tab");
  await app.type(hub.code);
  await app.key("Enter");
  await app.at("new-bot");
  await Bun.sleep(1000);
  await app.end();
  await show("native", parts(0), [join(root, "target/release/fleetd-native"), "--theme", "light"], { FLEETD_NATIVE_HOME: join(home, "data"), FLEETD_NATIVE_ACCOUNTS: "http://127.0.0.1:9", XDG_CURRENT_DESKTOP: "KDE" });
}
if (only !== "native") {
  const electron = join(desktop, "node_modules/electron/dist/electron");
  await show("today", parts(13), [electron, desktop, `--user-data-dir=${home}/chromium`, "--no-sandbox", "--force-prefers-reduced-motion"], { FLEETD_HOME: join(home, "today"), FLEETD_FIXTURE: "bots", FLEETD_FIXTURE_DIR: join(home, "fixtures") });
}
rmSync(home, { recursive: true, force: true });
process.exit(0);
