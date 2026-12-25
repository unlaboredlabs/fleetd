import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { start as startBrowser } from "../src/node/browser/index.ts";
import { agentEnv, binDir, entry, sessionDir, VERSION as AGENT_DEVICE_VERSION, writeConfig } from "../src/node/device/agent_device.ts";
import { AndroidSessions, type AndroidBox, type DeviceHost } from "../src/node/device/devices.ts";
import { type Lent } from "../src/node/device/emulator.ts";
import { Devices, start as startDevices } from "../src/node/device/index.ts";
import { AVD, CLIENT_PACKAGES } from "../src/node/device/pins.ts";
import { router } from "../src/node/device/router.ts";
import { markers, PINS, sdkAt } from "../src/node/device/sdk.ts";
import { startupCleanups } from "../src/node/index.ts";
import { forwarderDir, installForwarder, launchEnv } from "../src/node/mac_tool/shim.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
import { BOX_ROOT, boxAgentEnv, boxControlPath, boxSessionDir, networkIn, SERIAL, toolsScript } from "../src/node/place/box_emulator.ts";
import { ANDROID_BAKED, ANDROID_ROOT, hostedDockerfile, parse } from "../src/sandbox/providers/recipe.ts";
import { browserResult } from "../src/cli/agent_mcp/results.ts";
import { Router, start as startRoute } from "../src/node/session_route/index.ts";
import { testNode } from "./node_helpers.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const until = async (ok: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await Bun.sleep(20);
  expect(ok()).toBe(true);
};

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}`);
  chmodSync(path, 0o755);
}

/** Fake SDK + agent-device install so Devices starts ready without downloading anything. */
function fakeInstall(home: string): void {
  const sdk = sdkAt(home);
  for (const dir of [join(sdk.root, "platform-tools"), join(sdk.root, "emulator"), dirname(sdk.ffmpeg), dirname(entry(home)), binDir(home)]) {
    mkdirSync(dir, { recursive: true });
  }
  script(sdk.adb, 'case "$*" in *"getprop sys.boot_completed"*) echo 1 ;; esac\nexit 0\n');
  script(sdk.emulator, "exec sleep 60\n");
  writeFileSync(sdk.scrcpyServer, "jar");
  script(sdk.ffmpeg, "exit 0\n");
  writeFileSync(markers(home).installed, PINS);
  writeFileSync(markers(home).snapshot, PINS);
  writeFileSync(entry(home), "");
  writeFileSync(join(dirname(binDir(home)), "VERSION"), AGENT_DEVICE_VERSION);
  script(join(binDir(home), "agent-device"), 'echo "local-android:$AGENT_DEVICE_HOME"\n');
}

const fakeStream = async () => ({
  send: () => true,
  stop: () => {},
  key: () => {},
  still: () => {},
  jpegs: () => {},
});

// A cached install with the previous wrapper. Stand in for the CLI: with no configuration it picks the only
// visible emulator. With one it sees only the serial on the allowlist.
function androidCommands(home: string) {
  fakeInstall(home);
  script(join(dirname(sdkAt(home).adb), "node"), 'echo "${AGENT_DEVICE_ANDROID_DEVICE_ALLOWLIST:-auto-selected}"\n');
  startupCleanups(home);
  return (thread: string, ...args: string[]) => Bun.spawnSync([join(binDir(home), "agent-device"), "snapshot", ...args], {
    env: Object.fromEntries(agentEnv(home, thread, "/usr/bin:/bin")),
  });
}

test("local agent-device refuses a non-owner and the former owner after a node restart closes its emulator", async () => {
  if (process.platform !== "linux") return;
  const t = testNode("devbox");
  cleanups.push(t.done);
  const home = t.node.home;
  const run = androidCommands(home);
  const options = { kvm: () => ({ ok: "direct" as const }), warm: 0, stream: fakeStream };
  const devices = startDevices(t.node, options)!;
  const b = startBrowser(t.node);
  startRoute(t.node, new Router(t.node, b, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32)))));
  try {
    const started = await router(t.node).handle("owner", { id: "1", cwd: "/w", call: { op: "session_start", purpose: "test", kind: "android" } });
    const other = run("other");
    expect(other.exitCode).not.toBe(0);
    expect(other.stderr.toString()).toContain("session_start");
    expect(other.stdout.toString()).toBe("");
    expect(started.serial).toBe(run("owner").stdout.toString().trim());
    expect(run("owner", "--serial", "emulator-5584", "--android-device-allowlist=emulator-5584").exitCode).not.toBe(0);
  } finally {
    await b.shutdown();
    await devices.shutdown();
  }
  startupCleanups(home);
  const next = testNode("devbox", {}, home);
  const after = startDevices(next.node, options)!;
  cleanups.push(() => after.shutdown());
  expect(after.live("owner")).toBeUndefined();
  const closed = run("owner");
  expect(closed.exitCode).toBe(69);
  expect(closed.stderr.toString()).toContain("session_start");
  expect(closed.stdout.toString()).toBe("");
});

test("a hosted emulator survives a service restart and its owner keeps driving it after adoption", async () => {
  const t = testNode("devbox");
  cleanups.push(t.done);
  const root = t.node.home;
  const local = (path: string) => path.replaceAll(BOX_ROOT, root);
  for (const p of CLIENT_PACKAGES()) writeFileSync(join(root, `.${p.url.split("/").at(-1)}.done`), "");
  mkdirSync(join(root, "agent-device/bin"), { recursive: true });
  writeFileSync(join(root, "agent-device/.done"), "");
  script(join(root, "agent-device/bin/agent-device"), "echo old");
  script(join(root, "node"), 'echo "${AGENT_DEVICE_ANDROID_DEVICE_ALLOWLIST:-auto-selected}"');
  // Stand in for the box's emulator and screen stream. The service writes the real agent-device assignment.
  const ports: number[] = [];
  const box: AndroidBox = {
    run: async ({ argv }) => ({ exitCode: 0, timedOut: false, outputTail: argv[2]?.includes("android_part.mjs") ? "42123" : "" }),
    write: async (path, data) => {
      if (path !== `${boxSessionDir("owner")}/config.json`) return;
      mkdirSync(dirname(local(path)), { recursive: true });
      writeFileSync(local(path), data);
    },
    read: async () => { throw new Error("unexpected box read"); },
    dial: async (_, port) => {
      ports.push(port);
      return new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
    },
  };
  const host: DeviceHost = {
    inBox: () => box, call: async () => ({}), send() {}, secrets: () => [],
    recordings: { open: () => ({ append() {}, filled() {}, end: async () => ({ files: [] }) }) },
  };
  const before = new AndroidSessions(host);
  cleanups.push(() => before.letGo());
  const command = (thread: string) => {
    const env = Object.fromEntries(before.env(thread, `${root}:/usr/bin:/bin`).map(([key, value]) => [key, local(value)]));
    return () => Bun.spawnSync(["/bin/sh", "-c", "agent-device snapshot"], { env });
  };
  const owner = command("owner");
  const other = command("other");
  const started = await before.start("owner", "/w", "test");
  expect(Bun.spawnSync(["/bin/sh", "-c", local(toolsScript())]).exitCode).toBe(0);
  expect(owner().stdout.toString().trim()).toBe(SERIAL);
  const snapshot = before.snapshot("owner")!;
  expect(started.sessionId).toBe(snapshot.id);
  before.letGo();
  const after = new AndroidSessions(host);
  cleanups.push(() => after.letGo());
  expect(await after.adopt("owner", snapshot)).toEqual({ adopted: true, sessionId: snapshot.id });
  expect(ports).toEqual([42123, 42123]);
  expect(owner().stdout.toString().trim()).toBe(SERIAL);
  expect(other().stderr.toString()).toContain("session_start");
});

// The phone resumes from a snapshot saved before it had joined its Wi-Fi, so it is offline for its first 10 to 25 s: an
// agent that looked then took it for a phone with no internet at all.
test("session_start waits until the phone reaches the internet, and says in one line when it doesn't", async () => {
  const t = testNode("box");
  cleanups.push(t.done);
  const root = t.node.home;
  mkdirSync(join(root, "sdk/platform-tools"), { recursive: true });
  // Stand in for adb: its phone's shell runs here, with an `ip` and an `nc` that find a network from the third look on.
  const bin = join(root, "phone");
  mkdirSync(bin);
  script(join(bin, "ip"), `echo . >> '${root}/looks'\n[ $(wc -l < '${root}/looks') -ge "\${JOINS:-3}" ] && echo "    inet 10.0.2.16/24"\nexit 0\n`);
  script(join(bin, "nc"), `[ -z "$NC_SAYS" ] && exit 0\necho "$NC_SAYS" >&2\nexit 1\n`);
  script(join(root, "sdk/platform-tools/adb"), `[ "$3" = shell ] || exit 9\nPATH='${bin}':"$PATH" exec sh -c "$4"\n`);
  const phone = (env: Record<string, string>): AndroidBox => ({
    run: async ({ argv }) => {
      const at = argv[2] ?? "";
      if (at.includes("android_part.mjs")) return { exitCode: 0, timedOut: false, outputTail: "42123" };
      if (!at.includes("wlan0")) return { exitCode: 0, timedOut: false, outputTail: "" };
      const p = Bun.spawn(["sh", "-c", at.replaceAll(BOX_ROOT, root)], { env: { PATH: "/usr/bin:/bin", ...env }, stdout: "pipe" });
      return { exitCode: await p.exited, timedOut: false, outputTail: await new Response(p.stdout).text() };
    },
    write: async () => {},
    read: async () => { throw new Error("unexpected box read"); },
    dial: async () => new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() }),
  });
  const start = async (box: AndroidBox, agentBox?: AndroidBox, agent = "owner") => {
    const sessions = new AndroidSessions({
      inBox: () => box, agentBox: () => agentBox, call: async () => ({}), send() {}, secrets: () => [],
      recordings: { open: () => ({ append() {}, filled() {}, end: async () => ({ files: [] }) }) },
    });
    cleanups.push(() => sessions.letGo());
    const answer = browserResult({ result: await sessions.handle(agent, { id: "1", cwd: "/w", call: { op: "session_start", purpose: "test", kind: "android" } } as never) });
    return JSON.stringify(answer);
  };
  const online = await start(phone({}));
  expect(readFileSync(join(root, "looks"), "utf8").trim().split("\n").length).toBe(3);
  expect(online).toContain("10.0.2.2:<port>");
  expect(online).toContain("adb reverse");
  expect(online).not.toContain("no internet");
  // The next agent on the same computer, whose phone joins its Wi-Fi anew: its start waits for the internet too.
  rmSync(join(root, "looks"));
  expect(await start(phone({}), undefined, "next")).not.toContain("no internet");
  expect(readFileSync(join(root, "looks"), "utf8").trim().split("\n").length).toBe(3);
  // An emulator in a box of its own has that box at 10.0.2.2 and behind `adb reverse`, not the agent's.
  const apart = await start(phone({}), phone({}));
  expect(apart).toContain("Plain `adb` is this emulator's too.");
  expect(apart).not.toContain("10.0.2.2");
  expect(apart).not.toContain("adb reverse");
  // A machine's own session has no such `adb`.
  expect(JSON.stringify(browserResult({ result: { op: "session_start", sessionId: "s", serial: SERIAL, startMs: 1 } }))).not.toContain("Plain `adb`");

  expect(await networkIn(phone({ JOINS: "9999" }), 1_000)).toBe("its Wi-Fi hasn't connected");
  expect(await networkIn(phone({ NC_SAYS: "nc: www.google.com:443: No address associated with hostname" }), 1_000)).toBe("nc: www.google.com:443: No address associated with hostname");
  const offline: AndroidBox = { ...phone({}), run: async (r) => (r.argv[2]?.includes("wlan0") ? { exitCode: 0, timedOut: false, outputTail: "its Wi-Fi hasn't connected\n" } : phone({}).run(r)) };
  expect(await start(offline)).toContain("The phone has no internet yet: its Wi-Fi hasn't connected.");

  // A boot that took most of what one call may wait leaves the network too little of it: the start says to come back,
  // as while it boots, and the next one opens the session on the same boot, online.
  rmSync(join(root, "looks"));
  let boots = 0;
  const slow: AndroidBox = { ...phone({}), run: async (r) => {
    if (r.argv[2]?.includes("FLEETD_REATTACHED")) boots++;
    return phone({ JOINS: "1000" }).run(r);
  } };
  const sessions = new AndroidSessions({
    inBox: () => slow, bootWaitMs: 1_000, call: async () => ({}), send() {}, secrets: () => [],
    recordings: { open: () => ({ append() {}, filled() {}, end: async () => ({ files: [] }) }) },
  });
  cleanups.push(() => sessions.letGo());
  await expect(sessions.start("slow", "/w", "test")).rejects.toThrow(/^The Android emulator is starting in your sandbox: it booted and is joining its network/);
  expect(sessions.live("slow")).toBeUndefined();
  writeFileSync(join(root, "looks"), ".\n".repeat(1_000));
  const joined = await sessions.start("slow", "/w", "test");
  expect(joined.serial).toBe(SERIAL);
  expect(joined.offline).toBeUndefined();
  expect(boots).toBe(1);
});

test("the hosted image saves its phone once it is online, and saves it all the same when it never is", async () => {
  const t = testNode("box");
  cleanups.push(t.done);
  const bake = parse(hostedDockerfile()).steps.map((s) => s.args[0]!).find((s) => s.includes("emu kill"))!;
  const build = async (joins: number) => {
    const root = join(t.node.home, `image-${joins}`);
    for (const dir of ["sdk/platform-tools", "sdk/emulator", "bin", `avd/${AVD}.avd`]) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, "kvm"), "");
    script(join(root, "bin/sleep"), "exec /bin/sleep 0.01\n");
    script(join(root, "sdk/emulator/emulator"), `trap 'mkdir -p "${root}/avd/${AVD}.avd/snapshots/default_boot"; touch "${root}/avd/${AVD}.avd/snapshots/default_boot/snapshot.pb"; exit 0' TERM\necho $$ > '${root}/pid'\nwhile :; do /bin/sleep 0.02; done\n`);
    // Stand in for adb: its phone has booted once the emulator runs, and is online from its `joins`th look on.
    script(join(root, "sdk/platform-tools/adb"), `case "$*" in
  *getprop*) [ -s '${root}/pid' ] && echo 1 ;;
  *" nc "*|*"shell nc"*) echo look >> '${root}/did'; [ $(grep -c look '${root}/did') -ge ${joins} ] && echo online ;;
  *"emu kill"*) echo saved >> '${root}/did'; kill "$(cat '${root}/pid')" ;;
esac
exit 0
`);
    const p = Bun.spawn(["sh", "-c", bake.replaceAll(ANDROID_BAKED, root).replaceAll(ANDROID_ROOT, root).replaceAll("/dev/kvm", join(root, "kvm"))], {
      env: { PATH: `${join(root, "bin")}:/usr/bin:/bin` }, stdout: "ignore", stderr: "pipe",
    });
    expect(await p.exited).toBe(0);
    expect(existsSync(join(root, `avd/${AVD}.avd/snapshots/default_boot/snapshot.pb`))).toBe(true);
    return { did: readFileSync(join(root, "did"), "utf8").trim().split("\n"), said: await new Response(p.stderr).text() };
  };
  const online = await build(3);
  expect(online.did).toEqual(["look", "look", "look", "saved"]);
  expect(online.said).not.toContain("online");
  const never = await build(1_000);
  expect(never.did.at(-1)).toBe("saved");
  expect(never.said).toContain("the Android phone didn't get online before its snapshot");
});

test("plain adb in a hosted agent's box is its session's emulator, held back while a person has control, and the box's own adb with no session", async () => {
  const t = testNode("box");
  cleanups.push(t.done);
  const root = t.node.home;
  const local = (path: string) => path.replaceAll(BOX_ROOT, root);
  for (const p of CLIENT_PACKAGES()) writeFileSync(join(root, `.${p.url.split("/").at(-1)}.done`), "");
  for (const dir of ["agent-device/bin", "sdk/platform-tools", "own"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "agent-device/.done"), "");
  script(join(root, "sdk/platform-tools/adb"), 'echo "session $ANDROID_SERIAL $ANDROID_ADB_SERVER_PORT $*"\n');
  script(join(root, "own/adb"), 'echo "own $*"\n');
  expect(Bun.spawnSync(["/bin/sh", "-c", local(toolsScript())]).exitCode).toBe(0);
  const env = Object.fromEntries(boxAgentEnv("owner", `${root}/own:/usr/bin:/bin`).map(([k, v]) => [k, local(v)]));
  const adb = () => Bun.spawnSync(["/bin/sh", "-c", "adb reverse tcp:3000 tcp:3000"], { env });
  expect(adb().stdout.toString().trim()).toBe("own reverse tcp:3000 tcp:3000");
  mkdirSync(local(boxSessionDir("owner")), { recursive: true });
  writeFileSync(join(local(boxSessionDir("owner")), "config.json"), `${JSON.stringify({ platform: "android", serial: SERIAL })}\n`);
  expect(adb().stdout.toString().trim()).toBe(`session ${SERIAL} 15037 reverse tcp:3000 tcp:3000`);
  writeFileSync(local(boxControlPath("owner")), "human\n");
  expect(adb().exitCode).toBe(75);
});

test("a closed local emulator's port reused by another session after restart gives the old session no access", async () => {
  if (process.platform !== "linux") return;
  const t = testNode("devbox");
  cleanups.push(t.done);
  const home = t.node.home;
  const run = androidCommands(home);
  // An unclean stop left a serial on disk. A fresh Devices kills leftovers and starts with an empty pool.
  writeConfig(home, "previous", "emulator-5554");
  expect(run("previous").stdout.toString().trim()).toBe("emulator-5554");
  startupCleanups(home);
  const next = new Devices(t.node, { kvm: () => ({ ok: "direct" as const }), warm: 0 });
  cleanups.push(() => next.shutdown());
  await next.cleared;
  writeConfig(home, "replacement", "emulator-5554");
  expect(run("replacement").stdout.toString().trim()).toBe("emulator-5554");
  const stale = run("previous");
  expect(stale.exitCode).not.toBe(0);
  expect(stale.stderr.toString()).toContain("session_start");
  expect(stale.stdout.toString()).toBe("");
});

test("session_start kind android takes agent-device over from a held Mac sim forwarder", async () => {
  if (process.platform !== "linux") return;
  const t = testNode("devbox");
  cleanups.push(t.done);
  fakeInstall(t.node.home);
  t.link.answer = async () => ({});
  const devices = startDevices(t.node, { kvm: () => ({ ok: "direct" as const }), warm: 0, stream: fakeStream })!;
  const b = startBrowser(t.node);
  startRoute(t.node, new Router(t.node, b, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32)))));
  cleanups.push(async () => {
    await devices.shutdown();
    await b.shutdown();
  });
  await until(() => devices.usable());

  // Simulate a held Mac simulator: device-remote/agent-device sits ahead of the Android wrapper on PATH.
  await installForwarder(t.node.home, "t1", ["/nonexistent/fleetd"]);
  const forwarderPath = join(forwarderDir(t.node.home, "t1"), "agent-device");
  expect(existsSync(forwarderPath)).toBe(true);

  const envMap = new Map<string, string>();
  for (const [k, v] of devices.env("t1", "/usr/bin")) envMap.set(k, v);
  for (const [k, v] of launchEnv(t.node.home, "t1", envMap.get("PATH"))) envMap.set(k, v);
  expect(Bun.spawnSync(["sh", "-c", "command -v agent-device"], { env: Object.fromEntries(envMap) }).stdout.toString().trim()).toBe(forwarderPath);

  // Starting an Android session removes the Mac forwarder so agent-device drives the local Android emulator.
  const started = await router(t.node).handle("t1", { id: "1", cwd: "/w", call: { op: "session_start", purpose: "test android", kind: "android" } });
  expect(started.serial).toMatch(/^emulator-\d+$/);
  expect(existsSync(forwarderPath)).toBe(false);

  const resolved = Bun.spawnSync(["sh", "-c", "command -v agent-device"], { env: Object.fromEntries(envMap) }).stdout.toString().trim();
  expect(resolved).toBe(join(binDir(t.node.home), "agent-device"));
  const ran = Bun.spawnSync(["sh", "-c", "agent-device snapshot"], { env: Object.fromEntries(envMap) });
  expect(ran.exitCode).toBe(0);
  expect(ran.stdout.toString().trim()).toBe(`local-android:${sessionDir(t.node.home, "t1")}`);
});

test("unexpected emulator exit with active video recording does not clobber an immediate replacement session's config.json", async () => {
  if (process.platform !== "linux") return;
  const t = testNode("devbox");
  cleanups.push(t.done);
  fakeInstall(t.node.home);
  const sdk = sdkAt(t.node.home);
  // Keep ffmpeg open briefly during sink.finish() so the dead session's close() overlaps with the replacement start.
  script(sdk.ffmpeg, "cat >/dev/null; sleep 0.25; exit 0\n");
  t.link.answer = async () => ({});

  let die!: (why: string) => void;
  let takes = 0;
  const devices = new Devices(t.node, {
    kvm: () => ({ ok: "direct" as const }),
    warm: 0,
    stream: async (_sdk, _serial, _pushed, _ffmpeg, _start, onFrame) => {
      onFrame({ width: 720, height: 1600, atMs: 10, video: { data: new Uint8Array([0, 0, 0, 1, 0x67]), key: true } } as never);
      return { send: () => true, stop: () => {}, key: () => {}, still: () => {}, jpegs: () => {} };
    },
  });
  (devices as unknown as { install: unknown }).install = {
    at: "ready",
    pool: {
      sdk,
      take: async (): Promise<Lent> => {
        const n = ++takes;
        const exited = n === 1 ? new Promise<string>((r) => (die = r)) : new Promise<string>(() => {});
        return { emulator: { serial: `emulator-${5556 + n * 2}`, pushed: true, exited }, release: () => {} };
      },
      warm: () => 0,
      drain: () => {},
    },
  };
  router(t.node).android = devices;
  const b = startBrowser(t.node);
  startRoute(t.node, new Router(t.node, b, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32)))));
  cleanups.push(async () => {
    await devices.shutdown();
    await b.shutdown();
  });

  const cfg = join(sessionDir(t.node.home, "t1"), "config.json");
  const s1 = await router(t.node).handle("t1", { id: "1", cwd: "/w", call: { op: "session_start", purpose: "first", kind: "android" } });
  expect(s1.serial).toBe("emulator-5558");
  await Bun.sleep(20);
  // Dead emulator triggers background close() while ffmpeg finalizes video.mp4.
  die("killed by SIGKILL");
  await until(() => devices.live("t1") === undefined);
  // Immediately start a replacement Android session while the dead session's sink.finish() is still running.
  const s2 = await router(t.node).handle("t1", { id: "2", cwd: "/w", call: { op: "session_start", purpose: "second", kind: "android" } });
  expect(s2.serial).toBe("emulator-5560");
  expect(existsSync(cfg)).toBe(true);
  // After the dead session's ffmpeg finishes, the replacement session's config.json must still be intact.
  await Bun.sleep(350);
  expect(existsSync(cfg)).toBe(true);
  expect(JSON.parse(readFileSync(cfg, "utf8"))).toEqual({ platform: "android", serial: "emulator-5560" });
});
