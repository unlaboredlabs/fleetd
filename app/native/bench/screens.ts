/**
 * Live screens in this app and in today's, on one made-up workspace that sends both the very same pictures:
 * `xvfb-run -a -s "-screen 0 1920x1200x24" bun bench/screens.ts [--rounds N] [--only ours|today] [--part live|wall]
 * [--shots <folder>] [--json FILE]`, from app/native, after `cargo build --release -p probe -p fleetd-native` and
 * `pnpm build:test` in app/desktop, with ffmpeg for the pictures.
 *
 * - live: one browser fills the window at 30 pictures of 1280x800 a second, sent as a hub sends them: the next once the
 *   earlier have been acknowledged. Pictures drawn, the longest wait between two, processor time, memory. Then a person
 *   steers it: 60 keys and 40 clicks, each from the press handed to the X server until the workspace has it, and until
 *   the picture it answers with is on the screen.
 * - wall: "Screens" with twelve live ones, each with a new picture every second (a hub sends one every 20 s).
 *
 * This program is the workspace, the hand and the eye at once, so a press and its arrival are read from one clock.
 */
import { dlopen, FFIType, type Pointer } from "bun:ffi";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { type Hear, replay } from "../qa/replay";

type Numbers = Record<string, number>;
type Any = Record<string, any>;
type Part = "live" | "wall";
type Who = "ours" | "today";

const { values } = parseArgs({ options: { rounds: { type: "string", default: "1" }, only: { type: "string" }, part: { type: "string" }, shots: { type: "string" }, json: { type: "string" } } });
const root = path.resolve(import.meta.dir, "..");
const desktop = path.resolve(root, "../desktop");
const scratch = mkdtempSync(path.join(tmpdir(), "native-screens-"));
const nap = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The page of the fixture's browser, scrolled: 60 pictures as a person sees them go by. */
const page = "B68722f97b065412024c7cda6c636fd9a";
const jpegs = async (): Promise<Record<"large" | "small", string[]>> => {
  const { frames } = JSON.parse(readFileSync(path.join(desktop, "fixtures/sessions-preview.json"), "utf8")) as { frames: Any[] };
  const all = frames.filter((f) => f["t"] === "browser_frame" && f["frame"].sessionId === page);
  writeFileSync(path.join(scratch, "page.jpg"), Buffer.from(all.at(-1)?.["frame"].jpegB64, "base64"));
  const run = async (...args: string[]) => {
    const made = Bun.spawn(["ffmpeg", "-v", "error", ...args], { stderr: "pipe" });
    if ((await made.exited) !== 0) throw new Error(await new Response(made.stderr).text());
  };
  await run("-loop", "1", "-i", path.join(scratch, "page.jpg"), "-vf", "scale=1280:800,scroll=vertical=0.0166", "-frames:v", "60", "-q:v", "3", path.join(scratch, "p%02d.jpg"));
  // As a hub makes the small ones.
  await run("-i", path.join(scratch, "p%02d.jpg"), "-vf", "scale=640:400", "-q:v", "4", path.join(scratch, "small%02d.jpg"));
  for (const [name, color] of [["dark", "0x203040"], ["light", "0xe0d0c0"]] as const) await run("-f", "lavfi", "-i", `color=${color}:s=1280x800`, "-frames:v", "1", "-q:v", "3", path.join(scratch, `${name}.jpg`));
  const read = (name: string) => readFileSync(path.join(scratch, name)).toString("base64");
  const all60 = (kind: string) => Array.from({ length: 60 }, (_, i) => read(`${kind}${String(i + 1).padStart(2, "0")}.jpg`));
  return { large: [...all60("p"), read("dark.jpg"), read("light.jpg")], small: all60("small") };
};
const { large: pictures, small } = await jpegs();
const [dark, light] = [pictures.length - 2, pictures.length - 1];

/** The X server: presses and a look at one point, over its own two libraries. */
const x = (() => {
  const { ptr, i32, u32, i64, cstring } = FFIType;
  const { symbols: s } = dlopen("libX11.so.6", {
    XOpenDisplay: { args: [cstring], returns: ptr },
    XDefaultRootWindow: { args: [ptr], returns: i64 },
    XFlush: { args: [ptr], returns: i32 },
    XSync: { args: [ptr, i32], returns: i32 },
    XQueryPointer: { args: [ptr, i64, ptr, ptr, ptr, ptr, ptr, ptr, ptr], returns: i32 },
    XMoveResizeWindow: { args: [ptr, i64, i32, i32, u32, u32], returns: i32 },
    XSetInputFocus: { args: [ptr, i64, i32, i64], returns: i32 },
    XKeysymToKeycode: { args: [ptr, i64], returns: FFIType.u8 },
    XGetImage: { args: [ptr, i64, i32, i32, u32, u32, i64, i32], returns: ptr },
    XGetPixel: { args: [ptr, i32, i32], returns: i64 },
    XDestroyImage: { args: [ptr], returns: i32 },
  });
  const { symbols: t } = dlopen("libXtst.so.6", {
    XTestFakeKeyEvent: { args: [ptr, u32, i32, i64], returns: i32 },
    XTestFakeButtonEvent: { args: [ptr, u32, i32, i64], returns: i32 },
    XTestFakeMotionEvent: { args: [ptr, i32, i32, i32, i64], returns: i32 },
  });
  const line = s.XOpenDisplay(null) as Pointer;
  if (line === null) throw new Error("no X display: run it under xvfb-run");
  const top = s.XDefaultRootWindow(line);
  const under = (): bigint => {
    const [a, child, rest] = [new BigInt64Array(1), new BigInt64Array(1), new Int32Array(8)];
    s.XQueryPointer(line, top, a, child, rest, rest, rest, rest, rest);
    return child[0] ?? 0n;
  };
  return {
    move: (to: Spot) => {
      t.XTestFakeMotionEvent(line, -1, to[0], to[1], 0n);
      s.XSync(line, 0);
    },
    /** The window under the pointer has the keyboard: there is no window manager to give it. */
    focus: () => {
      s.XSetInputFocus(line, under(), 2, 0n);
      s.XSync(line, 0);
    },
    /** The same size for both, once there is a window. */
    size: async () => {
      t.XTestFakeMotionEvent(line, -1, 400, 300, 0n);
      while (under() === 0n) await nap(20);
      s.XMoveResizeWindow(line, under(), 0, 0, 1400, 900);
      s.XSync(line, 0);
    },
    key: (letter: string) => {
      const code = s.XKeysymToKeycode(line, BigInt(letter.charCodeAt(0)));
      t.XTestFakeKeyEvent(line, code, 1, 0n);
      t.XTestFakeKeyEvent(line, code, 0, 0n);
      s.XFlush(line);
    },
    click: () => {
      t.XTestFakeButtonEvent(line, 1, 1, 0n);
      t.XTestFakeButtonEvent(line, 1, 0, 0n);
      s.XFlush(line);
    },
    /** How bright the point is, 0 to 255. */
    look: ([left, up]: Spot) => {
      const image = s.XGetImage(line, top, left, up, 1, 1, 0xffffffn, 2) as Pointer;
      const dot = Number(s.XGetPixel(image, 0, 0));
      s.XDestroyImage(image);
      return (dot >> 8) & 255;
    },
  };
})();

/** The workspace: twelve live screens, the pictures of the watched one, and a time for each input that comes in. */
const workspace = () => {
  let send: ((frame: string) => void) | undefined;
  let [watched, thumbs, steady, seq, at, acked, sent] = [false, false, true, 0, 0, 0, 0];
  let landed: ((at: number) => void) | undefined;
  const picture = (n: number) => {
    acked = Math.max(acked, seq - 60);
    seq++;
    sent++;
    send?.(`{"t":"browser_frame","sessionId":"${page}","seq":${String(seq)},"jpegB64":"${pictures[n] ?? ""}","width":1280,"height":800,"control":"human"}`);
  };
  const ids: string[] = [];
  const hear: Hear = (said, to) => {
    send = to;
    if (said.t === "browser_watch") {
      watched = said.session === page;
      acked = seq;
    } else if (said.t === "browser_frame_ack") acked = Math.max(acked, said.seq ?? 0);
    else if (said.t === "screen_thumbs") thumbs = said.on === true;
    else if (said.t === "browser_input") {
      if (["down", "pressed"].includes((said as Any)["input"].action)) landed?.(performance.now());
    }
  };
  const hub = replay("sessions-preview", {
    hear,
    change: (file: Any) => {
      file["state"].features.push("frame_acks");
      // Its own pictures end where these begin.
      file["frames"] = file["frames"].filter((f: Any) => f["t"] !== "browser_frame" && f["t"] !== "screen_thumb");
      for (const call of file["calls"].filter((c: Any) => c["tool"] === "browser_sessions" && c["outcome"].ok)) {
        const { sessions } = call["outcome"].output as { sessions: Any[] };
        const one = sessions.find((s) => s["sessionId"] === page && s["control"] === "human");
        if (one === undefined) continue;
        for (let i = 0; i < 8; i++) sessions.push({ ...one, sessionId: `B${String(i)}${page.slice(2)}`, control: "agent", purpose: `Check the order summary, part ${String(i + 1)}` });
        ids.splice(0, ids.length, ...new Set(sessions.filter((s) => s["state"] === "live").map((s) => String(s["sessionId"]))));
      }
    },
  });
  const every = setInterval(() => {
    at = (at + 1) % (pictures.length - 2);
    if (watched && steady && seq - acked < 3) picture(at);
  }, 1000 / 30);
  let turn = 0;
  const wall = setInterval(() => {
    // One after another over the second, as a hub's rounds come in.
    if (!thumbs || ids.length === 0) return;
    const id = ids[turn++ % ids.length] ?? "";
    send?.(`{"t":"screen_thumb","sessionId":"${id}","jpegB64":"${small[(turn * 7) % 60] ?? ""}","width":640,"height":400,"at":"${new Date().toISOString()}"}`);
  }, 1000 / 12);
  return {
    url: hub.url,
    picture,
    sent: () => sent,
    steady: (on: boolean) => { steady = on; },
    /** When the next press comes in. */
    next: () => new Promise<number>((done, fail) => {
      const late = setTimeout(() => { fail(new Error("a press never came to the workspace")); }, 3000);
      landed = (when) => { clearTimeout(late); landed = undefined; done(when); };
    }),
    stop: () => { clearInterval(every); clearInterval(wall); void hub.stop(); },
  };
};

type Spot = readonly [number, number];
/** Where to press at 1400x900: "All screens" in the panel, the screen's tile, "Take over", and the middle of its page. */
const apps: Record<Who, { program: string[]; env: (hub: string, home: string) => Record<string, string>; all: Spot; tile: Spot; take: Spot; at: Spot; from: number }> = {
  ours: {
    program: [path.join(root, "target/release/fleetd-native")],
    env: (hub, home) => {
      // Paired already, as a second start finds it.
      mkdirSync(path.join(home, "data/keys"), { recursive: true, mode: 0o700 });
      writeFileSync(path.join(home, "data/workspaces"), JSON.stringify({ all: [{ id: "made-up", name: "laptop", hub, cloud: false }], current: "made-up" }));
      writeFileSync(path.join(home, "data/keys/made-up"), "made-up", { mode: 0o600 });
      return { FLEETD_NATIVE_HOME: path.join(home, "data") };
    },
    all: [1333, 94],
    tile: [450, 460],
    take: [1335, 24],
    at: [700, 500],
    from: 9,
  },
  today: {
    program: [path.join(desktop, "node_modules/electron/dist/electron"), desktop, "--no-sandbox"],
    env: (hub, home) => ({ FLEETD_HOME: path.join(home, "fleetd"), FLEETD_HUB_URL: hub, FLEETD_AGENT_KEY: "made-up", LANG: "en_US.UTF-8" }),
    all: [1336, 133],
    tile: [450, 460],
    take: [1335, 95],
    at: [700, 500],
    from: 13,
  },
};

/** The processes one started, and theirs. */
const under = (from: number): number[] => {
  const parents = new Map<number, number>();
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/u.test(p))) {
    try {
      parents.set(Number(pid), Number(/^PPid:\s+(\d+)/mu.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]));
    } catch { /* It ended meanwhile. */ }
  }
  const all = [from];
  for (const pid of all) for (const [child, parent] of parents) if (parent === pid) all.push(child);
  return all.slice(1);
};
/** Their memory, a page they share counted once, in MB. */
const memory = (all: number[]) => all.reduce((sum, pid) => {
  try {
    return sum + Number(/^Pss:\s+(\d+)/mu.exec(readFileSync(`/proc/${String(pid)}/smaps_rollup`, "utf8"))?.[1] ?? 0) / 1024;
  } catch { return sum; }
}, 0);

const at = (all: number[], q: number) => all.toSorted((a, b) => a - b)[Math.min(all.length - 1, Math.floor(all.length * q))] ?? Number.NaN;

/** Presses one after another, uneven so none keeps step with the pictures; each waits for its answer on the screen. */
const hands = async (hub: ReturnType<typeof workspace>, spot: Spot): Promise<Numbers> => {
  x.move(spot);
  x.focus();
  x.click();
  await nap(600);
  hub.steady(false);
  await nap(300);
  const out: Numbers = {};
  let shown = dark;
  hub.picture(shown);
  await nap(500);
  for (const [name, count, press] of [["key", 60, () => { x.key("a"); }], ["click", 40, () => { x.click(); }]] as const) {
    const [there, seen]: [number[], number[]] = [[], []];
    for (let i = 0; i < count; i++) {
      await nap(40 + ((i * 37) % 50));
      const [before, came, from] = [x.look(spot), hub.next(), performance.now()];
      press();
      there.push((await came) - from);
      shown = shown === dark ? light : dark;
      hub.picture(shown);
      while (Math.abs(x.look(spot) - before) < 60) {
        if (performance.now() - from > 3000) throw new Error("the answer never came to the screen");
        await nap(0);
      }
      seen.push(performance.now() - from);
    }
    Object.assign(out, { [`${name}HubP50Ms`]: at(there, 0.5), [`${name}HubP95Ms`]: at(there, 0.95), [`${name}ScreenP50Ms`]: at(seen, 0.5), [`${name}ScreenP95Ms`]: at(seen, 0.95) });
  }
  hub.steady(true);
  return out;
};

const once = async (who: Who, part: Part): Promise<Numbers> => {
  const [app, hub, home] = [apps[who], workspace(), mkdtempSync(path.join(scratch, `${who}-`))];
  const env: Record<string, string> = { ...app.env(hub.url, home), HOME: home, XDG_RUNTIME_DIR: home, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
  for (const key of ["PATH", "DISPLAY", "XAUTHORITY"]) env[key] = process.env[key] ?? "";
  const own = who === "today" ? [`--user-data-dir=${path.join(home, "chromium")}`] : [];
  const steer = part === "live" && values.shots === undefined;
  const parts = [`watch:${String(app.from)}:6:${part}`, ...(steer ? [`watch:${String(app.from + 7)}:18:hands`] : [])];
  const start = performance.now();
  const probe = Bun.spawn([path.join(root, "target/release/probe"), ...parts, "--", ...app.program, ...own], { env, stdout: "pipe", stderr: "pipe" });
  try {
    const said = Promise.all([new Response(probe.stdout).text(), new Response(probe.stderr).text()]);
    await x.size();
    const until = (s: number) => nap(Math.max(0, start + s * 1000 - performance.now()));
    await until(app.from - 5);
    let step = 0;
    const shot = async () => {
      if (values.shots === undefined) return;
      const file = path.join(values.shots, `${who}-${part}-${String(step++)}.png`);
      await Bun.spawn(["ffmpeg", "-v", "error", "-y", "-f", "x11grab", "-video_size", "1400x900", "-i", process.env["DISPLAY"] ?? "", "-frames:v", "1", file]).exited;
    };
    for (const spot of [app.all, ...(part === "live" ? [app.tile, app.take] : [])]) {
      await shot();
      x.move(spot);
      x.focus();
      x.click();
      await nap(900);
    }
    await shot();
    await until(app.from);
    const before = hub.sent();
    await until(app.from + 5.5);
    const mine: Numbers = { [`${part}PssMb`]: memory(under(probe.pid)), ...(part === "live" ? { sentFps: (hub.sent() - before) / 5.5 } : {}) };
    if (steer) {
      await until(app.from + 7.5);
      Object.assign(mine, await hands(hub, app.at));
    }
    const [text, wrong] = await said;
    if ((await probe.exited) !== 0) throw new Error(wrong.trim());
    // The longest wait while steering is left out: the pictures stop on purpose before the first key.
    const { width: _w, height: _h, windowMs: _ms, handsWorstMs: _wait, ...seen } = JSON.parse(text) as Numbers;
    return { ...seen, ...mine };
  } finally {
    // The probe ends its program with itself; one that failed here leaves it to us.
    if (probe.exitCode === null) {
      for (const pid of under(probe.pid)) process.kill(pid, "SIGKILL");
      probe.kill();
    }
    await probe.exited;
    hub.stop();
  }
};

const results: Record<string, Numbers | string> = {};
for (const who of ["ours", "today"] as const) {
  for (const part of ["live", "wall"] as const) {
    if ((values.only ?? who) !== who || (values.part ?? part) !== part) continue;
    const all: Numbers[] = [];
    try {
      for (let i = 0; i < Number(values.rounds); i++) all.push(await once(who, part));
      results[`${who} ${part}`] = Object.fromEntries(Object.keys(all[0] ?? {}).map((k) => [k, Math.round(at(all.map((n) => n[k] ?? Number.NaN), 0.5) * 100) / 100]));
    } catch (e) {
      results[`${who} ${part}`] = String(e);
      process.exitCode = 1;
    }
    console.log(`${who} ${part}: ${JSON.stringify(results[`${who} ${part}`])}`);
  }
}
rmSync(scratch, { recursive: true, force: true });
if (values.json !== undefined) writeFileSync(values.json, `${JSON.stringify(results, null, 2)}\n`);
process.exit();
