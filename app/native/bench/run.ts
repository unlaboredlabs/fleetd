/**
 * Start, memory, rest, keys, scrolling and a chat with its bot at work, of the window under test and of the almost empty windows
 * that are its floor: `bun bench/run.ts [--electron] [--rounds N] [--only <name>] [--json FILE]`, from app/native,
 * after `cargo build --release -p bench-window -p probe`. On Linux it needs a display (xvfb-run) and the probe watches
 * from outside; `--electron` puts today's app through the same (app/desktop after `pnpm build:test`). On a Mac start,
 * memory and rest are what the process and the system report; keys and scrolling are `mac.swift`'s, which needs the
 * rights to press keys and to record the screen.
 */
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { parsePs, tree } from "../../desktop/perf/memory";
import { answers } from "./answers";

interface Scene {
  readonly name: string;
  readonly program: string[];
  readonly env: Record<string, string>;
  /**
   * The run of a long chat whose bot is at work, then answers: seconds from the start, 3 s each, while only its signs
   * move (`working`), while a whole answer comes every second (`answers`), and while words grow in one, which only the
   * bench's own window draws (`stream`).
   */
  readonly live?: { readonly env: Record<string, string>; readonly clicks?: string[]; readonly program?: string[]; readonly watch: Record<string, number> };
  /** Folders whose files leave the system's cache for a cold start. */
  readonly files: string[];
}
type Numbers = Record<string, number>;

const root = path.resolve(import.meta.dir, "..");
const release = path.join(root, "target/release");
const desktop = path.resolve(root, "../desktop");
const { values } = parseArgs({ options: { electron: { type: "boolean" }, rounds: { type: "string", default: "5" }, only: { type: "string" }, json: { type: "string" } } });
const rounds = Number(values.rounds);

const TODAY = "today's app";

const scratch = mkdtempSync(path.join(tmpdir(), "native-bench-"));
const fixture = path.join(scratch, "answers.json");
/** Today's app's chat-long, whose bots all spoke last at one moment: the long chat a little later, so it opens on that one, as ours does. */
const longFirst = async () => {
  const long = await Bun.file(path.join(desktop, "fixtures/chat-long.json")).json();
  const [chat] = long.frames[0].snapshot.chats;
  chat.lastMessageAt = new Date(Date.parse(chat.lastMessageAt) + 1000).toISOString();
  const file = path.join(scratch, "long.json");
  await Bun.write(file, JSON.stringify(long));
  return file;
};

const chat = { BENCH_CHAT: path.join(root, "bench/chat.txt") };
const ours = (name: string, env: Record<string, string>, stream = false): Scene => ({
  name,
  program: [path.join(release, "bench-window")],
  env,
  files: [path.join(release, "bench-window")],
  ...(stream ? { live: { env: { BENCH_STREAM: "1" }, watch: { stream: 5 } } } : {}),
});
const scenes: Scene[] = [
  ours("empty window", { BENCH_STEP: "empty" }),
  ours("one line of text", { BENCH_STEP: "text" }),
  ours("chat", chat, true),
  ours("chat, drawn on the CPU only", { ...chat, RUNE_CPU_FIRST: "only" }, true),
  ours("chat, drawn on the GPU only", { ...chat, RUNE_CPU_FIRST: "off" }, true),
];
// The interface itself, fed the fixtures by its own scenes: `cargo build --release -p ui --example scenes`.
const look = path.join(release, "examples/scenes");
if (existsSync(look)) {
  // As the program itself (`drawn` in crates/app/src/main.rs): a card counts when it can be opened.
  const nodes = existsSync("/dev/dri") ? readdirSync("/dev/dri").filter((name) => name.startsWith("renderD")) : [];
  const card = ["/dev/nvidiactl", "/dev/dxg", ...nodes.map((name) => `/dev/dri/${name}`)].some((node) => {
    try {
      closeSync(openSync(node, "r+"));
      return true;
    } catch {
      return false;
    }
  });
  const env: Record<string, string> = process.platform === "linux" && !card ? { RUNE_CPU_FIRST: "only" } : {};
  const program = (scene: string) => [look, "--scene", scene, "--size", "1400x900"];
  scenes.push({ name: "fleetd's list and chat", program: program("long"), env, files: [look], live: { program: program("answers"), env: { FLEETD_FIXTURE: fixture }, watch: { working: 4, answers: 10.5 } } });
}
if (values.electron === true) {
  const dist = path.join(desktop, "node_modules/electron/dist");
  scenes.push({
    name: TODAY,
    program: [path.join(dist, process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron"), desktop, `--user-data-dir=${scratch}/chromium`, "--no-sandbox"],
    env: { FLEETD_HOME: `${scratch}/fleetd`, FLEETD_FIXTURE: await longFirst(), FLEETD_FIXTURE_DIR: path.join(desktop, "fixtures"), LANG: "en_US.UTF-8" },
    // Its messages have all arrived by then, which moved the chat up the list; the second click goes to the newest, and
    // `end` to what stands under it.
    live: { env: { FLEETD_FIXTURE: fixture }, clicks: ["click:130,160", "click:666,817", "end"], watch: { working: 12, answers: 20.5 } },
    files: [dist, path.join(desktop, "out")],
  });
}

/** Only what a window needs, never the caller's own variables. */
const environment = (extra: Record<string, string>) => {
  const env: Record<string, string> = { ...extra };
  for (const key of ["HOME", "PATH", "USER", "TMPDIR", "DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
};

const sh = async (cmd: string[], env?: Record<string, string>) => {
  const run = Bun.spawn(cmd, { env: env ?? process.env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code !== 0) throw new Error(`${path.basename(cmd[0] ?? "")} ended ${String(code)}: ${err.trim().split("\n").slice(-3).join(" | ")}`);
  return out;
};

const probe = async (scene: Pick<Scene, "program" | "env">, parts: string[], env: Record<string, string> = {}): Promise<Numbers> =>
  JSON.parse(await sh([path.join(release, "probe"), ...parts, "--", ...scene.program], environment({ ...scene.env, ...env })));

/** Asks the system to forget the files' pages, as after a boot. Libraries other programs hold open stay. */
const forget = (files: string[]) => sh(["sh", "-c", 'find "$@" -type f -exec dd of={} oflag=nocache conv=notrunc,fdatasync count=0 status=none \\;', "sh", ...files]);

const median = (all: number[]) => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)] ?? Number.NaN;
const middle = (all: Numbers[]): Numbers => Object.fromEntries(Object.keys(all[0] ?? {}).map((k) => [k, median(all.map((n) => n[k] ?? Number.NaN))]));
const times = async (n: number, run: () => Promise<Numbers>) => {
  const all: Numbers[] = [];
  for (let i = 0; i < n; i++) all.push(await run());
  return middle(all);
};

const linux = async (scene: Scene): Promise<Numbers> => {
  // Made from a fixture that today's app writes when it is built, so only for a scene that shows it.
  if (scene.live?.env["FLEETD_FIXTURE"] === fixture && !existsSync(fixture)) await answers(fixture);
  // The first start of all fills caches of the program's own (shaders, fonts), so it isn't counted.
  await probe(scene, ["start"]);
  const warm = await times(rounds, () => probe(scene, ["start"]));
  const cold = await times(3, async () => (await forget(scene.files), await probe(scene, ["start"])));
  const rest = await probe(scene, ["rest"]);
  const all = { ...warm, coldFirstMs: cold["firstMs"] ?? Number.NaN, coldChatMs: cold["chatMs"] ?? Number.NaN, ...rest };
  if (scene.live === undefined) return all;
  const { env, watch, clicks = [], program = scene.program } = scene.live;
  const parts = Object.entries(watch).map(([what, from]) => `watch:${String(from)}:3:${what}`);
  const hands = await times(3, () => probe(scene, ["keys", "scroll"]));
  const live = await times(3, () => probe({ ...scene, program }, [...clicks, ...parts], env));
  return { ...all, ...hands, ...live };
};

/** Every process of the program at once: memory (the footprint the Activity Monitor shows), processor time and wake-ups. */
const top = async (root: number) => {
  const rows = await sh(["top", "-l", "1", "-stats", "pid,mem,time,idlew,csw"]);
  const all = tree(parsePs(await sh(["ps", "-A", "-o", "pid=,ppid=,rss=,args="])), root).map((p) => String(p.pid));
  const sum = { processes: 0, mb: 0, cpu: 0, wakes: 0, switches: 0 };
  for (const row of rows.split("\n")) {
    const [pid = "", mem = "", time = "", idle = "", switches = ""] = row.trim().split(/\s+/u);
    if (!all.includes(pid)) continue;
    const unit = { K: 1 / 1024, M: 1, G: 1024 }[/[KMG]/u.exec(mem)?.[0] ?? "M"] ?? 1;
    const [s = 0, m = 0, h = 0] = time.split(":").map(Number).reverse();
    sum.processes += 1;
    sum.mb += Number.parseFloat(mem) * unit;
    sum.cpu += (h * 3600 + m * 60 + s) * 1000;
    sum.wakes += Number.parseInt(idle, 10);
    sum.switches += Number.parseInt(switches, 10);
  }
  return sum;
};

/** What the program says of its own first pictures, in ms from its start: ours in Rune's marks, today's app as its budgets read it. */
const said = async (app: Bun.Subprocess<"ignore", "pipe", "pipe">, today: boolean): Promise<Numbers> => {
  const spawned = Date.now();
  const text = await new Promise<string>((resolve, reject) => {
    let all = "";
    const late = setTimeout(() => reject(new Error(`it never said when its chat was shown: ${all.slice(-400)}`)), 60_000);
    // Read to its end, as today's app takes a closed pipe for a crash.
    void (async () => {
      for await (const chunk of today ? app.stderr : app.stdout) {
        all += new TextDecoder().decode(chunk);
        if (today ? /words_epoch_ms=.*\n/u.test(all) && /ready_to_show_epoch_ms=.*\n/u.test(all) : all.includes("marks done\n")) {
          clearTimeout(late);
          resolve(all);
        }
      }
    })();
  });
  if (today) {
    const at = (name: string) => Number(new RegExp(`${name}_epoch_ms=([\\d.]+)`, "u").exec(text)?.[1]) - spawned;
    return { firstMs: Math.max(at("first_contentful_paint"), at("ready_to_show")), chatMs: at("words") };
  }
  const marks = Object.fromEntries([...text.matchAll(/^mark (\S+) ([\d.]+)$/gmu)].map(([, name = "", ms = ""]) => [name, Number(ms)]));
  const shown = marks["frame.first.on_display"] ?? marks["frame.first.presented"] ?? marks["frame.first.cpu"];
  if (shown === undefined) throw new Error(`no first frame in ${Object.keys(marks).join(", ")}`);
  return { firstMs: shown };
};

const mac = async (scene: Scene): Promise<Numbers> => {
  const once = async (rest: boolean): Promise<Numbers> => {
    const app = Bun.spawn(scene.program, { env: environment({ ...scene.env, BENCH_MARKS: "1", FLEETD_PERF: "1" }), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      const first = await said(app, scene.name === TODAY);
      if (!rest) return first;
      await Bun.sleep(10_000);
      const before = await top(app.pid);
      await Bun.sleep(10_000);
      const after = await top(app.pid);
      return { ...first, processes: after.processes, pssMb: after.mb, restCpuMs: after.cpu - before.cpu, restWakes: after.wakes - before.wakes, restSwitches: after.switches - before.switches };
    } finally {
      app.kill();
      await app.exited;
    }
  };
  await once(false);
  const start = await times(rounds, () => once(false));
  const all = { ...(await once(true)), ...start };
  if (scene.live === undefined || values.electron !== true) return all;
  const picture = values.json === undefined ? path.join(scratch, "mac.png") : `${values.json}.${scene.name.replace(/\W+/gu, "-")}.png`;
  let turn = 0;
  const byHand = async (): Promise<Numbers> => {
    turn += 1;
    // Today's app keeps what was typed and where its chat was scrolled to: a folder of its own each time, so all start alike.
    const program = scene.program.map((part) => (part.startsWith("--user-data-dir=") ? `${part}-${String(turn)}` : part));
    return JSON.parse(await sh([hands, picture, "--", ...program], environment(scene.env)));
  };
  return { ...all, ...(await times(3, byHand)) };
};

const hands = path.join(scratch, "mac");
if (process.platform === "darwin" && values.electron === true) await sh(["swiftc", "-O", path.join(root, "bench/mac.swift"), "-o", hands]);
const results: Record<string, Numbers | string> = {};
for (const scene of scenes.filter((s) => values.only === undefined || s.name === values.only)) {
  try {
    results[scene.name] = await (process.platform === "darwin" ? mac(scene) : linux(scene));
  } catch (e) {
    results[scene.name] = String(e);
  }
  console.log(`${scene.name}: ${JSON.stringify(results[scene.name])}`);
}
rmSync(scratch, { recursive: true, force: true });
if (values.json !== undefined) await Bun.write(values.json, `${JSON.stringify({ system: `${process.platform} ${process.arch}`, ...results }, null, 2)}\n`);
if (Object.values(results).some((r) => typeof r === "string")) process.exitCode = 1;
