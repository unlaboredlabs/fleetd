import { describe, expect, it } from "vitest";
import { SHORTCUTS, parseChord, shortcutFor, type KeyInput } from "./shortcuts";

const key = (k: string, code: string, mods: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  code,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
});

describe("shortcut map", () => {
  it("gives every chord to exactly one command", () => {
    const seen = new Map<string, string>();
    for (const [id, s] of Object.entries(SHORTCUTS)) {
      const chord = JSON.stringify(parseChord(s.keys));
      expect(seen.get(chord), `${id} reuses ${s.keys}`).toBeUndefined();
      seen.set(chord, id);
    }
  });

  it("matches ⌘ on macOS and Ctrl elsewhere, never both", () => {
    expect(shortcutFor(key("k", "KeyK", { metaKey: true }), "darwin")).toBe("palette.toggle");
    expect(shortcutFor(key("k", "KeyK", { ctrlKey: true }), "linux")).toBe("palette.toggle");
    expect(shortcutFor(key("k", "KeyK", { ctrlKey: true }), "darwin")).toBeUndefined();
    expect(shortcutFor(key("k", "KeyK", { metaKey: true, ctrlKey: true }), "darwin")).toBeUndefined();
    expect(shortcutFor(key("k", "KeyK"), "darwin")).toBeUndefined();
  });
});
