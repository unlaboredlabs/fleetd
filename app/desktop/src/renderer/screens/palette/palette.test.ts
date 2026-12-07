import { afterEach, describe, expect, it } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { AT, live, snapshot } from "../../src/data/fixtures.test-util";
import { applyFrame, initialState } from "../../src/data/store";
import { chatRoute } from "./defaults";
import { currentProjectItem, projectItems } from "./projects";
import { dispatchable } from "./keymap";
import { rank, score } from "./rank";
import { bindLatest, commandFor, registerCommands, runCommand, snapshotItems, type Command } from "./registry";

const item = (id: string, title: string, group: Command["group"], extra: Partial<Command> = {}): Command => ({
  id,
  title,
  group,
  run: () => undefined,
  ...extra,
});

describe("rank", () => {
  it("matches subsequences and prefers word starts and runs", () => {
    expect(score("frt", "fleet-infra")).toBeUndefined();
    expect(score("fi", "fleet-infra")).toBeDefined();
    expect(score("fle", "fleetd")).toBeGreaterThan(score("fle", "field-lead-e") ?? Infinity);
    expect(score("dn", "desktop-notify")).toBeGreaterThan(score("dn", "addon") ?? Infinity);
    expect(score("FLEET", "fleetd")).toBe(score("fleet", "fleetd"));
  });
});

describe("registry", () => {
  const offs: (() => void)[] = [];
  afterEach(() => {
    for (const off of offs.splice(0)) off();
  });

  it("drops disabled commands from the palette and lets their keys fall through", () => {
    let enabled = false;
    offs.push(registerCommands([item("sidebar.toggle", "Toggle sidebar", "actions", { enabled: () => enabled })]));
    const press = { key: "b", code: "KeyB", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false };
    expect(dispatchable(press, "darwin")).toBeUndefined();
    expect(snapshotItems().some((c) => c.id === "sidebar.toggle")).toBe(false);
    enabled = true;
    expect(dispatchable(press, "darwin")).toBe("sidebar.toggle");
    expect(dispatchable({ ...press, repeat: true }, "darwin")).toBeUndefined();
    expect(commandFor("sidebar.toggle")?.title).toBe("Toggle sidebar");
  });
});

describe("useCommands closures", () => {
  it("runs the command with the key's id after the list reorders or shrinks", () => {
    const ran: string[] = [];
    const attach = item("composer.attach", "Attach a file", "actions", { run: () => ran.push("attach") });
    const prev = item("project.previous", "Previous", "projects", { run: () => ran.push("previous") });
    const next = item("project.next", "Next", "projects", { run: () => ran.push("next") });
    const latest: { current: readonly Command[] } = { current: [attach, prev, next] };
    const off = registerCommands(bindLatest(latest));
    // The composer goes away: "attach" leaves the list without a re-registration.
    latest.current = [prev, next];
    runCommand("project.previous");
    runCommand("project.next");
    expect(runCommand("composer.attach")).toBe(false);
    expect(commandFor("composer.attach")).toBeUndefined();
    off();
    expect(ran).toEqual(["previous", "next"]);
  });
});

describe("keys while the palette is open", () => {
  const offs: (() => void)[] = [];
  afterEach(() => {
    for (const off of offs.splice(0)) off();
  });
  const ctrl = (k: string, code: string) => ({ key: k, code, metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, repeat: false, isComposing: false });

  it("holds back only the palette's own Ctrl+N/P (off macOS) and ⌘K; other shortcuts still run", () => {
    offs.push(
      registerCommands([
        item("palette.toggle", "Palette", "actions"),
        item("project.open.1", "Bot 1", "projects"),
        item("shortcuts.show", "Shortcuts", "actions"),
      ]),
    );
    expect(dispatchable(ctrl("n", "KeyN"), "linux", true)).toBeUndefined();
    // ⌘K is the palette's own while it is open: it lists the selected item's actions, or closes.
    expect(dispatchable(ctrl("k", "KeyK"), "linux", true)).toBeUndefined();
    expect(dispatchable(ctrl("k", "KeyK"), "linux", false)).toBe("palette.toggle");
    expect(dispatchable(ctrl("1", "Digit1"), "linux", true)).toBe("project.open.1");
    // The footer's "All shortcuts" key works from inside the palette.
    expect(dispatchable(ctrl("/", "Slash"), "linux", true)).toBe("shortcuts.show");
  });

  it("finds a letter shortcut on a layout without Latin letters", () => {
    offs.push(registerCommands([item("palette.toggle", "Palette", "actions")]));
    expect(dispatchable(ctrl("л", "KeyK"), "linux")).toBe("palette.toggle");
  });
});

describe("projects", () => {
  const state = (frames: readonly HubFrame[]) => frames.reduce((s, f) => applyFrame(s, f, Date.parse(AT))[0], initialState());

  it("with several hubs, says each bot's hub beside its machine and opens it on that hub", () => {
    const opened: string[] = [];
    const [project] = projectItems(state([live(), snapshot(1)]), (hash) => opened.push(hash), { id: "a1b2", label: "Acme" });
    expect([project?.id, project?.detail]).toEqual(["project:a1b2:devbox/storefront", "Chat with the lead · Acme · on devbox"]);
    expect(rank("acme", project === undefined ? [] : [project]).matches.map((i) => i.title)).toEqual(["storefront"]);
    project?.run();
    project?.actions?.[1]?.run();
    expect(opened).toEqual(["#/project/devbox/storefront?at=a1b2", "#/settings/projects?for=devbox/storefront&at=a1b2"]);
    expect(currentProjectItem("#/project/devbox/storefront?at=a1b2")).toBe("project:a1b2:devbox/storefront");
  });

  it("escapes ids in the chat route", () => {
    expect(chatRoute("dev box", "a/b")).toBe("#/project/dev%20box/a%2Fb");
  });
});
