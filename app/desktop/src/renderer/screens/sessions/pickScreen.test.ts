// The New screen picker's model: which machines can host each kind, a project's browser only on its own machine, the
// machine it starts on, and each machine's slots in words, a full one offering to wait.
import { describe, expect, it } from "vitest";
import type { BrowserSession, MachineRolesEntry } from "../../../shared/contracts";
import {
  adminNames,
  hostsFor,
  newScreenOf,
} from "./pickScreen";

const machine = (machineId: string, ready: readonly string[], more: Partial<MachineRolesEntry> = {}): MachineRolesEntry => ({
  machineId,
  name: machineId,
  online: true,
  roles: ["agents", "sessions"],
  maxSessions: 2,
  maxSessionsWhy: "set",
  sessionsLive: 0,
  hostsOthers: true,
  hosts: ["browser", "android", "desktop", "mac"].map((host) => ({ host, ready: ready.includes(host), detail: "as tested" })),
  ...more,
});

const MACHINES = [
  machine("devbox", ["browser", "desktop", "android"]),
  machine("mac", ["browser", "mac"], { sessionsLive: 2 }),
  machine("lab", ["browser"], { online: false }),
  machine("agents-only", ["browser", "mac"], { roles: ["agents"] }),
  machine("older", ["browser"], { hostsOthers: false }),
];

describe("hostsFor", () => {
  it("keeps a bot's browser on its own machine, and its devices anywhere", () => {
    expect(hostsFor(MACHINES, "browser", "mac").map((h) => h.machineId)).toEqual(["mac"]);
    expect(hostsFor(MACHINES, "linux_desktop", "mac").map((h) => h.machineId)).toEqual(["devbox"]);
  });
});

describe("newScreenOf", () => {
  const row = (sessionId: string, more: Partial<BrowserSession> = {}): BrowserSession => ({
    sessionId,
    control: "human",
    projectRef: { machineId: "devbox", projectId: "p" },
    purpose: "Your screen",
    startedAt: "2026-10-31T11:00:10.000Z",
    state: "live",
    threadId: "t",
    openedBy: { personId: "u1", name: "Sam" },
    ...more,
  });

  it("finds the person's new live screen of the kind, one the list didn't have", () => {
    const rows = [row("B3"), row("B2", { kind: "android" }), row("B1")];
    expect(newScreenOf(rows, "browser", new Set(["B1"]))?.sessionId).toBe("B3");
    expect(newScreenOf(rows, "android", new Set(["B1"]))?.sessionId).toBe("B2");
    expect(newScreenOf(rows, "browser", new Set(["B1", "B3"]))).toBeUndefined();
  });

  it("skips an agent's screen and one that has ended", () => {
    const { openedBy: _person, ...agents } = row("B3");
    expect(newScreenOf([agents, row("B2", { state: "uploading" })], "browser", new Set())).toBeUndefined();
  });
});

describe("why a kind can't open", () => {
  it("asks the hub's owners and admins, never members or people removed", () => {
    expect(
      adminNames([
        { name: "Ana", role: "owner" },
        { name: "Bo", role: "admin" },
        { name: "Cy", role: "member" },
        { name: "Di", role: "admin", removedAt: "2026-10-01T00:00:00.000Z" },
      ]),
    ).toEqual(["Ana", "Bo"]);
  });
});
