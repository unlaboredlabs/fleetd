// The sidebar's order: your pins on top in their order, then every other chat by its newest line, newest first; while
// the pointer is over the list (`held`), the unpinned rows stay where they were. The chats in one of your sections come
// after those in none, each section's together in your order. And each change to your pins, made to the hub's own list.
import { describe, expect, it } from "vitest";
import { arranged, inOrder, pinnedAt } from "./pins";

const row = (key: string, at: string, title = key) => ({ key, at: `2026-11-08T${at}:00.000Z`, project: { title } });
const keys = (r: ReadonlyArray<{ key: string }>) => r.map((x) => x.key);

const ROWS = [row("m/api", "09:00"), row("m/docs", "11:00"), row("m/web", "10:00"), row("m/new", "08:00")];

describe("the sidebar's order", () => {

  it("puts your pins on top in your order, whatever moves, and skips one that is gone", () => {
    expect(keys(arranged(ROWS, ["m/new", "m/gone", "m/api"]))).toEqual(["m/new", "m/api", "m/docs", "m/web"]);
  });

  describe("while the pointer is over the list", () => {
    const at = (key: string, time: string, section?: string, want?: string) => ({ ...row(key, time), section, want });
    // Drawn as docs, web, api; then new, in Hidden (folded, so not on show).
    const held = [
      { key: "m/docs", section: undefined },
      { key: "m/web", section: undefined },
      { key: "m/api", section: undefined },
      { key: "m/new", section: "~hidden" },
    ];
    const hidden = (key: string) => (key === "m/new" ? "~hidden" : undefined);

    it("keeps the rows where they were, though one has spoken since, and puts one it doesn't know after them", () => {
      const rows = [at("m/api", "12:00"), at("m/docs", "11:00"), at("m/web", "10:00"), at("m/new", "08:00", "~hidden"), at("m/made", "13:00")];
      expect(keys(arranged(rows, [], held, ["~hidden"]))).toEqual(["m/docs", "m/web", "m/api", "m/made", "m/new"]);
    });

    it("puts a bot unhidden or moved to another section in its own place at once, not after the rest", () => {
      const unhidden = [at("m/api", "09:00"), at("m/docs", "11:00"), at("m/web", "10:00"), at("m/new", "09:30")];
      expect(keys(arranged(unhidden, [], held, []))).toEqual(["m/docs", "m/web", "m/new", "m/api"]);
      // Hidden open, it was drawn under its label, after the others.
      const shown = held.map((h) => ({ ...h, section: hidden(h.key) }));
      expect(keys(arranged([...unhidden.slice(0, 3), at("m/new", "12:00")], [], shown, []))).toEqual(["m/new", "m/docs", "m/web", "m/api"]);
      // One that wants you goes first, as it will once the pointer leaves.
      expect(keys(arranged([...unhidden.slice(0, 3), at("m/new", "08:00", undefined, "reply")], [], held, []))).toEqual(["m/new", "m/docs", "m/web", "m/api"]);
      // Hidden: it goes into Hidden's own place, after the chats in none.
      const hiding = [at("m/api", "09:00"), at("m/docs", "11:00", "~hidden"), at("m/web", "10:00"), at("m/new", "08:00", "~hidden")];
      expect(keys(arranged(hiding, [], held, ["~hidden"]))).toEqual(["m/web", "m/api", "m/docs", "m/new"]);
    });
  });
});

describe("a change to your pins", () => {
  const hubs = ["m/api", "m/docs", "m/web"];

  it("pins a chat before the pin it was let go on, last when that one is no longer pinned or none is named", () => {
    expect(pinnedAt(hubs, "m/new", "m/docs")).toEqual(["m/api", "m/new", "m/docs", "m/web"]);
    expect(pinnedAt(hubs, "m/new", "m/gone")).toEqual(["m/api", "m/docs", "m/web", "m/new"]);
    expect(pinnedAt(hubs, "m/new")).toEqual(["m/api", "m/docs", "m/web", "m/new"]);
  });

  it("puts the pins in the order dragged, one pinned on another device since after them", () => {
    expect(inOrder(hubs, ["m/web", "m/api", "m/docs"])).toEqual(["m/web", "m/api", "m/docs"]);
    // docs was pinned on the phone, and isn't among the ones dragged here.
    expect(inOrder(hubs, ["m/web", "m/api"])).toEqual(["m/web", "m/api", "m/docs"]);
  });
});
