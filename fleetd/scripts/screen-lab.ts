// `bun scripts/screen-lab.ts --hub <url> --code <enrolment code> --fallback <dir> [--frames <dir>]`, run by
// `scripts/phone-lab.sh mac`:
// a stand-in for the agents' Mac on a throwaway hub, so the phone app (and the desktop app) can open an iOS simulator
// screen there and be judged on a real iOS simulator. It links as a node with the Mac's capabilities, through the
// node's own link code (src/node/link), and plays the Mac's part of a person's iPhone: it opens the hub's sealed
// `sim_start` and `sim_end` with its own box key and answers them, reports the session live, streams pictures to
// whoever watches, follows Take over and Hand back, and answers the device's controls (rotate, fold, appearance, text
// size, screenshot, the rest) by switching to the picture of that pose. No simulator runs: the pictures are real
// simulator screenshots, files named for their pose in `--frames` (closed, half-open, open, laptop for an iPhone Duo;
// iphone, iphone-left and iphone-right for an iPhone; .jpg), else `--fallback`'s (the desktop app's fixtures, which
// phone-lab gives it). Never point it at a
// real hub: it would offer that hub's people a Mac that isn't there.
//
// --phone: the Mac's real iPhone too, plugged in and set up (devicectl and Xcode's settings stood in for, the lending
// itself fleetd's own, node/device/ios/phone.ts), once the lab hub's switch is on (`scripts/phone-lab.sh iphone`):
// the next iPhone a person opens with New Screen › iPhone stands for an agent's lend of it, its picture the lend's, so
// the Phone tab and sheet show who holds it, live, and a person's I'm using it, Hand back and End go to the stand-in.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Run } from "../src/node/device/ios/devicectl.ts";
import { MacPhone } from "../src/node/device/ios/phone.ts";
import { NodeBoxKey, NodeIdentity } from "../src/node/identity.ts";
import { runNode, type LinkContext } from "../src/node/link/index.ts";
import { sealAnswer, splitRaw, type Done, type Envelope } from "../src/node/mac_tool/protocol.ts";
import { CAP_SESSION_HOST, CAP_SESSION_SEAL } from "../src/shared/screens_wire.ts";
import { VERSION } from "../src/shared/version.ts";

// --watch: its screens stay their agent's (a person's takeover is not taken), for trying what a person sees while an
// agent drives: Take Over, a phone's device turned by a drag. --cycle <ms>: an iPhone Duo goes through its postures
// (closed, half-open, open, laptop) by itself, one each <ms>, as an agent folding it would, for recording what a
// watcher sees at each change. Each press a person sends is logged with where it fell on the picture.
const { values } = parseArgs({
  options: {
    hub: { type: "string" },
    code: { type: "string" },
    frames: { type: "string" },
    fallback: { type: "string" },
    machine: { type: "string" },
    watch: { type: "boolean" },
    cycle: { type: "string" },
    phone: { type: "boolean" },
  },
});
if (values.hub === undefined || values.code === undefined || values.fallback === undefined) {
  throw new Error("usage: bun scripts/screen-lab.ts --hub <url> --code <enrolment code> --fallback <dir> [--frames <dir>]");
}
const FIXTURES = values.fallback;
/** Each pose's picture: from --frames when it has one, else the fallback's (the desktop fixtures' simulator screenshots). */
const FALLBACK: Record<string, string> = { closed: "duoFolded.jpg", "half-open": "duoOpen.jpg", open: "duoOpen.jpg", laptop: "duoOpen.jpg", iphone: "iphone17.jpg", "iphone-left": "iphone17Left.jpg", "iphone-right": "iphone17Left.jpg" };
const picture = (pose: string): { jpegB64: string; width: number; height: number } => {
  const own = values.frames === undefined ? undefined : join(values.frames, `${pose}.jpg`);
  const file = own !== undefined && existsSync(own) ? own : join(FIXTURES, FALLBACK[pose] ?? "iphone17.jpg");
  const bytes = readFileSync(file);
  const [width, height] = jpegSize(bytes);
  return { jpegB64: bytes.toString("base64"), width, height };
};

/** A JPEG's width and height, from its first start-of-frame marker. */
function jpegSize(b: Buffer): [number, number] {
  for (let i = 2; i < b.length - 9; ) {
    if (b[i] !== 0xff) break;
    const marker = b[i + 1]!;
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    i += 2 + len;
  }
  throw new Error("not a JPEG with a frame header");
}

const RUNTIME = { id: "com.apple.CoreSimulator.SimRuntime.iOS-27-2", name: "iOS 27.2" };
const MODELS = [
  { id: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", name: "iPhone 17 Pro", family: "iphone", runtimes: [RUNTIME] },
  { id: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo", name: "iPhone Duo", family: "foldable", runtimes: [RUNTIME] },
];
const IOS = ["rotate_left", "rotate_right", "shake", "home", "lock", "appearance", "text_size", "screenshot", "location"];
const FOLDS = ["closed", "half-open", "open", "laptop"];
const TURNS = ["portrait", "landscape_left", "portrait_upside_down", "landscape_right"];

/** One simulator screen this stand-in lends. */
type Screen = {
  sessionId: string;
  hostKey: string;
  thread: string;
  model: string;
  control: "agent" | "human";
  orientation: string;
  fold?: string;
  appearance: string;
  textSize: string;
  startedAt: string;
  seq: number;
  watched?: ReturnType<typeof setInterval>;
};
const screens = new Map<string, Screen>();
let link: LinkContext | undefined;
let calls = 0;

const duo = (s: Screen) => s.model === "iPhone Duo";
const device = (s: Screen) => ({
  model: s.model,
  controls: duo(s) ? [...IOS, "fold"] : IOS,
  orientation: s.orientation,
  appearance: s.appearance,
  textSize: s.textSize,
  ...(duo(s) ? { fold: s.fold, folds: FOLDS } : {}),
});
/** The picture of a screen's pose now. */
const poseOf = (s: Screen) =>
  duo(s) ? (s.fold ?? "closed") : s.orientation === "landscape_left" ? "iphone-left" : s.orientation === "landscape_right" ? "iphone-right" : "iphone";

/** The session as the Mac reports it, through the screen's host key. */
const report = (s: Screen, state = "live") =>
  link?.send({
    t: "lead_call",
    id: `lc-lab-${++calls}`,
    cwd: "/",
    threadId: s.hostKey,
    call: { op: "browser_session", sessionId: s.sessionId, kind: "ios", threadId: s.thread, purpose: `${s.model} · lab`, state, control: s.control, startedAt: s.startedAt, files: [], device: device(s) },
  } as never);

/** The pose's picture now, to whoever watches. */
const frame = (s: Screen) => {
  const p = picture(poseOf(s));
  link?.send({ t: "browser_frame", sessionId: s.sessionId, seq: ++s.seq, control: s.control, ...p } as never);
};

const answerStep = (env: Envelope, f: { screen?: { hostKey: string; sessionId: string } }): Done | { error: string } => {
  const step = env.step;
  if (step.step === "sim_start" && f.screen !== undefined) {
    const model = MODELS.find((m) => m.id === step.device)?.name ?? "iPhone 17 Pro";
    const s: Screen = {
      sessionId: f.screen.sessionId,
      hostKey: f.screen.hostKey,
      thread: env.thread,
      model,
      control: "agent",
      orientation: "portrait",
      appearance: "light",
      textSize: "large",
      startedAt: new Date().toISOString(),
      seq: 0,
      ...(model === "iPhone Duo" ? { fold: "closed" } : {}),
    };
    screens.set(s.sessionId, s);
    setTimeout(() => report(s), 200);
    // With --phone, the agent's lend of the iPhone shows as this screen.
    const caller = f as { caller?: { projectId?: string; machineId?: string } };
    if (phone?.on === true && caller.caller?.projectId !== undefined) {
      if (phone.holder?.agent === LAB_AGENT) phone.end(LAB_AGENT);
      lent = s;
      void phone.start({ name: LAB_AGENT, project: caller.caller.projectId, ...(caller.caller.machineId ? { machine: caller.caller.machineId } : {}) }, "com.example.shop", true).then((r) => console.log(`screen-lab: the iPhone ${r.step === "phone_start" ? "is lent" : "waits"} as ${s.sessionId}`));
    }
    const every = Number(values.cycle ?? 0);
    if (every > 0 && s.fold !== undefined) {
      let at = 0;
      const timer = setInterval(() => {
        if (!screens.has(s.sessionId)) return clearInterval(timer);
        at = (at + 1) % FOLDS.length;
        control(s, "fold", FOLDS[at]);
        report(s);
        console.log(`screen-lab: ${s.sessionId} folded ${s.fold ?? ""}`);
      }, every);
    }
    console.log(`screen-lab: lent ${model} as ${s.sessionId}`);
    return { step: "sim_start", udid: s.sessionId, device: `${model} on ${RUNTIME.name}` };
  }
  if (step.step === "sim_end") {
    for (const s of screens.values()) {
      if (s.thread !== env.thread) continue;
      clearInterval(s.watched);
      screens.delete(s.sessionId);
      if (lent === s) phone?.end(LAB_AGENT);
      report(s, "ended");
    }
    return { step: "sim_end", ended: true } as Done;
  }
  return { error: `the lab's Mac runs no ${step.step}` };
};

const control = (s: Screen, c: string, value?: string): Record<string, unknown> => {
  const at = Math.max(0, TURNS.indexOf(s.orientation));
  if (c === "rotate_left") s.orientation = TURNS[(at + 1) % 4]!;
  else if (c === "rotate_right") s.orientation = TURNS[(at + 3) % 4]!;
  else if (c === "appearance") s.appearance = value ?? (s.appearance === "dark" ? "light" : "dark");
  else if (c === "text_size" && value !== undefined) s.textSize = value;
  else if (c === "fold" && value !== undefined && duo(s)) {
    s.orientation = value === "laptop" ? "landscape_left" : s.fold === "laptop" ? "portrait" : s.orientation;
    s.fold = value;
  }
  frame(s);
  if (c !== "screenshot") return {};
  const p = picture(poseOf(s));
  // A JPEG under the PNG name: the lab has no PNG of each pose, and the apps show either.
  return { screenshot: { pngB64: p.jpegB64, width: p.width, height: p.height } };
};

// ---- --phone: the stand-in iPhone ----

/** devicectl and plutil as a Mac with one iPhone plugged in by cable, trusted, unlocked, in Developer Mode, and a free
 * account in Xcode. */
const LAB_UDID = "00008110-000A1234ABCD801E";
const labMac: Run = async (argv) => {
  const out = argv[argv.indexOf("--json-output") + 1];
  if (argv.includes("list")) {
    const device = {
      identifier: "C0FFEE00-0000-4000-8000-000000000001",
      hardwareProperties: { platform: "iOS", deviceType: "iPhone", reality: "physical", udid: LAB_UDID, marketingName: "iPhone 15" },
      deviceProperties: { name: "Test iPhone", osVersionNumber: "18.1", developerModeStatus: "enabled" },
      connectionProperties: { pairingState: "paired", transportType: "wired", tunnelState: "connected" },
    };
    writeFileSync(out!, JSON.stringify({ result: { devices: [device] } }));
    return { code: 0, out: "" };
  }
  if (argv.includes("lockState")) {
    writeFileSync(out!, JSON.stringify({ result: { passcodeRequired: false } }));
    return { code: 0, out: "" };
  }
  if (argv[0] === "plutil") return { code: 0, out: JSON.stringify({ "lab@example.com": [{ teamID: "ABCDE12345", teamName: "Lab (Personal Team)", isFreeProvisioningTeam: true }] }) };
  return { code: 1, out: "" };
};
/** The agent the lab's lends stand for. */
const LAB_AGENT = "lab-agent";
const phoneHome = values.phone === true ? mkdtempSync(join(tmpdir(), "screen-lab-phone-")) : undefined;
const phone = phoneHome === undefined ? undefined : new MacPhone(phoneHome, labMac, Date.now, join(phoneHome, "Xcode.plist"));
/** The screen the lend shows as: the iPhone a person opened last. */
let lent: Screen | undefined;
/** The lend's screen as MacPhone sees it: a person's I'm using it takes it over, Hand back gives it back. */
const lendScreen = (s: Screen) => ({
  id: s.sessionId,
  control: () => s.control,
  setControl: (c: "agent" | "human") => {
    s.control = c;
    report(s);
  },
  liveAgain: () => undefined,
});
if (phone !== undefined) {
  phone.called = "The lab's Mac";
  phone.camera = async () => "undetermined";
  phone.screens = {
    of: (agent: string) => (agent === LAB_AGENT && lent !== undefined ? lendScreen(lent) : undefined),
    open: () => undefined,
    close: async () => {
      lent = undefined;
    },
    shutdown: async () => undefined,
  } as never;
  setInterval(() => void phone.look(), 15_000);
}
/** A person's act from the Phone tab, as the Mac answers it (mac_tool/index.ts phoneAct). */
const phoneAct = (act: { act: string; key: string; name: string; projectId: string }): { ok: boolean; message: string } => {
  if (phone === undefined) return { ok: false, message: JSON.stringify({ next: "The lab's Mac has no iPhone: start it with --phone." }) };
  try {
    let next: string;
    if (act.act === "use") next = phone.use(act.key, act.name, act.projectId);
    else if (act.act === "hand_back") next = phone.handBack(act.key, act.name) ? "You handed the iPhone back." : "You had nothing to hand back.";
    else next = phone.holder && phone.end(phone.holder.agent, `${act.name} ended the lend`) ? "The lend ended: the next in line has the iPhone." : "Nobody holds the iPhone.";
    return { ok: true, message: JSON.stringify({ next, report: phone.report() }) };
  } catch (e) {
    return { ok: false, message: JSON.stringify({ next: (e as Error).message }) };
  }
};

const box = new NodeBoxKey(randomBytes(32));
const fatal = await runNode({
  settings: { hub: values.hub, machineId: values.machine ?? "lab-mac", name: "Lab Mac", nodeVersion: VERSION },
  identity: new NodeIdentity(randomBytes(32)),
  boxPubKey: box.publicKey(),
  enrollToken: values.code,
  onEnrolled: (id) => console.log(`screen-lab: enrolled as ${id}`),
  // A Mac that hosts people's screens: the hub then offers it for a person's New Screen › iPhone, as the real one.
  capabilities: () => ["agents_mac", "mac_tool", "screen_control", "browser", CAP_SESSION_HOST, CAP_SESSION_SEAL],
  heartbeat: async () => ({
    load: {
      cpus: 8,
      load1: 0,
      memTotalBytes: 16 * 2 ** 30,
      hosts: [
        { host: "mac", ready: true, detail: "the phone lab's stand-in" },
        { host: "ios", ready: true, detail: "2 models", sims: { models: MODELS, live: screens.size, max: 2 } },
      ],
      // The Mac's iPhone, while the lab hub's switch is on.
      ...(phone?.on === true ? { phone: phone.report() } : {}),
    },
    busy: { threads: 0, screens: screens.size, uploads: 0, hosted: 0 },
  }),
  attach: (ctx) => {
    link = ctx;
    console.log("screen-lab: linked");
    for (const s of screens.values()) report(s);
    return () => {
      link = undefined;
    };
  },
  handle: (f) => {
    const frame0 = f as unknown as Record<string, unknown> & { t: string; id?: string; sessionId?: string };
    const s = frame0.sessionId === undefined ? undefined : screens.get(frame0.sessionId);
    switch (frame0.t) {
      case "mac_call": {
        const opened = box.open(Buffer.from(String(frame0.sealed), "base64"));
        if (opened === null) return;
        const [env] = splitRaw<Envelope>(opened);
        const done = answerStep(env, frame0 as { screen?: { hostKey: string; sessionId: string } });
        const answer = "error" in done ? { error: { code: "invalid" as const, message: done.error } } : { done };
        link?.send({ t: "mac_result", id: frame0.id, sealed: sealAnswer(Buffer.from(env.answerKey, "base64"), answer) } as never);
        return;
      }
      case "browser_watch": {
        if (s === undefined) return;
        clearInterval(s.watched);
        s.watched = undefined;
        if (frame0.on === true) {
          frame(s);
          // A live screen sends again now and then, as the Mac's does while nothing moves.
          s.watched = setInterval(() => frame(s), 2_000);
        }
        return;
      }
      case "browser_input": {
        const input = frame0.input as { kind?: string; action?: string; x?: number; y?: number } | undefined;
        if (s !== undefined && input?.kind === "mouse" && input.action === "pressed") {
          const p = picture(poseOf(s));
          console.log(`screen-lab: ${s.sessionId} pressed at ${String(input.x)},${String(input.y)} of ${String(p.width)}x${String(p.height)} (${poseOf(s)})`);
        }
        return;
      }
      case "browser_control": {
        if (s === undefined) return;
        s.control = frame0.control === "human" && values.watch !== true ? "human" : "agent";
        report(s);
        return;
      }
      case "screen_control": {
        if (s === undefined) {
          link?.send({ t: "screen_control_result", id: frame0.id, error: { code: "not_found", message: "no such screen here" } } as never);
          return;
        }
        const extra = control(s, String(frame0.control), typeof frame0.value === "string" ? frame0.value : undefined);
        link?.send({ t: "screen_control_result", id: frame0.id, device: device(s), ...extra } as never);
        // The device as it stands now, which the hub keeps, as the Mac reports it after each control.
        report(s);
        return;
      }
      case "node_action": {
        const reply = (ok: boolean, message: string) => link?.send({ t: "node_action_result", id: String(frame0.id ?? ""), ok, message } as never);
        // The switch, as the hub tells it; a person's act on the iPhone.
        if (frame0.action === "mac_sims") {
          if (typeof frame0.phone === "boolean") phone?.setOn(frame0.phone);
          return void reply(true, "the lab's Mac");
        }
        if (frame0.action === "mac_phone") {
          const r = phoneAct(frame0.act as { act: string; key: string; name: string; projectId: string });
          return void reply(r.ok, r.message);
        }
        return;
      }
      case "session_host":
        // A browser or desktop screen placed here: the lab's Mac lends only iOS simulators.
        link?.send({ t: "session_host_result", id: frame0.id, frame: { id: frame0.id, error: { code: "invalid", message: "the phone lab's Mac lends only iOS simulators" } } } as never);
        return;
      default:
        return;
    }
  },
});
if (fatal !== undefined) {
  console.error(`screen-lab: ${fatal.message}`);
  process.exit(1);
}
