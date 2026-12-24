// A team with no machine of its own, on fleetd's computers alone, reads nothing of one; any other reads what it did.
import { expect, it } from "vitest";
import { chatStatus } from "./chatStatus";
import { oursOnly } from "./machines";
import { SWITCHES, switchesFor } from "./notifySwitches";

it("is one whose every machine is fleetd's computers, once the list is in", () => {
  expect(oursOnly([{ machineId: "hosted", runner: true }])).toBe(true);
  expect(oursOnly([{ machineId: "hosted", runner: true }, { machineId: "devbox" }])).toBe(false);
  expect(oursOnly([{ machineId: "devbox" }])).toBe(false);
  expect(oursOnly([])).toBe(false);
});

it("isn't offered a notification for a machine going offline, nor told that none is online", () => {
  expect(switchesFor(false)).toEqual(SWITCHES);
  expect(switchesFor(true).map((s) => s.key)).toEqual(SWITCHES.map((s) => s.key).filter((k) => k !== "machineOffline"));
  const off = { link: undefined, linkWord: undefined, working: false, machineOffline: true, waitsOnMe: false, quiet: undefined } as const;
  expect(chatStatus(off).text).toBe("No machine online");
  expect(chatStatus({ ...off, ours: true }).text).toBe("Computers offline");
});
