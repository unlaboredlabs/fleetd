/**
 * Factory and Time on months of data, in this app and in today's, by the same presses and seen from outside:
 * `xvfb-run -a -s "-screen 0 1920x1200x24" bun bench/pages.ts [--rounds N] [--only ours|today] [--json FILE]`, from
 * app/native, after `cargo build --release -p probe -p ui --example scenes --bin probe`; in app/desktop `pnpm build:test`
 * and `node fixtures/build.ts typical time-heavy`, then `bun qa/months.ts $PWD/../desktop/fixtures/months.json` here.
 * Each press counts until the page is as it stays. Time's page is short: more turns of the wheel would only reach its end.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

type Numbers = Record<string, number>;
interface Call {
  readonly tool: string;
}
interface Fixture {
  readonly now: string;
  readonly calls: Call[];
}

const { values } = parseArgs({ options: { rounds: { type: "string", default: "3" }, only: { type: "string" }, json: { type: "string" }, shots: { type: "string" } } });
const root = path.resolve(import.meta.dir, "..");
const desktop = path.resolve(root, "../desktop");
const scratch = mkdtempSync(path.join(tmpdir(), "native-pages-"));
const fixture = path.join(scratch, "pages.json");

/** 120 days of Factory, and one order's 15,000 steps under the order the Work menu lists. */
const merge = async (): Promise<number> => {
  const read = async (name: string): Promise<Fixture> => (await Bun.file(path.join(desktop, "fixtures", `${name}.json`)).json()) as Fixture;
  const [months, heavy] = [await read("months"), await read("time-heavy")];
  const figures = months.calls.filter((c) => c.tool === "metrics_get");
  const rest = heavy.calls.filter((c) => c.tool !== "metrics_get");
  const calls = rest.map((c) => (c.tool.startsWith("time_") ? (JSON.parse(JSON.stringify(c).replaceAll('"W8"', '"W1"')) as Call) : c));
  await Bun.write(fixture, JSON.stringify({ ...heavy, calls: [...figures, ...calls] }));
  return Date.parse(heavy.now);
};
const now = await merge();

/** Where to press at 1400x900. Today's app has a menu bar of 26 px on Linux, and under made-up data a strip of 26 more. */
const apps = {
  ours: {
    program: [path.join(root, "target/release/examples/scenes"), "--scene", "pages", "--size", "1400x900"],
    range: "330,70", quarter: "330,166", chart: "720", agentTime: "1340,24", work: "528,70", order: "560,172", steps: "226",
  },
  today: {
    program: [path.join(desktop, "node_modules/electron/dist/electron"), "-r", path.join(root, "bench/clock.cjs"), desktop, `--user-data-dir=${scratch}/chromium`, "--no-sandbox"],
    range: "330,122", quarter: "330,215", chart: "800", agentTime: "1340,50", work: "528,122", order: "583,233", steps: "277",
  },
};
type App = (typeof apps)[keyof typeof apps];

const probe = async (app: App, name: string, parts: string[]): Promise<Numbers> => {
  const env: Record<string, string> = {
    TZ: "UTC", LANG: "en_US.UTF-8", BENCH_NOW: String(now), FLEETD_FIXTURE: fixture, FLEETD_FIXTURE_DIR: path.join(desktop, "fixtures"), FLEETD_HOME: path.join(scratch, "fleetd"),
    ...(values.shots === undefined ? {} : { BENCH_SHOT: `${path.resolve(values.shots)}-${name}.ppm` }),
  };
  // Only what a window needs, never the caller's own variables.
  for (const key of ["HOME", "PATH", "USER", "TMPDIR", "DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const run = Bun.spawn([path.join(root, "target/release/probe"), ...parts, "--", ...app.program], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code !== 0) throw new Error(`${name}: ${err.trim().split("\n").at(-1) ?? ""}`);
  return JSON.parse(out) as Numbers;
};

const median = (all: number[]) => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] ?? Number.NaN;
const times = async (run: () => Promise<Numbers>): Promise<Numbers> => {
  const all: Numbers[] = [];
  for (let i = 0; i < Number(values.rounds); i++) all.push(await run());
  return Object.fromEntries(Object.keys(all[0] ?? {}).map((k) => [k, median(all.map((n) => n[k] ?? Number.NaN))]));
};

const results: Record<string, Numbers> = {};
for (const [name, app] of Object.entries(apps)) {
  if (values.only !== undefined && values.only !== name) continue;
  const factory = ["open:ctrl+;:factory"];
  const quarter = [...factory, `click:${app.range}`, `open:${app.quarter}:quarter`, `over:${app.chart}:chart`, "turn:factoryTurn"];
  const time = [...factory, `open:${app.agentTime}:time`, "turn:timeTurn:12", `click:${app.work}`, `open:${app.order}:order`, `over:${app.steps}:steps`];
  results[name] = { ...(await times(() => probe(app, `${name}-quarter`, quarter))), ...(await times(() => probe(app, `${name}-order`, time))) };
  console.log(`${name}: ${JSON.stringify(results[name])}`);
}
rmSync(scratch, { recursive: true, force: true });
if (values.json !== undefined) await Bun.write(values.json, `${JSON.stringify({ system: `${process.platform} ${process.arch}`, ...results }, null, 2)}\n`);
