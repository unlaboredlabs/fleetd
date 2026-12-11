// The Bun node's Android sessions, against stand-ins: shell scripts in place of adb, the emulator and ffmpeg, and a
// local socket in place of scrcpy's server. Nothing here starts a real emulator.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { broker, start as startBrowser } from "../src/node/browser/index.ts";
import { type DeviceCall, type DeviceDone, openDone, PIECE, sealCall, Work } from "../src/node/device/work.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { Router, start as startRoute } from "../src/node/session_route/index.ts";
import { publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { controlPath, PAUSED, sessionDir, VERSION, wrapperScript, entry, binDir } from "../src/node/device/agent_device.ts";
import { maxEmulators, Pool } from "../src/node/device/emulator.ts";
import { capabilities, health, start as startDevices } from "../src/node/device/index.ts";
import { router } from "../src/node/device/router.ts";
import { markers, PINS, sdkAt } from "../src/node/device/sdk.ts";
import { PASSTHROUGH_KBPS, recordingsDir } from "../src/node/device/session.ts";
import { AGENTS_SLICE, current as currentScope, type Scope } from "../src/node/runner/scope.ts";
import { tempHome } from "./helpers.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const until = async (what: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!what()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

/** scrcpy's video socket, as the node's own stream asks for it (serverArgs(…, true)): the codec's id, the encoder's
 * size, then each packet after its header (64 bits of time and flags, 32 of length). */
const H264_ID = [0x68, 0x32, 0x36, 0x34];
const sizeMeta = (w: number, h: number) => { const b = new Uint8Array(12); const v = new DataView(b.buffer); v.setUint32(0, 0x8000_0000); v.setUint32(4, w); v.setUint32(8, h); return [...b]; };
const packet = (kind: "config" | "key" | "delta", data: number[]) => {
  const b = new Uint8Array(12);
  const v = new DataView(b.buffer);
  v.setUint32(0, kind === "config" ? 0x4000_0000 : kind === "key" ? 0x2000_0000 : 0);
  v.setUint32(4, 1234);
  v.setUint32(8, data.length);
  return [...b, ...data];
};
const CONFIG = [0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x29, 0, 0, 0, 1, 0x68, 0xce, 0x01];
const IDR = [0, 0, 0, 1, 0x65, 0x88, 0x84];
const P = [0, 0, 0, 1, 0x41, 0x9a];

/** A minimal JPEG: SOI, an APP0 segment, SOF0 with height 1280 and width 576, then EOI. */
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x05, 0x00, 0x02, 0x40, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);

test("the wrapper refuses while a person has control, and gives agent-device alone the node's SDK and adb", () => {
  const home = tempHome();
  cleanups.push(home.done);
  const fake = join(home.dir, "fake's agent-device.mjs");
  writeFileSync(
    fake,
    "console.log('ran', process.argv.slice(2).join(' '), process.env.ANDROID_HOME, process.env.PATH.split(':')[0], process.env.ANDROID_ADB_SERVER_PORT)\n",
  );
  const wrapper = join(home.dir, "agent-device");
  writeFileSync(wrapper, wrapperScript(fake, sdkAt("/n")));
  chmodSync(wrapper, 0o755);
  const control = join(home.dir, "device-control");
  const run = () => Bun.spawnSync([wrapper, "open", "settings"], { env: { ...process.env, FLEETD_DEVICE_CONTROL: control, ANDROID_HOME: "/home/me/Android/Sdk" } });
  writeFileSync(control, "human");
  const paused = run();
  expect(paused.exitCode).toBe(75);
  expect(paused.stderr.toString()).toContain(PAUSED);
  if (!Bun.which("node")) return;
  rmFile(control);
  const ran = run();
  expect(ran.stdout.toString().trim()).toBe("ran open settings /n/device/sdk /n/device/sdk/platform-tools 15037");
});

const rmFile = (path: string) => Bun.spawnSync(["rm", "-f", path]);

/** A home with the pinned install there, its tools stand-ins; scrcpy's server is `scrcpy`, a local socket. */
function fakeInstall(home: string, scrcpyPort: number, log: string): void {
  const sdk = sdkAt(home);
  const script = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `#!/bin/sh\n${body}`);
    chmodSync(path, 0o755);
  };
  script(
    sdk.adb,
    `echo "$@" >> '${log}'
shift 2
case "$1 $2" in
  "shell getprop") echo 1 ;;
  "forward tcp:0") echo ${scrcpyPort} ;;
  "shell CLASSPATH="*) exec sleep 30 ;;
esac
exit 0
`,
  );
  script(sdk.emulator, "exec sleep 60\n");
  script(
    sdk.ffmpeg,
    `for a in "$@"; do last="$a"; done
echo "ffmpeg $*" >> '${log}'
case "$*" in
  *image2pipe*) head -c 1 > /dev/null; printf '${[...JPEG].map((b) => `\\${b.toString(8).padStart(3, "0")}`).join("")}'; cat > /dev/null ;;
  *) cat > "$last" ;;
esac
`,
  );
  writeFileSync(sdk.scrcpyServer, "jar");
  writeFileSync(markers(home).installed, PINS);
  writeFileSync(markers(home).snapshot, PINS);
  mkdirSync(dirname(entry(home)), { recursive: true });
  writeFileSync(entry(home), "");
  script(join(binDir(home), "agent-device"), "exit 0\n");
  writeFileSync(join(dirname(binDir(home)), "VERSION"), VERSION);
}

test("an android session: lent a warm copy, recorded, watched, taken over and handed back, then uploaded", async () => {
  // scrcpy's server: the video socket gets the dummy byte and a little stream, its packets cut anywhere; the control
  // socket keeps what came, and a reset there starts the encoder again: its size, its parameter sets, a keyframe.
  const control: Uint8Array[] = [];
  let connections = 0;
  let video: { write(b: Uint8Array): number } | undefined;
  const restart = () => [...sizeMeta(576, 1280), ...packet("config", CONFIG), ...packet("key", IDR)];
  const scrcpy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(s) {
        if (connections++ > 0) return;
        video = s;
        const stream = Uint8Array.from([0, ...H264_ID, ...restart(), ...packet("delta", P)]);
        s.write(stream.subarray(0, 9));
        setTimeout(() => s.write(stream.subarray(9)), 20);
      },
      data(_s, chunk) {
        control.push(Uint8Array.from(chunk));
        if (chunk.includes(17)) video?.write(Uint8Array.from([...restart(), ...packet("delta", P)]));
      },
    },
  });
  cleanups.push(() => scrcpy.stop(true));
  const t = testNode("devbox");
  cleanups.push(t.done);
  const log = join(t.node.home, "adb.log");
  fakeInstall(t.node.home, scrcpy.port, log);
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  t.link.answer = async (op, args) => {
    calls.push({ op, args });
    if (op === "browser_recording_part") return { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length };
    return {};
  };
  const kvm = () => ({ ok: "direct" as const });
  const devices = startDevices(t.node, { kvm, warm: 1 })!;
  cleanups.push(async () => {
    await devices.shutdown();
    await broker(t.node).shutdown();
  });
  expect(health(t.node.home, kvm)?.state).toBe("ready");
  expect(capabilities(t.node.home, kvm)).toEqual(["session_android"]);
  await until(() => devices.warm() === 1);
  expect(t.node.area("caps").list()).toContain("session_android");
  // An agent's claude launches with agent-device's wrapper first on its PATH, pointed at its own home and control file.
  const launched = new Map(t.node.area("launch").env("t1", "/usr/bin"));
  expect(launched.get("PATH")).toBe(`${t.node.home}/device/agent-device/bin:/usr/bin`);
  expect(launched.get("AGENT_DEVICE_HOME")).toBe(sessionDir(t.node.home, "t1"));
  expect(launched.get("FLEETD_DEVICE_CONTROL")).toBe(controlPath(t.node.home, "t1"));

  const r = router(t.node);
  const started = await r.handle("t1", { id: "1", cwd: "/w", call: { op: "session_start", purpose: "Settings", kind: "android" } });
  const id = String(started.sessionId);
  const serial = String(started.serial);
  expect(serial).toMatch(/^emulator-\d+$/);
  expect(started.op).toBe("session_start");
  expect(r.open("t1")).toEqual({ kind: "android", id });
  expect(JSON.parse(readFileSync(join(sessionDir(t.node.home, "t1"), "config.json"), "utf8")).serial).toBe(serial);
  await expect(r.handle("t1", { id: "2", cwd: "/w", call: { op: "session_start", purpose: "again", kind: "android" } })).rejects.toThrow("is open");
  // Recorded from its first keyframe: the device's own H.264, copied into MP4.
  const mp4 = join(recordingsDir(t.node.home), id, "video.mp4");
  await until(() => existsSync(mp4));
  expect(readFileSync(log, "utf8")).toContain("push");
  expect(readFileSync(log, "utf8")).toContain("send_frame_meta=true");

  // Watched for a moment in JPEG (the Screens page's picture): its first frame is a still of the screen now, the last
  // of the frames kept since the keyframe, not the keyframe the decoder starts from.
  const frames = () => t.link.sent.filter((f) => f.t === "browser_frame") as unknown as { jpegB64?: string; h264B64?: string; key?: boolean; seq: number }[];
  await until(() => readFileSync(log, "utf8").includes("-c:v copy"));
  t.link.deliver({ t: "browser_watch", sessionId: id, on: true });
  await until(() => frames().length > 0);
  expect(frames()[0]).toMatchObject({ jpegB64: expect.any(String), width: 576, height: 1280 });
  expect(readFileSync(log, "utf8")).toContain("select=eq(n\\,1)");
  await Bun.sleep(100);
  // The decoder's one picture so far is of the frames it started from: the still stands for it.
  expect(frames().length).toBe(1);
  t.link.deliver({ t: "browser_watch", sessionId: id, on: false });
  t.link.sent.length = 0;

  // Watched by an app that decodes H.264: the screen now as a JPEG (from the frames kept since the keyframe), then the
  // H.264 from a keyframe, the device's encoder reset for it.
  t.link.deliver({ t: "browser_watch", sessionId: id, on: true, video: true, key: true });
  await until(() => frames().some((f) => f.h264B64 !== undefined));
  expect(frames()[0]).toMatchObject({ sessionId: id, width: 576, height: 1280, control: "agent", jpegB64: expect.any(String) });
  const keyframe = frames().find((f) => f.h264B64 !== undefined)!;
  expect(keyframe.key).toBe(true);
  expect([...Buffer.from(keyframe.h264B64!, "base64")]).toEqual([...CONFIG, ...IDR]);
  expect(keyframe.seq).toBeGreaterThan(frames()[0]!.seq);
  expect(control.some((c) => c[0] === 17)).toBe(true);
  // A link just under the bar keeps H.264 (KEEP_SHARE), so one that wavers around it doesn't flip each time.
  const nearBar = Math.round(PASSTHROUGH_KBPS * 0.9);
  t.link.deliver({ t: "browser_watch", sessionId: id, on: true, video: true, kbps: nearBar });
  await Bun.sleep(50);
  expect(devices.session("t1")?.wantsVideo()).toBe(true);
  // A link too slow for the device's bit rate: JPEGs, decoded on the node, and no more H.264.
  t.link.deliver({ t: "browser_watch", sessionId: id, on: true, video: true, kbps: 500 });
  const sent = frames().length;
  await until(() => devices.session("t1")?.wantsVideo() === false);
  await until(() => frames().length > sent);
  expect(frames().slice(sent).every((f) => f.jpegB64 !== undefined)).toBe(true);
  expect(readFileSync(log, "utf8")).not.toContain("raw_stream");
  // Back just under the bar: still JPEG, until the link carries the whole of it.
  t.link.deliver({ t: "browser_watch", sessionId: id, on: true, video: true, kbps: nearBar });
  await Bun.sleep(50);
  expect(devices.session("t1")?.wantsVideo()).toBe(false);

  // A person takes over: the wrapper's control file is there, and their tap reaches scrcpy as a finger.
  t.link.deliver({ t: "browser_control", sessionId: id, control: "human", by: "a person" });
  expect(existsSync(controlPath(t.node.home, "t1"))).toBe(true);
  t.link.deliver({ t: "browser_input", sessionId: id, input: { kind: "mouse", action: "pressed", x: 100, y: 200, button: "left" } });
  // A finger (touch, 2), after the reset (17) the watch asked for.
  await until(() => control.some((c) => c[0] === 2));
  // Handed back: the agent's next agent-device command gives it the device again, and is logged.
  t.link.deliver({ t: "browser_control", sessionId: id, control: "agent", by: "a person" });
  expect(devices.session("t1")?.control()).toBe("handing_back");
  expect(existsSync(controlPath(t.node.home, "t1"))).toBe(false);
  const at = new Date().toISOString();
  devices.item("t1", { id: "i", status: "completed", title: "", startedAt: at, completedAt: at, updatedAt: at, kind: { type: "command", command: "agent-device snapshot", output: "ok", exitCode: 0 } } as never);
  expect(devices.session("t1")?.control()).toBe("agent");

  const hb = { load: { cpus: 1 } as never, steps: [] as unknown[], busy: { threads: 0, screens: 0, uploads: 0, hosted: 0 } };
  await t.node.area("hb").fill(hb);
  expect(hb.busy.screens).toBe(1);
  expect((hb.load as { android?: { state: string } }).android?.state).toBe("ready");
  expect(hb.steps.length).toBeGreaterThan(0);

  const ended = await r.handle("t1", { id: "3", cwd: "/w", call: { op: "session_end" } });
  expect(ended).toMatchObject({ op: "session_end", sessionId: id, kind: "android" });
  const files = (ended.files as { file: string }[]).map((f) => f.file).sort();
  expect(files).toEqual(["actions", "video_mp4"]);
  expect(r.open("t1")).toBeUndefined();
  await until(() => !existsSync(join(recordingsDir(t.node.home), id)));
  const states = calls.filter((c) => c.op === "browser_session").map((c) => c.args.state);
  expect(states).toContain("live");
  expect(states.at(-1)).toBe("recorded");
  const actions = calls.filter((c) => c.op === "browser_recording_part" && c.args.file === "actions");
  const log2 = Buffer.from(String(actions[0]!.args.dataB64), "base64").toString().trim().split("\n").map((l) => JSON.parse(l).tool);
  expect(log2).toEqual(["session_start", "takeover", "handback", "agent-device", "session_end"]);
  expect(existsSync(join(sessionDir(t.node.home, "t1"), "config.json"))).toBe(false);
});

test("an Android screen hosted for another machine runs only sealed device steps, in order, and its recording is scrubbed", async () => {
  const scrcpy = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  cleanups.push(() => scrcpy.stop(true));
  const t = testNode("box2");
  cleanups.push(t.done);
  fakeInstall(t.node.home, scrcpy.port, join(t.node.home, "adb.log"));
  // The node's agent-device wrapper: what it ran, where, and an install's app copied back out.
  writeFileSync(
    join(binDir(t.node.home), "agent-device"),
    '#!/bin/sh\necho "ran $* as ${AGENT_DEVICE_HOME:-nobody}"\nif [ "$1" = install ]; then cat "$2" > out/9-copy.bin; fi\nexit 3\n',
  );
  const calls: { op: string; args: Record<string, unknown> }[] = [];
  t.link.answer = async (op, args) => {
    calls.push({ op, args });
    if (op === "browser_recording_part") return { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length };
    return {};
  };
  const devices = startDevices(t.node, { kvm: () => ({ ok: "direct" as const }), warm: 1 })!;
  const b = startBrowser(t.node);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const route = startRoute(t.node, new Router(t.node, b, new NodeBoxKey(secret)));
  cleanups.push(async () => {
    await devices.shutdown();
    await b.shutdown();
  });
  await until(() => devices.warm() === 1);

  const key = `H${"cd".repeat(16)}`;
  const relayKey = crypto.getRandomValues(new Uint8Array(32));
  const plain = JSON.stringify({ secrets: [["TOKEN", "hunter2-value"]], relayKey: Buffer.from(relayKey).toString("base64") });
  const sealed = Buffer.from(seal(publicKeyOf(secret), new TextEncoder().encode(plain))).toString("base64");
  const started = await route.host({ hostKey: key, sealed, frame: { id: "1", cwd: "/", call: { op: "session_start", purpose: "PR build", kind: "android" } } } as never);
  expect(started.error).toBeUndefined();
  const id = String(started.result?.sessionId);

  let count = 0;
  const step = async (call: DeviceCall, n = ++count) => {
    const answer = await route.host({ hostKey: key, frame: { id: `s${n}`, cwd: "/", call: { op: "device", ...sealCall(relayKey, n, call) } } } as never);
    if (answer.error) return answer.error;
    const { op: _, ...done } = answer.result!;
    return openDone(relayKey, n, done as DeviceDone);
  };
  const app = Buffer.alloc(PIECE + 10, 7);
  expect(await step({ step: "put", name: "1-app.zip", offset: 0, dataB64: app.subarray(0, PIECE).toString("base64") })).toEqual({ step: "put", bytes: PIECE });
  await step({ step: "put", name: "1-app.zip", offset: PIECE, dataB64: app.subarray(PIECE).toString("base64") });
  const ran = (await step({ step: "run", args: ["install", "in/1-app.zip"] })) as DeviceDone & { step: "run" };
  expect(ran.exitCode).toBe(3);
  expect(ran.stdout).toContain(`ran install in/1-app.zip as ${sessionDir(t.node.home, key)}`);
  expect(ran.files).toEqual([{ name: "9-copy.bin", bytes: app.length }]);
  const back: Buffer[] = [];
  for (let got = 0; got < app.length; ) {
    const piece = (await step({ step: "get", name: "9-copy.bin", offset: got })) as { dataB64: string; total: number };
    back.push(Buffer.from(piece.dataB64, "base64"));
    got += back.at(-1)!.length;
  }
  expect(Buffer.concat(back).equals(app)).toBe(true);
  // A command that isn't the screen's, a step played again or one the hub made up runs nothing.
  expect(await step({ step: "run", args: ["shell", "id"] })).toMatchObject({ message: expect.stringContaining("doesn't run here") });
  expect(await step({ step: "run", args: ["home"] }, count)).toMatchObject({ message: expect.stringContaining("came again") });
  const unsealed = await route.host({ hostKey: key, frame: { id: "x", cwd: "/", call: { op: "device", step: "run", args: ["home"] } } } as never);
  expect(unsealed.error?.message).toBe("device steps come sealed by the agent's node");
  await step({ step: "run", args: ["type", "hunter2-value"] });
  // Only a screen hosted for another machine takes them.
  await expect(devices.device("t-own", { step: "run", args: ["home"] })).rejects.toThrow("hosted for another machine");

  const ended = await route.host({ hostKey: key, frame: { id: "e", cwd: "/", call: { op: "session_end" } } } as never);
  expect(ended.error).toBeUndefined();
  expect(existsSync(new Work(t.node.home, key).dir)).toBe(false);
  expect(route.hosted.has(key)).toBe(false);
  await until(() => !existsSync(join(recordingsDir(t.node.home), id)));
  const log = calls
    .filter((c) => c.op === "browser_recording_part" && c.args.file === "actions")
    .map((c) => Buffer.from(String(c.args.dataB64), "base64").toString())
    .join("");
  expect(log).toContain("agent-device install in/1-app.zip");
  expect(log).toContain("***TOKEN***");
  expect(log).not.toContain("hunter2");
}, 20_000);

test("local Android emulator pool caps concurrent emulators and spawns them in the shared agents slice", async () => {
  // Devbox (~59.5 GiB usable / 64 GB) fits 5; 32 GB fits 3; 16 GB and 8 GB fit 1.
  expect(maxEmulators(59.5 * 1024 ** 3, 8 * 1024 ** 3)).toBe(5);
  expect(maxEmulators(32 * 1024 ** 3, 8 * 1024 ** 3)).toBe(3);
  expect(maxEmulators(16 * 1024 ** 3, 8 * 1024 ** 3)).toBe(1);
  expect(maxEmulators(8 * 1024 ** 3, 0)).toBe(1);

  const home = tempHome();
  cleanups.push(home.done);
  fakeInstall(home.dir, 0, join(home.dir, "adb.log"));
  const scopeLog = join(home.dir, "scope.log");
  const fakeSystemdRun = join(home.dir, "systemd-run");
  // Logs systemd-run's args, strips up to "--", then execs the emulator stand-in.
  writeFileSync(
    fakeSystemdRun,
    `#!/bin/sh
echo "$*" >> '${scopeLog}'
while [ "$#" -gt 0 ]; do
  a="$1"
  shift
  if [ "$a" = "--" ]; then break; fi
done
exec "$@"
`,
  );
  chmodSync(fakeSystemdRun, 0o755);
  const fakeScope: Scope = {
    program: fakeSystemdRun,
    nodeUnit: "fleetd-node.service",
    oomContinue: true,
    slice: AGENTS_SLICE,
    env: {},
  };
  const pool = new Pool(sdkAt(home.dir), 1, () => ({ ok: "direct" as const }), { max: 2, scope: async () => fakeScope });
  cleanups.push(() => pool.drain());

  pool.refill();
  await until(() => pool.warm() === 1);
  const first = await pool.take();
  cleanups.push(() => first.release());
  const second = await pool.take();
  cleanups.push(() => second.release());
  // Both slots in use: a 3rd take is refused cleanly and background refill doesn't exceed max.
  await expect(pool.take()).rejects.toThrow("all 2 Android emulator slots on this machine are in use");
  expect(pool.warm()).toBe(0);

  const lines = readFileSync(scopeLog, "utf8").trim().split("\n");
  expect(lines.length).toBe(2);
  for (const line of lines) {
    expect(line).toContain(`--slice=${AGENTS_SLICE}`);
    expect(line).toContain("--property=PartOf=fleetd-node.service");
    expect(line).toContain("--description=fleetd agent android-");
  }

  // Releasing one frees a slot and lets the next session (or warm refill) proceed.
  first.release();
  await until(() => pool.warm() === 1);
  const third = await pool.take();
  cleanups.push(() => third.release());
  expect(third.emulator.serial).toMatch(/^emulator-\d+$/);

  // If systemd-run fails (e.g. user manager went away), Pool falls back to starting the emulator unscoped.
  const brokenSystemdRun = join(home.dir, "broken-systemd-run");
  writeFileSync(brokenSystemdRun, "#!/bin/sh\necho 'Failed to connect to bus' >&2\nexit 1\n");
  chmodSync(brokenSystemdRun, 0o755);
  const fallbackPool = new Pool(sdkAt(home.dir), 0, () => ({ ok: "direct" as const }), {
    max: 1,
    scope: async () => ({ ...fakeScope, program: brokenSystemdRun }),
  });
  cleanups.push(() => fallbackPool.drain());
  const unscoped = await fallbackPool.take();
  cleanups.push(() => unscoped.release());
  expect(unscoped.emulator.serial).toMatch(/^emulator-\d+$/);
});

test("an emulator that crashes or is OOM-killed during boot does not disable scopes or respawn unscoped", async () => {
  const home = tempHome();
  cleanups.push(home.done);
  const sdk = sdkAt(home.dir);
  mkdirSync(dirname(sdk.emulator), { recursive: true });
  mkdirSync(dirname(sdk.adb), { recursive: true });
  writeFileSync(sdk.adb, "#!/bin/sh\necho 0\n");
  chmodSync(sdk.adb, 0o755);

  const runsLog = join(home.dir, "runs.log");
  // Case 1: emulator prints an AVD error and exits 1 through a working scope wrapper.
  writeFileSync(
    sdk.emulator,
    `#!/bin/sh
echo "avd-fail" >> '${runsLog}'
echo "emulator: ERROR: Running multiple emulators with the same AVD" >&2
exit 1
`,
  );
  chmodSync(sdk.emulator, 0o755);

  const fakeSystemdRun = join(home.dir, "systemd-run");
  writeFileSync(
    fakeSystemdRun,
    `#!/bin/sh
while [ "$#" -gt 0 ]; do
  a="$1"
  shift
  if [ "$a" = "--" ]; then break; fi
done
exec "$@"
`,
  );
  chmodSync(fakeSystemdRun, 0o755);

  const scopeBefore = await currentScope();
  const avdPool = new Pool(sdk, 0, () => ({ ok: "direct" as const }), {
    max: 1,
    scope: async () => ({ program: fakeSystemdRun, oomContinue: true, slice: AGENTS_SLICE, env: {} }),
  });
  cleanups.push(() => avdPool.drain());
  await expect(avdPool.take()).rejects.toThrow("Running multiple emulators with the same AVD");
  // Ran once (never retried unscoped) and left node-wide scopes intact.
  expect(readFileSync(runsLog, "utf8").trim().split("\n")).toEqual(["avd-fail"]);
  if (scopeBefore !== undefined) expect(await currentScope()).toBeDefined();

  // Case 2 (on Linux with real systemd scopes): both an AVD exit-1 crash and a SIGKILL (cgroup OOM) through the real
  // node-wide scope leave currentScope() intact and never respawn unscoped.
  if (process.platform === "linux" && scopeBefore !== undefined) {
    const realAvdPool = new Pool(sdk, 0, () => ({ ok: "direct" as const }), { max: 1 });
    cleanups.push(() => realAvdPool.drain());
    await expect(realAvdPool.take()).rejects.toThrow("Running multiple emulators with the same AVD");
    expect(await currentScope()).toBeDefined();
    expect(readFileSync(runsLog, "utf8").trim().split("\n")).toEqual(["avd-fail", "avd-fail"]);

    const oomLog = join(home.dir, "oom-runs.log");
    const firstFlag = join(home.dir, "first");
    const readyFlag = join(home.dir, "ready");
    writeFileSync(
      sdk.emulator,
      `#!/bin/sh
cg=$(grep "^0::" /proc/self/cgroup | cut -d: -f3-)
echo "$cg" >> '${oomLog}'
if [ ! -f '${firstFlag}' ]; then touch '${firstFlag}'; sleep 0.1; kill -9 $$; fi
touch '${readyFlag}'
exec sleep 30
`,
    );
    chmodSync(sdk.emulator, 0o755);
    writeFileSync(sdk.adb, `#!/bin/sh\nif [ "$3" = "shell" ] && [ "$4" = "getprop" ]; then [ -f '${readyFlag}' ] && echo 1 || echo 0; exit 0; fi\nexit 0\n`);
    chmodSync(sdk.adb, 0o755);

    const oomPool = new Pool(sdk, 0, () => ({ ok: "direct" as const }), { max: 1 });
    cleanups.push(() => oomPool.drain());
    await expect(oomPool.take()).rejects.toThrow("the emulator quit");
    expect(await currentScope()).toBeDefined();
    // Only spawned once (in its own scope), never respawned unscoped in the caller's cgroup.
    expect(readFileSync(oomLog, "utf8").trim().split("\n")).toHaveLength(1);
  }
});
