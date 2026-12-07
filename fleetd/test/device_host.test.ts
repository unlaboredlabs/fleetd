// The Android box's supply chain (src/node/device): the holder's side spawns nothing itself, and the box fetches its
// tools by their pins and digests.
import { expect, test } from "bun:test";
import { BOX_ROOT, boxAgentEnv, toolsScript } from "../src/node/place/box_emulator.ts";
import { AGENT_DEVICE_INTEGRITY, AGENT_DEVICE_URL, CLIENT_PACKAGES } from "../src/node/device/pins.ts";
import { findings, readRepo } from "./pkg/purity.ts";

const THREAD = "t-cloud";

test("the holder's side imports nothing that spawns, reads files or reaches past the box's own calls", () => {
  for (const entry of ["fleetd/src/node/device/devices.ts", "fleetd/src/node/place/box_emulator.ts"]) expect(findings(entry, readRepo, { allow: ["network"] })).toEqual([]);
});

test("the box fetches scrcpy's server, the decoder and agent-device by their pins and digests, and the agent's claude finds them", () => {
  const script = toolsScript();
  for (const p of CLIENT_PACKAGES().filter((p) => p.dest !== "sdk")) {
    expect(script).toContain(p.url);
    expect(script).toContain(`${p.sha256}  $R/dl/${p.url.split("/").at(-1)}`);
  }
  expect(script).toContain(AGENT_DEVICE_URL);
  expect(script).toContain(`${Buffer.from(AGENT_DEVICE_INTEGRITY.slice(7), "base64").toString("hex")}  $R/dl/agent-device.tgz" | sha512sum -c -`);
  const env = Object.fromEntries(boxAgentEnv(THREAD, "/usr/bin"));
  expect(env.PATH).toBe(`${BOX_ROOT}/agent-device/bin:/usr/bin`);
  expect(env.FLEETD_DEVICE_CONTROL).toBe(`${BOX_ROOT}/sessions/${THREAD}/device-control`);
  // An id that isn't safe in a path is hashed, never let out of the box's folder.
  expect(Object.fromEntries(boxAgentEnv("../../etc")).AGENT_DEVICE_HOME).toMatch(new RegExp(`^${BOX_ROOT}/sessions/[0-9a-f]{32}/agent-device$`));
});
