/**
 * Settings' administration pages on 90 days of a busy workspace, in this app and in today's, by the same presses and
 * seen from outside: `xvfb-run -a -s "-screen 0 1920x1200x24" bun bench/settings.ts [--rounds N] [--only ours|today]
 * [--json FILE] [--shots PREFIX]`, from app/native, after `cargo build --release -p probe -p ui --example scenes --bin
 * probe`, and `pnpm build:test` in app/desktop. Each press counts until the page is as it stays.
 * Usage's page is short: more turns of the wheel would only reach its end. `quarter` also counts the pressed button's
 * shade fading out, in both apps: the figures and charts are there with the second or third picture.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

type Numbers = Record<string, number>;
type Any = Record<string, any>;

const { values } = parseArgs({ options: { rounds: { type: "string", default: "3" }, only: { type: "string" }, json: { type: "string" }, shots: { type: "string" } } });
const root = path.resolve(import.meta.dir, "..");
const desktop = path.resolve(root, "../desktop");
const scratch = mkdtempSync(path.join(tmpdir(), "native-settings-"));

/** What the owner sees, with an audit log whose page is full: 100 rows, as on any workspace a few weeks old. */
const made = Bun.spawnSync(["bun", path.join(root, "qa/admin.ts"), scratch]);
if (made.exitCode !== 0) throw new Error(made.stderr.toString());
const fixture = path.join(scratch, "owner.json");
const owner = (await Bun.file(fixture).json()) as Any;
const now = Date.parse(owner["now"] as string);
for (const call of owner["calls"] as Any[]) {
  if (call["tool"] !== "audit_list") continue;
  const page = call["outcome"].output as Any;
  const all = page["events"] as Any[];
  page["events"] = Array.from({ length: 100 }, (_, i) => ({ ...all[i % all.length], n: 9999 - i, at: new Date(now - i * 47 * 60_000).toISOString() }));
  page["more"] = true;
}
await Bun.write(fixture, JSON.stringify(owner));

/** Where to press at 1400x900. Today's app has a menu bar of 26 px on Linux, and under made-up data a strip of 26 more. */
const apps = {
  ours: {
    program: [path.join(root, "target/release/examples/scenes"), "--scene", "settings-live", "--size", "1400x900"],
    people: "236,495", machines: "244,563", usage: "234,639", billing: "234,673", audit: "242,707", quarter: "1109,115", chart: "350",
  },
  today: {
    program: [path.join(desktop, "node_modules/electron/dist/electron"), "-r", path.join(root, "bench/clock.cjs"), desktop, `--user-data-dir=${scratch}/chromium`, "--no-sandbox"],
    people: "236,509", machines: "244,577", usage: "234,653", billing: "234,687", audit: "242,721", quarter: "1107,129", chart: "364",
  },
};
type App = (typeof apps)[keyof typeof apps];

const probe = async (app: App, name: string, parts: string[]): Promise<Numbers> => {
  const env: Record<string, string> = {
    TZ: "UTC", LANG: "en_US.UTF-8", BENCH_NOW: String(now), FLEETD_HOME: path.join(scratch, "fleetd"),
    FLEETD_FIXTURE: app === apps.ours ? fixture : "owner", FLEETD_FIXTURE_DIR: scratch,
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
const results: Record<string, Numbers> = {};
for (const [name, app] of Object.entries(apps)) {
  if (values.only !== undefined && values.only !== name) continue;
  const parts = [
    "open:ctrl+,:settings",
    ...(["people", "billing", "machines", "audit"] as const).map((page) => `open:${app[page]}:${page}`), "turn:auditTurn",
    `open:${app.usage}:usage`, `open:${app.quarter}:quarter`, `over:${app.chart}:chart`, "turn:usageTurn:8", "rest",
  ];
  const all: Numbers[] = [];
  for (let i = 0; i < Number(values.rounds); i++) all.push(await probe(app, name, parts));
  results[name] = Object.fromEntries(Object.keys(all[0] ?? {}).map((k) => [k, median(all.map((n) => n[k] ?? Number.NaN))]));
  console.log(`${name}: ${JSON.stringify(results[name])}`);
}
rmSync(scratch, { recursive: true, force: true });
if (values.json !== undefined) await Bun.write(values.json, `${JSON.stringify({ system: `${process.platform} ${process.arch}`, ...results }, null, 2)}\n`);
