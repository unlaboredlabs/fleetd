// A real iPhone's live view (node/device/ios/phone_live.ts, and screen.ts's Shooter): off its cable the screen shows
// screenshots, and back on it the stream takes over again, for the live view and the video, the screenshots stopping.
// No phone here: fleetd-frames' capture and the screenshots are stand-ins.
import { afterEach, expect, test } from "bun:test";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "../src/node/device/ios/devicectl.ts";
import { MacPhone, phoneTools } from "../src/node/device/ios/phone.ts";
import { cameraReader, OFF_CABLE } from "../src/node/device/ios/phone_live.ts";
import { AGAIN_FIRST, type Live, Shooter } from "../src/node/device/ios/screen.ts";
import { recordingsDir, SimScreens } from "../src/node/device/ios/sim_screen.ts";
import type { Frame } from "../src/node/device/scrcpy.ts";
import type { StreamFrame } from "../src/node/screen/live.ts";
import { tempHome } from "./helpers.ts";

const homes: { done: () => void }[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.done();
});

/** A JPEG's start as far as its size: what a screenshot needs to count as one. */
const jpeg = (n: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 20, 0, 10, 3, n]);

/** The phone's capture as a stand-in: it fails while the phone is off its cable, else runs until stopped. */
function capture() {
  let push: ((f: StreamFrame) => void) | undefined;
  let end: (why: string) => void = () => {};
  const state = { usb: false, started: 0, stopped: 0 };
  const live: Live = async (onFrame) => {
    if (!state.usb) throw new Error(OFF_CABLE);
    state.started++;
    push = onFrame;
    return {
      still: () => {},
      tell: () => {},
      stop: () => {
        state.stopped++;
        push = undefined;
      },
      ended: new Promise<string | undefined>((r) => (end = r)),
    };
  };
  return { live, state, frame: () => push?.({ kind: "h264", key: true, screen: [1179, 2556], data: new Uint8Array([0, 0, 0, 1, 0x67]) }), unplug: () => end("the iPhone's screen went") };
}

test("a phone back on its cable streams again, for watchers and the video, and its screenshots stop", async () => {
  const phone = capture();
  let shots = 0;
  const frames: Frame[] = [];
  let watched = true;
  const shooter = new Shooter(
    async () => jpeg(++shots),
    performance.now(),
    () => watched,
    (f) => frames.push(f),
    () => Bun.sleep(1),
    phone.live,
    { keep: () => true },
  );
  // On Wi-Fi from the start: screenshots.
  await Bun.sleep(20);
  expect(phone.state.started).toBe(0);
  expect(shots).toBeGreaterThan(0);
  // On its cable: the stream, and no more screenshots.
  phone.state.usb = true;
  shooter.again();
  await Bun.sleep(20);
  expect(phone.state.started).toBe(1);
  const shotsThen = shots;
  phone.frame();
  await Bun.sleep(20);
  expect(shots).toBe(shotsThen);
  expect(frames.at(-1)?.video?.key).toBe(true);
  // Unplugged: screenshots again; plugged in while nobody watches, the video alone brings the stream back.
  phone.state.usb = false;
  phone.unplug();
  await Bun.sleep(300);
  expect(shots).toBeGreaterThan(shotsThen);
  watched = false;
  await Bun.sleep(20);
  phone.state.usb = true;
  shooter.again();
  await Bun.sleep(20);
  expect(phone.state.started).toBe(2);
  shooter.stop();
});

test("a capture that keeps failing on the cable isn't started again at every look, only after its wait", async () => {
  const phone = capture();
  let tries = 0;
  const failing: Live = async (onFrame, onDisplay) => {
    tries++;
    if (phone.state.usb) throw new Error("waiting for the Camera permission");
    return phone.live(onFrame, onDisplay);
  };
  const shooter = new Shooter(async () => jpeg(1), performance.now(), () => true, () => {}, () => Bun.sleep(1), failing, { keep: () => true });
  await Bun.sleep(10);
  expect(tries).toBe(1);
  // On the cable, the capture fails: tried once more, then not at the next looks.
  phone.state.usb = true;
  shooter.again();
  await Bun.sleep(10);
  expect(tries).toBe(2);
  for (let i = 0; i < 5; i++) shooter.again();
  await Bun.sleep(10);
  expect(tries).toBe(2);
  // The Camera permission just allowed: at once, whatever the wait.
  shooter.again(true);
  await Bun.sleep(10);
  expect(tries).toBe(3);
  shooter.stop();
});

test("a lend's phone off its cable isn't captured; back on it, its screen streams again; the Camera step holds no lend back", async () => {
  const udid = "00008110-000A1234ABCD801E";
  let transport = "localNetwork";
  // devicectl and Xcode's settings as a Mac with one phone set up, reached over Wi-Fi until it is plugged in.
  const mac: Run = async (argv) => {
    const out = argv[argv.indexOf("--json-output") + 1];
    if (argv.includes("list")) {
      const device = {
        hardwareProperties: { platform: "iOS", deviceType: "iPhone", reality: "physical", udid, marketingName: "iPhone 15" },
        deviceProperties: { name: "Test iPhone", osVersionNumber: "18.1", developerModeStatus: "enabled" },
        connectionProperties: { pairingState: "paired", transportType: transport, tunnelState: "connected" },
      };
      writeFileSync(out!, JSON.stringify({ result: { devices: [device] } }));
    } else if (argv.includes("lockState")) writeFileSync(out!, JSON.stringify({ result: { passcodeRequired: false } }));
    else if (argv[0] === "plutil") return { code: 0, out: JSON.stringify({ "a@example.com": [{ teamID: "ABCDE12345", teamName: "Test", isFreeProvisioningTeam: false }] }) };
    return { code: 0, out: "" };
  };
  const home = tempHome();
  homes.push(home);
  const phone = new MacPhone(home.dir, mac, Date.now, join(home.dir, "Xcode.plist"));
  let access: "undetermined" | "authorized" | "denied" = "undetermined";
  phone.camera = async () => access;
  let again = 0;
  let fresh = 0;
  const liveAgain = (now = false) => (now ? fresh++ : again++);
  phone.screens = { open: () => {}, of: () => ({ id: "s1", control: () => "agent", liveAgain }), close: async () => {} } as unknown as SimScreens;
  phone.setOn(true);
  await phone.look();
  expect(phone.report().checks.find((c) => c.id === "camera")).toMatchObject({ ok: false });
  expect(await phone.start({ name: "T1", project: "P1" }, undefined, false, { sessionId: "s1" } as never)).toMatchObject({ step: "phone_start" });

  // Over Wi-Fi the lend's screen gets no capture (its screenshots show), and nothing starts it again.
  const live = phoneTools(phone, join(home.dir, "shots"), join(home.dir, "frames")).live!(udid);
  await expect(live(() => {})).rejects.toThrow(OFF_CABLE);
  await phone.look();
  expect(again).toBe(0);
  // On its cable: the holder's screen streams again.
  transport = "wired";
  await phone.look();
  expect(phone.report().connection).toBe("usb");
  expect(again).toBe(1);
  // Allowed, then turned off in System Settings while the node runs: the step says so again. Allowed, its stream starts
  // at once, not after its wait, and only that once.
  access = "authorized";
  await phone.look();
  expect(phone.report().checks.find((c) => c.id === "camera")).toMatchObject({ ok: true });
  expect(fresh).toBe(1);
  await phone.look();
  expect(fresh).toBe(1);
  access = "denied";
  await phone.look();
  expect(phone.report().checks.find((c) => c.id === "camera")).toMatchObject({ ok: false, fix: expect.stringContaining("Privacy & Security") });
});

test("a helper that doesn't build isn't built again at every look at the phone, only after its wait", async () => {
  let now = 0;
  let builds = 0;
  const read = cameraReader("frames", async () => {
    builds++;
    throw new Error("fleetd-frames did not build");
  }, () => now);
  expect(await read()).toBeUndefined();
  now += 15_000;
  await read();
  expect(builds).toBe(1);
  now += AGAIN_FIRST;
  await read();
  expect(builds).toBe(2);
  now += AGAIN_FIRST;
  await read();
  expect(builds).toBe(2);
});

test("a lend's recording, in the folder the simulators' recordings share, isn't swept up as a stopped node's while it goes on", async () => {
  const home = tempHome();
  homes.push(home);
  const heard: string[] = [];
  const link = {
    hub: async (_thread: string, _cwd: string, op: string, args: Record<string, unknown>) => {
      heard.push(`${op}:${String(args["state"] ?? "")}`);
      return {};
    },
    send: () => {},
  };
  const tools = { shoot: async () => jpeg(1), noDirect: true };
  const phone = new SimScreens(home.dir, link, tools);
  const sims = new SimScreens(home.dir, link, tools);
  sims.others = () => phone.recording();
  const runner = { wrapper: "/bin/true", env: {}, udid: "PHONE" };
  phone.open({ screen: { hostKey: "k", sessionId: "Bphone" }, agent: "T1", udid: "PHONE", device: "iPhone 15 on iOS 18.1", scale: 3, runner, controlFile: join(home.dir, "control") });
  // The lend has gone on for six minutes: its folder and session.json were last written when it opened.
  const dir = join(recordingsDir(home.dir), "Bphone");
  const then = (Date.now() - 6 * 60_000) / 1000;
  for (const p of [join(dir, "session.json"), dir]) utimesSync(p, then, then);
  await sims.housekeep();
  expect(existsSync(dir)).toBe(true);
  expect(heard.filter((h) => h.endsWith("uploading") || h.endsWith("recorded"))).toEqual([]);
  await phone.shutdown();
  await sims.shutdown();
});
