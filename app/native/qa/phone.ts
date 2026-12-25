// Four made-up Macs that lend their iPhone, each as it can stand, for this app's pictures and today's app's alike:
// today's "sessions-preview" fixture with them in it, its simulator turned into the phone that an agent holds.
//
//   bun app/native/qa/phone.ts app/desktop/fixtures/native-phone.json
//   cargo run -p ui --example scenes -- --scene panel-phone --snap phone.png
import { readFileSync, writeFileSync } from "node:fs";

const [out] = process.argv.slice(2);
if (out === undefined) throw new Error("bun app/native/qa/phone.ts <file>");
const fixture = JSON.parse(readFileSync(new URL("../../desktop/fixtures/sessions-preview.json", import.meta.url), "utf8"));
type Call = { tool: string; input?: unknown; outcome: { ok: boolean; output?: any } };
const calls = fixture.calls as Call[];
const now = Date.parse(fixture.now);
const MIN = 60_000;
const iso = (ago: number) => new Date(now - ago).toISOString();
const find = (tool: string) => calls.find((c) => c.tool === tool)!;

const list = find("browser_sessions").outcome.output;
const met = new Set<string>();
const all = (list.sessions as any[]).filter((x) => !met.has(x.sessionId) && met.add(x.sessionId));
const held = all.find((x) => x.sessionId.startsWith("B3c5e7"));
const past = all.find((x) => x.sessionId.startsWith("B6e8a0"));
const { openedBy: _, ...bare } = held;
const agents = { threadId: past.threadId, taskId: past.taskId, control: "agent", phone: true, machineId: "studio" };
Object.assign(held, { openedBy: undefined, ...agents, purpose: "Pay with Apple Pay on the real iPhone", startedAt: iso(14 * MIN) });
const ended = (id: string, purpose: string, ago: number, took: number) => ({
  ...bare, ...agents, sessionId: id, purpose, state: "recorded", startedAt: iso(ago), endedAt: iso(ago - took), files: past.files,
});
list.sessions = [
  held,
  ended("B71f3a5c7e9b1d3f5a7c9e1b3d5f7a9c1", "Check that the camera reads a gift card’s code", 3 * 60 * MIN, 9 * MIN),
  ended("B82a4c6e8f0b2d4a6c8e0f2b4d6a8c0e2", "Open a product link from a text message and see that it lands in the app, not in the browser", 26 * 60 * MIN, 21 * MIN),
  ...all.filter((x) => x !== held && x.kind !== "android" && !x.sessionId.startsWith("B8d0f2")),
];
list.waits = [];

const mac = (machineId: string, name: string, phone: object, online = true) => ({
  machineId, name, online, roles: ["agents", "sessions"], maxSessions: 1, maxSessionsWhy: "set", sessionsLive: 0, hostsOthers: true,
  hosts: [{ host: "mac", ready: true, detail: "ready" }], operates: true, phone: { on: true, checks: [], line: [], ...phone },
});
const check = (id: string, label: string, ok: boolean, fix?: string) => ({ id, label, ok, ...(fix !== undefined && { fix }) });
const done = [check("trusted", "iPhone plugged in and trusted", true), check("developer_mode", "Developer Mode on", true), check("signing", "Signing team found in Xcode", true)];
const phones = [
  mac("studio", "Studio", {
    name: "Ada’s iPhone", model: "iPhone 17", os: "27.2", connection: "usb", checks: done,
    holder: { title: "Pay with Apple Pay on the real iPhone", since: held.startedAt, app: "com.acme.storefront", sessionId: held.sessionId },
    line: [{ title: "Ben Ito", person: true }, { title: "Check the push message opens the right order after a cold start" }],
  }),
  mac("atelier", "Atelier", {
    name: "Test phone", model: "iPhone 16e", os: "26.4", connection: "wifi", problem: "The iPhone isn't set up yet: developer mode on is missing.",
    checks: [
      check("trusted", "iPhone plugged in and trusted", true),
      check("developer_mode", "Developer Mode on", false, "On the iPhone: Settings › Privacy & Security › Developer Mode, turn it on, restart the iPhone and confirm. The option shows once the iPhone trusts this Mac."),
      check("signing", "Signing team found in Xcode", false, "On this Mac, open Xcode › Settings › Accounts and sign in with an Apple account: your team's, or a free one."),
    ],
  }),
  mac("den", "Den", { name: "Ben’s iPhone", model: "iPhone 15 Pro", os: "27.1", connection: "usb", checks: done, holder: { title: "Ada", person: true, you: true, since: iso(4 * MIN) } }),
  mac("mill", "Mill", { problem: "No iPhone is plugged into the Mac." }),
];
const roles = find("machine_roles").outcome.output;
roles.machines = [...roles.machines, ...phones];
const set = (machineId: string, act: string, next: string) => ({ tool: "phone_set", input: { machineId, act }, outcome: { ok: true, output: { next } } });
const rest = calls.filter((c) => !["browser_sessions", "machine_roles"].includes(c.tool));
fixture.calls = [
  find("browser_sessions"), { tool: "machine_roles", outcome: { ok: true, output: roles } },
  set("studio", "use", "Ada’s iPhone is yours. Its agent waits, and goes on once you hand it back."),
  set("den", "hand_back", "Handed back. Nobody waits for it."), ...rest,
];
fixture.hidden = [];
fixture.name = "native-phone";
fixture.state.features = [...new Set([...fixture.state.features, "browser_sessions", "screen_thumbs"])];
writeFileSync(out, JSON.stringify(fixture));
