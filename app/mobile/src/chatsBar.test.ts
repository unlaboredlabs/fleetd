// The chats list's bars, as Messages' on iOS 26: the avatar at the top left opens Settings, with no dot
// (the title says how the link is), and the round button at the bottom left opens the filters as iOS's own menu, beside the search field,
// in the place of the chips over the list. A build without the bottom bar keeps search on top and the filters' menu
// in the header, so the JavaScript runs on any build.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HubUpdateData, UpdateRun } from "./desktop";
import { capsuleKey, filterChoices, filterLabel, meAvatar, meSymbol, stripSays } from "./chatsBar";

const read = (path: string): string => readFileSync(join(import.meta.dirname, path), "utf8");
const chats = read("screens/Chats.tsx");
const app = read("../App.tsx");
const toolbar = read("ui/Toolbar.tsx");
const swift = read("../modules/toolbar/ios/ToolbarModule.swift");

describe("the filters menu", () => {
  it("lists every filter in order, Unread and Needs You saying how many chats want you", () => {
    const menu = filterChoices({ unread: 3, needsYou: 1 });
    expect(menu.map((c) => [c.id, c.title, c.subtitle])).toEqual([
      ["all", "All Chats", undefined],
      ["unread", "Unread", "3 chats"],
      ["needsYou", "Needs You", "1 chat"],
      ["pinned", "Pinned", undefined],
      ["archived", "Archived", undefined],
    ]);
    expect(filterChoices({ unread: 0, needsYou: 0 }).every((c) => c.subtitle === undefined)).toBe(true);
    expect(new Set(menu.map((c) => c.symbol)).size).toBe(menu.length);
  });

  it("names the button for VoiceOver with the filter that's on", () => {
    expect(filterLabel("all")).toBe("Filter Chats");
    expect(filterLabel("pinned")).toBe("Filter Chats, Pinned");
  });

  it("is iOS's own menu in the bottom toolbar, ticking the filter that's on, the button tinted while one is", () => {
    expect(chats).toContain("<Toolbar filters={choices} selected={filter} label={filterLabel(filter)} onSelect={pick} />");
    expect(toolbar).toContain("filtered={selected !== filters[0]?.id}");
    expect(swift).toContain("UIMenu(options: .singleSelection, children: actions)");
    expect(swift).toContain("state: f.id == selected ? .on : .off");
    expect(swift).toContain("button.style = filtered ? .prominent : .plain");
    // The search field sits beside it, iOS's own (react-native-screens' UISearchController), placed in the toolbar.
    expect(swift).toContain("vc.toolbarItems = [button, .flexibleSpace(), vc.navigationItem.searchBarPlacementBarButtonItem]");
    expect(chats).toMatch(/placement: "integrated", allowToolbarIntegration: true/u);
  });

  it("closes an open swiped row as a filter is picked, and replaces the chips on iOS", () => {
    expect(chats).toMatch(/const pick = \(f: Filter\) => \{\s*\/\/[^\n]*\n\s*swiped\.close\(\);/u);
    expect(chats).toContain('Platform.OS === "android" && query === ""');
  });

  it("falls back to search on top and the filters' menu in the header on a build without the bottom bar", () => {
    expect(toolbar).toContain('requireOptionalNativeModule<{ supported?: boolean }>("FleetdToolbar")');
    expect(toolbar).toContain("export const bottomBar = native?.supported === true;");
    expect(chats).toContain('({ placeholder: "Search", placement: "stacked", hideWhenScrolling: false } as const)');
    expect(chats).toContain("unstable_headerRightItems: () => (bottomBar ? [add] : [add, filters])");
  });
});

describe("the avatar that opens Settings", () => {
  it("shows the person's initial, the hub's before the hub says who they are", () => {
    expect(meAvatar("sam rivera", "devbox", "live").initial).toBe("S");
    expect(meAvatar(undefined, "devbox", "live").initial).toBe("D");
    expect(meAvatar("  ", "devbox", "live").initial).toBe("D");
    expect(meAvatar("Émile", "devbox", "live").initial).toBe("É");
  });

  it("says how the link is to VoiceOver, and the title says it on screen", () => {
    expect(meAvatar("Sam", "devbox", "live").label).toBe("Settings, Connected");
    expect(meAvatar("Sam", "devbox", "retrying").label).toBe("Settings, Reconnecting…");
    expect(meAvatar("Sam", "devbox", "connecting", "Updating…").label).toBe("Settings, Updating…");
  });

  it("never carries a dot: the title already says Connecting…", () => {
    // The person: a green dot was "ugly" while connected, and the orange one while connecting too.
    expect(chats).not.toMatch(/badge:|meDot/u);
  });

  it("is one of iOS's buttons in the iPhone Duo's side strip, which iOS stands there under the status", () => {
    // A view of the app's own stays in a row over the list (F1919): only iOS's buttons move into the strip.
    // So on iOS it is one of iOS's buttons everywhere: a picture of the avatar, the size of + beside it (F1932).
    expect(chats).toContain("const left = meItem(me.initial, me.label, meIcon, openSettings);");
    expect([meSymbol("W"), meSymbol("S"), meSymbol("É"), meSymbol(""), meSymbol("7")]).toEqual(["w.circle.fill", "s.circle.fill", "person.crop.circle.fill", "person.crop.circle.fill", "person.crop.circle.fill"]);
  });

  it("sits at the top left and pushes Settings, which has a way back and no tab bar under it", () => {
    expect(chats).toContain("unstable_headerLeftItems: () => [left],");
    expect(chats).toMatch(/const openSettings = \(\) => \{\s*swiped\.close\(\);\s*root\.settings\(\);\s*\};\s*const avatar = <MeButton [^>]*onPress=\{openSettings\} \/>;/u);
    // The root stack's Settings, from the list beside the chat (its own navigation tree) as from the list alone.
    expect(chats).toContain('settings: beside?.settings ?? (() => own.navigate("Settings"))');
    expect(app).toContain('settings: () => nav.navigate("Settings")');
    expect(app).toContain('<RootStack.Screen name="Settings" component={SettingsScreens} layout={coveredRoom} options={{ headerShown: false }} />');
    expect(app).toContain("options={backTo(t, () => root.goBack())}");
    expect(app).not.toMatch(/TabBar|bottom-tabs/u);
  });
});

describe("Open Approvals' link", () => {
  it("puts the list on Needs You, the one beside the chat's pane where there are two", () => {
    // Beside the chat, the list is a navigation tree of its own: the root stack's Home has no Chats screen to take it.
    expect(app).toMatch(/const openApprovals = \(\): void => \{[^]*?if \(askBeside !== null\) askBeside\(asked\);\s*else nav\.navigate\("Home", \{ screen: "Chats", params: asked \}\);/u);
    expect(app).toContain("askBeside = setAsked;");
    expect(chats).toContain("const asked = beside === null ? route.params : beside.asked;");
  });
});

describe("what the folded Duo's list shows of the bar's word", () => {
  it("turns a ring while it dials or updates, with no words", () => {
    expect(stripSays({ text: "Connecting…", tone: "quiet", busy: true })).toEqual({ ring: "turning" });
    expect(stripSays({ text: "Updating…", tone: "quiet", busy: true, restart: true })).toEqual({ ring: "turning" });
    expect(stripSays({ text: "Updating…", tone: "quiet", busy: false })).toEqual({ ring: "turning" });
  });

  it("holds a still ring while something stays wrong, and says it for a moment", () => {
    expect(stripSays({ text: "Not Updated", tone: "danger", busy: false })).toEqual({ ring: "still", words: "Not Updated" });
  });

  it("holds only the ring for a refused key, whose own alert says it", () => {
    expect(stripSays({ text: "Not Connected", tone: "quiet", busy: false })).toEqual({ ring: "still" });
  });

  it("only says Updated, with no ring, and nothing when there is nothing to say", () => {
    expect(stripSays({ text: "Updated", tone: "quiet", busy: false })).toEqual({ words: "Updated" });
    expect(stripSays(undefined)).toEqual({});
  });
});

describe("which hub state the capsule says", () => {
  const update: HubUpdateData = { runId: "r1", from: "0.9.1", hub: "rolled_back", machines: [], startedAt: "2026-11-30T10:00:00Z", finishedAt: "2026-11-30T10:03:00Z", state: "put_back" };

  it("is the same update's words at every fold and launch, by the hub's own record first", () => {
    const a = capsuleKey("Not Updated", { update, run: null, restart: null });
    expect(capsuleKey("Not Updated", { update, run: null, restart: { t: "updated", at: 5, from: "0.9.1", to: "0.9.2", took: 3 } })).toBe(a);
    expect(capsuleKey("Not Updated", { update: { ...update, runId: "r2", finishedAt: "2026-11-30T11:00:00Z" }, run: null, restart: null })).not.toBe(a);
  });

  it("falls back to an admin's run, then the restart the phone saw", () => {
    const run: UpdateRun = { id: "run-9", channel: "edge", startedAt: "2026-11-30T10:00:00Z", finishedAt: "2026-11-30T10:01:00Z", parts: [] };
    expect(capsuleKey("Updated", { run, restart: null })).toBe("Updated|run|run-9");
    expect(capsuleKey("Updated", { run: null, restart: { t: "updated", at: 5, from: "0.9.1", to: "0.9.2", took: 3 } })).toBe("Updated|restart|0.9.2|5");
    expect(capsuleKey("Updated", { run: null, restart: null })).toBe("Updated");
  });
});
