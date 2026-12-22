// The Bun node's Android sessions, against stand-ins: shell scripts in place of adb, the emulator and ffmpeg, and a
// local socket in place of scrcpy's server. Nothing here starts a real emulator.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { start as startBrowser } from "../src/node/browser/index.ts";
import { type DeviceCall, type DeviceDone, openDone, PIECE, sealCall, Work } from "../src/node/device/work.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { Router, start as startRoute } from "../src/node/session_route/index.ts";
import { publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { PAUSED, sessionDir, VERSION, wrapperScript, entry, binDir, writeConfig } from "../src/node/device/agent_device.ts";
import { maxEmulators, Pool } from "../src/node/device/emulator.ts";
import { start as startDevices } from "../src/node/device/index.ts";
import { markers, PINS, sdkAt } from "../src/node/device/sdk.ts";
import { recordingsDir } from "../src/node/device/session.ts";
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
  const run = () => Bun.spawnSync([wrapper, "open", "settings"], {
    env: { PATH: process.env.PATH, AGENT_DEVICE_HOME: sessionDir(home.dir, "t1"), FLEETD_DEVICE_CONTROL: control, ANDROID_HOME: "/home/me/Android/Sdk" },
  });
  writeFileSync(control, "human");
  const paused = run();
  expect(paused.exitCode).toBe(75);
  expect(paused.stderr.toString()).toContain(PAUSED);
  if (!Bun.which("node")) return;
  rmFile(control);
  writeConfig(home.dir, "t1", "emulator-5554");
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
