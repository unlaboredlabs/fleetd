// The chats list's own bars beside the chat on iOS (BesideBars.tsx): on the person's unfolded iPhone Duo, iOS stood the
// list's avatar, +, filters and search in a column at the list's trailing edge, over the rows' times (F2108), as it
// does folded in the side strip. Beside the chat the list's buttons are the app's views, in a bar above the rows and
// one below them, and iOS's bar over the list is hidden with nothing in it. Folded, and on a phone, nothing changes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { besideBottomBar, bottomPad, filterChoices, filterItems, topPad } from "../chatsBar";

const read = (path: string): string => readFileSync(join(import.meta.dirname, path), "utf8");
const chats = read("Chats.tsx");
const app = read("../../App.tsx");
const bars = read("BesideBars.tsx");

describe("the list's own bars beside the chat", () => {
  it("hide iOS's bar over the list beside the chat, and only there", () => {
    expect(app).toContain("<ChatsHome beside />");
    expect(app).toContain('options={beside && Platform.OS === "ios" ? { headerShown: false } : { headerSearchBarOptions: searchBar, ...newChatOptions(t, () => nav.navigate("NewProject")) }}');
    expect(chats).toContain('const ownBars = Platform.OS === "ios" && beside !== null;');
  });

  it("give iOS no item it could stand in its vertical bar: no bar items, no search controller, no toolbar", () => {
    // Each of the effects that fill iOS's bar returns first beside the chat.
    expect(chats.match(/useLayoutEffect\(\(\) => \{\n {4}if \(ownBars\) return;/gu)?.length).toBe(3);
    expect(chats).toContain("{ownBars ? null : <Toolbar ");
  });

  it("lay the list out between them, its rows under the top bar and over the bottom one at every scroll position", () => {
    expect(chats).toMatch(/<View style=\{styles\.fill\}>\s*<BesideTop[\s\S]*?\/>\s*\{list\}\s*<BesideBottom/u);
    // Nothing of the window's edge is over the list there, so iOS adds nothing around its rows.
    expect(chats).toContain('{...(ownBars ? { contentInsetAdjustmentBehavior: "never" as const } : {})}');
    // The keyboard's room is under the bottom bar, so the list gets shorter rather than going under it.
    expect(bars).toMatch(/<\/View>\s*<KeyboardRoom lift=\{pad - GAP\} \/>/u);
  });

  it("sit under the status where it runs across the top, and off the window's edge where it's in the Duo's strip", () => {
    expect(topPad(0)).toBe(24);
    expect(topPad(24)).toBe(32);
    expect(bottomPad(0)).toBe(24);
    expect(bottomPad(20)).toBe(24);
    expect(bottomPad(34)).toBe(34);
  });

  it("put the filters in iOS's menu with the count in the title and a checkmark on the one that's on", () => {
    expect(filterItems(filterChoices({ unread: 3, needsYou: 0 }), "pinned")).toEqual([
      { id: "all", label: "All Chats", icon: "chats" },
      { id: "unread", label: "Unread · 3 chats", icon: "unread" },
      { id: "needsYou", label: "Needs You", icon: "hand" },
      { id: "pinned", label: "Pinned", icon: "done" },
      { id: "archived", label: "Archived", icon: "archive" },
    ]);
  });
});

describe("the new-version capsule beside the chat", () => {
  it("stands over the list's own bottom bar, and the list makes room only for the capsule, ending over that bar already", () => {
    // On the unfolded Duo (34 pt home indicator): the bar is 8 + 48 + 34 pt from the bottom, 56 pt over the safe area.
    expect(besideBottomBar(34) - 34).toBe(56);
    expect(besideBottomBar(0)).toBe(80);
    expect(chats).toContain("const capsuleAbove = ownBars ? besideBottomBar(insetBottom) - insetBottom : strip === undefined && bottomBar ? BOTTOM_BAR : 0;");
    expect(chats).toContain("(ownBars ? 0 : capsuleAbove) + capsuleHeight + 2 * space.md");
  });
});
