import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

function extractCFunction(source: string, signaturePrefix: string): string {
  const start = source.indexOf(signaturePrefix);
  if (start < 0) throw new Error(`Missing C function ${signaturePrefix}`);
  const open = source.indexOf("{", start);
  if (open < 0) throw new Error(`Missing opening brace for ${signaturePrefix}`);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated C function ${signaturePrefix}`);
}

describe("macPersonalScreen.m security invariants", () => {
  const helperSrc = readFileSync(resolve(__dirname, "../../build/macPersonalScreen.m"), "utf8");

  it("protects fleetd's own app and what lies under the pointer", () => {
    expect(helperSrc).toContain('@"sh.fleetd.app"');
    expect(helperSrc).toContain('@"sh.fleetd.app."');
    expect(helperSrc).toContain('getenv("FLEETD_SELF_PID")');
    expect(helperSrc).toContain('getenv("FLEETD_SELF_BUNDLE_ID")');
    expect(helperSrc).toContain('"/fleetd.app/"');
    expect(helperSrc).toContain("pointHitsProtectedWindowOrMenuBar(CGPointMake(x, y), &anyProtectedWindow)");
    expect(helperSrc).toContain("if (err != kAXErrorSuccess || !hit) return anyProtectedWindow;");
    expect(helperSrc).toContain("layer >= mainMenuWindowLevel");
  });

  it("captures the whole screen only from windows it names, so one that opens meanwhile stays out", () => {
    // macOS 14 and later: every ScreenCaptureKit filter lists what may be seen, none lists what to leave out.
    const filters = [...helperSrc.matchAll(/\[\[SCContentFilter alloc\] (\w+):\w+(?: (\w+):(\w+))?/gu)]
      .map((m) => m.slice(1).filter(Boolean).join(" "));
    expect(filters).toEqual(["initWithDesktopIndependentWindow", "initWithDisplay includingWindows allowed"]);
    expect(helperSrc).toContain(
      "if (!owner || isProtectedBundleId(owner.bundleIdentifier) || isProtectedPid(owner.processID)) continue;\n" +
        "              [allowed addObject:w];",
    );
    expect(helperSrc).toContain("cfg.includeChildWindows = NO;");
    // macOS 12-13: the same rule by window ID, and never the display itself.
    const legacy = extractCFunction(helperSrc, "static CGImageRef captureDisplayExcludingProtectedLegacy(");
    expect(legacy).toContain("if (!pidNum || isProtectedPid((pid_t)pidNum.intValue)) continue;");
    expect(legacy).toContain("img = fromArrayFn(displayBounds, allowedIds, kCGWindowImageBestResolution);");
    expect(helperSrc).not.toContain("CGDisplayCreateImage");
    expect([...helperSrc.matchAll(/return fn\(CGRectNull, (\w+), windowId,/gu)].map((m) => m[1]))
      .toEqual(["kCGWindowListOptionIncludingWindow"]);
  });

  it("refuses clicks on protected windows beneath pass-through system overlays without blocking other apps' menus or floating panels", () => {
    const structStart = helperSrc.indexOf("typedef struct {\n  int layer;");
    const structEnd = helperSrc.indexOf("static BOOL hitListBlocksPoint(");
    expect(structStart).toBeGreaterThan(0);
    expect(structEnd).toBeGreaterThan(structStart);
    const windowStruct = helperSrc.slice(structStart, structEnd);
    const hitListFn = extractCFunction(helperSrc, "static BOOL hitListBlocksPoint(");
    const wsPathFn = extractCFunction(helperSrc, "static BOOL isWindowServerExecutablePath(");
    const dockPathFn = extractCFunction(helperSrc, "static BOOL isDockExecutablePath(");
    const overlayFn = extractCFunction(helperSrc, "static BOOL isPassThroughOverlayCandidate(");

    // Ensure topmostWindowAtPoint skips only verified pass-through system overlays, not interactive panels.
    expect(helperSrc).toContain(
      "if (filterPid == 0 && isPassThroughSystemOverlay(layer, pid, isProtectedPid(pid), rect)) continue;",
    );
    expect(helperSrc).not.toContain("if (filterPid == 0 && layer != 0) continue;");

    const harness = [
      "#include <stddef.h>",
      "#include <stdint.h>",
      "#include <stdio.h>",
      "#include <string.h>",
      "typedef int BOOL;",
      "enum { NO = 0, YES = 1, kCursorLevel = INT32_MAX - 17, kMaxLevel = INT32_MAX - 16, kDockLevel = 20, kMenuLevel = 24 };",
      windowStruct,
      hitListFn,
      wsPathFn,
      dockPathFn,
      overlayFn,
      "typedef struct { int layer; int pid; BOOL isProtected; const char *path; BOOL fullDisplay; } RawWin;",
      "static int selectFallbackPid(const RawWin *wins, size_t n) {",
      "  for (size_t i = 0; i < n; i++) {",
      "    if (wins[i].layer < 0) continue;",
      "    if (isPassThroughOverlayCandidate(wins[i].layer, wins[i].isProtected, wins[i].path, wins[i].fullDisplay, kCursorLevel, kDockLevel)) continue;",
      "    return wins[i].pid;",
      "  }",
      "  return 0;",
      "}",
      "static BOOL checkStack(const RawWin *wins, size_t n, BOOL frontProtected, BOOL *outAnyProt) {",
      "  WindowAtPoint buf[8];",
      "  for (size_t i = 0; i < n; i++) {",
      "    buf[i].layer = wins[i].layer;",
      "    buf[i].isProtected = wins[i].isProtected;",
      "    buf[i].isPassThroughOverlay = isPassThroughOverlayCandidate(wins[i].layer, wins[i].isProtected, wins[i].path, wins[i].fullDisplay, kCursorLevel, kDockLevel);",
      "  }",
      "  return hitListBlocksPoint(buf, n, frontProtected, kMenuLevel, outAnyProt);",
      "}",
      "int main(void) {",
      '  const char *WS = "/System/Library/PrivateFrameworks/SkyLight.framework/Versions/A/Resources/WindowServer";',
      '  const char *DOCK = "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock";',
      '  const char *FLEETD = "/Applications/Fleetd.app/Contents/MacOS/Fleetd";',
      '  const char *TEXTEDIT = "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit";',
      '  const char *PANEL = "/Applications/Hammerspoon.app/Contents/MacOS/Hammerspoon";',
      "  BOOL anyProt = NO;",
      "  // 1. macOS 27: WindowServer cursor + full-display Dock L20 above fleetd L0 -> must block.",
      "  const RawWin macos27Fleetd[] = {",
      "    { kCursorLevel, 606, NO, WS, NO },",
      "    { kDockLevel, 934, NO, DOCK, YES },",
      "    { 0, 500, YES, FLEETD, NO },",
      "  };",
      "  if (!checkStack(macos27Fleetd, 3, YES, &anyProt) || !anyProt) return 1;",
      "  if (!checkStack(macos27Fleetd, 3, NO, &anyProt) || !anyProt) return 2;",
      "  // 2. Unprotected app at L0 in front of fleetd beneath Dock overlay -> allow, anyProt=YES for AX-error fail-closed.",
      "  const RawWin otherOnTop[] = {",
      "    { kDockLevel, 934, NO, DOCK, YES },",
      "    { 0, 101, NO, TEXTEDIT, NO },",
      "    { 0, 500, YES, FLEETD, NO },",
      "  };",
      "  if (checkStack(otherOnTop, 3, YES, &anyProt) || !anyProt) return 3;",
      "  // 3. Unprotected app's popup menu (L101) or floating panel (L3) over background fleetd -> allow (AX resolves it), anyProt=YES.",
      "  const RawWin popupOverFleetd[] = {",
      "    { 101, 101, NO, TEXTEDIT, NO },",
      "    { kDockLevel, 934, NO, DOCK, YES },",
      "    { 0, 500, YES, FLEETD, NO },",
      "  };",
      "  if (checkStack(popupOverFleetd, 3, NO, &anyProt) || !anyProt) return 4;",
      "  const RawWin panelOverFleetd[] = {",
      "    { kDockLevel, 934, NO, DOCK, YES },",
      "    { 3, 202, NO, PANEL, NO },",
      "    { 0, 500, YES, FLEETD, NO },",
      "  };",
      "  if (checkStack(panelOverFleetd, 3, NO, &anyProt) || !anyProt) return 5;",
      "  // 4. Unprotected app alone beneath WindowServer cursor + Dock overlay -> allow, anyProt=NO, fallback hits TextEdit.",
      "  const RawWin otherOnly[] = {",
      "    { kCursorLevel, 606, NO, WS, NO },",
      "    { kDockLevel, 934, NO, DOCK, YES },",
      "    { 0, 101, NO, TEXTEDIT, NO },",
      "  };",
      "  if (checkStack(otherOnly, 3, YES, &anyProt) || anyProt) return 6;",
      "  if (selectFallbackPid(otherOnly, 3) != 101) return 7;",
      "  // 5. Empty menu bar (L24) blocks when fleetd is frontmost, allows when another app is frontmost.",
      "  const RawWin menuBar[] = {",
      "    { kMenuLevel, 606, NO, WS, NO },",
      "    { kDockLevel, 934, NO, DOCK, YES },",
      "    { 0, 101, NO, TEXTEDIT, NO },",
      "  };",
      "  if (!checkStack(menuBar, 3, YES, &anyProt)) return 8;",
      "  if (checkStack(menuBar, 3, NO, &anyProt)) return 9;",
      "  // 6. Protected status/tray icon (L25) or floating auth dialog (L8) always blocks, even beneath another window.",
      "  const RawWin trayIcon[] = {",
      "    { 25, 606, NO, WS, NO },",
      "    { 25, 500, YES, FLEETD, NO },",
      "    { kMenuLevel, 606, NO, WS, NO },",
      "  };",
      "  if (!checkStack(trayIcon, 3, NO, &anyProt) || !anyProt) return 10;",
      "  const RawWin authSheet[] = {",
      "    { kDockLevel, 934, NO, DOCK, YES },",
      "    { 8, 500, YES, FLEETD, NO },",
      "    { 0, 101, NO, TEXTEDIT, NO },",
      "  };",
      "  if (!checkStack(authSheet, 3, NO, &anyProt) || !anyProt) return 11;",
      "  const RawWin coveredAuthSheet[] = {",
      "    { 10, 202, NO, PANEL, NO },",
      "    { 8, 500, YES, FLEETD, NO },",
      "    { 0, 101, NO, TEXTEDIT, NO },",
      "  };",
      "  if (!checkStack(coveredAuthSheet, 3, NO, &anyProt) || !anyProt) return 12;",
      "  // 7. Interactive non-system panel at L3, L101, cursor level, or max level above TextEdit must NOT be skipped (returns panel PID -> target_mismatch).",
      "  const int panelLevels[] = { 3, 101, kCursorLevel, kMaxLevel };",
      "  for (size_t i = 0; i < 4; i++) {",
      "    const RawWin stack[] = {",
      "      { kCursorLevel, 606, NO, WS, NO },",
      "      { panelLevels[i], 202, NO, PANEL, NO },",
      "      { 0, 101, NO, TEXTEDIT, NO },",
      "    };",
      "    if (selectFallbackPid(stack, 3) != 202) return 13 + (int)i;",
      "  }",
      "  // 8. Spoofed paths or non-full-display Dock bar must NOT be treated as pass-through.",
      '  if (isPassThroughOverlayCandidate(kCursorLevel, NO, "/tmp/WindowServer", NO, kCursorLevel, kDockLevel)) return 17;',
      "  if (isPassThroughOverlayCandidate(kDockLevel, NO, DOCK, NO, kCursorLevel, kDockLevel)) return 18;",
      "  if (isPassThroughOverlayCandidate(kDockLevel, NO, PANEL, YES, kCursorLevel, kDockLevel)) return 19;",
      "  // 9. Protected window at cursor level must NEVER be skipped, even if marked pass-through.",
      "  const RawWin protectedAtCursor[] = { { kCursorLevel, 500, YES, FLEETD, NO }, { 0, 101, NO, TEXTEDIT, NO } };",
      "  if (!checkStack(protectedAtCursor, 2, NO, &anyProt) || !anyProt) return 20;",
      "  const WindowAtPoint directProtectedPassThrough[] = { { kCursorLevel, YES, YES }, { 0, NO, NO } };",
      "  if (!hitListBlocksPoint(directProtectedPassThrough, 2, NO, kMenuLevel, &anyProt) || !anyProt) return 21;",
      '  puts("OK");',
      "  return 0;",
      "}",
    ].join("\n");

    const dir = mkdtempSync(join(tmpdir(), "fleetd-mac-hitlist-"));
    try {
      const cPath = join(dir, "hitlist.c");
      const binPath = join(dir, "hitlist");
      writeFileSync(cPath, harness, "utf8");
      execFileSync("cc", ["-x", "c", "-Wall", "-Wextra", "-Werror", cPath, "-o", binPath], {
        stdio: "pipe",
      });
      const out = execFileSync(binPath, [], { encoding: "utf8", timeout: 5000 }).trim();
      expect(out).toBe("OK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes held-input state and CGEventPost releases on a serial signal queue", () => {
    expect(helperSrc).toContain("pthread_mutex_t gHeldLock");
    expect(helperSrc).toContain("DISPATCH_QUEUE_SERIAL");
    expect(helperSrc).toContain("DISPATCH_SOURCE_TYPE_SIGNAL");
    expect(helperSrc).toContain("releaseAllHeldInputAndExit(YES, NULL, NULL)");
    expect(helperSrc).toContain("_exit(0)");
    expect(helperSrc).toContain("postUnicodeTypeChunk(buf, (UniCharCount)chunk)");
  });

  it("cannot exit on Stop between Unicode type keyDown and keyUp", () => {
    const heldStateStart = helperSrc.indexOf("typedef struct {\n  BOOL held;");
    const heldStateEnd = helperSrc.indexOf("static void initHeldState(void)");
    expect(heldStateStart).toBeGreaterThan(0);
    expect(heldStateEnd).toBeGreaterThan(heldStateStart);
    const heldState = helperSrc.slice(heldStateStart, heldStateEnd);
    const releaseFn = extractCFunction(helperSrc, "static void releaseAllHeldInputAndExit(");
    const typeChunkFn = extractCFunction(helperSrc, "static BOOL postUnicodeTypeChunk(");

    const harness = [
      "#include <stdbool.h>",
      "#include <stddef.h>",
      "#include <stdint.h>",
      "#include <stdio.h>",
      "#include <unistd.h>",
      "#include <pthread.h>",
      "#include <stdatomic.h>",
      "typedef int BOOL, CGKeyCode, CGEventFlags, CGEventRef;",
      "typedef uint16_t UniChar;",
      "typedef unsigned long UniCharCount;",
      "typedef struct { double x, y; } CGPoint;",
      "enum { NO = 0, YES = 1, kCGHIDEventTap = 0, kCGEventFlagMaskCommand = 1, kCGEventFlagMaskShift = 2, kCGEventFlagMaskAlternate = 4, kCGEventFlagMaskControl = 8 };",
      "#define CGEventCreateKeyboardEvent(src, kc, down) ((void)(src), (void)(kc), (down) ? 1 : 2)",
      "#define CGEventCreateMouseEvent(src, ty, pt, btn) ((void)(src), (void)(ty), (void)(pt), (void)(btn), 3)",
      "#define CGEventKeyboardSetUnicodeString(ev, len, buf) ((void)(ev), (void)(len), (void)(buf))",
      "#define CGEventSetFlags(ev, f) ((void)(ev), (void)(f))",
      "#define CFRelease(ev) ((void)(ev))",
      "#define mouseUpTypeForButton(b) (b)",
      "#define cgMouseButton(b) (b)",
      "#define modifierMaskForKeyCode(k) ((void)(k), 0)",
      "static atomic_bool gStopRequested = false;",
      "static pthread_mutex_t syncMu = PTHREAD_MUTEX_INITIALIZER;",
      "static pthread_cond_t downPostedCv = PTHREAD_COND_INITIALIZER;",
      "static int downPosted = 0;",
      "static void CGEventPost(int tap, int ev) {",
      "  (void)tap;",
      '  puts(ev == 1 ? "down" : "up");',
      "  fflush(stdout);",
      "  if (ev == 1) {",
      "    pthread_mutex_lock(&syncMu);",
      "    downPosted = 1;",
      "    pthread_cond_signal(&downPostedCv);",
      "    pthread_mutex_unlock(&syncMu);",
      "    usleep(50 * 1000);",
      "  }",
      "}",
      heldState,
      releaseFn,
      typeChunkFn,
      "static void *stopThread(void *arg) {",
      "  (void)arg;",
      "  pthread_mutex_lock(&syncMu);",
      "  while (!downPosted) pthread_cond_wait(&downPostedCv, &syncMu);",
      "  pthread_mutex_unlock(&syncMu);",
      "  atomic_store(&gStopRequested, true);",
      "  releaseAllHeldInputAndExit(YES, NULL, NULL);",
      "  return NULL;",
      "}",
      "int main(void) {",
      "  UniChar buf[2] = { 'h', 'i' };",
      "  // Pre-stopped: must post neither down nor up.",
      "  atomic_store(&gStopRequested, true);",
      "  if (postUnicodeTypeChunk(buf, 2)) return 2;",
      "  // Stop arriving right after down: must still post up before _exit(0).",
      "  atomic_store(&gStopRequested, false);",
      "  pthread_t t;",
      "  pthread_create(&t, NULL, stopThread, NULL);",
      "  postUnicodeTypeChunk(buf, 2);",
      "  pthread_join(t, NULL);",
      "  return 0;",
      "}",
    ].join("\n");

    const dir = mkdtempSync(join(tmpdir(), "fleetd-mac-type-stop-"));
    try {
      const cPath = join(dir, "type-stop.c");
      const binPath = join(dir, "type-stop");
      writeFileSync(cPath, harness, "utf8");
      execFileSync("cc", ["-x", "c", "-pthread", "-Wall", "-Wextra", "-Werror", cPath, "-o", binPath], {
        stdio: "pipe",
      });
      const out = execFileSync(binPath, [], { encoding: "utf8", timeout: 5000 }).trim().split(/\r?\n/u);
      expect(out).toEqual(["down", "up"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
