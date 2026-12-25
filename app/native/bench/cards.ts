/**
 * The chat's cards in this app and in today's, on the same made-up data and seen from outside: turning through a chat of
 * cards, that chat at rest, and three new bots' cards while they are made.
 * `xvfb-run -a -s "-screen 0 1920x1200x24" bun bench/cards.ts [--rounds N] [--tries N] [--steal PERCENT] [--only ours|today] [--json FILE] [--shots PATH]`,
 * from app/native, after `cargo build --release -p probe -p ui --example scenes --bin probe`, and `pnpm build:test` in
 * app/desktop.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

type Numbers = Record<string, number>;

const { values } = parseArgs({ options: { rounds: { type: "string", default: "3" }, tries: { type: "string", default: "8" }, steal: { type: "string", default: "5" }, only: { type: "string" }, json: { type: "string" }, shots: { type: "string" } } });
const root = path.resolve(import.meta.dir, "..");
const desktop = path.resolve(root, "../desktop");
const scratch = mkdtempSync(path.join(tmpdir(), "native-cards-bench-"));

/**
 * Where the cards' bot stands in the list at 1400x900, by fixture. Today's app has a menu bar on Linux, and its list has a
 * bot that waits higher up.
 */
const apps = {
  ours: { program: [path.join(root, "target/release/examples/scenes"), "--scene", "answers", "--size", "1400x900"], bot: { "inline-asks": "130,184", bars: "130,237" } },
  today: {
    program: [path.join(desktop, "node_modules/electron/dist/electron"), desktop, `--user-data-dir=${scratch}/chromium`, "--no-sandbox"],
    bot: { "inline-asks": "130,157", bars: "130,157" },
  },
};
type App = (typeof apps)[keyof typeof apps];

/** The three proposed bots that are being made, alone, so that the bars stand in sight in both apps. */
const bars = path.join(scratch, "bars.json");
const made = await Bun.file(path.join(desktop, "fixtures/inline-bots.json")).json();
for (const call of made.calls) {
  const output = call.tool === "chat_history" ? call.outcome.output : undefined;
  if (output === undefined) continue;
  output.messages = output.messages.filter((m: { item?: { requestId?: string } }) => m.item === undefined || ["Q63", "Q64", "Q65"].includes(m.item.requestId ?? ""));
}
await Bun.write(bars, JSON.stringify(made));

const probe = async (app: App, fixture: keyof App["bot"], name: string, parts: string[]): Promise<Numbers> => {
  const env: Record<string, string> = {
    TZ: "UTC", LANG: "en_US.UTF-8", FLEETD_FIXTURE: fixture === "bars" ? bars : fixture, FLEETD_FIXTURE_DIR: path.join(desktop, "fixtures"), FLEETD_HOME: path.join(scratch, "fleetd"),
    ...(values.shots === undefined ? {} : { BENCH_SHOT: `${path.resolve(values.shots)}-${name}.ppm` }),
  };
  // Only what a window needs, never the caller's own variables.
  for (const key of ["HOME", "PATH", "USER", "TMPDIR", "DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const run = Bun.spawn([path.join(root, "target/release/probe"), `click:${app.bot[fixture]}`, ...parts, "--", ...app.program], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code !== 0) throw new Error(`${name}: ${err.trim().split("\n").at(-1) ?? ""}`);
  return JSON.parse(out) as Numbers;
};

/** The processor's time that was used, and what a virtual machine's host kept for others while something here wanted it. */
const processor = () => {
  const [user = 0, nice = 0, system = 0, , , irq = 0, soft = 0, steal = 0] = readFileSync("/proc/stat", "utf8").split("\n", 1)[0]?.split(/\s+/).slice(1).map(Number) ?? [];
  return { used: user + nice + system + irq + soft, steal };
};

/** One run with the machine to itself: a host that takes the processor away slows either app, so such a run is done again. */
const quiet = async (...run: Parameters<typeof probe>): Promise<Numbers> => {
  for (let i = 0; i < Number(values.tries); i++) {
    const before = processor();
    const numbers = await probe(...run).catch((e: unknown) => e as Error);
    const after = processor();
    const steal = after.steal - before.steal;
    const stealPercent = Math.round((1000 * steal) / Math.max(1, steal + after.used - before.used)) / 10;
    if (stealPercent > Number(values.steal)) console.error(`${run[2]}: again, the host took ${stealPercent} %`);
    else if (numbers instanceof Error) throw numbers;
    else return { ...numbers, stealPercent };
  }
  throw new Error(`${run[2]}: the machine was never quiet`);
};

const median = (all: number[]) => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] ?? Number.NaN;
const chosen = Object.entries(apps).filter(([name]) => values.only === undefined || values.only === name);
const all = Object.fromEntries(chosen.map(([name]) => [name, { asks: [] as Numbers[], bars: [] as Numbers[] }]));
// In turns, so that both apps meet the same machine.
for (let i = 0; i < Number(values.rounds); i++)
  for (const [name, app] of chosen) {
    all[name]?.asks.push(await quiet(app, "inline-asks", `${name}-asks`, ["turn:cards", "turn:again", "rest"]));
    all[name]?.bars.push(await quiet(app, "bars", `${name}-bars`, ["watch:15:6:bars"]));
  }
const results: Record<string, Record<string, Numbers>> = {};
for (const [name, parts] of Object.entries(all)) {
  results[name] = Object.fromEntries(Object.entries(parts).map(([part, runs]) => [part, Object.fromEntries(Object.keys(runs[0] ?? {}).map((k) => [k, median(runs.map((n) => n[k] ?? Number.NaN))]))]));
  console.log(`${name}: ${JSON.stringify(results[name])}`);
}
rmSync(scratch, { recursive: true, force: true });
if (values.json !== undefined) await Bun.write(values.json, `${JSON.stringify({ system: `${process.platform} ${process.arch}`, ...results }, null, 2)}\n`);
