import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { start as startBrowser } from "../src/node/browser/index.ts";
import { binDir, entry, sessionDir, VERSION as AGENT_DEVICE_VERSION } from "../src/node/device/agent_device.ts";
import { Emulator, type Lent } from "../src/node/device/emulator.ts";
import { Devices, start as startDevices } from "../src/node/device/index.ts";
import { router } from "../src/node/device/router.ts";
import { markers, PINS, sdkAt } from "../src/node/device/sdk.ts";
import { recordingsDir } from "../src/node/device/session.ts";
import { forwarderDir, installForwarder, launchEnv } from "../src/node/mac_tool/shim.ts";
import { NodeBoxKey } from "../src/node/identity.ts";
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
  installForwarder(t.node.home, "t1", ["/nonexistent/fleetd"]);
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

test("when a running Android emulator exits unexpectedly, Devices ends the session, releases its slot, and allows a fresh start", async () => {
  if (process.platform !== "linux") return;
  const t = testNode("devbox");
  cleanups.push(t.done);
  fakeInstall(t.node.home);

  const reports: Record<string, unknown>[] = [];
  t.link.answer = async (op, args) => {
    if (op === "browser_session") reports.push(args);
    if (op === "browser_recording_part") return { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length };
    return {};
  };

  let die!: (why: string) => void;
  let released = 0;
  let takes = 0;
  const devices = new Devices(t.node, { kvm: () => ({ ok: "direct" as const }), warm: 0, stream: fakeStream });
  // Stub the pool's take() so we can trigger an unexpected emulator exit deterministically.
  const sdk = sdkAt(t.node.home);
  const fakePool = {
    sdk,
    take: async (): Promise<Lent> => {
      const n = ++takes;
      const exited = n === 1 ? new Promise<string>((r) => (die = r)) : new Promise<string>(() => {});
      return {
        emulator: { serial: `emulator-${5556 + n * 2}`, pushed: true, exited },
        release: () => {
          released++;
        },
      };
    },
    warm: () => 0,
    drain: () => {},
  };
  (devices as unknown as { install: unknown }).install = { at: "ready", pool: fakePool };
  router(t.node).android = devices;
  const b = startBrowser(t.node);
  startRoute(t.node, new Router(t.node, b, new NodeBoxKey(crypto.getRandomValues(new Uint8Array(32)))));
  cleanups.push(async () => {
    await devices.shutdown();
    await b.shutdown();
  });

  const first = await router(t.node).handle("t1", { id: "1", cwd: "/w", call: { op: "session_start", purpose: "first", kind: "android" } });
  const firstId = String(first.sessionId);
  expect(devices.live("t1")).toEqual({ id: firstId, kind: "android" });
  expect(existsSync(join(sessionDir(t.node.home, "t1"), "config.json"))).toBe(true);

  // Emulator dies mid-use (e.g. crash or OOM kill).
  die("killed by SIGKILL");

  await until(() => devices.live("t1") === undefined);
  await until(() => released === 1);
  expect(existsSync(join(sessionDir(t.node.home, "t1"), "config.json"))).toBe(false);
  await until(() => reports.some((r) => r.sessionId === firstId && r.state === "uploading"));
  const endReport = reports.find((r) => r.sessionId === firstId && r.state === "uploading")!;
  expect(String(endReport.note)).toContain("killed by SIGKILL");

  // Recording action log captured device_gone.
  await until(() => !existsSync(join(recordingsDir(t.node.home), firstId)));

  // Agent can immediately start a replacement Android session without hitting "is open".
  const second = await router(t.node).handle("t1", { id: "2", cwd: "/w", call: { op: "session_start", purpose: "second", kind: "android" } });
  expect(second.sessionId).not.toBe(firstId);
  expect(second.serial).toBe("emulator-5560");
  expect(JSON.parse(readFileSync(join(sessionDir(t.node.home, "t1"), "config.json"), "utf8"))).toEqual({
    platform: "android",
    serial: "emulator-5560",
  });
});

test("Emulator.exited resolves with exit code and captured error line when the process dies", async () => {
  const child = Bun.spawn(["sh", "-c", "echo 'FATAL: qemu crashed' >&2; exit 42"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const emu = new Emulator(child, 5558);
  expect(await emu.exited).toBe("exited with code 42: FATAL: qemu crashed");
  expect(emu.alive()).toBe(false);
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
