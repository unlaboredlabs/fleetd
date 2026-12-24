/**
 * The chat's cards in this app and in today's, on the same made-up data and seen from outside: turning through a chat of
 * cards, that chat at rest, and three new bots' cards while they are made.
 * `xvfb-run -a -s "-screen 0 1920x1200x24" bun bench/cards.ts [--rounds N] [--only ours|today] [--json FILE] [--shots PATH]`,
 * from app/native, after `cargo build --release -p probe -p ui --example scenes --bin probe`, and `pnpm build:test` in
 * app/desktop.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

type Numbers = Record<string, number>;

const { values } = parseArgs({ options: { rounds: { type: "string", default: "3" }, only: { type: "string" }, json: { type: "string" }, shots: { type: "string" } } });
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

const median = (all: number[]) => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] ?? Number.NaN;
const results: Record<string, Record<string, Numbers>> = {};
for (const [name, app] of Object.entries(apps)) {
  if (values.only !== undefined && values.only !== name) continue;
  const all: Record<string, Numbers[]> = { asks: [], bars: [] };
  for (let i = 0; i < Number(values.rounds); i++) {
    all.asks?.push(await probe(app, "inline-asks", `${name}-asks`, ["turn:cards", "turn:again", "rest"]));
    all.bars?.push(await probe(app, "bars", `${name}-bars`, ["watch:7:6:bars"]));
  }
  results[name] = Object.fromEntries(Object.entries(all).map(([part, runs]) => [part, Object.fromEntries(Object.keys(runs[0] ?? {}).map((k) => [k, median(runs.map((n) => n[k] ?? Number.NaN))]))]));
  console.log(`${name}: ${JSON.stringify(results[name])}`);
}
rmSync(scratch, { recursive: true, force: true });
if (values.json !== undefined) await Bun.write(values.json, `${JSON.stringify({ system: `${process.platform} ${process.arch}`, ...results }, null, 2)}\n`);
