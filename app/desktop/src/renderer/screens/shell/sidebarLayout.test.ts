import { describe, expect, it } from "vitest";
import { foldKey, isFolded, shownRows, unfoldsFor, type SidebarView } from "./sidebarLayout";

const row = (key: string, hub: string, more: { pinned?: boolean; want?: boolean; title?: string; section?: string } = {}) => ({
  key,
  hub,
  pinned: more.pinned ?? false,
  section: more.section,
  ...(more.want === true ? { want: { word: "reply" } } : {}),
  project: { title: more.title ?? key },
});
// Each hub's rows as the frame has them, newest first.
const ROWS = [row("pin", "a", { pinned: true }), row("top", "a"), row("Api", "a", { want: true }), row("garden", "a"), row("other", "b")];
const keys = (rows: ReadonlyArray<{ key: string }>) => rows.map((r) => r.key);
const view = (more: Partial<SidebarView> = {}): SidebarView => ({ hub: null, sort: "recent", compact: false, ...more });

describe("the rows on show, which ⌘1–9 count", () => {
  it("are the hub on show's: its pins, then the ones that want you, then the rest as they came", () => {
    expect(keys(shownRows(ROWS, view(), "a"))).toEqual(["pin", "Api", "top", "garden"]);
    expect(keys(shownRows(ROWS, view(), "b"))).toEqual(["other"]);
  });
});

describe("Hidden, where your hidden bots are", () => {
  const rows = [row("top", "a"), row("old", "a", { section: "~hidden" })];
  it("is folded until opened: its bots aren't on show, nor counted by ⌘1–9", () => {
    expect(keys(shownRows(rows, view(), "a"))).toEqual(["top"]);
    expect(isFolded(new Set(), "a", "~hidden")).toBe(true);
    const opened = new Set([foldKey("a", "~hidden:open")]);
    expect(isFolded(opened, "a", "~hidden")).toBe(false);
    expect(keys(shownRows(rows, view(), "a", opened))).toEqual(["top", "old"]);
    // Opened on one hub only.
    expect(isFolded(opened, "b", "~hidden")).toBe(true);
  });

  it("doesn't fold the bots in none under Bots: that label is only for a section of yours", () => {
    expect(keys(shownRows(rows, view(), "a", new Set([foldKey("a", "~bots")])))).toEqual(["top"]);
  });
});

describe("the open chat's section, unfolded as it shows", () => {
  it("unfolds as the chat is opened, Hidden too, and as it moves or is unpinned while open, bar into Hidden", () => {
    expect(unfoldsFor(null, "s1")).toBe(true);
    expect(unfoldsFor(null, "~hidden")).toBe(true);
    expect(unfoldsFor("~bots", "s1")).toBe(true);
    // Unpinned while open, in the section it was in.
    expect(unfoldsFor("s1", "s1")).toBe(true);
    // Hidden from its menu while open, pinned or not: out of sight, Hidden stays folded.
    expect(unfoldsFor("~bots", "~hidden")).toBe(false);
    expect(unfoldsFor("s1", "~hidden")).toBe(false);
  });
});
