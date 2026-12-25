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

  it("keeps the option it found alive once the list it was found in is gone", () => {
    // Each look at an element's children makes new objects, held by their list alone.
    const harness = [
      "#include <stdio.h>",
      "#include <stdlib.h>",
      "#include <string.h>",
      "typedef int BOOL; typedef long CFIndex; typedef const char NSString;",
      "typedef struct Obj { int refs; const char *name; int secure; int n; struct Obj *items[4]; } Obj;",
      "typedef Obj *AXUIElementRef; typedef Obj *CFArrayRef; typedef Obj NSArray;",
      "static int gone;",
      "static Obj *make(const char *name, int secure) { Obj *o = calloc(1, sizeof *o); o->refs = 1; o->name = name; o->secure = secure; return o; }",
      "static Obj *CFRetain(Obj *o) { o->refs++; return o; }",
      '// What is let go of keeps its memory, renamed, so a use of it shows.',
      'static void CFRelease(Obj *o) { if (--o->refs > 0) return; gone++; o->name = "gone"; for (int i = 0; i < o->n; i++) CFRelease(o->items[i]); }',
      "#define CFBridgingRetain(list) (list)",
      "static CFIndex CFArrayGetCount(Obj *l) { return l->n; }",
      "static Obj *CFArrayGetValueAtIndex(Obj *l, CFIndex i) { return l->items[i]; }",
      "static NSArray *axCopyChildren(Obj *el) {",
      '  Obj *l = make("list", 0);',
      '  if (!strcmp(el->name, "Large")) { l->items[l->n++] = make("Password", 1); l->items[l->n++] = make("menu", 0); }',
      '  if (!strcmp(el->name, "menu")) { l->items[l->n++] = make("Small", 0); l->items[l->n++] = make("Large", 0); }',
      "  return l;",
      "}",
      "static BOOL axIsSecureElement(Obj *el) { return el->secure; }",
      "static BOOL axIsNamed(Obj *el, NSString *name) { return !strcmp(el->name, name); }",
      extractCFunction(helperSrc, "static AXUIElementRef copyDescendantNamed("),
      "int main(void) {",
      "  // A popup whose value is the option asked for: the option in its menu is the match, not the popup.",
      '  Obj *popup = make("Large", 0);',
      '  Obj *found = copyDescendantNamed(popup, "Large", 4);',
      '  if (!found || found == popup || strcmp(found->name, "Large") || found->refs != 1) return 1;',
      '  if (copyDescendantNamed(popup, "Password", 4) || copyDescendantNamed(popup, "Huge", 4)) return 2;',
      '  if (copyDescendantNamed(popup, "Large", 1)) return 3;',
      '  if (popup->refs != 1 || !gone) return 4;',
      '  puts("OK");',
      "  return 0;",
      "}",
    ].join("\n");
    const dir = mkdtempSync(join(tmpdir(), "fleetd-mac-choose-"));
    try {
      const cPath = join(dir, "choose.c");
      const binPath = join(dir, "choose");
      writeFileSync(cPath, harness, "utf8");
      execFileSync("cc", ["-x", "c", "-Wall", "-Wextra", "-Werror", cPath, "-o", binPath], { stdio: "pipe" });
      expect(execFileSync(binPath, [], { encoding: "utf8", timeout: 5000 }).trim()).toBe("OK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds a page's menu beside the page as in Chrome, or further up as in Safari", () => {
    const harness = [
      "#include <stdio.h>",
      "typedef struct Obj { int refs; struct Obj *parent; struct Obj *menu; } Obj;",
      "typedef Obj *AXUIElementRef;",
      "static Obj *CFRetain(Obj *o) { o->refs++; return o; }",
      "static void CFRelease(Obj *o) { o->refs--; }",
      "static Obj *copyParent(Obj *el) { return el->parent ? CFRetain(el->parent) : NULL; }",
      "static Obj *copyMenuIn(Obj *el) { return el->menu ? CFRetain(el->menu) : NULL; }",
      extractCFunction(helperSrc, "static AXUIElementRef copyMenuFrom("),
      "int main(void) {",
      "  Obj menu = {1, NULL, NULL}, window = {1, NULL, NULL}, tabs = {1, &window, NULL}, group = {1, &tabs, NULL}, scroll = {1, &group, NULL};",
      "  if (copyMenuFrom(&scroll)) return 1;",
      "  Obj *places[] = {&scroll, &tabs};",
      "  for (int i = 0; i < 2; i++) {",
      "    places[i]->menu = &menu;",
      "    if (copyMenuFrom(&scroll) != &menu) return 2;",
      "    places[i]->menu = NULL;",
      "  }",
      "  if (menu.refs != 3 || window.refs != 1 || tabs.refs != 1 || group.refs != 1 || scroll.refs != 1) return 3;",
      '  puts("OK");',
      "  return 0;",
      "}",
    ].join("\n");
    const dir = mkdtempSync(join(tmpdir(), "fleetd-mac-menu-"));
    try {
      const cPath = join(dir, "menu.c");
      const binPath = join(dir, "menu");
      writeFileSync(cPath, harness, "utf8");
      execFileSync("cc", ["-x", "c", "-Wall", "-Wextra", "-Werror", cPath, "-o", binPath], { stdio: "pipe" });
      expect(execFileSync(binPath, [], { encoding: "utf8", timeout: 5000 }).trim()).toBe("OK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for a browser's page at the first look, and for a page's menu to close after a choice", () => {
    const tree = extractCFunction(helperSrc, "static NSDictionary *cmdTree(");
    const looks = /for \(int i = 0; i < (\d+) && awaitPage && !treeHasWebArea\(tree\)[^{]*\{\s*usleep\((\d+) \* 1000\);/u.exec(tree);
    // Chrome shows its page a good two seconds after it is first asked.
    expect(Number(looks?.[1]) * Number(looks?.[2])).toBeGreaterThanOrEqual(3000);
    const act = extractCFunction(helperSrc, "static NSDictionary *cmdAct(");
    expect(act).toContain("copyDescendantNamed(menu ?: el, option, 4)");
    expect(act.indexOf("menu = awaitMenuFrom(holder, NO);")).toBeGreaterThan(act.indexOf("AXUIElementPerformAction(match, kAXPressAction)"));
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
