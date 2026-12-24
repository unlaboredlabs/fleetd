import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("macPersonalScreen.m security invariants", () => {
  const helperSrc = readFileSync(resolve(__dirname, "../../build/macPersonalScreen.m"), "utf8");

  it("protects fleetd's own app and excludes protected windows atomically on both capture paths", () => {
    expect(helperSrc).toContain('@"sh.fleetd.app"');
    expect(helperSrc).toContain('@"sh.fleetd.app."');
    expect(helperSrc).toContain('getenv("FLEETD_SELF_PID")');
    expect(helperSrc).toContain('getenv("FLEETD_SELF_BUNDLE_ID")');
    expect(helperSrc).toContain('"/fleetd.app/"');
    expect(helperSrc).toContain("excludingWindows:excluded");
    // Legacy macOS 12-13 path captures only explicit non-protected window IDs and never falls back to CGDisplayCreateImage.
    expect(helperSrc).toContain("CGWindowListCreateImageFromArray");
    expect(helperSrc).not.toContain("CGDisplayCreateImage");
    expect(helperSrc).toContain("pointHitsProtectedWindowOrMenuBar(CGPointMake(x, y))");
    expect(helperSrc).toContain("layer >= kCGMainMenuWindowLevel");
  });

  it("serializes held-input state and CGEventPost releases on a serial signal queue", () => {
    expect(helperSrc).toContain("pthread_mutex_t gHeldLock");
    expect(helperSrc).toContain("DISPATCH_QUEUE_SERIAL");
    expect(helperSrc).toContain("DISPATCH_SOURCE_TYPE_SIGNAL");
    expect(helperSrc).toContain("releaseAllHeldInputAndExit(YES, NULL, NULL)");
    expect(helperSrc).toContain("_exit(0)");
  });

  it("allows pointer actions over other visible apps and safe releases when fleetd is frontmost", () => {
    expect(helperSrc).toContain("frontmostAppIsSystemProtected()");
    expect(helperSrc).toContain("CGPoint upPt = (targetProtected && wasHeld) ? gHeldButtons[btn].pos : pt;");
    expect(helperSrc).toContain("BOOL wasHeld = heldKeyContainsLocked(kc)");
  });

  it("never interpolates raw option or unrecognized key strings in helper errors", () => {
    expect(helperSrc).not.toContain('No option matching \\"%@\\"');
    expect(helperSrc).not.toContain('Could not choose \\"%@\\"');
    expect(helperSrc).not.toContain('Unrecognized key \\"%@\\"');
  });
});
