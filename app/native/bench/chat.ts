/**
 * What opens inside a chat, in this app and in today's, by the same presses and seen from outside: a turn's last steps,
 * a group of messages between bots, the list of models "/" opens, and the same chat left alone:
 * `xvfb-run -a -s "-screen 0 1920x1200x24" bun bench/chat.ts [--rounds N] [--only ours|today] [--part <name>] [--shots <prefix>]`,
 * from app/native, after `cargo build --release -p probe -p ui --example scenes --bin probe`, and `pnpm build:test` in
 * app/desktop. The chats are qa/chat.ts's, without agents at work, whose marks never stand still.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

type Numbers = Record<string, number>;
const { values } = parseArgs({ options: { rounds: { type: "string", default: "3" }, only: { type: "string" }, part: { type: "string" }, shots: { type: "string" } } });
const root = path.resolve(import.meta.dir, "..");
const desktop = path.resolve(root, "../desktop");
const scratch = mkdtempSync(path.join(tmpdir(), "native-chat-"));

const made = async (kind: string): Promise<{ file: string; now: number }> => {
  const file = path.join(scratch, `${kind}.json`);
  await Bun.$`bun ${path.join(root, "qa/chat.ts")} ${file} ${kind}`.quiet();
  const all = await Bun.file(file).json();
  for (const { tool, outcome } of all.calls) {
    if (tool === "agents_list") outcome.output.agents = outcome.output.agents.filter((a: { role: string }) => a.role === "lead");
    if (tool === "orders_board") outcome.output.orders = [];
  }
  await Bun.write(file, JSON.stringify(all));
  return { file, now: Date.parse(all.now) };
};

/** Where to press at 1400x900; today's app has a menu bar of 26 px on Linux. What moves by itself, such as
 * faces, is not waited for. The light through a working bot's line is let pass too: only this app has it without a
 * graphics card, and its own processor time is in this app's numbers. */
const parts: Record<string, { chat: string; ours: string[]; today: string[] }> = {
  steps: { chat: "steps", ours: ["beside:375,403:steps:12000"], today: ["beside:375,425:steps:12000"] },
  relays: { chat: "relays", ours: ["beside:616,369:relays"], today: ["beside:612,367:relays"] },
  models: { chat: "models", ours: ["click:420,862", "open:/:models"], today: ["click:420,862", "open:/:models"] },
  idle: { chat: "relays", ours: ["rest"], today: ["rest"] },
  working: { chat: "steps", ours: ["rest"], today: ["rest"] },
};
const programs = {
  ours: [path.join(root, "target/release/examples/scenes"), "--scene", "chat", "--size", "1400x900", "--theme", "light"],
  today: [path.join(desktop, "node_modules/electron/dist/electron"), "-r", path.join(root, "bench/clock.cjs"), desktop, `--user-data-dir=${scratch}/chromium`, "--no-sandbox"],
};

const probe = async (app: "ours" | "today", part: string, { file, now }: { file: string; now: number }): Promise<Numbers> => {
  const env: Record<string, string> = {
    TZ: "UTC", LANG: "en_US.UTF-8", BENCH_NOW: String(now), FLEETD_FIXTURE: file, FLEETD_FIXTURE_DIR: path.join(desktop, "fixtures"), FLEETD_HOME: path.join(scratch, "fleetd"),
    BENCH_ROUTE: "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22",
    ...(values.shots === undefined ? {} : { BENCH_SHOT: `${path.resolve(values.shots)}-${app}-${part}.ppm` }),
  };
  // Only what a window needs, never the caller's own variables.
  for (const key of ["HOME", "PATH", "USER", "TMPDIR", "DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const run = Bun.spawn([path.join(root, "target/release/probe"), ...parts[part]![app], "--", ...programs[app]], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code !== 0) throw new Error(`${app}, ${part}: ${err.trim().split("\n").at(-1) ?? ""}`);
  return JSON.parse(out) as Numbers;
};
const median = (all: number[]) => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] ?? Number.NaN;

for (const [part, { chat }] of Object.entries(parts)) {
  if (values.part !== undefined && values.part !== part) continue;
  const fixture = await made(chat);
  for (const app of ["ours", "today"] as const) {
    if (values.only !== undefined && values.only !== app) continue;
    const all: Numbers[] = [];
    for (let i = 0; i < Number(values.rounds); i++) all.push(await probe(app, part, fixture));
    const got = Object.keys(all[0] ?? {}).map((key) => [key, median(all.map((n) => n[key] ?? Number.NaN))]);
    console.log(`${part}, ${app}: ${JSON.stringify(Object.fromEntries(got))}`);
  }
}
rmSync(scratch, { recursive: true, force: true });
