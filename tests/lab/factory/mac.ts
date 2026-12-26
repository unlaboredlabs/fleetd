import { generateKeyPairSync, sign } from "node:crypto";
import { PROTOCOL_VERSION, type NodeLoad } from "../../../app/desktop/src/shared/contracts/contracts.ts";
import { CAP_AGENTS_MAC, CAP_MAC_TOOL } from "../../../fleetd/src/shared/node_link.ts";
import type { FactoryHub } from "./kit.ts";

const load: NodeLoad = {
  cpus: 10,
  load1: 1,
  disk: { freeBytes: 96e9, totalBytes: 256e9, minFreeBytes: 20e9 },
  ios: { state: "unavailable", message: "Simulator startup waits for Developer Tools access." },
  mac: {
    user: "lab",
    checks: [
      { id: "gui_session", state: "ok", message: "Signed in as lab." },
      { id: "screen_lock", state: "ok", message: "Locked. Headless app actions are available." },
      { id: "keep_awake", state: "ok", message: "fleetd keeps the Mac awake." },
      { id: "accessibility", state: "ok", message: "fleetd has Accessibility." },
      { id: "screen_recording", state: "ok", message: "fleetd has Screen Recording." },
      { id: "screen_capture", state: "ok", message: "fleetd can capture the display." },
      { id: "automation", state: "ok", message: "Not needed. fleetd uses Accessibility, not Apple Events." },
      { id: "notifications", state: "warn", message: "Notifications are off.", fix: "Allow fleetd to tell you when the Mac needs help." },
      { id: "developer", state: "fail", message: "Developer Mode is off.", fix: "Enable Developer Tools access.", command: "sudo DevToolsSecurity -enable" },
      { id: "xcode", state: "ok", message: "Xcode 27.2 is selected, licence accepted." },
      { id: "command_line_tools", state: "ok", message: "Xcode command line tools are ready." },
      { id: "ios_runtime", state: "ok", message: "iOS 27.2" },
      { id: "tools", state: "ok", message: "Node.js, agent-device and agent-desktop are installed." },
      { id: "cocoapods", state: "ok", message: "CocoaPods 1.16.2." },
      { id: "tailscale", state: "ok", message: "Tailscale is connected." },
    ],
  },
};

export async function sampleMac(hub: FactoryHub): Promise<WebSocket> {
  const machineId = "mac";
  // The code says it's for the agents' Mac: a machine joins as that by its code, never by what its hello lists.
  const enrollToken = await hub.enrol(machineId, true);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const socket = new WebSocket(new URL("/node/link", hub.url.replace(/^http/u, "ws")));
  const send = (frame: object) => socket.send(JSON.stringify(frame));
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data));
    if (frame.t === "challenge") {
      send({
        t: "hello", machineId, name: "Mac mini", nodeVersion: "0.0.0", protocol: PROTOCOL_VERSION, enrollToken,
        capabilities: [CAP_AGENTS_MAC, CAP_MAC_TOOL],
        pubKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
        sig: sign(null, Buffer.from(frame.nonce), privateKey).toString("base64"),
      });
    } else if (frame.t === "welcome" || frame.t === "hb") {
      send({ t: "hb", at: new Date().toISOString(), load });
    } else if (frame.t === "node_action") {
      send({ t: "node_action_result", id: frame.id, ok: frame.action === "mac_sims", message: "The sample Mac only reports its setup." });
    } else if (frame.t === "mac_call") {
      send({ t: "mac_result", id: frame.id, error: { code: "invalid", message: "The sample Mac only reports its setup." } });
    } else if (frame.t === "session_call") {
      const result = frame.call.op === "runner_info"
        ? { ok: { kind: "runner_info", runner: "claude", supported: "*", versionOk: true, login: "logged_out" } }
        : { err: { code: "invalid", message: "The sample Mac only reports its setup." } };
      send({ t: "session_reply", id: frame.id, result });
    }
  });
  return socket;
}
