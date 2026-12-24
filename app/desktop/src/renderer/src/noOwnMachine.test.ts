// The words of a team with no machine of its own, on fleetd's computers alone, beside what a team with one reads (and a
// workspace of one's own), which stays as it was.
import { describe, expect, it } from "vitest";
import type { MachineRolesEntry } from "../../shared/contracts";
import { machineLabel, noneOwn, ownMachineHint } from "../../shared/providers";
import { carriesOnWords, tryAgainLabel, wakeOf, type WakeIn } from "../../shared/wake";
import { heldLabel } from "../screens/chat/model";
import { withNext } from "../screens/gitHosts/model";
import { approvalOffline } from "../screens/inline/request";
import { typedRepo } from "../screens/projects/create";
import { NO_FOLDERS, otherHost } from "../screens/projects/source";
import { whyOff } from "../screens/sessions/pickScreen";
import { hubLine } from "../screens/shell/youMenu";

const runner = { name: "fleetd", runner: true };
const devbox = { name: "Devbox" };

describe("naming where something runs", () => {
  it("says fleetd's computers for the runner, and a machine's name or id for the rest", () => {
    expect(machineLabel({ hosted: runner }, "hosted")).toBe("fleetd's computers");
    expect(machineLabel({}, "hosted")).toBe("fleetd's computers");
    expect(machineLabel({ devbox }, "devbox")).toBe("Devbox");
    expect(machineLabel({}, "gone")).toBe("gone");
  });

  it("says how to go on where a bot's own machine was removed", () => {
    expect(ownMachineHint("hosted", "fleetd's computers")).toBe("Its machine was removed. Turn this off to run it on fleetd's computers.");
    expect(ownMachineHint("devbox", "Devbox")).toContain("Agents wait for Devbox when it's full");
  });

  it("knows a team with none of its own from one with both", () => {
    expect(noneOwn({ hosted: runner })).toBe(true);
    expect(noneOwn({})).toBe(true);
    expect(noneOwn({ hosted: runner, devbox })).toBe(false);
  });
});

describe("a screen fleetd's computers can't open", () => {
  const computers = (ready: boolean): MachineRolesEntry =>
    ({ machineId: "hosted", name: "fleetd", online: true, hostsOthers: true, roles: ["sessions"], maxSessions: 4, maxSessionsWhy: "", sessionsLive: 0, hosts: [{ host: "browser", ready, detail: "" }] });

  it("needs a Mac for Apple's kinds, never an update of fleetd's computers", () => {
    for (const kind of ["mac", "ios"] as const) {
      const off = whyOff([computers(true)], kind);
      expect(off).toMatchObject({ short: "Needs a Mac", fix: "add" });
      expect(off?.why).not.toMatch(/too old|fleetd's/u);
    }
  });

  it("says to try again, with nothing to press, for a kind not ready", () => {
    expect(whyOff([computers(true)], "browser")).toBeNull();
    const off = whyOff([computers(false)], "browser");
    expect(off).toMatchObject({ short: "Not ready", fix: "none" });
    expect(off?.why).toContain("Try again");
  });
});

describe("a bot that can't start", () => {
  const waiting: WakeIn = { asleep: false, working: false, writing: false, asked: 1, waiting: true, offline: true } as WakeIn;

  it("never sends for a machine where the team has none", () => {
    expect(wakeOf(waiting)).toMatchObject({ phase: "held", reason: "No machine is online." });
    expect(wakeOf({ ...waiting, ours: true })).toMatchObject({ phase: "held", reason: "fleetd's computers aren't answering." });
    expect(carriesOnWords("Devbox is offline.")).toBe("Devbox is offline. The bot carries on when a machine is back.");
    expect(carriesOnWords(undefined, true)).toBe("fleetd's computers aren't answering. The bot carries on when they're back.");
  });

  it("counts a long wait in minutes", () => {
    const at = (seconds: number) => tryAgainLabel({ phase: "failed", retryAt: seconds * 1000 } as Parameters<typeof tryAgainLabel>[0], 0);
    expect([at(0), at(45), at(119), at(1187)]).toEqual(["Try again", "Try again · 45s", "Try again · 119s", "Try again · 20 min"]);
  });
});

describe("adding a repo", () => {
  it("takes no folder, and offers no clone by hand, where there is no machine to hold it", () => {
    expect(typedRepo("/src/shop", true)).toEqual({ why: NO_FOLDERS });
    expect(typedRepo("/src/shop")).toEqual({ repo: { kind: "folder", path: "/src/shop" } });
    expect(typedRepo("acme/shop", true)).toEqual({ repo: { kind: "clone", repo: "acme/shop" } });
    expect(otherHost("https://git.example.com/a/b", true)).not.toContain("folder");
    expect(otherHost("https://git.example.com/a/b")).toContain("type the folder's path here");
  });

  it("only says to try again when a code host can't be reached", () => {
    expect(withNext("gitcafe", "GitCafe can't be reached", true)).toBe("GitCafe can't be reached. What you saved is kept: try again in a few minutes.");
    expect(withNext("gitcafe", "GitCafe can't be reached")).toContain("Check that the workspace's machine is online");
  });
});

describe("out of reach", () => {
  const hub = { phase: "retrying", hub: "wss://app.fleetd.dev", attempt: 3, reason: "Can't reach fleetd's cloud", fix: "Check your network.", retryAt: 9_000 } as Parameters<typeof hubLine>[0];

  it("is only reconnecting on fleetd cloud, and offline on a workspace of one's own", () => {
    expect(hubLine(hub, "Fernwood", null, 0, "UTC", true)).toMatchObject({ text: "Reconnecting to Fernwood…", action: "Retry" });
    expect(hubLine(hub, "Fernwood", null, 0, "UTC")).toMatchObject({ text: "Can't reach Fernwood", action: "Retry" });
    expect(heldLabel(true, "2 min ago", true)).toBe("Reconnecting, 2 min ago");
    expect(heldLabel(true, "2 min ago")).toBe("Offline, 2 min ago");
    expect(approvalOffline("open", false, true)).toBe("Reconnecting: approve in a moment.");
    expect(approvalOffline("open", false)).toBe("Offline: approve once the workspace is back.");
  });
});
