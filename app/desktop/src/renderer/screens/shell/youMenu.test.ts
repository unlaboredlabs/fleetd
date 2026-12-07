import { describe, expect, it } from "vitest";
import type { HubState } from "../../../shared/hub";
import type { AppUpdate, UpdatesState } from "../../../shared/updates";
import { updateStatus } from "../updates/model";
import { quietOf, type Quiet } from "../updates/quiet";
import { appLine, machinesLine, menuLines, offersWhole, setupLine, updateLine, type MenuInput, type MenuMachine } from "./youMenu";

const HUB = "https://devbox.example.ts.net:4790";
const NOW = Date.parse("2026-10-19T09:03:07.195Z");
const live: HubState = { phase: "live", hub: HUB, protocol: 1 };
const down: HubState = { phase: "retrying", hub: HUB, reason: "Nothing is listening at devbox:4790", fix: "Start the workspace", retryAt: 0 };

const machine = (name: string, status: MenuMachine["status"] = "online"): MenuMachine => ({ machineId: name, name, status });
const quiet = (kind: Quiet["kind"], note?: Partial<NonNullable<Quiet["note"]>>): Quiet => ({
  kind,
  word: { text: "Update", tone: "accent" },
  note: note === undefined ? null : { title: "", details: false, ...note },
});
const menu = (over: Partial<MenuInput> = {}) =>
  menuLines({ hub: live, label: null, quiet: null, admin: true, machines: [machine("devbox")], setupLeft: 0, now: NOW, timeZone: "UTC", ...over });
/** A menu's lines as a person reads them: the words, then the action or the quiet word at the end. */
const read = (over: Partial<MenuInput> = {}) => menu(over).map((l) => [l.text, l.action ?? l.aside].filter((x) => x !== undefined).join(" · "));

describe("the hub's line", () => {

  it("never holds an address, a port, a version or a hub's reason", () => {
    const states: HubState[] = [live, { ...live, version: "0.6.0-edge.202610231030+9e07d31" }, down, { phase: "refused", hub: HUB, message: "This key was revoked" }, { phase: "connecting", hub: HUB, attempt: 3 }];
    for (const hub of states) expect(read({ hub }).join(" ")).not.toMatch(/https?:|4790|edge|revoked|listening/u);
  });
});

describe("an update that needs someone", () => {
  it("offers the one to take in the status's own title and button: the hub's to an admin, the app's own to anyone", () => {
    const hub = quiet("available", { title: "Update available", action: { label: "Update", act: "update" } });
    expect(updateLine(hub)).toEqual({ key: "update", mark: "update", text: "Update available", action: "Update", does: { to: "update", act: "update" } });
    const app = quiet("available", { title: "Update available", action: { label: "Restart to update", act: "app" } });
    expect(updateLine(app)).toMatchObject({ text: "Update available", action: "Restart to update", does: { to: "update", act: "app" } });
    // Nothing a button does (a machine to update by hand): an admin's page says what.
    expect(updateLine(quiet("available", { title: "1 machine is behind", details: true }))).toMatchObject({ text: "1 machine is behind", action: "Open", does: { to: "updates" } });
    expect(updateLine(quiet("available", { title: "Update available" }))).toBeNull();
    expect(updateLine(null)).toBeNull();
  });
});

describe("machines and setup", () => {

  it("tells a member only when no machine is online, and who to ask", () => {
    expect(machinesLine([machine("devbox"), machine("buildbox", "offline")], false)).toBeNull();
    expect(machinesLine([machine("devbox", "offline"), machine("buildbox", "offline")], false)).toEqual({ key: "machines", mark: "warning", text: "All machines offline", aside: "Ask an admin" });
  });

  it("counts an admin's setup steps left, and never shows a member", () => {
    expect(setupLine(1, true)).toEqual({ key: "setup", mark: "warning", text: "1 setup step left", action: "Finish", does: { to: "setup" } });
    expect(setupLine(3, true)).toMatchObject({ text: "3 setup steps left" });
    expect(setupLine(0, true)).toBeNull();
    expect(setupLine(3, false)).toBeNull();
  });
});

describe("this app's own update, with two hubs", () => {
  const MINE = "0.6.0-edge.202610221030+4f1c2ab";
  const NEXT = "0.6.0-edge.202610231030+9e07d31";
  const app = (kind: AppUpdate, cli = MINE): UpdatesState => ({ current: MINE, app: kind, release: { cli, app: NEXT } });
  const CLOUD: HubState = { ...live, hub: "https://weishang.fleetd.dev" };
  /** The menu as You.tsx lays it out: a self-run hub and a fleetd cloud team (no hub_update), each with its rows, then this app's. */
  const rows = (state: UpdatesState, admin = true) => {
    const hubs = [
      { hub: live, label: "devbox", updates: true },
      { hub: CLOUD, label: "weishang", updates: false },
    ].flatMap(({ hub, label, updates }) => {
      const status = updateStatus({ app: state, hub: { url: hub.hub, version: MINE }, updates, administers: admin, withApp: false, now: NOW, timeZone: "UTC" });
      return menu({ hub, label, admin, quiet: quietOf({ status, hub, administers: admin, now: NOW }) });
    });
    const own = appLine(state, offersWhole(hubs));
    return [...hubs, ...(own === null ? [] : [own])].map((l) => [l.text, l.action ?? l.aside].filter((x) => x !== undefined).join(" · "));
  };

  it("keeps a self-run hub's own update under that hub, and never gives a cloud team one", () => {
    expect(rows(app({ kind: "current" }, NEXT))).toEqual(["devbox", "Update available · Update", "weishang"]);
    // The hub's Update ends in this app's restart, so this app's own offer waits for it; a member has no Update, so it shows.
    expect(rows(app({ kind: "ready", version: NEXT }, NEXT))).toEqual(["devbox", "Update available · Update", "weishang"]);
    expect(rows(app({ kind: "ready", version: NEXT }, NEXT), false)).toEqual(["devbox", "weishang", "Update available · Restart to update"]);
    expect(rows(app({ kind: "failed", during: "download", reason: "The download stopped." }, NEXT))).toEqual(["devbox", "Update available · Update", "weishang", "This app didn't update · Try again"]);
  });
});
