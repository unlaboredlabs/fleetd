// The real iPhone a Mac lends (node/device/ios/phone.ts), with devicectl and Xcode's settings stood in for: one holder
// at a time, a person ahead of the agents, the line in the order agents asked, the idle end, and agent-device pointed
// at the phone only while its agent holds it.
import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionDir } from "../src/node/device/agent_device.ts";
import type { Run } from "../src/node/device/ios/devicectl.ts";
import { MacPhone, PHONE_IDLE, phoneBin, phoneKey } from "../src/node/device/ios/phone.ts";
import { ToolError } from "../src/shared/errors.ts";
import { tempHome } from "./helpers.ts";

const homes: { done: () => void }[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.done();
});

const UDID = "00008110-000A1234ABCD801E";

/** devicectl and plutil as a Mac with one iPhone plugged in, trusted, in Developer Mode, and a free account in Xcode. */
function mac(state: { locked: boolean; plugged: boolean }): Run {
  return async (argv) => {
    const out = argv[argv.indexOf("--json-output") + 1];
    if (argv.includes("list")) {
      const device = {
        identifier: "C0FFEE00-0000-4000-8000-000000000001",
        hardwareProperties: { platform: "iOS", deviceType: "iPhone", reality: "physical", udid: UDID, marketingName: "iPhone 15" },
        deviceProperties: { name: "Test iPhone", osVersionNumber: "18.1", developerModeStatus: "enabled" },
        connectionProperties: { pairingState: "paired", transportType: "wired", tunnelState: state.plugged ? "connected" : "unavailable" },
      };
      writeFileSync(out!, JSON.stringify({ result: { devices: [device] } }));
      return { code: 0, out: "" };
    }
    if (argv.includes("lockState")) {
      writeFileSync(out!, JSON.stringify({ result: { passcodeRequired: state.locked } }));
      return { code: 0, out: "" };
    }
    if (argv[0] === "plutil") {
      return { code: 0, out: JSON.stringify({ "a@example.com": [{ teamID: "ABCDE12345", teamName: "Test (Personal Team)", isFreeProvisioningTeam: true }] }) };
    }
    return { code: 1, out: "" };
  };
}

function phone(state = { locked: false, plugged: true }) {
  const home = tempHome();
  homes.push(home);
  let now = 1_000_000;
  const p = new MacPhone(home.dir, mac(state), () => now, join(home.dir, "Xcode.plist"));
  p.setOn(true);
  return { p, home: home.dir, state, at: (ms: number) => (now = ms), later: (ms: number) => (now += ms) };
}

const agent = (name: string) => ({ name, project: "P1" });

test("one agent holds the phone at a time; the others get it in the order they asked, a person ahead of them", async () => {
  const { p, home } = phone();
  expect(await p.start(agent("T1"))).toMatchObject({ step: "phone_start", udid: UDID });
  // Only the holder's jobs see the phone.
  const env = new Map(p.env("T1", "/usr/bin"));
  expect(env.get("PATH")).toBe(`${phoneBin(home)}:/usr/bin`);
  expect(env.get("FLEETD_MAC_PHONE")).toBe(UDID);
  expect(JSON.parse(readFileSync(join(sessionDir(home, phoneKey("T1")), "config.json"), "utf8"))).toEqual({ platform: "ios", udid: UDID });
  expect(p.env("T2", "/usr/bin")).toBeUndefined();

  expect(await p.start(agent("T2"), undefined, true)).toMatchObject({ step: "phone_queued", place: 1 });
  expect(await p.start(agent("T3"), undefined, true)).toMatchObject({ step: "phone_queued", place: 2 });
  // Without waiting it says why, and takes no place.
  await expect(p.start(agent("T4"))).rejects.toThrow("another agent holds the iPhone");

  // A person asks while an agent holds it (no screen to take over here): they are next, ahead of every agent.
  expect(p.use("person-p1", "Ada", "P1")).toContain("next");
  expect(p.report().line.map((l) => l.agent)).toEqual(["person-p1", "T2", "T3"]);

  expect(p.end("T1")).toBe(true);
  expect(p.env("T1", "/usr/bin")).toBeUndefined();
  expect(p.holder).toMatchObject({ agent: "person-p1", person: "Ada" });
  // The person holds it: the agent first in line still waits.
  expect(await p.start(agent("T2"), undefined, true)).toMatchObject({ step: "phone_queued", place: 1, why: "Ada is using the iPhone" });
  // A person's hold gives agent-device nothing.
  expect(p.env("person-p1", "/usr/bin")).toBeUndefined();

  expect(p.handBack("person-p1", "Ada")).toBe(true);
  // T3 asks before T2 again: still T2's turn first.
  expect(await p.start(agent("T3"), undefined, true)).toMatchObject({ step: "phone_queued", place: 2 });
  expect(await p.start(agent("T2"), undefined, true)).toMatchObject({ step: "phone_start" });
  expect(p.end("T2")).toBe(true);
  expect(await p.start(agent("T3"), undefined, true)).toMatchObject({ step: "phone_start" });
});

test("a lend nobody stepped in for 10 minutes ends, and the phone is free again", async () => {
  const { p, later } = phone();
  await p.start(agent("T1"));
  later(PHONE_IDLE - 1_000);
  expect(p.endIdle()).toBeUndefined();
  // A step of its agent's keeps it.
  p.touch("T1");
  later(PHONE_IDLE - 1_000);
  expect(p.endIdle()).toBeUndefined();
  later(2_000);
  expect(p.endIdle()).toBe("T1");
  expect(p.holder).toBeUndefined();
  expect(await p.start(agent("T2"), undefined, true)).toMatchObject({ step: "phone_start" });
});

test("a locked or unplugged phone fails at once, or waits in line saying why; turned off, nothing is lent", async () => {
  const { p, state, later } = phone({ locked: true, plugged: true });
  await expect(p.start(agent("T1"))).rejects.toThrow("The iPhone is locked.");
  expect(await p.start(agent("T1"), undefined, true)).toMatchObject({ step: "phone_queued", place: 1, why: "the iphone is locked" });
  state.locked = false;
  state.plugged = false;
  await p.look();
  expect(await p.start(agent("T1"), undefined, true)).toMatchObject({ step: "phone_queued", why: expect.stringContaining("unplugged") });
  state.plugged = true;
  later(20_000);
  expect(await p.start(agent("T1"), undefined, true)).toMatchObject({ step: "phone_start" });

  p.setOn(false);
  expect(p.holder).toBeUndefined();
  const refused = await p.start(agent("T2")).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(ToolError);
  expect((refused as ToolError).code).toBe("forbidden");
});
