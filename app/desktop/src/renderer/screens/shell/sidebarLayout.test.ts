import { describe, expect, it } from "vitest";
import { shownRows, type SidebarView } from "./sidebarLayout";

const row = (key: string, hub: string, more: { pinned?: boolean; want?: boolean; title?: string } = {}) => ({
  key,
  hub,
  pinned: more.pinned ?? false,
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
