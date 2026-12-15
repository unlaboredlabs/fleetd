// The Phone tab: sessions-preview's hub with the agents' Mac lending its real iPhone. Its switch is on, the phone is
// plugged in by cable and set up (but for the camera, which never blocks), an agent holds it testing the shop's app, a
// person and another agent wait, and an earlier lend ended recorded. Its frames: media/shopApp.jpg.
import fs from "node:fs";
import path from "node:path";
import { Fixture } from "../kit/fixture.ts";
import { asText, isObject, type JsonObject } from "../kit/json.ts";
import { SESSION } from "./ids.ts";

const MEDIA = path.join(import.meta.dirname, "media");
const b64 = (name: string) => fs.readFileSync(path.join(MEDIA, name)).toString("base64");
const STOREFRONT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };

export const phonePanel = (preview: Fixture): Fixture => {
  const f = Fixture.from(preview, "sessions-phone", "Phone tab: the agents' Mac lends its real iPhone, an agent holds it, a person and an agent wait.");
  const iso = (agoMs: number) => new Date(Date.parse(f.now) - agoMs).toISOString();

  // The agents' Mac beside devbox and buildbox.
  const machines = f.snapshot?.["machines"];
  f.update("doctor_list", (out) => {
    if (!isObject(out) || !Array.isArray(out["checks"])) return out;
    const mac = (id: string, message: string, status = "ok") => ({ id: `mac/mac_${id}`, machineId: "mac", scope: "machine", status, message });
    return { ...out, checks: [
      ...out["checks"], mac("accessibility", "Allowed"), mac("screen_recording", "Allowed"), mac("screen_capture", "Allowed"),
      mac("notifications", "Allow fleetd to tell you when the Mac needs help.", "warn"), mac("automation", "Not needed. fleetd uses Accessibility."),
      mac("developer", "Developer tools need approval.", "fail"), mac("xcode", "Xcode 26.1"), mac("command_line_tools", "Installed"),
      mac("ios_runtime", "iOS 26.1"), mac("cocoapods", "CocoaPods 1.16.2"), mac("tailscale", "Connected"),
    ] };
  });
  if (!Array.isArray(machines)) throw new Error("sessions-preview has no machines");
  machines.push({ boxPubKey: "Qm9vdHN0cmFwTWFjS2V5UGFkZGVkPT0=", lastSeenAt: iso(4_000), machineId: "mac", name: "mac", nodeVersion: "0.0.0", status: "online", tags: [] });

  const answered = f.output("browser_sessions", { projectRef: STOREFRONT });
  if (!isObject(answered) || !Array.isArray(answered["sessions"])) throw new Error("no storefront sessions");
  const sessions = answered["sessions"].filter(isObject);
  const share = sessions.find((s) => s["sessionId"] === SESSION.share);
  if (share === undefined) throw new Error("no share session");
  // The lend: an agent's, on the Mac's real iPhone, the shop's app open.
  const lend: JsonObject = {
    sessionId: SESSION.lend,
    projectRef: STOREFRONT,
    threadId: asText(share["threadId"]),
    taskId: asText(share["taskId"]),
    purpose: "Test iPhone · the shop’s app",
    kind: "ios",
    phone: true,
    machineId: "mac",
    model: "iPhone 15",
    state: "live",
    control: "agent",
    startedAt: iso(4 * 60_000),
  };
  // An earlier lend, recorded: the Duo's recording stands in for the phone's.
  const rest = sessions.map((s) => (s["sessionId"] === SESSION.duoReplay ? { ...s, phone: true, purpose: "Test iPhone · the share sheet", model: "iPhone 15" } : s));
  f.answer("browser_sessions", { projectRef: STOREFRONT }, { ...answered, sessions: [lend, ...rest] });
  f.later(0, "browser_frame", { sessionId: SESSION.lend, seq: 1, jpegB64: b64("shopApp.jpg"), width: 552, height: 1200, control: "agent" });
  f.later(0, "screen_thumb", { sessionId: SESSION.lend, jpegB64: b64("shopApp.jpg"), width: 552, height: 1200, at: iso(3_000) });

  const check = (id: string, label: string, ok: boolean, more: JsonObject = {}): JsonObject => ({ id, label, ok, ...more });
  const phone: JsonObject = {
    on: true,
    name: "Test iPhone",
    model: "iPhone 15",
    os: "18.1",
    connection: "usb",
    locked: false,
    checks: [
      check("trusted", "iPhone plugged in and trusted", true, { detail: "Test iPhone, iPhone 15, iOS 18.1, by cable" }),
      check("developer_mode", "Developer Mode on", true),
      check("signing", "Signing team found in Xcode", true, { detail: "Acme Inc." }),
      check("runner", "Test runner built", true),
      check("camera", "Smooth live video", false, {
        fix: "macOS hasn't asked for the Camera permission yet: it does the first time an agent borrows the iPhone. Allow it, and the live view moves smoothly.",
      }),
    ],
    holder: { title: "Reproduce the share link 404 on the live shop", since: iso(4 * 60_000), app: "com.example.shop", sessionId: SESSION.lend },
    line: [{ title: "Ada", person: true, you: true }, { title: "Check the receipt date reads in the shopper’s locale" }],
  };
  f.update("machine_roles", (out) => {
    if (!isObject(out) || !Array.isArray(out["machines"])) return out;
    return { ...out, machines: out["machines"].map((m) => (isObject(m) && m["machineId"] === "mac" ? { ...m, phone } : m)) };
  });
  // Its machine page: the Mac's own Claude login paused for its usage limit, with Resume beside the line.
  f.answer("usage_status", undefined, {
    machines: [
      { machineId: "mac", login: "subscription", breaker: { state: "open", since: iso(3_600_000), until: iso(-5 * 3_600_000), class: "usage_limit", message: "Usage limit reached" }, parked: { leads: 0, tasks: 1 }, lastEvents: [] },
    ],
  });
  return f;
};
