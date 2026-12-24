/**
 * New bot, and Settings' Automations and Bot skills on a busy bot's data, in this app and in today's, by the same
 * presses and seen from outside: `xvfb-run -a -s "-screen 0 1920x1200x24" bun bench/setup.ts [--rounds N]
 * [--only ours|today] [--page start|newbot|automations|skills|skill] [--json FILE]`, from app/native, after
 * `cargo build --release -p probe -p ui --example scenes --bin probe`, and `pnpm build:test` in app/desktop.
 * `--shots <prefix>` keeps each run's last picture. Each press counts until the page is as it stays.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

type Numbers = Record<string, number>;
interface Call {
  tool: string;
  input?: { projectRef?: { projectId: string } };
  outcome: { output?: Record<string, unknown> };
}

const { values } = parseArgs({ options: { rounds: { type: "string", default: "3" }, only: { type: "string" }, page: { type: "string" }, json: { type: "string" }, shots: { type: "string" } } });
const root = path.resolve(import.meta.dir, "..");
const desktop = path.resolve(root, "../desktop");
const scratch = mkdtempSync(path.join(tmpdir(), "native-setup-"));
const fixture = path.join(scratch, "setup.json");

/** The open bot with 60 automations and 80 skills: each of the fixture's own, over and over, named apart. */
const [AUTOMATIONS, SKILLS] = [60, 80];
const merge = async (): Promise<number> => {
  const all = (await Bun.file(path.join(desktop, "fixtures/typical.json")).json()) as { now: string; calls: Call[] };
  const more = <T extends Record<string, unknown>>(of: T[], to: number, change: (one: T, i: number) => Partial<T>) =>
    Array.from({ length: to }, (_, i) => {
      const one = of[i % of.length] as T;
      return i < of.length ? one : { ...one, ...change(one, i) };
    });
  for (const call of all.calls) {
    if (call.input?.projectRef?.projectId !== "dcffccea-c5a7-40a6-940d-7f70239ffa22" || call.outcome.output === undefined) continue;
    const out = call.outcome.output as Record<"automations" | "skills" | "files", Record<string, unknown>[]>;
    // What stands above the way to its skills is short, so that it shows at once.
    if (call.tool === "memory_get") Object.assign(out, { held: [], changes: [], projectChars: 0, files: out.files.map((f) => ({ ...f, text: "", chars: 0, notes: [] })) });
    if (call.tool === "automation_list") out.automations = more(out.automations, AUTOMATIONS, (a, i) => ({ automationId: `au_made${i}`, name: `${String(a.name)} ${i}` }));
    if (call.tool === "skills_list") out.skills = more(out.skills, SKILLS, (s, i) => ({ name: `${String(s.name)}-${i}` }));
  }
  await Bun.write(fixture, JSON.stringify(all));
  return Date.parse(all.now);
};
const now = await merge();

/** Where to press at 1400x900. Today's app has a menu bar of 26 px on Linux; its sheet stands in what is left.
 * Its skills stand on Memory itself, one press nearer. */
const apps = {
  ours: {
    program: (page: string) => [path.join(root, "target/release/examples/scenes"), "--scene", page === "start" ? "start-repo-pick" : "setup", "--size", "1400x900"],
    newbot: "233,24", bot: "128,186", gear: "1374,24", automations: "254,290", skills: ["click:240,256", "open:800,497:skills"], one: "560,241",
  },
  today: {
    program: () => [path.join(desktop, "node_modules/electron/dist/electron"), "-r", path.join(root, "bench/clock.cjs"), desktop, `--user-data-dir=${scratch}/chromium`, "--no-sandbox"],
    newbot: "233,51", bot: "128,213", gear: "1374,50", automations: "254,304", skills: ["open:240,270:skills"], one: "560,597",
  },
};
type App = (typeof apps)[keyof typeof apps];

const probe = async (app: App, name: string, page: string, parts: string[]): Promise<Numbers> => {
  const env: Record<string, string> = {
    TZ: "UTC", LANG: "en_US.UTF-8", BENCH_NOW: String(now), FLEETD_FIXTURE: fixture, FLEETD_FIXTURE_DIR: path.join(desktop, "fixtures"), FLEETD_HOME: path.join(scratch, "fleetd"),
    ...(page === "start" ? { BENCH_ROUTE: "#/start?sample=repo-pick" } : {}),
    ...(values.shots === undefined ? {} : { BENCH_SHOT: `${path.resolve(values.shots)}-${name}.ppm` }),
  };
  // Only what a window needs, never the caller's own variables.
  for (const key of ["HOME", "PATH", "USER", "TMPDIR", "DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const run = Bun.spawn([path.join(root, "target/release/probe"), ...parts, "--", ...app.program(page)], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code !== 0) throw new Error(`${name}: ${err.trim().split("\n").at(-1) ?? ""}`);
  return JSON.parse(out) as Numbers;
};
const median = (all: number[]) => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] ?? Number.NaN;

const results: Record<string, Numbers> = {};
for (const [name, app] of Object.entries(apps)) {
  if (values.only !== undefined && values.only !== name) continue;
  const settings = [`click:${app.bot}`, `click:${app.gear}`];
  const runs: Record<string, string[]> = {
    // Get started's list of repos, left alone: today's app shows its chat first, so its windowMs isn't this page's.
    start: ["rest"],
    newbot: [`open:${app.newbot}:newbot`, "rest"],
    automations: [...settings, `open:${app.automations}:automations`, "turn:automationsTurn", "rest"],
    skills: [...settings, ...app.skills, "turn:skillsTurn"],
    skill: [...settings, ...app.skills, `open:${app.one}:skill`],
  };
  const got: Numbers = {};
  for (const [part, steps] of Object.entries(runs)) {
    if (values.page !== undefined && values.page !== part) continue;
    const all: Numbers[] = [];
    for (let i = 0; i < Number(values.rounds); i++) all.push(await probe(app, `${name}-${part}`, part, steps));
    for (const key of Object.keys(all[0] ?? {})) got[`${part}.${key}`] = median(all.map((n) => n[key] ?? Number.NaN));
  }
  results[name] = got;
  console.log(`${name}: ${JSON.stringify(got)}`);
}
rmSync(scratch, { recursive: true, force: true });
if (values.json !== undefined) await Bun.write(values.json, `${JSON.stringify({ system: `${process.platform} ${process.arch}`, ...results }, null, 2)}\n`);
