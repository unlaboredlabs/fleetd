import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dockShift } from "./dockShift";

describe("A dock on the keyboard", () => {
  it("sits still while the keyboard is down, whatever the keyboard's progress says", () => {
    // After a fold of the iPhone Duo the keyboard's progress stayed at 1 with its height 0: KeyboardStickyView's offset
    // put the composer `lift` (26 pt) low, over the home indicator.
    expect(dockShift(0, 26)).toBe(0);
  });

  it("rides up with the keyboard, the home indicator's inset less", () => {
    expect(dockShift(-336, 26)).toBe(-310);
    // The keyboard's first points rise over the inset the dock already keeps clear of.
    expect(dockShift(-20, 26)).toBe(0);
    expect(dockShift(0, 0)).toBe(0);
  });

  it("is what the chat's composer and Import Memory's button ride on", () => {
    for (const screen of ["Chat", "ImportMemory"]) {
      const src = readFileSync(new URL(`../screens/${screen}.tsx`, import.meta.url), "utf8");
      expect(src).toContain('<KeyboardDock lift={lift} style={styles.dock} pointerEvents="box-none">');
      expect(src).not.toContain("KeyboardStickyView");
    }
  });
});
