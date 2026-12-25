// Universal macOS helper executable (arm64 + x86_64) for personal-computer screen and app control.
// Shipped inside fleetd.app/Contents/Helpers/fleetd-mac-screen, signed with the app's Developer ID and hardened
// runtime, and spawned as a stdio NDJSON child of the personal-computer runtime (never shared with the agents' Mac).
//
// Security invariants enforced unconditionally in native code:
// - Never reads the value of, exposes refs for, or acts on AXSecureTextField elements (by role or subrole).
// - Refuses every screen, accessibility, and input operation while the Mac's screen is locked or off-console.
// - Refuses interacting with fleetd's own app/helpers and system login, lock, screen saver, and auth prompt processes,
//   and excludes their windows from whole-screen captures.
// - Tracks every held mouse button and keyboard key/modifier under a mutex and releases all of them on release_all,
//   Stop, SIGTERM/SIGINT (from an off-main-thread GCD signal source even while a slow call is in flight), or stdin EOF.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <dlfcn.h>
#include <libproc.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static atomic_bool gStopRequested = false;
static dispatch_queue_t gSignalQueue = NULL;
static dispatch_source_t gSigTermSource = NULL;
static dispatch_source_t gSigIntSource = NULL;
static pid_t gSelfAppPid = 0;
static NSString *gSelfBundleId = nil;

static BOOL topmostWindowAtPoint(CGPoint pt, pid_t filterPid, pid_t *outPid, NSString **outTitle);

// ---------------------------------------------------------------------------
// Protected processes, lock screen, and secure-field guards
// ---------------------------------------------------------------------------

static void initSelfProtection(void) {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    const char *pidEnv = getenv("FLEETD_SELF_PID");
    if (pidEnv && pidEnv[0] != '\0') {
      long parsed = strtol(pidEnv, NULL, 10);
      if (parsed > 0 && parsed <= INT_MAX) {
        gSelfAppPid = (pid_t)parsed;
      }
    }
    const char *bundleEnv = getenv("FLEETD_SELF_BUNDLE_ID");
    if (bundleEnv && bundleEnv[0] != '\0') {
      gSelfBundleId = [NSString stringWithUTF8String:bundleEnv];
    }
  });
}

static BOOL isSystemProtectedBundleId(NSString *bundleId) {
  if (bundleId.length == 0) return NO;
  static NSSet<NSString *> *systemProtectedIds = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    systemProtectedIds = [NSSet setWithArray:@[
      @"com.apple.loginwindow",
      @"com.apple.ScreenSaver.Engine",
      @"com.apple.SecurityAgent",
      @"com.apple.CoreServicesUIAgent",
      @"com.apple.LocalAuthentication.UIAgent",
      @"com.apple.UserNotificationCenter",
      @"com.apple.keychainaccess",
    ]];
  });
  if ([systemProtectedIds containsObject:bundleId]) return YES;
  if ([bundleId hasPrefix:@"com.apple.ScreenSaver"]) return YES;
  return NO;
}

static BOOL isSelfBundleId(NSString *bundleId) {
  initSelfProtection();
  if (bundleId.length == 0) return NO;
  if ([bundleId isEqualToString:@"sh.fleetd.app"]) return YES;
  if ([bundleId hasPrefix:@"sh.fleetd.app."]) return YES;
  if (gSelfBundleId.length > 0) {
    if ([bundleId isEqualToString:gSelfBundleId]) return YES;
    if ([bundleId hasPrefix:[gSelfBundleId stringByAppendingString:@"."]]) return YES;
  }
  return NO;
}

static BOOL isProtectedBundleId(NSString *bundleId) {
  return isSystemProtectedBundleId(bundleId) || isSelfBundleId(bundleId);
}

static BOOL pidBelongsToSelfTree(pid_t pid) {
  initSelfProtection();
  if (pid <= 0) return NO;
  if (pid == getpid() || pid == getppid()) return YES;
  if (gSelfAppPid > 0) {
    if (pid == gSelfAppPid) return YES;
    pid_t cur = pid;
    for (int hop = 0; hop < 8 && cur > 1; hop++) {
      struct proc_bsdinfo bsd;
      int sz = proc_pidinfo(cur, PROC_PIDTBSDINFO, 0, &bsd, (int)sizeof(bsd));
      if (sz != (int)sizeof(bsd)) break;
      pid_t parent = (pid_t)bsd.pbi_ppid;
      if (parent == gSelfAppPid) return YES;
      if (parent <= 1 || parent == cur) break;
      cur = parent;
    }
  }
  return NO;
}

static BOOL isProtectedPid(pid_t pid) {
  if (pid <= 0) return NO;
  if (pidBelongsToSelfTree(pid)) return YES;
  NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
  if (app && isProtectedBundleId(app.bundleIdentifier)) return YES;
  char pathBuf[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(pid, pathBuf, sizeof(pathBuf)) > 0) {
    if (strstr(pathBuf, "/fleetd.app/") != NULL || strstr(pathBuf, "/Fleetd.app/") != NULL) {
      return YES;
    }
  }
  return NO;
}

static BOOL isProtectedApp(NSRunningApplication *app) {
  if (!app) return NO;
  return isProtectedBundleId(app.bundleIdentifier) || isProtectedPid(app.processIdentifier);
}

static BOOL isScreenLocked(void) {
  CFDictionaryRef dictRef = CGSessionCopyCurrentDictionary();
  if (!dictRef) return NO;
  NSDictionary *dict = CFBridgingRelease(dictRef);
  NSNumber *locked = dict[@"CGSSessionScreenIsLocked"];
  if (locked != nil && locked.boolValue) return YES;
  NSNumber *onConsole = dict[(__bridge NSString *)kCGSessionOnConsoleKey];
  if (onConsole != nil && !onConsole.boolValue) return YES;
  return NO;
}

static NSString *axCopyString(AXUIElementRef el, CFStringRef attr) {
  if (!el) return nil;
  CFTypeRef val = NULL;
  if (AXUIElementCopyAttributeValue(el, attr, &val) != kAXErrorSuccess || !val) return nil;
  id obj = CFBridgingRelease(val);
  if ([obj isKindOfClass:[NSString class]]) return (NSString *)obj;
  return nil;
}

static BOOL axIsSecureElement(AXUIElementRef el) {
  if (!el) return NO;
  NSString *role = axCopyString(el, kAXRoleAttribute);
  NSString *subrole = axCopyString(el, kAXSubroleAttribute);
  if (role && [role rangeOfString:@"SecureTextField" options:NSCaseInsensitiveSearch].location != NSNotFound) return YES;
  if (subrole && [subrole rangeOfString:@"SecureTextField" options:NSCaseInsensitiveSearch].location != NSNotFound) return YES;
  return NO;
}

static BOOL axIsSecureOrInsideSecure(AXUIElementRef el) {
  if (!el) return NO;
  if (axIsSecureElement(el)) return YES;
  AXUIElementRef cur = el;
  CFRetain(cur);
  for (int depth = 0; depth < 6; depth++) {
    CFTypeRef parentRef = NULL;
    if (AXUIElementCopyAttributeValue(cur, kAXParentAttribute, &parentRef) != kAXErrorSuccess || !parentRef) {
      CFRelease(cur);
      return NO;
    }
    CFRelease(cur);
    if (CFGetTypeID(parentRef) != AXUIElementGetTypeID()) {
      CFRelease(parentRef);
      return NO;
    }
    cur = (AXUIElementRef)parentRef;
    if (axIsSecureElement(cur)) {
      CFRelease(cur);
      return YES;
    }
  }
  CFRelease(cur);
  return NO;
}

static BOOL axElementBelongsToProtectedApp(AXUIElementRef el) {
  if (!el) return NO;
  pid_t pid = 0;
  if (AXUIElementGetPid(el, &pid) == kAXErrorSuccess && pid > 0) {
    return isProtectedPid(pid);
  }
  return NO;
}

static void pumpMainRunLoop(void) {
  // NSWorkspace relies on main-thread RunLoop notifications to refresh runningApplications/frontmostApplication.
  for (int i = 0; i < 64; i++) {
    CFRunLoopRunResult r = CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0, true);
    if (r != kCFRunLoopRunHandledSource) break;
  }
}

static NSRunningApplication *liveFrontmostApp(void) {
  AXUIElementRef sys = AXUIElementCreateSystemWide();
  if (sys) {
    CFTypeRef focusedAppRef = NULL;
    if (AXUIElementCopyAttributeValue(sys, kAXFocusedApplicationAttribute, &focusedAppRef) == kAXErrorSuccess && focusedAppRef) {
      pid_t pid = 0;
      BOOL gotPid = (CFGetTypeID(focusedAppRef) == AXUIElementGetTypeID() &&
                     AXUIElementGetPid((AXUIElementRef)focusedAppRef, &pid) == kAXErrorSuccess &&
                     pid > 0);
      CFRelease(focusedAppRef);
      CFRelease(sys);
      if (gotPid) {
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (app && !app.terminated) return app;
      }
    } else {
      CFRelease(sys);
    }
  }
  return NSWorkspace.sharedWorkspace.frontmostApplication;
}

static BOOL frontmostAppIsSystemProtected(void) {
  NSRunningApplication *front = liveFrontmostApp();
  if (!front) return NO;
  return isSystemProtectedBundleId(front.bundleIdentifier);
}

static BOOL frontmostAppIsProtected(void) {
  NSRunningApplication *front = liveFrontmostApp();
  if (!front) return NO;
  return isProtectedApp(front);
}

static BOOL focusedElementIsSecure(void) {
  AXUIElementRef sys = AXUIElementCreateSystemWide();
  if (!sys) return NO;
  CFTypeRef focusedRef = NULL;
  AXError err = AXUIElementCopyAttributeValue(sys, kAXFocusedUIElementAttribute, &focusedRef);
  CFRelease(sys);
  if (err != kAXErrorSuccess || !focusedRef) return NO;
  BOOL secure = NO;
  if (CFGetTypeID(focusedRef) == AXUIElementGetTypeID()) {
    AXUIElementRef el = (AXUIElementRef)focusedRef;
    secure = axIsSecureOrInsideSecure(el) || axElementBelongsToProtectedApp(el);
  }
  CFRelease(focusedRef);
  return secure;
}

typedef struct {
  int layer;
  BOOL isProtected;
  BOOL isPassThroughOverlay;
} WindowAtPoint;

static BOOL hitListBlocksPoint(
  const WindowAtPoint *windows,
  size_t count,
  BOOL frontProtected,
  int mainMenuWindowLevel,
  BOOL *outAnyProtected
) {
  if (outAnyProtected) *outAnyProtected = NO;
  BOOL checkedTop = NO;
  BOOL blocked = NO;
  for (size_t i = 0; i < count; i++) {
    int layer = windows[i].layer;
    BOOL isProtected = windows[i].isProtected;
    if (layer < 0) continue;
    if (isProtected && outAnyProtected) *outAnyProtected = YES;
    if (!isProtected && windows[i].isPassThroughOverlay) continue;
    if (!checkedTop) {
      checkedTop = YES;
      if (isProtected) blocked = YES;
      // When a protected app (e.g. fleetd) is frontmost, the top menu bar belongs to it.
      if (frontProtected && layer >= mainMenuWindowLevel) blocked = YES;
    }
    // Always protect any protected window above the normal app layer (floating/auth sheets,
    // fleetd's popover, tray/status icon, or popup menus), even if another window sits above it.
    if (layer > 0 && isProtected) {
      blocked = YES;
    }
  }
  return blocked;
}

static BOOL isWindowServerExecutablePath(const char *path) {
  if (!path || path[0] == '\0') return NO;
  return strcmp(path, "/System/Library/PrivateFrameworks/SkyLight.framework/Versions/A/Resources/WindowServer") == 0 ||
         strcmp(path, "/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer") == 0 ||
         strcmp(path, "/System/Library/Frameworks/ApplicationServices.framework/Versions/A/Frameworks/CoreGraphics.framework/Versions/A/Resources/WindowServer") == 0 ||
         strcmp(path, "/System/Library/Frameworks/ApplicationServices.framework/Frameworks/CoreGraphics.framework/Resources/WindowServer") == 0;
}

static BOOL isDockExecutablePath(const char *path) {
  if (!path || path[0] == '\0') return NO;
  return strcmp(path, "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock") == 0;
}

static BOOL isPassThroughOverlayCandidate(
  int layer,
  BOOL isProtected,
  const char *execPath,
  BOOL coversFullDisplay,
  int cursorWindowLevel,
  int dockWindowLevel
) {
  if (isProtected || !execPath || execPath[0] == '\0') return NO;
  // Window Server's cursor sprite and status indicator live at kCGCursorWindowLevel and never
  // intercept clicks. Restrict to WindowServer itself so interactive panels from other apps at
  // cursor/maximum level are never skipped.
  if (layer >= cursorWindowLevel) {
    return isWindowServerExecutablePath(execPath);
  }
  // On macOS 27, Dock owns a full-screen alpha-1 transparent window at kCGDockWindowLevel (20)
  // above every normal app window. Skip only that full-display Dock overlay so interactive
  // floating panels and popup menus from other apps are still respected.
  if (layer == dockWindowLevel && coversFullDisplay) {
    return isDockExecutablePath(execPath);
  }
  return NO;
}

static BOOL isPassThroughSystemOverlay(int layer, pid_t pid, BOOL isProtected, CGRect rect) {
  if (isProtected || pid <= 0) return NO;
  if (layer < kCGCursorWindowLevel && layer != kCGDockWindowLevel) return NO;
  char pathBuf[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(pid, pathBuf, sizeof(pathBuf)) <= 0) return NO;
  BOOL coversFullDisplay = NO;
  if (layer == kCGDockWindowLevel && isDockExecutablePath(pathBuf)) {
    CGDirectDisplayID disp = 0;
    uint32_t dispCount = 0;
    CGPoint center = CGPointMake(CGRectGetMidX(rect), CGRectGetMidY(rect));
    if (CGGetDisplaysWithPoint(center, 1, &disp, &dispCount) == kCGErrorSuccess && dispCount > 0) {
      CGRect dispBounds = CGDisplayBounds(disp);
      coversFullDisplay = (rect.size.width >= dispBounds.size.width - 1.0 &&
                           rect.size.height >= dispBounds.size.height - 1.0);
    }
  }
  return isPassThroughOverlayCandidate(
    layer,
    isProtected,
    pathBuf,
    coversFullDisplay,
    kCGCursorWindowLevel,
    kCGDockWindowLevel
  );
}

static BOOL pointHitsProtectedWindowOrMenuBar(CGPoint pt, BOOL *outAnyProtected) {
  if (outAnyProtected) *outAnyProtected = NO;
  CFArrayRef winInfosRef = CGWindowListCopyWindowInfo(
    kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
    kCGNullWindowID
  );
  if (!winInfosRef) {
    if (outAnyProtected) *outAnyProtected = YES;
    return YES;
  }
  NSArray *winInfos = CFBridgingRelease(winInfosRef);
  BOOL frontProtected = frontmostAppIsProtected();
  WindowAtPoint stackWindows[64];
  WindowAtPoint *windows = stackWindows;
  size_t cap = 64;
  size_t count = 0;
  for (NSDictionary *info in winInfos) {
    NSNumber *layerNum = info[(id)kCGWindowLayer];
    int layer = layerNum ? layerNum.intValue : 0;
    if (layer < 0) continue;
    NSNumber *alphaNum = info[(id)kCGWindowAlpha];
    if (alphaNum && alphaNum.doubleValue <= 0.0) continue;
    NSDictionary *boundsDict = info[(id)kCGWindowBounds];
    if (![boundsDict isKindOfClass:[NSDictionary class]]) continue;
    CGRect rect = CGRectZero;
    if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect)) continue;
    if (!CGRectContainsPoint(rect, pt)) continue;
    NSNumber *pidNum = info[(id)kCGWindowOwnerPID];
    pid_t pid = pidNum ? (pid_t)pidNum.intValue : 0;
    if (count == cap) {
      size_t nextCap = cap * 2;
      WindowAtPoint *grown = (WindowAtPoint *)malloc(nextCap * sizeof(WindowAtPoint));
      if (!grown) {
        if (windows != stackWindows) free(windows);
        if (outAnyProtected) *outAnyProtected = YES;
        return YES;
      }
      memcpy(grown, windows, count * sizeof(WindowAtPoint));
      if (windows != stackWindows) free(windows);
      windows = grown;
      cap = nextCap;
    }
    BOOL isProt = (pid > 0 && isProtectedPid(pid));
    windows[count].layer = layer;
    windows[count].isProtected = isProt;
    windows[count].isPassThroughOverlay = isPassThroughSystemOverlay(layer, pid, isProt, rect);
    count += 1;
  }
  BOOL blocked = hitListBlocksPoint(windows, count, frontProtected, kCGMainMenuWindowLevel, outAnyProtected);
  if (windows != stackWindows) free(windows);
  return blocked;
}

static BOOL axElementIsMenuBarOrMenu(AXUIElementRef el) {
  if (!el) return NO;
  NSString *role = axCopyString(el, kAXRoleAttribute);
  if (!role) return NO;
  return [role isEqualToString:@"AXMenuBar"] ||
         [role isEqualToString:@"AXMenuBarItem"] ||
         [role isEqualToString:@"AXMenu"] ||
         [role isEqualToString:@"AXMenuItem"];
}

static BOOL elementAtPointIsProtectedOrSecure(double x, double y, BOOL *outIsSecure) {
  if (outIsSecure) *outIsSecure = NO;
  // Always check on-screen windows and menu/status bar first so AX hit-test failures or click-throughs
  // over fleetd, fleetd's menu bar / tray icon, or system auth prompts fail closed.
  BOOL anyProtectedWindow = NO;
  if (pointHitsProtectedWindowOrMenuBar(CGPointMake(x, y), &anyProtectedWindow)) {
    return YES;
  }
  AXUIElementRef sys = AXUIElementCreateSystemWide();
  if (!sys) return anyProtectedWindow;
  AXUIElementRef hit = NULL;
  AXError err = AXUIElementCopyElementAtPosition(sys, (float)x, (float)y, &hit);
  CFRelease(sys);
  if (err != kAXErrorSuccess || !hit) return anyProtectedWindow;
  BOOL secure = axIsSecureOrInsideSecure(hit);
  BOOL protectedApp = axElementBelongsToProtectedApp(hit) ||
                      (frontmostAppIsProtected() && axElementIsMenuBarOrMenu(hit));
  CFRelease(hit);
  if (secure && outIsSecure) *outIsSecure = YES;
  return secure || protectedApp;
}

// ---------------------------------------------------------------------------
// Held input tracking and unconditional release (thread-safe for off-main signal release)
// ---------------------------------------------------------------------------

typedef struct {
  BOOL held;
  CGPoint pos;
} HeldButton;

static pthread_mutex_t gHeldLock = PTHREAD_MUTEX_INITIALIZER;
static HeldButton gHeldButtons[3] = { { NO, {0, 0} }, { NO, {0, 0} }, { NO, {0, 0} } };
static CGKeyCode gHeldKeyCodes[64];
static int gHeldKeyCount = 0;
static CGEventFlags gHeldModifiers = 0;

static void initHeldState(void) {
  // Static mutex and fixed C array require no dynamic initialization.
}

static CGEventFlags modifierMaskForKeyCode(CGKeyCode kc) {
  switch (kc) {
    case 55: return kCGEventFlagMaskCommand;
    case 56: return kCGEventFlagMaskShift;
    case 58: return kCGEventFlagMaskAlternate;
    case 59: return kCGEventFlagMaskControl;
    default: return 0;
  }
}

static BOOL heldKeyContainsLocked(CGKeyCode kc) {
  for (int i = 0; i < gHeldKeyCount; i++) {
    if (gHeldKeyCodes[i] == kc) return YES;
  }
  return NO;
}

static void heldKeyAddLocked(CGKeyCode kc) {
  if (heldKeyContainsLocked(kc)) return;
  if (gHeldKeyCount < 64) {
    gHeldKeyCodes[gHeldKeyCount++] = kc;
  }
}

static void heldKeyRemoveLocked(CGKeyCode kc) {
  for (int i = 0; i < gHeldKeyCount; i++) {
    if (gHeldKeyCodes[i] == kc) {
      gHeldKeyCodes[i] = gHeldKeyCodes[gHeldKeyCount - 1];
      gHeldKeyCount--;
      return;
    }
  }
}

static CGEventFlags heldModifierFlagsLocked(void) {
  CGEventFlags flags = 0;
  for (int i = 0; i < gHeldKeyCount; i++) {
    flags |= modifierMaskForKeyCode(gHeldKeyCodes[i]);
  }
  return flags;
}

static BOOL hasAnyHeldInput(void) {
  pthread_mutex_lock(&gHeldLock);
  BOOL any = (gHeldKeyCount > 0 || gHeldModifiers != 0);
  for (int b = 0; b < 3 && !any; b++) {
    if (gHeldButtons[b].held) any = YES;
  }
  pthread_mutex_unlock(&gHeldLock);
  return any;
}

static void applyHeldEventFlagsLocked(CGEventRef ev, CGEventFlags extra) {
  if (!ev) return;
  CGEventFlags flags = gHeldModifiers | heldModifierFlagsLocked() | extra;
  if (flags != 0) {
    CGEventSetFlags(ev, flags);
  }
}

static void applyHeldEventFlags(CGEventRef ev, CGEventFlags extra) {
  if (!ev) return;
  pthread_mutex_lock(&gHeldLock);
  applyHeldEventFlagsLocked(ev, extra);
  pthread_mutex_unlock(&gHeldLock);
}

static CGEventType mouseDownTypeForButton(int btn) {
  if (btn == 1) return kCGEventRightMouseDown;
  if (btn == 2) return kCGEventOtherMouseDown;
  return kCGEventLeftMouseDown;
}

static CGEventType mouseUpTypeForButton(int btn) {
  if (btn == 1) return kCGEventRightMouseUp;
  if (btn == 2) return kCGEventOtherMouseUp;
  return kCGEventLeftMouseUp;
}

static CGEventType mouseDragTypeForButton(int btn) {
  if (btn == 1) return kCGEventRightMouseDragged;
  if (btn == 2) return kCGEventOtherMouseDragged;
  return kCGEventLeftMouseDragged;
}

static CGMouseButton cgMouseButton(int btn) {
  if (btn == 1) return kCGMouseButtonRight;
  if (btn == 2) return kCGMouseButtonCenter;
  return kCGMouseButtonLeft;
}

static int parseMouseButton(NSString *name) {
  if (!name || name.length == 0 || [name isEqualToString:@"left"]) return 0;
  if ([name isEqualToString:@"right"]) return 1;
  if ([name isEqualToString:@"middle"]) return 2;
  return -1;
}

// Pure C / CoreGraphics release safe to call from an off-main-thread GCD signal source even while the
// main thread is blocked inside ScreenCaptureKit or an Accessibility call.
// Holds gHeldLock across every CGEventPost and state clear so neither thread can exit with
// outstanding mouse-up or key-up events.
static void releaseAllHeldInputAndExit(BOOL shouldExit, int *outButtons, int *outKeys) {
  int releasedButtons = 0;
  int releasedKeys = 0;

  pthread_mutex_lock(&gHeldLock);
  for (int b = 0; b < 3; b++) {
    if (gHeldButtons[b].held) {
      CGEventRef up = CGEventCreateMouseEvent(NULL, mouseUpTypeForButton(b), gHeldButtons[b].pos, cgMouseButton(b));
      if (up) {
        CGEventPost(kCGHIDEventTap, up);
        CFRelease(up);
      }
      gHeldButtons[b].held = NO;
      releasedButtons++;
    }
  }

  CGEventFlags releasedModMask = 0;
  for (int i = 0; i < gHeldKeyCount; i++) {
    CGKeyCode kc = gHeldKeyCodes[i];
    releasedModMask |= modifierMaskForKeyCode(kc);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL, kc, false);
    if (up) {
      CGEventSetFlags(up, 0);
      CGEventPost(kCGHIDEventTap, up);
      CFRelease(up);
    }
    releasedKeys++;
  }
  gHeldKeyCount = 0;

  if (gHeldModifiers != 0) {
    // Post keyUp for any held modifier flags not already released above (Command=55, Shift=56, Option=58, Control=59).
    const struct { CGEventFlags flag; CGKeyCode code; } modList[] = {
      { kCGEventFlagMaskCommand, 55 },
      { kCGEventFlagMaskShift, 56 },
      { kCGEventFlagMaskAlternate, 58 },
      { kCGEventFlagMaskControl, 59 },
    };
    CGEventFlags remainingMods = gHeldModifiers & ~releasedModMask;
    for (size_t i = 0; i < sizeof(modList) / sizeof(modList[0]); i++) {
      if (remainingMods & modList[i].flag) {
        CGEventRef up = CGEventCreateKeyboardEvent(NULL, modList[i].code, false);
        if (up) {
          CGEventSetFlags(up, 0);
          CGEventPost(kCGHIDEventTap, up);
          CFRelease(up);
        }
        releasedKeys++;
      }
    }
    gHeldModifiers = 0;
  }

  if (outButtons) *outButtons = releasedButtons;
  if (outKeys) *outKeys = releasedKeys;

  if (shouldExit) {
    // Exit while still holding gHeldLock so the main thread cannot race past its own cleanup exit.
    _exit(0);
  }
  pthread_mutex_unlock(&gHeldLock);
}

// Posts one Unicode typing keyDown+keyUp pair atomically under gHeldLock so a concurrent SIGTERM
// cleanup cannot exit the helper between down and up and leave a key held.
static BOOL postUnicodeTypeChunk(const UniChar *buf, UniCharCount chunk) {
  CGEventRef down = CGEventCreateKeyboardEvent(NULL, 0, true);
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
  pthread_mutex_lock(&gHeldLock);
  if (atomic_load(&gStopRequested)) {
    pthread_mutex_unlock(&gHeldLock);
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return NO;
  }
  if (down) {
    CGEventKeyboardSetUnicodeString(down, chunk, buf);
    CGEventPost(kCGHIDEventTap, down);
    CFRelease(down);
  }
  if (up) {
    CGEventKeyboardSetUnicodeString(up, chunk, buf);
    CGEventPost(kCGHIDEventTap, up);
    CFRelease(up);
  }
  pthread_mutex_unlock(&gHeldLock);
  return YES;
}

static NSDictionary *releaseAllHeldInput(void) {
  int releasedButtons = 0;
  int releasedKeys = 0;
  releaseAllHeldInputAndExit(NO, &releasedButtons, &releasedKeys);
  return @{
    @"ok": @YES,
    @"releasedButtons": @(releasedButtons),
    @"releasedKeys": @(releasedKeys),
  };
}

// ---------------------------------------------------------------------------
// Live AX snapshot ref cache (bounded to last 4 snapshots)
// ---------------------------------------------------------------------------

@interface RefSnapshot : NSObject
@property (nonatomic, copy) NSString *snapshotId;
@property (nonatomic, strong) NSMutableDictionary<NSString *, id> *elements; // NSString -> (__bridge id)AXUIElementRef
@end

@implementation RefSnapshot
- (instancetype)initWithId:(NSString *)sid {
  self = [super init];
  if (self) {
    _snapshotId = [sid copy];
    _elements = [NSMutableDictionary dictionary];
  }
  return self;
}
@end

static NSMutableArray<RefSnapshot *> *gSnapshots = nil;
static NSInteger gSnapshotSeq = 0;
static NSString *gProcessPrefix = nil;

static RefSnapshot *createSnapshot(void) {
  if (!gSnapshots) gSnapshots = [NSMutableArray array];
  if (!gProcessPrefix) {
    gProcessPrefix = [NSString stringWithFormat:@"%06x", (unsigned int)(arc4random() & 0xFFFFFF)];
  }
  gSnapshotSeq++;
  NSString *sid = [NSString stringWithFormat:@"s%@_%ld", gProcessPrefix, (long)gSnapshotSeq];
  RefSnapshot *snap = [[RefSnapshot alloc] initWithId:sid];
  [gSnapshots addObject:snap];
  while (gSnapshots.count > 4) {
    [gSnapshots removeObjectAtIndex:0];
  }
  return snap;
}

static AXUIElementRef lookupRef(NSString *ref) {
  if (!ref || !gSnapshots) return NULL;
  for (NSInteger i = (NSInteger)gSnapshots.count - 1; i >= 0; i--) {
    id obj = gSnapshots[i].elements[ref];
    if (obj) return (__bridge AXUIElementRef)obj;
  }
  return NULL;
}

// ---------------------------------------------------------------------------
// App discovery and AX helpers
// ---------------------------------------------------------------------------

static NSArray<NSRunningApplication *> *liveRunningApps(void) {
  pumpMainRunLoop();
  NSMutableDictionary<NSNumber *, NSRunningApplication *> *byPid = [NSMutableDictionary dictionary];

  for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
    if (app.terminated || app.processIdentifier <= 0) continue;
    byPid[@(app.processIdentifier)] = app;
  }

  NSRunningApplication *front = liveFrontmostApp();
  if (front && !front.terminated && front.processIdentifier > 0) {
    byPid[@(front.processIdentifier)] = front;
  }

  // Supplement with live WindowServer window owners so apps launched after this helper started
  // are visible immediately even if LaunchServices hasn't delivered an NSWorkspace notification yet.
  CFArrayRef winInfosRef = CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID);
  if (winInfosRef) {
    NSArray *winInfos = CFBridgingRelease(winInfosRef);
    for (NSDictionary *info in winInfos) {
      NSNumber *pidNum = info[(id)kCGWindowOwnerPID];
      if (!pidNum) continue;
      pid_t pid = (pid_t)pidNum.intValue;
      if (pid <= 0 || byPid[@(pid)]) continue;
      NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
      if (app && !app.terminated) {
        byPid[@(pid)] = app;
      }
    }
  }

  // Also scan live PIDs so apps without windows yet (or freshly launched from Cryptexes) are never missed.
  int est = proc_listallpids(NULL, 0);
  if (est > 0) {
    size_t cap = (size_t)est + 64;
    pid_t *pids = (pid_t *)calloc(cap, sizeof(pid_t));
    if (pids) {
      int n = proc_listallpids(pids, (int)(cap * sizeof(pid_t)));
      for (int i = 0; i < n && (size_t)i < cap; i++) {
        pid_t pid = pids[i];
        if (pid <= 0 || byPid[@(pid)]) continue;
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (app && !app.terminated) {
          byPid[@(pid)] = app;
        }
      }
      free(pids);
    }
  }

  return byPid.allValues;
}

static NSString *focusedWindowTitleForApp(NSRunningApplication *app) {
  if (!app || app.processIdentifier <= 0) return nil;
  AXUIElementRef appEl = AXUIElementCreateApplication(app.processIdentifier);
  if (!appEl) return nil;
  NSString *title = nil;
  CFTypeRef focusedWin = NULL;
  if (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &focusedWin) == kAXErrorSuccess && focusedWin) {
    if (CFGetTypeID(focusedWin) == AXUIElementGetTypeID()) {
      title = axCopyString((AXUIElementRef)focusedWin, kAXTitleAttribute);
    }
    CFRelease(focusedWin);
  }
  CFRelease(appEl);
  return title;
}

static NSString *axWindowTitleForElement(AXUIElementRef el) {
  if (!el) return nil;
  NSString *role = axCopyString(el, kAXRoleAttribute);
  if ([role isEqualToString:@"AXWindow"] || [role isEqualToString:@"AXSheet"] || [role isEqualToString:@"AXDialog"]) {
    return axCopyString(el, kAXTitleAttribute);
  }
  CFTypeRef winRef = NULL;
  if (AXUIElementCopyAttributeValue(el, kAXWindowAttribute, &winRef) == kAXErrorSuccess && winRef) {
    NSString *title = nil;
    if (CFGetTypeID(winRef) == AXUIElementGetTypeID()) {
      title = axCopyString((AXUIElementRef)winRef, kAXTitleAttribute);
    }
    CFRelease(winRef);
    if (title) return title;
  }
  AXUIElementRef cur = el;
  CFRetain(cur);
  for (int depth = 0; depth < 12; depth++) {
    CFTypeRef parentRef = NULL;
    if (AXUIElementCopyAttributeValue(cur, kAXParentAttribute, &parentRef) != kAXErrorSuccess || !parentRef) {
      CFRelease(cur);
      return nil;
    }
    CFRelease(cur);
    if (CFGetTypeID(parentRef) != AXUIElementGetTypeID()) {
      CFRelease(parentRef);
      return nil;
    }
    cur = (AXUIElementRef)parentRef;
    NSString *r = axCopyString(cur, kAXRoleAttribute);
    if ([r isEqualToString:@"AXWindow"] || [r isEqualToString:@"AXSheet"] || [r isEqualToString:@"AXDialog"]) {
      NSString *title = axCopyString(cur, kAXTitleAttribute);
      CFRelease(cur);
      return title;
    }
  }
  CFRelease(cur);
  return nil;
}

static BOOL topmostWindowAtPoint(CGPoint pt, pid_t filterPid, pid_t *outPid, NSString **outTitle) {
  if (outPid) *outPid = 0;
  if (outTitle) *outTitle = nil;
  CFArrayRef winInfosRef = CGWindowListCopyWindowInfo(
    kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
    kCGNullWindowID
  );
  if (!winInfosRef) return NO;
  NSArray *winInfos = CFBridgingRelease(winInfosRef);
  for (NSDictionary *info in winInfos) {
    NSNumber *layerNum = info[(id)kCGWindowLayer];
    int layer = layerNum ? layerNum.intValue : 0;
    if (layer < 0) continue;
    NSNumber *alphaNum = info[(id)kCGWindowAlpha];
    if (alphaNum && alphaNum.doubleValue <= 0.0) continue;
    NSNumber *pidNum = info[(id)kCGWindowOwnerPID];
    if (!pidNum) continue;
    pid_t pid = (pid_t)pidNum.intValue;
    if (filterPid > 0 && pid != filterPid) continue;
    NSDictionary *boundsDict = info[(id)kCGWindowBounds];
    if (![boundsDict isKindOfClass:[NSDictionary class]]) continue;
    CGRect rect = CGRectZero;
    if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect)) continue;
    if (!CGRectContainsPoint(rect, pt)) continue;
    // Skip only non-interactive pass-through overlays (WindowServer cursor/status sprites and
    // macOS 27's full-display Dock overlay) so intervening interactive panels from other apps
    // (including cursor/maximum-level panels) still trigger target_mismatch on AX fallback.
    if (filterPid == 0 && isPassThroughSystemOverlay(layer, pid, isProtectedPid(pid), rect)) continue;
    if (outPid) *outPid = pid;
    if (outTitle) {
      NSString *name = info[(id)kCGWindowName];
      *outTitle = [name isKindOfClass:[NSString class]] ? name : nil;
    }
    return YES;
  }
  return NO;
}

static NSDictionary *checkFrontmostTarget(pid_t expectedPid, NSString *appQuery, NSString *winQuery) {
  if (expectedPid <= 0 && winQuery.length == 0) return nil;
  NSRunningApplication *front = liveFrontmostApp();
  if (expectedPid > 0 && (!front || front.processIdentifier != expectedPid)) {
    return @{
      @"ok": @NO,
      @"code": @"target_mismatch",
      @"error": [NSString stringWithFormat:@"Cannot send input to \"%@\" because \"%@\" is currently in front. Focus the target app first or use screen_act.", appQuery ?: @"the requested app", front.localizedName ?: @"another app"],
    };
  }
  if (winQuery.length > 0) {
    NSString *focusedTitle = focusedWindowTitleForApp(front);
    if (!focusedTitle || [focusedTitle rangeOfString:winQuery options:NSCaseInsensitiveSearch].location == NSNotFound) {
      return @{
        @"ok": @NO,
        @"code": @"target_mismatch",
        @"error": [NSString stringWithFormat:@"Cannot send input to window \"%@\" because \"%@\" is currently focused.", winQuery, focusedTitle ?: @"another window"],
      };
    }
  }
  return nil;
}

static NSDictionary *verifyPointInputTarget(CGPoint pt, pid_t expectedPid, NSString *appQuery, NSString *winQuery) {
  if (expectedPid <= 0 && winQuery.length == 0) return nil;
  pid_t hitPid = 0;
  NSString *hitWinTitle = nil;
  BOOL gotHit = NO;

  AXUIElementRef sys = AXUIElementCreateSystemWide();
  if (sys) {
    AXUIElementRef hit = NULL;
    AXError err = AXUIElementCopyElementAtPosition(sys, (float)pt.x, (float)pt.y, &hit);
    CFRelease(sys);
    if (err == kAXErrorSuccess && hit) {
      AXUIElementGetPid(hit, &hitPid);
      if (winQuery.length > 0) {
        hitWinTitle = axWindowTitleForElement(hit);
      }
      CFRelease(hit);
      gotHit = (hitPid > 0);
    }
  }

  if (!gotHit) {
    gotHit = topmostWindowAtPoint(pt, 0, &hitPid, &hitWinTitle);
  } else if (winQuery.length > 0 && hitWinTitle.length == 0) {
    NSString *cgTitle = nil;
    if (topmostWindowAtPoint(pt, hitPid, NULL, &cgTitle)) {
      hitWinTitle = cgTitle;
    }
  }

  if (!gotHit) {
    return @{
      @"ok": @NO,
      @"code": @"target_mismatch",
      @"error": [NSString stringWithFormat:@"Cannot send pointer input to \"%@\" because (%.0f, %.0f) does not hit that target.", appQuery ?: winQuery ?: @"the requested target", pt.x, pt.y],
    };
  }
  if (expectedPid > 0 && hitPid != expectedPid) {
    NSRunningApplication *hitApp = [NSRunningApplication runningApplicationWithProcessIdentifier:hitPid];
    return @{
      @"ok": @NO,
      @"code": @"target_mismatch",
      @"error": [NSString stringWithFormat:@"Cannot send pointer input to \"%@\" because (%.0f, %.0f) is over \"%@\".", appQuery ?: @"the requested app", pt.x, pt.y, hitApp.localizedName ?: @"another app"],
    };
  }
  if (winQuery.length > 0) {
    if (!hitWinTitle || [hitWinTitle rangeOfString:winQuery options:NSCaseInsensitiveSearch].location == NSNotFound) {
      return @{
        @"ok": @NO,
        @"code": @"target_mismatch",
        @"error": [NSString stringWithFormat:@"Cannot send pointer input to window \"%@\" because (%.0f, %.0f) is over \"%@\".", winQuery, pt.x, pt.y, hitWinTitle ?: @"another window"],
      };
    }
  }
  return nil;
}

static NSRunningApplication *findRunningApp(NSString *query) {
  if (!query || query.length == 0) return nil;
  NSString *needle = [query stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (needle.length == 0) return nil;
  NSArray<NSRunningApplication *> *apps = liveRunningApps();

  // 1. Exact bundleId or exact localizedName (case-insensitive)
  for (NSRunningApplication *app in apps) {
    if (app.terminated || app.processIdentifier <= 0) continue;
    if (app.bundleIdentifier && [app.bundleIdentifier caseInsensitiveCompare:needle] == NSOrderedSame) return app;
    if (app.localizedName && [app.localizedName caseInsensitiveCompare:needle] == NSOrderedSame) return app;
  }
  // 2. Prefix / substring match on regular apps
  for (NSRunningApplication *app in apps) {
    if (app.terminated || app.processIdentifier <= 0) continue;
    if (app.activationPolicy != NSApplicationActivationPolicyRegular) continue;
    if (app.localizedName && [app.localizedName rangeOfString:needle options:NSCaseInsensitiveSearch].location != NSNotFound) return app;
    if (app.bundleIdentifier && [app.bundleIdentifier rangeOfString:needle options:NSCaseInsensitiveSearch].location != NSNotFound) return app;
  }
  return nil;
}

static NSMutableSet<NSNumber *> *gEnhancedPids = nil;

static BOOL isBrowserBundleId(NSString *bundleId) {
  if (!bundleId || bundleId.length == 0) return NO;
  NSArray<NSString *> *markers = @[ @"Safari", @"WebKit", @"Chrome", @"Chromium", @"Arc", @"Brave", @"Edge", @"Firefox", @"Opera", @"Vivaldi" ];
  for (NSString *m in markers) {
    if ([bundleId rangeOfString:m options:NSCaseInsensitiveSearch].location != NSNotFound) return YES;
  }
  return NO;
}

static BOOL treeHasWebArea(NSDictionary *node) {
  if (![node isKindOfClass:[NSDictionary class]]) return NO;
  if ([node[@"role"] isEqualToString:@"AXWebArea"]) return YES;
  NSArray *children = node[@"children"];
  if ([children isKindOfClass:[NSArray class]]) {
    for (id c in children) {
      if (treeHasWebArea(c)) return YES;
    }
  }
  return NO;
}

static BOOL enableEnhancedAccessibility(AXUIElementRef appEl, pid_t pid, NSString *bundleId) {
  if (!appEl) return NO;
  if (!gEnhancedPids) gEnhancedPids = [NSMutableSet set];
  BOOL firstEnable = (pid > 0 && ![gEnhancedPids containsObject:@(pid)]);
  // Enable full web accessibility trees on Chromium/Electron and Safari/WebKit browsers without focusing them.
  AXUIElementSetAttributeValue(appEl, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue);
  if (bundleId && ([bundleId containsString:@"Safari"] || [bundleId containsString:@"WebKit"])) {
    AXUIElementSetAttributeValue(appEl, CFSTR("AXManualAccessibility"), kCFBooleanTrue);
  }
  if (firstEnable) {
    [gEnhancedPids addObject:@(pid)];
  }
  return firstEnable;
}

static BOOL axCopyFrame(AXUIElementRef el, CGRect *outRect) {
  if (!el || !outRect) return NO;
  CFTypeRef posVal = NULL;
  CFTypeRef sizeVal = NULL;
  if (AXUIElementCopyAttributeValue(el, kAXPositionAttribute, &posVal) != kAXErrorSuccess || !posVal) return NO;
  if (AXUIElementCopyAttributeValue(el, kAXSizeAttribute, &sizeVal) != kAXErrorSuccess || !sizeVal) {
    CFRelease(posVal);
    return NO;
  }
  CGPoint pt = CGPointZero;
  CGSize sz = CGSizeZero;
  BOOL ok = (CFGetTypeID(posVal) == AXValueGetTypeID() &&
             CFGetTypeID(sizeVal) == AXValueGetTypeID() &&
             AXValueGetValue((AXValueRef)posVal, kAXValueTypeCGPoint, &pt) &&
             AXValueGetValue((AXValueRef)sizeVal, kAXValueTypeCGSize, &sz));
  CFRelease(posVal);
  CFRelease(sizeVal);
  if (!ok) return NO;
  *outRect = CGRectMake(pt.x, pt.y, sz.width, sz.height);
  return YES;
}

static NSArray<NSString *> *axCopyActions(AXUIElementRef el) {
  CFArrayRef arrRef = NULL;
  if (AXUIElementCopyActionNames(el, &arrRef) != kAXErrorSuccess || !arrRef) return @[];
  NSArray *arr = CFBridgingRelease(arrRef);
  NSMutableArray<NSString *> *out = [NSMutableArray array];
  for (id item in arr) {
    if ([item isKindOfClass:[NSString class]]) [out addObject:(NSString *)item];
  }
  return out;
}

static NSString *axCopyFullStringValue(AXUIElementRef el, BOOL *outOk) {
  // Caller MUST have already verified !axIsSecureElement(el), and we re-verify here as defense-in-depth.
  if (outOk) *outOk = NO;
  if (axIsSecureElement(el)) return nil;
  CFTypeRef val = NULL;
  AXError err = AXUIElementCopyAttributeValue(el, kAXValueAttribute, &val);
  if (err == kAXErrorNoValue) {
    if (outOk) *outOk = YES;
    return @"";
  }
  if (err != kAXErrorSuccess) return nil;
  if (!val) {
    if (outOk) *outOk = YES;
    return @"";
  }
  id obj = CFBridgingRelease(val);
  if ([obj isKindOfClass:[NSString class]]) {
    if (outOk) *outOk = YES;
    return (NSString *)obj;
  }
  if ([obj isKindOfClass:[NSNumber class]]) {
    if (outOk) *outOk = YES;
    return [(NSNumber *)obj stringValue];
  }
  return nil;
}

static NSString *axCopySafeValue(AXUIElementRef el) {
  // Caller MUST have already verified !axIsSecureElement(el), and we re-verify here as defense-in-depth.
  if (axIsSecureElement(el)) return nil;
  CFTypeRef val = NULL;
  if (AXUIElementCopyAttributeValue(el, kAXValueAttribute, &val) != kAXErrorSuccess || !val) return nil;
  id obj = CFBridgingRelease(val);
  if ([obj isKindOfClass:[NSString class]]) {
    NSString *s = (NSString *)obj;
    if (s.length > 300) return [[s substringToIndex:297] stringByAppendingString:@"..."];
    return s;
  }
  if ([obj isKindOfClass:[NSNumber class]]) {
    return [(NSNumber *)obj stringValue];
  }
  return nil;
}

static NSNumber *axCopyBool(AXUIElementRef el, CFStringRef attr) {
  CFTypeRef val = NULL;
  if (AXUIElementCopyAttributeValue(el, attr, &val) != kAXErrorSuccess || !val) return nil;
  id obj = CFBridgingRelease(val);
  if ([obj isKindOfClass:[NSNumber class]]) return (NSNumber *)obj;
  return nil;
}

static NSArray *axCopyChildren(AXUIElementRef el) {
  CFTypeRef val = NULL;
  if (AXUIElementCopyAttributeValue(el, kAXChildrenAttribute, &val) != kAXErrorSuccess || !val) return @[];
  id obj = CFBridgingRelease(val);
  if ([obj isKindOfClass:[NSArray class]]) return (NSArray *)obj;
  return @[];
}

static NSArray *axCopyWindows(AXUIElementRef appEl) {
  CFTypeRef val = NULL;
  if (AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute, &val) != kAXErrorSuccess || !val) return @[];
  id obj = CFBridgingRelease(val);
  if ([obj isKindOfClass:[NSArray class]]) return (NSArray *)obj;
  return @[];
}

static BOOL isInteractiveRole(NSString *role) {
  if (!role) return NO;
  static NSSet<NSString *> *roles = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    roles = [NSSet setWithArray:@[
      @"AXButton", @"AXTextField", @"AXTextArea", @"AXComboBox", @"AXPopUpButton", @"AXMenuButton",
      @"AXCheckBox", @"AXRadioButton", @"AXSlider", @"AXLink", @"AXMenuItem", @"AXTab", @"AXTabGroup",
      @"AXSegmentedControl", @"AXIncrementor", @"AXSwitch", @"AXDisclosureTriangle", @"AXRow", @"AXCell",
      @"AXList", @"AXOutline", @"AXTable", @"AXSearchField", @"AXColorWell", @"AXDateField",
    ]];
  });
  return [roles containsObject:role];
}

static BOOL isLandmarkOrTextRole(NSString *role) {
  if (!role) return NO;
  static NSSet<NSString *> *roles = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    roles = [NSSet setWithArray:@[
      @"AXWindow", @"AXSheet", @"AXDialog", @"AXToolbar", @"AXWebArea", @"AXHeading", @"AXStaticText",
      @"AXMenu", @"AXMenuBar", @"AXScrollArea", @"AXSplitGroup", @"AXTabGroup", @"AXRadioGroup",
    ]];
  });
  return [roles containsObject:role];
}

static NSArray<NSString *> *filterInterestingActions(NSArray<NSString *> *actions) {
  static NSSet<NSString *> *keep = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    keep = [NSSet setWithArray:@[
      @"AXPress", @"AXConfirm", @"AXPick", @"AXShowMenu", @"AXRaise", @"AXIncrement", @"AXDecrement", @"AXCancel",
    ]];
  });
  NSMutableArray<NSString *> *out = [NSMutableArray array];
  for (NSString *a in actions) {
    if ([keep containsObject:a]) [out addObject:a];
  }
  return out;
}

typedef struct {
  int nodeCount;
  int maxNodes;
  int maxDepth;
  BOOL interactiveOnly;
  BOOL truncated;
  int refCounter;
} WalkState;

static NSDictionary *walkAxNode(AXUIElementRef el, int depth, RefSnapshot *snap, WalkState *st) {
  if (!el || atomic_load(&gStopRequested)) return nil;
  if (st->nodeCount >= st->maxNodes) {
    st->truncated = YES;
    return nil;
  }

  NSString *role = axCopyString(el, kAXRoleAttribute) ?: @"AXUnknown";
  NSString *subrole = axCopyString(el, kAXSubroleAttribute);

  // HARD SECURITY RULE: never read value of, assign ref to, or descend into AXSecureTextField.
  if (axIsSecureElement(el)) {
    st->nodeCount++;
    NSMutableDictionary *redacted = [NSMutableDictionary dictionary];
    redacted[@"role"] = @"AXSecureTextField";
    redacted[@"secure"] = @YES;
    redacted[@"redacted"] = @YES;
    NSString *title = axCopyString(el, kAXTitleAttribute);
    NSString *desc = axCopyString(el, kAXDescriptionAttribute);
    if (title.length > 0) redacted[@"title"] = title;
    if (desc.length > 0) redacted[@"description"] = desc;
    return redacted;
  }

  NSString *title = axCopyString(el, kAXTitleAttribute);
  NSString *desc = axCopyString(el, kAXDescriptionAttribute);
  NSString *placeholder = axCopyString(el, CFSTR("AXPlaceholderValue"));
  NSString *identifier = axCopyString(el, kAXIdentifierAttribute);
  NSString *value = axCopySafeValue(el);
  NSNumber *enabled = axCopyBool(el, kAXEnabledAttribute);
  NSNumber *focused = axCopyBool(el, kAXFocusedAttribute);
  NSNumber *selected = axCopyBool(el, kAXSelectedAttribute);
  NSArray<NSString *> *actions = filterInterestingActions(axCopyActions(el));
  CGRect frame = CGRectZero;
  BOOL hasFrame = axCopyFrame(el, &frame);

  BOOL interactive = isInteractiveRole(role) || actions.count > 0;
  BOOL hasText = (title.length > 0 || desc.length > 0 || value.length > 0 || placeholder.length > 0);

  NSMutableArray<NSDictionary *> *childNodes = nil;
  if (depth < st->maxDepth) {
    NSArray *rawChildren = axCopyChildren(el);
    if (rawChildren.count > 0) {
      childNodes = [NSMutableArray array];
      for (id childObj in rawChildren) {
        if (st->nodeCount >= st->maxNodes) {
          st->truncated = YES;
          break;
        }
        AXUIElementRef childEl = (__bridge AXUIElementRef)childObj;
        NSDictionary *childDict = walkAxNode(childEl, depth + 1, snap, st);
        if (childDict) {
          // In interactiveOnly mode, flatten pure wrapper arrays if returned as synthetic flatten marker.
          if ([childDict[@"_flatten"] boolValue]) {
            NSArray *promoted = childDict[@"children"];
            if ([promoted isKindOfClass:[NSArray class]]) {
              [childNodes addObjectsFromArray:promoted];
            }
          } else {
            [childNodes addObject:childDict];
          }
        }
      }
    }
  }

  if (st->interactiveOnly && depth > 0 && !interactive && !(isLandmarkOrTextRole(role) && hasText)) {
    if (childNodes.count == 0) return nil;
    if (childNodes.count == 1) return childNodes[0];
    return @{ @"_flatten": @YES, @"children": childNodes };
  }

  st->nodeCount++;
  NSMutableDictionary *node = [NSMutableDictionary dictionary];
  st->refCounter++;
  NSString *ref = [NSString stringWithFormat:@"%@:e%d", snap.snapshotId, st->refCounter];
  snap.elements[ref] = (__bridge id)el;
  node[@"ref"] = ref;
  node[@"role"] = role;
  if (subrole.length > 0) node[@"subrole"] = subrole;
  if (title.length > 0) node[@"title"] = title;
  if (desc.length > 0) node[@"description"] = desc;
  if (placeholder.length > 0) node[@"placeholder"] = placeholder;
  if (identifier.length > 0) node[@"identifier"] = identifier;
  if (value.length > 0) node[@"value"] = value;
  if (enabled != nil && !enabled.boolValue) node[@"enabled"] = @NO;
  if (focused != nil && focused.boolValue) node[@"focused"] = @YES;
  if (selected != nil && selected.boolValue) node[@"selected"] = @YES;
  if (actions.count > 0) node[@"actions"] = actions;
  if (hasFrame && frame.size.width > 0 && frame.size.height > 0) {
    node[@"frame"] = @{
      @"x": @(llround(frame.origin.x)),
      @"y": @(llround(frame.origin.y)),
      @"width": @(llround(frame.size.width)),
      @"height": @(llround(frame.size.height)),
    };
  }
  if (childNodes.count > 0) node[@"children"] = childNodes;
  return node;
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

static NSDictionary *cmdPermissions(void) {
  return @{
    @"ok": @YES,
    @"accessibility": AXIsProcessTrusted() ? @YES : @NO,
    @"screenRecording": CGPreflightScreenCaptureAccess() ? @YES : @NO,
    @"screenLocked": isScreenLocked() ? @YES : @NO,
  };
}

static NSDictionary *cmdApps(void) {
  if (isScreenLocked()) {
    return @{ @"ok": @NO, @"code": @"screen_locked", @"error": @"The Mac's screen is locked." };
  }
  BOOL hasAx = AXIsProcessTrusted();
  NSRunningApplication *front = liveFrontmostApp();
  NSMutableArray *list = [NSMutableArray array];
  for (NSRunningApplication *app in liveRunningApps()) {
    if (app.terminated || app.processIdentifier <= 0) continue;
    if (app.activationPolicy != NSApplicationActivationPolicyRegular) continue;
    if (isProtectedApp(app)) continue;
    NSMutableDictionary *entry = [NSMutableDictionary dictionary];
    entry[@"name"] = app.localizedName ?: @"";
    if (app.bundleIdentifier) entry[@"bundleId"] = app.bundleIdentifier;
    entry[@"pid"] = @(app.processIdentifier);
    if (front && front.processIdentifier == app.processIdentifier) entry[@"frontmost"] = @YES;

    if (hasAx) {
      AXUIElementRef appEl = AXUIElementCreateApplication(app.processIdentifier);
      if (appEl) {
        NSArray *wins = axCopyWindows(appEl);
        NSMutableArray *winList = [NSMutableArray array];
        for (id wObj in wins) {
          AXUIElementRef wEl = (__bridge AXUIElementRef)wObj;
          NSString *wTitle = axCopyString(wEl, kAXTitleAttribute) ?: @"";
          CGRect frame = CGRectZero;
          BOOL hasFrame = axCopyFrame(wEl, &frame);
          NSNumber *minimized = axCopyBool(wEl, kAXMinimizedAttribute);
          NSMutableDictionary *wDict = [NSMutableDictionary dictionary];
          wDict[@"title"] = wTitle;
          if (minimized != nil && minimized.boolValue) wDict[@"minimized"] = @YES;
          if (hasFrame && frame.size.width > 0 && frame.size.height > 0) {
            wDict[@"bounds"] = @{
              @"x": @(llround(frame.origin.x)),
              @"y": @(llround(frame.origin.y)),
              @"width": @(llround(frame.size.width)),
              @"height": @(llround(frame.size.height)),
            };
          }
          [winList addObject:wDict];
        }
        if (winList.count > 0) entry[@"windows"] = winList;
        CFRelease(appEl);
      }
    }
    [list addObject:entry];
  }
  return @{ @"ok": @YES, @"apps": list };
}

static NSData *encodeJpegScaled(CGImageRef srcImage, int maxWidth, int *outImgW, int *outImgH) {
  size_t w = CGImageGetWidth(srcImage);
  size_t h = CGImageGetHeight(srcImage);
  if (w == 0 || h == 0) return nil;

  CGImageRef finalImage = srcImage;
  CFRetain(finalImage);

  if (maxWidth > 0 && (int)w > maxWidth) {
    double ratio = (double)maxWidth / (double)w;
    size_t targetW = (size_t)maxWidth;
    size_t targetH = (size_t)llround((double)h * ratio);
    if (targetH < 1) targetH = 1;
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(NULL, targetW, targetH, 8, 0, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(cs);
    if (ctx) {
      CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
      CGContextDrawImage(ctx, CGRectMake(0, 0, targetW, targetH), srcImage);
      CGImageRef scaled = CGBitmapContextCreateImage(ctx);
      CGContextRelease(ctx);
      if (scaled) {
        CFRelease(finalImage);
        finalImage = scaled;
        w = targetW;
        h = targetH;
      }
    }
  }

  if (outImgW) *outImgW = (int)w;
  if (outImgH) *outImgH = (int)h;

  NSMutableData *jpegData = [NSMutableData data];
  CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)jpegData, CFSTR("public.jpeg"), 1, NULL);
  if (!dest) {
    CFRelease(finalImage);
    return nil;
  }
  NSDictionary *props = @{ (__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(0.78) };
  CGImageDestinationAddImage(dest, finalImage, (__bridge CFDictionaryRef)props);
  BOOL ok = CGImageDestinationFinalize(dest);
  CFRelease(dest);
  CFRelease(finalImage);
  return ok ? jpegData : nil;
}

static CGImageRef captureDisplayExcludingProtectedLegacy(CGRect displayBounds) {
  // Capture only explicitly eligible (non-protected) on-screen windows via CGWindowListCreateImageFromArray.
  // Fails closed (returns NULL -> capture_failed) if window enumeration or capture fails; never falls back to
  // an unredacted full-display capture that could expose fleetd or system auth prompts.
  typedef CGImageRef (*CGWindowListCreateImageFromArrayFn)(CGRect, CFArrayRef, CGWindowImageOption);
  CGWindowListCreateImageFromArrayFn fromArrayFn =
    (CGWindowListCreateImageFromArrayFn)dlsym(RTLD_DEFAULT, "CGWindowListCreateImageFromArray");
  if (!fromArrayFn) return NULL;

  CFArrayRef winInfosRef = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID);
  if (!winInfosRef) return NULL;
  NSArray *winInfos = CFBridgingRelease(winInfosRef);

  CFMutableArrayRef allowedIds = CFArrayCreateMutable(NULL, (CFIndex)winInfos.count, NULL);
  if (!allowedIds) return NULL;

  for (NSDictionary *info in winInfos) {
    NSNumber *pidNum = info[(id)kCGWindowOwnerPID];
    if (!pidNum || isProtectedPid((pid_t)pidNum.intValue)) continue;
    NSNumber *widNum = info[(id)kCGWindowNumber];
    if (!widNum) continue;
    CGWindowID wid = widNum.unsignedIntValue;
    if (wid == kCGNullWindowID) continue;
    CFArrayAppendValue(allowedIds, (const void *)(uintptr_t)wid);
  }

  CGImageRef img = NULL;
  if (CFArrayGetCount(allowedIds) > 0) {
    img = fromArrayFn(displayBounds, allowedIds, kCGWindowImageBestResolution);
  }
  CFRelease(allowedIds);
  return img;
}

static CGImageRef captureWindowOrDisplayLegacy(CGWindowID windowId, CGRect *outLogicalBounds) {
  // Dynamic lookup avoids compile-time deprecation errors on macOS 15+ SDK while remaining available on macOS 12–13.
  if (windowId != kCGNullWindowID) {
    typedef CGImageRef (*CGWindowListCreateImageFn)(CGRect, CGWindowListOption, CGWindowID, CGWindowImageOption);
    CGWindowListCreateImageFn fn = (CGWindowListCreateImageFn)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    if (fn) {
      return fn(CGRectNull, kCGWindowListOptionIncludingWindow, windowId, kCGWindowImageBoundsIgnoreFraming | kCGWindowImageBestResolution);
    }
    return NULL;
  }
  CGDirectDisplayID mainDisp = CGMainDisplayID();
  CGRect dispBounds = CGDisplayBounds(mainDisp);
  if (outLogicalBounds && CGRectIsEmpty(*outLogicalBounds)) {
    *outLogicalBounds = dispBounds;
  }
  return captureDisplayExcludingProtectedLegacy(dispBounds);
}

static NSDictionary *cmdScreenshot(NSDictionary *req) {
  if (isScreenLocked()) {
    return @{ @"ok": @NO, @"code": @"screen_locked", @"error": @"The Mac's screen is locked." };
  }
  if (!CGPreflightScreenCaptureAccess()) {
    return @{
      @"ok": @NO,
      @"code": @"missing_permission",
      @"missing": @[ @"screen_recording" ],
      @"error": @"Screen Recording permission isn't turned on for fleetd.",
    };
  }

  NSString *appQuery = [req[@"app"] isKindOfClass:[NSString class]] ? req[@"app"] : nil;
  NSString *winQuery = [req[@"windowTitle"] isKindOfClass:[NSString class]] ? req[@"windowTitle"] : nil;
  int maxWidth = [req[@"maxWidth"] isKindOfClass:[NSNumber class]] ? [req[@"maxWidth"] intValue] : 1440;
  if (maxWidth < 320) maxWidth = 320;
  if (maxWidth > 2560) maxWidth = 2560;

  NSRunningApplication *targetApp = nil;
  if (appQuery.length > 0) {
    targetApp = findRunningApp(appQuery);
    if (!targetApp) {
      return @{ @"ok": @NO, @"code": @"not_found", @"error": [NSString stringWithFormat:@"No running app matches \"%@\".", appQuery] };
    }
    if (isProtectedApp(targetApp)) {
      return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
    }
  }

  CGImageRef captured = NULL;
  CGRect logicalBounds = CGRectZero;
  NSString *resolvedWindowTitle = nil;
  NSString *resolvedAppName = targetApp.localizedName;
  NSString *resolvedBundleId = targetApp.bundleIdentifier;
  NSString *captureErr = nil;

  if (@available(macOS 14.0, *)) {
#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 140000
    if ([SCShareableContent class] != Nil && [SCScreenshotManager class] != Nil) {
      dispatch_semaphore_t sem = dispatch_semaphore_create(0);
      __block SCShareableContent *content = nil;
      __block NSError *contentErr = nil;
      [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                onScreenWindowsOnly:YES
                                                  completionHandler:^(SCShareableContent *c, NSError *e) {
        content = c;
        contentErr = e;
        dispatch_semaphore_signal(sem);
      }];
      dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(8 * NSEC_PER_SEC)));
      if (atomic_load(&gStopRequested)) {
        return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
      }

      if (content) {
        SCContentFilter *filter = nil;
        BOOL namedWindowsOnly = NO;
        if (targetApp || winQuery.length > 0) {
          SCWindow *chosen = nil;
          for (SCWindow *w in content.windows) {
            if (targetApp && w.owningApplication.processID != targetApp.processIdentifier) continue;
            if (!targetApp) {
              if (w.windowLayer != 0) continue;
              if (isProtectedBundleId(w.owningApplication.bundleIdentifier) || isProtectedPid(w.owningApplication.processID)) continue;
            }
            if (w.frame.size.width < 20 || w.frame.size.height < 20) continue;
            if (winQuery.length > 0) {
              if (w.title && [w.title rangeOfString:winQuery options:NSCaseInsensitiveSearch].location != NSNotFound) {
                chosen = w;
                break;
              }
            } else if (!chosen) {
              chosen = w;
              break;
            }
          }
          if (!chosen) {
            NSString *errMsg = targetApp
              ? (winQuery.length > 0
                  ? [NSString stringWithFormat:@"%@ has no visible window matching \"%@\".", targetApp.localizedName ?: appQuery, winQuery]
                  : [NSString stringWithFormat:@"%@ has no visible window to capture.", targetApp.localizedName ?: appQuery])
              : [NSString stringWithFormat:@"No visible window matches \"%@\".", winQuery];
            return @{
              @"ok": @NO,
              @"code": @"not_found",
              @"error": errMsg,
            };
          }
          filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:chosen];
          logicalBounds = chosen.frame;
          resolvedWindowTitle = chosen.title;
          if (!resolvedAppName && chosen.owningApplication.applicationName.length > 0) {
            resolvedAppName = chosen.owningApplication.applicationName;
          }
          if (!resolvedBundleId && chosen.owningApplication.bundleIdentifier.length > 0) {
            resolvedBundleId = chosen.owningApplication.bundleIdentifier;
          }
        } else {
          CGDirectDisplayID mainId = CGMainDisplayID();
          SCDisplay *chosenDisp = nil;
          for (SCDisplay *d in content.displays) {
            if (d.displayID == mainId) { chosenDisp = d; break; }
          }
          if (!chosenDisp && content.displays.count > 0) chosenDisp = content.displays[0];
          if (chosenDisp) {
            // Name the windows that may be seen, never the ones to leave out: a fleetd or sign-in window that opens
            // after this list was read is then absent from the picture. The wallpaper, Dock and menu bar are windows
            // in this list too. With nothing allowed there is no filter, and the capture fails.
            NSMutableArray<SCWindow *> *allowed = [NSMutableArray array];
            for (SCWindow *w in content.windows) {
              SCRunningApplication *owner = w.owningApplication;
              if (!owner || isProtectedBundleId(owner.bundleIdentifier) || isProtectedPid(owner.processID)) continue;
              [allowed addObject:w];
            }
            if (allowed.count > 0) {
              filter = [[SCContentFilter alloc] initWithDisplay:chosenDisp includingWindows:allowed];
              namedWindowsOnly = YES;
            }
            logicalBounds = CGDisplayBounds(chosenDisp.displayID);
          }
        }

        if (filter) {
          SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
          double scale = 1.0;
          CGDisplayModeRef mode = CGDisplayCopyDisplayMode(CGMainDisplayID());
          if (mode) {
            size_t pw = CGDisplayModeGetPixelWidth(mode);
            size_t lw = CGDisplayModeGetWidth(mode);
            if (lw > 0 && pw > 0) scale = (double)pw / (double)lw;
            CGDisplayModeRelease(mode);
          }
          if (scale < 1.0) scale = 1.0;
          size_t capW = (size_t)llround(logicalBounds.size.width * scale);
          size_t capH = (size_t)llround(logicalBounds.size.height * scale);
          if (capW > (size_t)maxWidth && capW > 0) {
            double r = (double)maxWidth / (double)capW;
            capW = (size_t)maxWidth;
            capH = (size_t)llround((double)capH * r);
          }
          if (capW < 1) capW = 1;
          if (capH < 1) capH = 1;
          cfg.width = capW;
          cfg.height = capH;
          cfg.showsCursor = NO;
          cfg.scalesToFit = YES;
          if (namedWindowsOnly) {
            // macOS adds the child windows of the named ones by default, also those opened since.
            if (@available(macOS 14.2, *)) cfg.includeChildWindows = NO;
          }

          dispatch_semaphore_t imgSem = dispatch_semaphore_create(0);
          __block CGImageRef imgOut = NULL;
          __block NSError *imgErr = nil;
          [SCScreenshotManager captureImageWithFilter:filter
                                        configuration:cfg
                                    completionHandler:^(CGImageRef image, NSError *error) {
            if (image) imgOut = CGImageRetain(image);
            imgErr = error;
            dispatch_semaphore_signal(imgSem);
          }];
          dispatch_semaphore_wait(imgSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(8 * NSEC_PER_SEC)));
          if (atomic_load(&gStopRequested)) {
            if (imgOut) CGImageRelease(imgOut);
            return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
          }
          if (imgOut) {
            captured = imgOut;
          } else if (imgErr) {
            captureErr = imgErr.localizedDescription;
          }
        }
      } else if (contentErr) {
        captureErr = contentErr.localizedDescription;
      }
    }
#endif
  }

  // Fallback for macOS 12-13 or if ScreenCaptureKit wasn't available.
  if (!captured) {
    CGWindowID winId = kCGNullWindowID;
    if (targetApp || winQuery.length > 0) {
      CFArrayRef infoRef = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
      if (infoRef) {
        NSArray *infos = CFBridgingRelease(infoRef);
        for (NSDictionary *info in infos) {
          NSNumber *pidNum = info[(id)kCGWindowOwnerPID];
          if (targetApp) {
            if (!pidNum || pidNum.intValue != targetApp.processIdentifier) continue;
          } else {
            NSNumber *layerNum = info[(id)kCGWindowLayer];
            if (layerNum && layerNum.intValue != 0) continue;
            if (!pidNum || isProtectedPid((pid_t)pidNum.intValue)) continue;
          }
          CGRect b = CGRectZero;
          CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &b);
          if (b.size.width < 20 || b.size.height < 20) continue;
          NSString *name = info[(id)kCGWindowName];
          if (winQuery.length > 0 && (!name || [name rangeOfString:winQuery options:NSCaseInsensitiveSearch].location == NSNotFound)) continue;
          winId = [info[(id)kCGWindowNumber] unsignedIntValue];
          logicalBounds = b;
          resolvedWindowTitle = name;
          if (!targetApp && pidNum && pidNum.intValue > 0) {
            NSRunningApplication *owner = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pidNum.intValue];
            if (owner) {
              resolvedAppName = owner.localizedName;
              resolvedBundleId = owner.bundleIdentifier;
            }
          }
          break;
        }
      }
      if (winId == kCGNullWindowID) {
        NSString *errMsg = targetApp
          ? (winQuery.length > 0
              ? [NSString stringWithFormat:@"%@ has no visible window matching \"%@\".", targetApp.localizedName ?: appQuery, winQuery]
              : [NSString stringWithFormat:@"%@ has no visible window to capture.", targetApp.localizedName ?: appQuery])
          : [NSString stringWithFormat:@"No visible window matches \"%@\".", winQuery];
        return @{
          @"ok": @NO,
          @"code": @"not_found",
          @"error": errMsg,
        };
      }
    }
    captured = captureWindowOrDisplayLegacy(winId, &logicalBounds);
  }

  if (!captured) {
    return @{
      @"ok": @NO,
      @"code": @"capture_failed",
      @"error": captureErr ?: @"Could not capture the screen.",
    };
  }

  int imgW = 0, imgH = 0;
  NSData *jpeg = encodeJpegScaled(captured, maxWidth, &imgW, &imgH);
  CGImageRelease(captured);
  if (!jpeg || jpeg.length == 0) {
    return @{ @"ok": @NO, @"code": @"encode_failed", @"error": @"Failed to encode screenshot." };
  }

  if (CGRectIsEmpty(logicalBounds)) {
    logicalBounds = CGDisplayBounds(CGMainDisplayID());
  }

  NSMutableDictionary *res = [NSMutableDictionary dictionary];
  res[@"ok"] = @YES;
  res[@"jpegB64"] = [jpeg base64EncodedStringWithOptions:0];
  res[@"width"] = @(llround(logicalBounds.size.width));
  res[@"height"] = @(llround(logicalBounds.size.height));
  res[@"imageWidth"] = @(imgW);
  res[@"imageHeight"] = @(imgH);
  res[@"coordinateSpace"] = @"logical_points";
  if (resolvedAppName.length > 0) res[@"app"] = resolvedAppName;
  if (resolvedBundleId.length > 0) res[@"bundleId"] = resolvedBundleId;
  if (resolvedWindowTitle.length > 0) res[@"windowTitle"] = resolvedWindowTitle;
  if (targetApp || winQuery.length > 0) {
    res[@"windowBounds"] = @{
      @"x": @(llround(logicalBounds.origin.x)),
      @"y": @(llround(logicalBounds.origin.y)),
      @"width": @(llround(logicalBounds.size.width)),
      @"height": @(llround(logicalBounds.size.height)),
    };
  }
  return res;
}

static NSDictionary *cmdTree(NSDictionary *req) {
  if (isScreenLocked()) {
    return @{ @"ok": @NO, @"code": @"screen_locked", @"error": @"The Mac's screen is locked." };
  }
  if (!AXIsProcessTrusted()) {
    return @{
      @"ok": @NO,
      @"code": @"missing_permission",
      @"missing": @[ @"accessibility" ],
      @"error": @"Accessibility permission isn't turned on for fleetd.",
    };
  }

  NSString *appQuery = [req[@"app"] isKindOfClass:[NSString class]] ? req[@"app"] : nil;
  NSString *winQuery = [req[@"windowTitle"] isKindOfClass:[NSString class]] ? req[@"windowTitle"] : nil;
  NSString *rootRef = [req[@"root"] isKindOfClass:[NSString class]] ? req[@"root"] : nil;
  BOOL interactiveOnly = [req[@"interactiveOnly"] isKindOfClass:[NSNumber class]] ? [req[@"interactiveOnly"] boolValue] : NO;
  int maxDepth = [req[@"maxDepth"] isKindOfClass:[NSNumber class]] ? [req[@"maxDepth"] intValue] : 12;
  int maxNodes = [req[@"maxNodes"] isKindOfClass:[NSNumber class]] ? [req[@"maxNodes"] intValue] : 250;
  if (maxDepth < 1) maxDepth = 1;
  if (maxDepth > 24) maxDepth = 24;
  if (maxNodes < 1) maxNodes = 1;
  if (maxNodes > 800) maxNodes = 800;

  if (appQuery.length == 0 && rootRef.length == 0) {
    return cmdApps();
  }

  AXUIElementRef rootEl = NULL;
  BOOL shouldReleaseRoot = NO;
  NSString *resolvedAppName = nil;
  NSString *resolvedBundleId = nil;
  pid_t resolvedPid = 0;
  NSString *resolvedWinTitle = nil;
  BOOL firstEnable = NO;

  if (rootRef.length > 0) {
    rootEl = lookupRef(rootRef);
    if (!rootEl) {
      return @{ @"ok": @NO, @"code": @"stale_ref", @"error": @"That element ref is no longer available; run screen_tree again." };
    }
    if (axElementBelongsToProtectedApp(rootEl)) {
      return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
    }
    if (axIsSecureOrInsideSecure(rootEl)) {
      return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"Password and secure fields are left alone." };
    }
    AXUIElementGetPid(rootEl, &resolvedPid);
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:resolvedPid];
    resolvedAppName = app.localizedName;
    resolvedBundleId = app.bundleIdentifier;
  } else {
    NSRunningApplication *app = findRunningApp(appQuery);
    if (!app) {
      return @{ @"ok": @NO, @"code": @"not_found", @"error": [NSString stringWithFormat:@"No running app matches \"%@\".", appQuery] };
    }
    if (isProtectedApp(app)) {
      return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
    }
    resolvedAppName = app.localizedName;
    resolvedBundleId = app.bundleIdentifier;
    resolvedPid = app.processIdentifier;

    AXUIElementRef appEl = AXUIElementCreateApplication(app.processIdentifier);
    if (!appEl) {
      return @{ @"ok": @NO, @"code": @"ax_failed", @"error": @"Could not attach to that app's accessibility tree." };
    }
    firstEnable = enableEnhancedAccessibility(appEl, app.processIdentifier, app.bundleIdentifier);

    NSArray *wins = axCopyWindows(appEl);
    AXUIElementRef chosenWin = NULL;
    if (winQuery.length > 0) {
      for (id wObj in wins) {
        AXUIElementRef wEl = (__bridge AXUIElementRef)wObj;
        NSString *wt = axCopyString(wEl, kAXTitleAttribute);
        if (wt && [wt rangeOfString:winQuery options:NSCaseInsensitiveSearch].location != NSNotFound) {
          chosenWin = wEl;
          break;
        }
      }
      if (!chosenWin) {
        CFRelease(appEl);
        return @{
          @"ok": @NO,
          @"code": @"not_found",
          @"error": [NSString stringWithFormat:@"%@ has no open window matching \"%@\".", resolvedAppName ?: appQuery, winQuery],
        };
      }
    }
    if (!chosenWin) {
      CFTypeRef focusedWin = NULL;
      if (AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute, &focusedWin) == kAXErrorSuccess && focusedWin) {
        if (CFGetTypeID(focusedWin) == AXUIElementGetTypeID()) {
          chosenWin = (AXUIElementRef)focusedWin;
          CFRetain(chosenWin);
          shouldReleaseRoot = YES;
        }
        CFRelease(focusedWin);
      }
    }
    if (!chosenWin && wins.count > 0) {
      chosenWin = (__bridge AXUIElementRef)wins[0];
      CFRetain(chosenWin);
      shouldReleaseRoot = YES;
    }
    if (chosenWin) {
      if (!shouldReleaseRoot) {
        CFRetain(chosenWin);
        shouldReleaseRoot = YES;
      }
      rootEl = chosenWin;
      resolvedWinTitle = axCopyString(chosenWin, kAXTitleAttribute);
      CFRelease(appEl);
    } else {
      rootEl = appEl;
      shouldReleaseRoot = YES;
    }
  }

  RefSnapshot *snap = createSnapshot();
  WalkState st = {
    .nodeCount = 0,
    .maxNodes = maxNodes,
    .maxDepth = maxDepth,
    .interactiveOnly = interactiveOnly,
    .truncated = NO,
    .refCounter = 0,
  };
  NSDictionary *tree = walkAxNode(rootEl, 0, snap, &st);
  // WebKit/Chromium lazily hydrates its remote AXWebArea after the first AXChildren query following
  // AXEnhancedUserInterface; look again until it is there, so the very first tree call includes web content. Chrome
  // takes a good two seconds; a window without a page only waits this once.
  const BOOL awaitPage = firstEnable && isBrowserBundleId(resolvedBundleId);
  for (int i = 0; i < 20 && awaitPage && !treeHasWebArea(tree) && !atomic_load(&gStopRequested); i++) {
    usleep(200 * 1000);
    [snap.elements removeAllObjects];
    st.nodeCount = 0;
    st.truncated = NO;
    st.refCounter = 0;
    tree = walkAxNode(rootEl, 0, snap, &st);
  }
  if (shouldReleaseRoot && rootEl) CFRelease(rootEl);

  NSMutableDictionary *res = [NSMutableDictionary dictionary];
  res[@"ok"] = @YES;
  res[@"snapshotId"] = snap.snapshotId;
  if (resolvedAppName) res[@"app"] = resolvedAppName;
  if (resolvedBundleId) res[@"bundleId"] = resolvedBundleId;
  if (resolvedPid > 0) res[@"pid"] = @(resolvedPid);
  if (resolvedWinTitle.length > 0) res[@"windowTitle"] = resolvedWinTitle;
  res[@"nodeCount"] = @(st.nodeCount);
  res[@"truncated"] = st.truncated ? @YES : @NO;
  if (tree) res[@"tree"] = tree;
  return res;
}

static BOOL axIsNamed(AXUIElementRef el, NSString *name) {
  NSString *title = axCopyString(el, kAXTitleAttribute);
  NSString *desc = axCopyString(el, kAXDescriptionAttribute);
  NSString *val = axCopySafeValue(el);
  return (title && [title caseInsensitiveCompare:name] == NSOrderedSame) ||
         (desc && [desc caseInsensitiveCompare:name] == NSOrderedSame) ||
         (val && [val caseInsensitiveCompare:name] == NSOrderedSame);
}

// The caller releases what it returns: the list it was found in, which holds it, is gone by then. `root` itself is
// no match: a popup's own value is the option chosen now.
static AXUIElementRef copyDescendantNamed(AXUIElementRef root, NSString *name, int maxDepth) {
  if (!root || maxDepth < 1) return NULL;
  CFArrayRef children = (CFArrayRef)CFBridgingRetain(axCopyChildren(root));
  AXUIElementRef found = NULL;
  for (CFIndex i = 0; !found && i < CFArrayGetCount(children); i++) {
    AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(children, i);
    if (axIsSecureElement(child)) continue;
    found = axIsNamed(child, name) ? (AXUIElementRef)CFRetain(child) : copyDescendantNamed(child, name, maxDepth - 1);
  }
  CFRelease(children);
  return found;
}

static AXUIElementRef copyParent(AXUIElementRef el) {
  CFTypeRef parent = NULL;
  if (AXUIElementCopyAttributeValue(el, kAXParentAttribute, &parent) != kAXErrorSuccess || !parent) return NULL;
  if (CFGetTypeID(parent) == AXUIElementGetTypeID()) return (AXUIElementRef)parent;
  CFRelease(parent);
  return NULL;
}

static AXUIElementRef copyMenuIn(AXUIElementRef el) {
  for (id child in axCopyChildren(el)) {
    AXUIElementRef menu = (__bridge AXUIElementRef)child;
    if ([axCopyString(menu, kAXRoleAttribute) isEqualToString:@"AXMenu"]) return (AXUIElementRef)CFRetain(menu);
  }
  return NULL;
}

// What holds the page `el` is on, the outermost one for a list in a frame; NULL when it is on none.
static AXUIElementRef copyPageHolder(AXUIElementRef el) {
  AXUIElementRef holder = NULL;
  AXUIElementRef cur = (AXUIElementRef)CFRetain(el);
  for (int i = 0; cur && i < 100; i++) {
    AXUIElementRef parent = copyParent(cur);
    if (parent && [axCopyString(cur, kAXRoleAttribute) isEqualToString:@"AXWebArea"]) {
      if (holder) CFRelease(holder);
      holder = (AXUIElementRef)CFRetain(parent);
    }
    CFRelease(cur);
    cur = parent;
  }
  if (cur) CFRelease(cur);
  return holder;
}

// The menu that stands in `el` or in what `el` is in: Chrome shows a page's list right beside the page, Safari further up.
static AXUIElementRef copyMenuFrom(AXUIElementRef el) {
  AXUIElementRef cur = (AXUIElementRef)CFRetain(el);
  for (int i = 0; cur && i < 100; i++) {
    AXUIElementRef menu = copyMenuIn(cur);
    AXUIElementRef parent = menu ? NULL : copyParent(cur);
    CFRelease(cur);
    if (menu) return menu;
    cur = parent;
  }
  if (cur) CFRelease(cur);
  return NULL;
}

// Waits up to a second for such a menu to show (then returned), or for the one there to be gone.
static AXUIElementRef awaitMenuFrom(AXUIElementRef el, BOOL shown) {
  AXUIElementRef menu = copyMenuFrom(el);
  for (int i = 0; i < 20 && (menu != NULL) != shown && !atomic_load(&gStopRequested); i++) {
    if (menu) CFRelease(menu);
    usleep(50 * 1000);
    menu = copyMenuFrom(el);
  }
  return menu;
}

static AXUIElementRef findScrollAreaAncestor(AXUIElementRef el) {
  AXUIElementRef cur = el;
  CFRetain(cur);
  for (int i = 0; i < 8; i++) {
    NSString *role = axCopyString(cur, kAXRoleAttribute);
    if ([role isEqualToString:@"AXScrollArea"]) return cur; // caller releases
    CFTypeRef parent = NULL;
    if (AXUIElementCopyAttributeValue(cur, kAXParentAttribute, &parent) != kAXErrorSuccess || !parent) {
      CFRelease(cur);
      return NULL;
    }
    CFRelease(cur);
    if (CFGetTypeID(parent) != AXUIElementGetTypeID()) {
      CFRelease(parent);
      return NULL;
    }
    cur = (AXUIElementRef)parent;
  }
  CFRelease(cur);
  return NULL;
}

static NSDictionary *cmdAct(NSDictionary *req) {
  if (isScreenLocked()) {
    return @{ @"ok": @NO, @"code": @"screen_locked", @"error": @"The Mac's screen is locked." };
  }
  if (!AXIsProcessTrusted()) {
    return @{
      @"ok": @NO,
      @"code": @"missing_permission",
      @"missing": @[ @"accessibility" ],
      @"error": @"Accessibility permission isn't turned on for fleetd.",
    };
  }

  NSString *ref = [req[@"ref"] isKindOfClass:[NSString class]] ? req[@"ref"] : nil;
  NSString *op = [req[@"op"] isKindOfClass:[NSString class]] ? req[@"op"] : nil;
  if (ref.length == 0 || op.length == 0) {
    return @{ @"ok": @NO, @"code": @"invalid", @"error": @"screen_act requires ref and op." };
  }

  AXUIElementRef el = lookupRef(ref);
  if (!el) {
    return @{ @"ok": @NO, @"code": @"stale_ref", @"error": @"That element ref is no longer available; run screen_tree again." };
  }
  if (axElementBelongsToProtectedApp(el)) {
    return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
  }
  if (axIsSecureOrInsideSecure(el)) {
    return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"Password and secure fields are left alone." };
  }

  pid_t pid = 0;
  AXUIElementGetPid(el, &pid);
  NSRunningApplication *app = pid > 0 ? [NSRunningApplication runningApplicationWithProcessIdentifier:pid] : nil;
  NSString *role = axCopyString(el, kAXRoleAttribute) ?: @"AXUnknown";
  NSString *label = axCopyString(el, kAXTitleAttribute) ?: axCopyString(el, kAXDescriptionAttribute) ?: @"";

  if ([op isEqualToString:@"press"]) {
    NSArray<NSString *> *actions = axCopyActions(el);
    NSArray<NSString *> *order = @[ @"AXPress", @"AXConfirm", @"AXPick", @"AXShowMenu" ];
    NSString *chosen = nil;
    for (NSString *cand in order) {
      if ([actions containsObject:cand]) { chosen = cand; break; }
    }
    if (!chosen) chosen = @"AXPress";
    AXError err = AXUIElementPerformAction(el, (__bridge CFStringRef)chosen);
    if (err != kAXErrorSuccess) {
      return @{
        @"ok": @NO,
        @"code": @"ax_action_failed",
        @"error": [NSString stringWithFormat:@"The app did not accept %@ on %@ (AXError %d). You can fall back to screen_input if needed.", chosen, role, (int)err],
      };
    }
    return @{ @"ok": @YES, @"ref": ref, @"op": op, @"action": chosen, @"role": role, @"label": label, @"app": app.localizedName ?: @"", @"background": @YES };
  }

  if ([op isEqualToString:@"type"]) {
    NSString *text = [req[@"text"] isKindOfClass:[NSString class]] ? req[@"text"] : nil;
    if (!text) return @{ @"ok": @NO, @"code": @"invalid", @"error": @"type requires text." };
    BOOL replace = [req[@"replace"] isKindOfClass:[NSNumber class]] ? [req[@"replace"] boolValue] : YES;

    Boolean settable = false;
    AXUIElementIsAttributeSettable(el, kAXValueAttribute, &settable);
    AXError err = kAXErrorFailure;

    if (replace) {
      err = AXUIElementSetAttributeValue(el, kAXValueAttribute, (__bridge CFTypeRef)text);
    } else {
      BOOL readOk = NO;
      NSString *existing = axCopyFullStringValue(el, &readOk);
      if (readOk && existing != nil) {
        NSString *nextValue = [existing stringByAppendingString:text];
        err = AXUIElementSetAttributeValue(el, kAXValueAttribute, (__bridge CFTypeRef)nextValue);
      }
      // Never fall back to kAXSelectedTextAttribute on append: setting selected text overwrites any active selection.
    }
    if (err != kAXErrorSuccess) {
      return @{
        @"ok": @NO,
        @"code": @"ax_action_failed",
        @"error": [NSString stringWithFormat:@"Could not set text on %@ in the background (AXError %d, settable=%d). You can fall back to screen_input if needed.", role, (int)err, (int)settable],
      };
    }
    return @{ @"ok": @YES, @"ref": ref, @"op": op, @"role": role, @"label": label, @"app": app.localizedName ?: @"", @"background": @YES };
  }

  if ([op isEqualToString:@"choose"]) {
    NSString *option = [req[@"option"] isKindOfClass:[NSString class]] ? req[@"option"] : nil;
    if (option.length > 0) {
      const BOOL popup = [role isEqualToString:@"AXPopUpButton"] || [role isEqualToString:@"AXMenuButton"] || [role isEqualToString:@"AXComboBox"];
      // For a list on a page, a browser shows a menu of the Mac's own outside it, a moment later. Only a choice made
      // there is whole: one made on the page leaves that menu standing, and picking the option chosen already clears it.
      AXUIElementRef holder = popup ? copyPageHolder(el) : NULL;
      AXUIElementRef menu = holder ? copyMenuFrom(holder) : NULL;
      if (holder && !menu) {
        AXUIElementPerformAction(el, kAXPressAction);
        menu = awaitMenuFrom(holder, YES);
      }
      // Else first look among existing children (e.g. AXTabGroup, AXRadioGroup, AXList, AXMenu).
      AXUIElementRef match = copyDescendantNamed(menu ?: el, option, 4);
      if (!match && popup && !holder) {
        // Open menu/popup, locate matching menu item, press it.
        AXUIElementPerformAction(el, kAXPressAction);
        usleep(120 * 1000);
        match = copyDescendantNamed(el, option, 4);
      }
      if (!match) {
        // Cancel open popup if we opened one: most take it on their menu, not themselves.
        if (!menu) menu = copyMenuIn(el);
        AXUIElementPerformAction(menu ?: el, kAXCancelAction);
        if (menu) CFRelease(menu);
        if (holder) CFRelease(holder);
        return @{ @"ok": @NO, @"code": @"not_found", @"error": [NSString stringWithFormat:@"No matching option was found under %@.", role] };
      }
      if (axIsSecureOrInsideSecure(match)) {
        CFRelease(match);
        if (menu) CFRelease(menu);
        if (holder) CFRelease(holder);
        return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"Password and secure fields are left alone." };
      }
      AXError err = AXUIElementPerformAction(match, kAXPressAction);
      if (err != kAXErrorSuccess) {
        err = AXUIElementSetAttributeValue(match, kAXSelectedAttribute, kCFBooleanTrue);
      }
      CFRelease(match);
      if (menu) {
        // The page takes nothing else until its menu is gone.
        CFRelease(menu);
        menu = awaitMenuFrom(holder, NO);
        if (menu) CFRelease(menu);
      }
      if (holder) CFRelease(holder);
      if (err != kAXErrorSuccess) {
        return @{ @"ok": @NO, @"code": @"ax_action_failed", @"error": [NSString stringWithFormat:@"Could not choose that option (AXError %d).", (int)err] };
      }
      return @{ @"ok": @YES, @"ref": ref, @"op": op, @"option": option, @"role": role, @"label": label, @"app": app.localizedName ?: @"", @"background": @YES };
    } else {
      AXError err = AXUIElementSetAttributeValue(el, kAXSelectedAttribute, kCFBooleanTrue);
      if (err != kAXErrorSuccess) err = AXUIElementPerformAction(el, kAXPressAction);
      if (err != kAXErrorSuccess) {
        return @{ @"ok": @NO, @"code": @"ax_action_failed", @"error": [NSString stringWithFormat:@"Could not select %@ (AXError %d).", role, (int)err] };
      }
      return @{ @"ok": @YES, @"ref": ref, @"op": op, @"role": role, @"label": label, @"app": app.localizedName ?: @"", @"background": @YES };
    }
  }

  if ([op isEqualToString:@"scroll"]) {
    NSString *dir = [req[@"direction"] isKindOfClass:[NSString class]] ? req[@"direction"] : @"down";
    int amount = [req[@"amount"] isKindOfClass:[NSNumber class]] ? [req[@"amount"] intValue] : 3;
    if (amount < 1) amount = 1;
    if (amount > 20) amount = 20;

    AXUIElementRef scrollArea = findScrollAreaAncestor(el);
    if (scrollArea) {
      BOOL horizontal = [dir isEqualToString:@"left"] || [dir isEqualToString:@"right"];
      CFStringRef barAttr = horizontal ? kAXHorizontalScrollBarAttribute : kAXVerticalScrollBarAttribute;
      CFTypeRef barRef = NULL;
      if (AXUIElementCopyAttributeValue(scrollArea, barAttr, &barRef) == kAXErrorSuccess && barRef && CFGetTypeID(barRef) == AXUIElementGetTypeID()) {
        AXUIElementRef bar = (AXUIElementRef)barRef;
        CFTypeRef valRef = NULL;
        double cur = 0.0;
        if (AXUIElementCopyAttributeValue(bar, kAXValueAttribute, &valRef) == kAXErrorSuccess && valRef) {
          id v = CFBridgingRelease(valRef);
          if ([v isKindOfClass:[NSNumber class]]) cur = [(NSNumber *)v doubleValue];
        }
        double delta = 0.08 * (double)amount;
        if ([dir isEqualToString:@"up"] || [dir isEqualToString:@"left"]) delta = -delta;
        double next = cur + delta;
        if (next < 0.0) next = 0.0;
        if (next > 1.0) next = 1.0;
        AXError err = AXUIElementSetAttributeValue(bar, kAXValueAttribute, (__bridge CFTypeRef)@(next));
        CFRelease(barRef);
        CFRelease(scrollArea);
        if (err == kAXErrorSuccess) {
          return @{ @"ok": @YES, @"ref": ref, @"op": op, @"direction": dir, @"role": role, @"app": app.localizedName ?: @"", @"background": @YES };
        }
      } else {
        if (barRef) CFRelease(barRef);
        CFRelease(scrollArea);
      }
    }
    // Fallback: AXScrollToVisible on the element itself.
    AXError err = AXUIElementPerformAction(el, CFSTR("AXScrollToVisible"));
    if (err != kAXErrorSuccess) {
      return @{ @"ok": @NO, @"code": @"ax_action_failed", @"error": @"Could not scroll that element via Accessibility; you can fall back to screen_input scroll." };
    }
    return @{ @"ok": @YES, @"ref": ref, @"op": op, @"direction": dir, @"role": role, @"app": app.localizedName ?: @"", @"background": @YES };
  }

  if ([op isEqualToString:@"focus"]) {
    AXError err = AXUIElementSetAttributeValue(el, kAXFocusedAttribute, kCFBooleanTrue);
    if (err != kAXErrorSuccess) {
      err = AXUIElementPerformAction(el, kAXRaiseAction);
    }
    if (err != kAXErrorSuccess) {
      return @{ @"ok": @NO, @"code": @"ax_action_failed", @"error": [NSString stringWithFormat:@"Could not focus %@ (AXError %d).", role, (int)err] };
    }
    return @{ @"ok": @YES, @"ref": ref, @"op": op, @"role": role, @"label": label, @"app": app.localizedName ?: @"" };
  }

  return @{ @"ok": @NO, @"code": @"invalid", @"error": [NSString stringWithFormat:@"Unknown screen_act op \"%@\".", op] };
}

// ---------------------------------------------------------------------------
// Keyboard mapping and CGEvent fallback input
// ---------------------------------------------------------------------------

static BOOL keyNameToCode(NSString *name, CGKeyCode *outCode, CGEventFlags *outExtraFlags) {
  if (!name || name.length == 0) return NO;
  if (outExtraFlags) *outExtraFlags = 0;
  NSString *lower = name.lowercaseString;

  static NSDictionary<NSString *, NSNumber *> *map = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    map = @{
      @"a": @0, @"s": @1, @"d": @2, @"f": @3, @"h": @4, @"g": @5, @"z": @6, @"x": @7, @"c": @8, @"v": @9,
      @"b": @11, @"q": @12, @"w": @13, @"e": @14, @"r": @15, @"y": @16, @"t": @17,
      @"1": @18, @"2": @19, @"3": @20, @"4": @21, @"6": @22, @"5": @23, @"=": @24, @"9": @25, @"7": @26,
      @"-": @27, @"8": @28, @"0": @29, @"]": @30, @"o": @31, @"u": @32, @"[": @33, @"i": @34, @"p": @35,
      @"return": @36, @"enter": @36, @"l": @37, @"j": @38, @"'": @39, @"k": @40, @";": @41, @"\\": @42,
      @",": @43, @"/": @44, @"n": @45, @"m": @46, @".": @47, @"tab": @48, @"space": @49, @" ": @49, @"`": @50,
      @"backspace": @51, @"delete": @117, @"forwarddelete": @117, @"escape": @53, @"esc": @53,
      @"cmd": @55, @"command": @55, @"super": @55, @"meta": @55,
      @"shift": @56, @"capslock": @57, @"option": @58, @"alt": @58, @"ctrl": @59, @"control": @59,
      @"f1": @122, @"f2": @120, @"f3": @99, @"f4": @118, @"f5": @96, @"f6": @97,
      @"f7": @98, @"f8": @100, @"f9": @101, @"f10": @109, @"f11": @103, @"f12": @111,
      @"home": @115, @"pageup": @116, @"end": @119, @"pagedown": @121,
      @"left": @123, @"arrowleft": @123, @"right": @124, @"arrowright": @124,
      @"down": @125, @"arrowdown": @125, @"up": @126, @"arrowup": @126,
    };
  });

  NSNumber *found = map[lower];
  if (found) {
    CGKeyCode kc = (CGKeyCode)found.unsignedShortValue;
    *outCode = kc;
    if (outExtraFlags) *outExtraFlags = modifierMaskForKeyCode(kc);
    return YES;
  }
  return NO;
}

static BOOL parseKeyCombo(NSString *spec, CGKeyCode *outCode, CGEventFlags *outFlags) {
  if (!spec || spec.length == 0) return NO;
  NSArray<NSString *> *parts = [spec componentsSeparatedByString:@"+"];
  CGEventFlags flags = 0;
  NSString *mainPart = nil;

  for (NSUInteger i = 0; i < parts.count; i++) {
    NSString *p = [parts[i] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if (p.length == 0) continue;
    NSString *low = p.lowercaseString;
    BOOL isLast = (i == parts.count - 1);
    if (!isLast) {
      if ([low isEqualToString:@"cmd"] || [low isEqualToString:@"command"] || [low isEqualToString:@"meta"] || [low isEqualToString:@"super"]) {
        flags |= kCGEventFlagMaskCommand;
      } else if ([low isEqualToString:@"shift"]) {
        flags |= kCGEventFlagMaskShift;
      } else if ([low isEqualToString:@"alt"] || [low isEqualToString:@"option"] || [low isEqualToString:@"opt"]) {
        flags |= kCGEventFlagMaskAlternate;
      } else if ([low isEqualToString:@"ctrl"] || [low isEqualToString:@"control"]) {
        flags |= kCGEventFlagMaskControl;
      } else {
        return NO;
      }
    } else {
      mainPart = p;
    }
  }
  if (!mainPart) return NO;
  CGEventFlags extra = 0;
  if (!keyNameToCode(mainPart, outCode, &extra)) return NO;
  *outFlags = flags | extra;
  return YES;
}

static NSDictionary *cmdInput(NSDictionary *req) {
  initHeldState();
  if (isScreenLocked()) {
    if (hasAnyHeldInput()) releaseAllHeldInput();
    return @{ @"ok": @NO, @"code": @"screen_locked", @"error": @"The Mac's screen is locked." };
  }
  if (!AXIsProcessTrusted()) {
    return @{
      @"ok": @NO,
      @"code": @"missing_permission",
      @"missing": @[ @"accessibility" ],
      @"error": @"Accessibility permission isn't turned on for fleetd.",
    };
  }
  // System login, lock, screen saver, and authentication prompts block all pointer and keyboard input
  // while safely releasing any previously held input first.
  // fleetd's own app is allowed to stay frontmost for pointer actions aimed at other visible apps
  // (point-checked below by elementAtPointIsProtectedOrSecure) and for releasing already-held inputs;
  // keyboard actions aimed at fleetd are refused below.
  if (frontmostAppIsSystemProtected()) {
    if (hasAnyHeldInput()) releaseAllHeldInput();
    return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
  }

  NSString *kind = [req[@"inputKind"] isKindOfClass:[NSString class]] ? req[@"inputKind"] : nil;
  if (kind.length == 0) {
    return @{ @"ok": @NO, @"code": @"invalid", @"error": @"screen_input requires inputKind." };
  }

  // Enforce explicit app / windowTitle targets before posting global input events (never block release events).
  NSString *appQuery = [req[@"app"] isKindOfClass:[NSString class]]
    ? [req[@"app"] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
    : nil;
  NSString *winQuery = [req[@"windowTitle"] isKindOfClass:[NSString class]]
    ? [req[@"windowTitle"] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
    : nil;
  pid_t targetPid = 0;
  BOOL isReleaseKind = [kind isEqualToString:@"mouse_up"] || [kind isEqualToString:@"key_up"];
  if (!isReleaseKind && (appQuery.length > 0 || winQuery.length > 0)) {
    if (appQuery.length > 0) {
      NSRunningApplication *resolved = findRunningApp(appQuery);
      if (!resolved) {
        NSRunningApplication *front = liveFrontmostApp();
        return @{
          @"ok": @NO,
          @"code": @"target_mismatch",
          @"error": [NSString stringWithFormat:@"Cannot send input to \"%@\" because it is not running (\"%@\" is currently in front).", appQuery, front.localizedName ?: @"another app"],
        };
      }
      if (isProtectedApp(resolved)) {
        return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
      }
      targetPid = resolved.processIdentifier;
    }
    NSDictionary *focusErr = checkFrontmostTarget(targetPid, appQuery, winQuery);
    if (focusErr) return focusErr;
  }

  BOOL hasX = [req[@"x"] isKindOfClass:[NSNumber class]];
  BOOL hasY = [req[@"y"] isKindOfClass:[NSNumber class]];
  CGPoint pt = CGPointMake(hasX ? [req[@"x"] doubleValue] : 0.0, hasY ? [req[@"y"] doubleValue] : 0.0);
  int btn = parseMouseButton([req[@"button"] isKindOfClass:[NSString class]] ? req[@"button"] : nil);
  if (btn < 0) {
    return @{ @"ok": @NO, @"code": @"invalid", @"error": @"button must be left, right, or middle." };
  }

  // Pointer actions: guard against clicking/dragging onto a password field, fleetd, protected auth dialog, or wrong target.
  if ([kind isEqualToString:@"click"] || [kind isEqualToString:@"double_click"] || [kind isEqualToString:@"right_click"] ||
      [kind isEqualToString:@"move"] || [kind isEqualToString:@"drag"] || [kind isEqualToString:@"mouse_down"] || [kind isEqualToString:@"mouse_up"]) {
    if (!hasX || !hasY) {
      return @{ @"ok": @NO, @"code": @"invalid", @"error": [NSString stringWithFormat:@"%@ requires numeric x and y.", kind] };
    }
    if (![kind isEqualToString:@"move"] && ![kind isEqualToString:@"mouse_up"]) {
      BOOL isSec = NO;
      if (elementAtPointIsProtectedOrSecure(pt.x, pt.y, &isSec)) {
        return @{
          @"ok": @NO,
          @"code": @"forbidden",
          @"error": isSec ? @"Password and secure fields are left alone." : @"fleetd and system login/security prompts are left alone.",
        };
      }
    }
    if (![kind isEqualToString:@"mouse_up"] && (targetPid > 0 || winQuery.length > 0)) {
      NSDictionary *ptErr = verifyPointInputTarget(pt, targetPid, appQuery, winQuery);
      if (ptErr) return ptErr;
    }
  }

  if ([kind isEqualToString:@"move"]) {
    CGEventRef ev = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
    if (ev) {
      applyHeldEventFlags(ev, 0);
      CGEventPost(kCGHIDEventTap, ev);
      CFRelease(ev);
    }
    return @{ @"ok": @YES, @"inputKind": kind, @"x": @(pt.x), @"y": @(pt.y), @"held": @(hasAnyHeldInput()) };
  }

  if ([kind isEqualToString:@"click"] || [kind isEqualToString:@"double_click"] || [kind isEqualToString:@"right_click"]) {
    int useBtn = [kind isEqualToString:@"right_click"] ? 1 : btn;
    int clicks = [kind isEqualToString:@"double_click"] ? 2 : 1;
    for (int c = 1; c <= clicks; c++) {
      if (atomic_load(&gStopRequested)) {
        releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
      }
      if (c > 1 && (targetPid > 0 || winQuery.length > 0)) {
        NSDictionary *ptErr = verifyPointInputTarget(pt, targetPid, appQuery, winQuery);
        if (ptErr) {
          releaseAllHeldInput();
          return ptErr;
        }
      }
      CGEventRef down = CGEventCreateMouseEvent(NULL, mouseDownTypeForButton(useBtn), pt, cgMouseButton(useBtn));
      if (down) {
        CGEventSetIntegerValueField(down, kCGMouseEventClickState, c);
        pthread_mutex_lock(&gHeldLock);
        if (atomic_load(&gStopRequested)) {
          pthread_mutex_unlock(&gHeldLock);
          CFRelease(down);
          releaseAllHeldInput();
          return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
        }
        applyHeldEventFlagsLocked(down, 0);
        gHeldButtons[useBtn].held = YES;
        gHeldButtons[useBtn].pos = pt;
        CGEventPost(kCGHIDEventTap, down);
        pthread_mutex_unlock(&gHeldLock);
        CFRelease(down);
      }
      usleep(25 * 1000);
      CGEventRef up = CGEventCreateMouseEvent(NULL, mouseUpTypeForButton(useBtn), pt, cgMouseButton(useBtn));
      pthread_mutex_lock(&gHeldLock);
      if (up) {
        CGEventSetIntegerValueField(up, kCGMouseEventClickState, c);
        applyHeldEventFlagsLocked(up, 0);
        CGEventPost(kCGHIDEventTap, up);
        CFRelease(up);
      }
      gHeldButtons[useBtn].held = NO;
      pthread_mutex_unlock(&gHeldLock);
      if (c < clicks) usleep(40 * 1000);
    }
    return @{ @"ok": @YES, @"inputKind": kind, @"x": @(pt.x), @"y": @(pt.y), @"held": @(hasAnyHeldInput()) };
  }

  if ([kind isEqualToString:@"mouse_down"]) {
    CGEventRef down = CGEventCreateMouseEvent(NULL, mouseDownTypeForButton(btn), pt, cgMouseButton(btn));
    if (down) {
      pthread_mutex_lock(&gHeldLock);
      if (atomic_load(&gStopRequested)) {
        pthread_mutex_unlock(&gHeldLock);
        CFRelease(down);
        releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
      }
      applyHeldEventFlagsLocked(down, 0);
      gHeldButtons[btn].held = YES;
      gHeldButtons[btn].pos = pt;
      CGEventPost(kCGHIDEventTap, down);
      pthread_mutex_unlock(&gHeldLock);
      CFRelease(down);
    }
    return @{ @"ok": @YES, @"inputKind": kind, @"x": @(pt.x), @"y": @(pt.y), @"held": @(hasAnyHeldInput()) };
  }

  if ([kind isEqualToString:@"mouse_up"]) {
    BOOL targetProtected = elementAtPointIsProtectedOrSecure(pt.x, pt.y, NULL);
    BOOL frontProtected = frontmostAppIsProtected();
    pthread_mutex_lock(&gHeldLock);
    BOOL wasHeld = gHeldButtons[btn].held;
    if ((targetProtected || frontProtected) && !wasHeld) {
      pthread_mutex_unlock(&gHeldLock);
      return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
    }
    // If the release point sits over fleetd or another protected window, post the mouse-up at the
    // saved non-protected press position so the held button releases safely without dropping onto fleetd.
    CGPoint upPt = (targetProtected && wasHeld) ? gHeldButtons[btn].pos : pt;
    CGEventRef up = CGEventCreateMouseEvent(NULL, mouseUpTypeForButton(btn), upPt, cgMouseButton(btn));
    if (up) {
      applyHeldEventFlagsLocked(up, 0);
      CGEventPost(kCGHIDEventTap, up);
      CFRelease(up);
    }
    gHeldButtons[btn].held = NO;
    pthread_mutex_unlock(&gHeldLock);
    return @{ @"ok": @YES, @"inputKind": kind, @"x": @(upPt.x), @"y": @(upPt.y), @"held": @(hasAnyHeldInput()) };
  }

  if ([kind isEqualToString:@"drag"]) {
    if (![req[@"toX"] isKindOfClass:[NSNumber class]] || ![req[@"toY"] isKindOfClass:[NSNumber class]]) {
      return @{ @"ok": @NO, @"code": @"invalid", @"error": @"drag requires toX and toY." };
    }
    CGPoint endPt = CGPointMake([req[@"toX"] doubleValue], [req[@"toY"] doubleValue]);
    BOOL isSec = NO;
    if (elementAtPointIsProtectedOrSecure(endPt.x, endPt.y, &isSec)) {
      return @{
        @"ok": @NO,
        @"code": @"forbidden",
        @"error": isSec ? @"Password and secure fields are left alone." : @"fleetd and system login/security prompts are left alone.",
      };
    }
    if (targetPid > 0 || winQuery.length > 0) {
      NSDictionary *endErr = verifyPointInputTarget(endPt, targetPid, appQuery, winQuery);
      if (endErr) return endErr;
    }

    CGEventRef down = CGEventCreateMouseEvent(NULL, mouseDownTypeForButton(btn), pt, cgMouseButton(btn));
    if (down) {
      pthread_mutex_lock(&gHeldLock);
      if (atomic_load(&gStopRequested)) {
        pthread_mutex_unlock(&gHeldLock);
        CFRelease(down);
        releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
      }
      applyHeldEventFlagsLocked(down, 0);
      gHeldButtons[btn].held = YES;
      gHeldButtons[btn].pos = pt;
      CGEventPost(kCGHIDEventTap, down);
      pthread_mutex_unlock(&gHeldLock);
      CFRelease(down);
    }
    const int steps = 12;
    for (int i = 1; i <= steps; i++) {
      if (atomic_load(&gStopRequested)) {
        releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
      }
      double t = (double)i / (double)steps;
      CGPoint cur = CGPointMake(pt.x + (endPt.x - pt.x) * t, pt.y + (endPt.y - pt.y) * t);
      pthread_mutex_lock(&gHeldLock);
      gHeldButtons[btn].pos = cur;
      CGEventRef dragEv = CGEventCreateMouseEvent(NULL, mouseDragTypeForButton(btn), cur, cgMouseButton(btn));
      if (dragEv) {
        applyHeldEventFlagsLocked(dragEv, 0);
        CGEventPost(kCGHIDEventTap, dragEv);
        CFRelease(dragEv);
      }
      pthread_mutex_unlock(&gHeldLock);
      usleep(12 * 1000);
    }
    CGEventRef up = CGEventCreateMouseEvent(NULL, mouseUpTypeForButton(btn), endPt, cgMouseButton(btn));
    pthread_mutex_lock(&gHeldLock);
    if (up) {
      applyHeldEventFlagsLocked(up, 0);
      CGEventPost(kCGHIDEventTap, up);
      CFRelease(up);
    }
    gHeldButtons[btn].held = NO;
    pthread_mutex_unlock(&gHeldLock);
    return @{ @"ok": @YES, @"inputKind": kind, @"x": @(pt.x), @"y": @(pt.y), @"toX": @(endPt.x), @"toY": @(endPt.y), @"held": @(hasAnyHeldInput()) };
  }

  if ([kind isEqualToString:@"scroll"]) {
    CGPoint checkPt = pt;
    if (!hasX || !hasY) {
      CGEventRef posEv = CGEventCreate(NULL);
      checkPt = posEv ? CGEventGetLocation(posEv) : CGPointZero;
      if (posEv) CFRelease(posEv);
    }
    BOOL isSec = NO;
    if (elementAtPointIsProtectedOrSecure(checkPt.x, checkPt.y, &isSec)) {
      return @{
        @"ok": @NO,
        @"code": @"forbidden",
        @"error": isSec ? @"Password and secure fields are left alone." : @"fleetd and system login/security prompts are left alone.",
      };
    }
    if (targetPid > 0 || winQuery.length > 0) {
      NSDictionary *ptErr = verifyPointInputTarget(checkPt, targetPid, appQuery, winQuery);
      if (ptErr) return ptErr;
    }
    if (hasX && hasY) {
      CGEventRef mv = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
      if (mv) {
        applyHeldEventFlags(mv, 0);
        CGEventPost(kCGHIDEventTap, mv);
        CFRelease(mv);
      }
    }
    int dy = [req[@"deltaY"] isKindOfClass:[NSNumber class]] ? [req[@"deltaY"] intValue] : 0;
    int dx = [req[@"deltaX"] isKindOfClass:[NSNumber class]] ? [req[@"deltaX"] intValue] : 0;
    CGEventRef sc = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitLine, 2, dy, dx);
    if (sc) {
      applyHeldEventFlags(sc, 0);
      CGEventPost(kCGHIDEventTap, sc);
      CFRelease(sc);
    }
    return @{ @"ok": @YES, @"inputKind": kind, @"deltaX": @(dx), @"deltaY": @(dy), @"held": @(hasAnyHeldInput()) };
  }

  // Keyboard actions: refuse new keyboard input if fleetd or a secure text field is focused,
  // releasing any already-held keys/buttons on that focus transition. key_up is allowed to release
  // an already-held key even if focus moved to fleetd in the meantime.
  if ([kind isEqualToString:@"key"] || [kind isEqualToString:@"key_down"] || [kind isEqualToString:@"key_up"] || [kind isEqualToString:@"type"]) {
    if (![kind isEqualToString:@"key_up"]) {
      if (frontmostAppIsProtected()) {
        if (hasAnyHeldInput()) releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
      }
      if (focusedElementIsSecure()) {
        if (hasAnyHeldInput()) releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"Password and secure fields are left alone." };
      }
    }
  }

  if ([kind isEqualToString:@"key"] || [kind isEqualToString:@"key_down"] || [kind isEqualToString:@"key_up"]) {
    NSString *keySpec = [req[@"key"] isKindOfClass:[NSString class]] ? req[@"key"] : nil;
    CGKeyCode kc = 0;
    CGEventFlags flags = 0;
    if (!parseKeyCombo(keySpec, &kc, &flags)) {
      return @{ @"ok": @NO, @"code": @"invalid", @"error": @"Unrecognized key." };
    }

    if ([kind isEqualToString:@"key_down"]) {
      CGEventRef down = CGEventCreateKeyboardEvent(NULL, kc, true);
      if (down) {
        pthread_mutex_lock(&gHeldLock);
        if (atomic_load(&gStopRequested)) {
          pthread_mutex_unlock(&gHeldLock);
          CFRelease(down);
          releaseAllHeldInput();
          return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
        }
        heldKeyAddLocked(kc);
        gHeldModifiers = gHeldModifiers | heldModifierFlagsLocked() | flags;
        CGEventSetFlags(down, gHeldModifiers);
        CGEventPost(kCGHIDEventTap, down);
        pthread_mutex_unlock(&gHeldLock);
        CFRelease(down);
      }
      return @{ @"ok": @YES, @"inputKind": kind, @"key": keySpec, @"held": @(hasAnyHeldInput()) };
    }
    if ([kind isEqualToString:@"key_up"]) {
      BOOL frontProtected = frontmostAppIsProtected();
      pthread_mutex_lock(&gHeldLock);
      BOOL wasHeld = heldKeyContainsLocked(kc) || (flags != 0 && (gHeldModifiers & flags) != 0);
      if (frontProtected && !wasHeld) {
        pthread_mutex_unlock(&gHeldLock);
        if (hasAnyHeldInput()) releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
      }
      CGEventFlags nextMods = gHeldModifiers & ~flags;
      for (int i = 0; i < gHeldKeyCount; i++) {
        if (gHeldKeyCodes[i] != kc) {
          nextMods |= modifierMaskForKeyCode(gHeldKeyCodes[i]);
        }
      }
      CGEventRef up = CGEventCreateKeyboardEvent(NULL, kc, false);
      if (up) {
        CGEventSetFlags(up, nextMods);
        CGEventPost(kCGHIDEventTap, up);
        CFRelease(up);
      }
      heldKeyRemoveLocked(kc);
      gHeldModifiers = nextMods;
      pthread_mutex_unlock(&gHeldLock);
      return @{ @"ok": @YES, @"inputKind": kind, @"key": keySpec, @"held": @(hasAnyHeldInput()) };
    }

    // key press (down + up): attach any currently held modifiers and restore them afterward.
    BOOL wasAlreadyHeld = NO;
    CGEventFlags baseHeld = 0;
    CGEventRef down = CGEventCreateKeyboardEvent(NULL, kc, true);
    pthread_mutex_lock(&gHeldLock);
    if (atomic_load(&gStopRequested)) {
      pthread_mutex_unlock(&gHeldLock);
      if (down) CFRelease(down);
      releaseAllHeldInput();
      return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
    }
    wasAlreadyHeld = heldKeyContainsLocked(kc);
    baseHeld = gHeldModifiers | heldModifierFlagsLocked();
    CGEventFlags combined = baseHeld | flags;
    heldKeyAddLocked(kc);
    gHeldModifiers = combined;
    if (down) {
      CGEventSetFlags(down, combined);
      CGEventPost(kCGHIDEventTap, down);
      CFRelease(down);
    }
    pthread_mutex_unlock(&gHeldLock);

    usleep(20 * 1000);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL, kc, false);
    pthread_mutex_lock(&gHeldLock);
    if (up) {
      CGEventSetFlags(up, baseHeld);
      CGEventPost(kCGHIDEventTap, up);
      CFRelease(up);
    }
    if (!wasAlreadyHeld) {
      heldKeyRemoveLocked(kc);
    }
    gHeldModifiers = baseHeld;
    pthread_mutex_unlock(&gHeldLock);
    return @{ @"ok": @YES, @"inputKind": kind, @"key": keySpec, @"held": @(hasAnyHeldInput()) };
  }

  if ([kind isEqualToString:@"type"]) {
    NSString *text = [req[@"text"] isKindOfClass:[NSString class]] ? req[@"text"] : nil;
    if (!text) return @{ @"ok": @NO, @"code": @"invalid", @"error": @"type requires text." };
    NSUInteger len = text.length;
    NSUInteger idx = 0;
    while (idx < len) {
      if (atomic_load(&gStopRequested)) {
        releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
      }
      // Re-check protected app, secure focus, and explicit target on every chunk in case focus shifted mid-typing.
      if (frontmostAppIsProtected()) {
        releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"fleetd and system login/security prompts are left alone." };
      }
      if (focusedElementIsSecure()) {
        releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"forbidden", @"error": @"Password and secure fields are left alone." };
      }
      if (targetPid > 0 || winQuery.length > 0) {
        NSDictionary *midErr = checkFrontmostTarget(targetPid, appQuery, winQuery);
        if (midErr) {
          releaseAllHeldInput();
          return midErr;
        }
      }
      NSUInteger chunk = MIN((NSUInteger)16, len - idx);
      UniChar buf[16];
      [text getCharacters:buf range:NSMakeRange(idx, chunk)];
      if (!postUnicodeTypeChunk(buf, (UniCharCount)chunk)) {
        releaseAllHeldInput();
        return @{ @"ok": @NO, @"code": @"stopped", @"error": @"Stopped by the person at the computer." };
      }
      idx += chunk;
      if (idx < len) usleep(15 * 1000);
    }
    return @{ @"ok": @YES, @"inputKind": kind, @"length": @(len), @"held": @(hasAnyHeldInput()) };
  }

  return @{ @"ok": @NO, @"code": @"invalid", @"error": [NSString stringWithFormat:@"Unknown inputKind \"%@\".", kind] };
}

// ---------------------------------------------------------------------------
// NDJSON stdio loop
// ---------------------------------------------------------------------------

static void writeJsonLine(NSDictionary *dict) {
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
  if (!data) {
    const char *fallback = "{\"ok\":false,\"error\":\"Failed to serialize response.\"}\n";
    fwrite(fallback, 1, strlen(fallback), stdout);
    fflush(stdout);
    return;
  }
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static dispatch_source_t installSignalReleaseSource(int sig) {
  signal(sig, SIG_IGN);
  dispatch_source_t src = dispatch_source_create(
    DISPATCH_SOURCE_TYPE_SIGNAL,
    (uintptr_t)sig,
    0,
    gSignalQueue
  );
  if (src) {
    dispatch_source_set_event_handler(src, ^{
      atomic_store(&gStopRequested, true);
      releaseAllHeldInputAndExit(YES, NULL, NULL);
    });
    dispatch_resume(src);
  }
  return src;
}

int main(int argc, const char *argv[]) {
  (void)argc;
  (void)argv;
  initSelfProtection();
  // Serial off-main-thread GCD signal sources release every held mouse button and key immediately on
  // SIGTERM/SIGINT even while the main thread is blocked in ScreenCaptureKit or Accessibility.
  gSignalQueue = dispatch_queue_create("sh.fleetd.mac-screen.signal", DISPATCH_QUEUE_SERIAL);
  gSigTermSource = installSignalReleaseSource(SIGTERM);
  gSigIntSource = installSignalReleaseSource(SIGINT);
  signal(SIGPIPE, SIG_IGN);

  initHeldState();

  char *line = NULL;
  size_t cap = 0;
  ssize_t nread = 0;

  while (!atomic_load(&gStopRequested) && (nread = getline(&line, &cap, stdin)) > 0) {
    @autoreleasepool {
      // Strip trailing newline
      while (nread > 0 && (line[nread - 1] == '\n' || line[nread - 1] == '\r')) {
        line[--nread] = '\0';
      }
      if (nread == 0) continue;

      NSData *raw = [NSData dataWithBytes:line length:(NSUInteger)nread];
      NSError *parseErr = nil;
      id parsed = [NSJSONSerialization JSONObjectWithData:raw options:0 error:&parseErr];
      if (![parsed isKindOfClass:[NSDictionary class]]) {
        writeJsonLine(@{ @"ok": @NO, @"code": @"invalid", @"error": @"Invalid JSON request." });
        continue;
      }
      NSDictionary *req = (NSDictionary *)parsed;
      id reqId = req[@"id"];
      NSString *cmd = [req[@"cmd"] isKindOfClass:[NSString class]] ? req[@"cmd"] : @"";
      pumpMainRunLoop();

      NSDictionary *result = nil;
      if ([cmd isEqualToString:@"permissions"]) {
        result = cmdPermissions();
      } else if ([cmd isEqualToString:@"apps"]) {
        result = cmdApps();
      } else if ([cmd isEqualToString:@"screenshot"]) {
        result = cmdScreenshot(req);
      } else if ([cmd isEqualToString:@"tree"]) {
        result = cmdTree(req);
      } else if ([cmd isEqualToString:@"act"]) {
        result = cmdAct(req);
      } else if ([cmd isEqualToString:@"input"]) {
        result = cmdInput(req);
      } else if ([cmd isEqualToString:@"release_all"]) {
        result = releaseAllHeldInput();
      } else if ([cmd isEqualToString:@"quit"]) {
        result = releaseAllHeldInput();
        NSMutableDictionary *resp = [result mutableCopy];
        if (reqId) resp[@"id"] = reqId;
        writeJsonLine(resp);
        break;
      } else {
        result = @{ @"ok": @NO, @"code": @"invalid", @"error": [NSString stringWithFormat:@"Unknown helper command \"%@\".", cmd] };
      }

      NSMutableDictionary *resp = [result mutableCopy];
      if (reqId) resp[@"id"] = reqId;
      writeJsonLine(resp);
    }
  }

  @autoreleasepool {
    // Always release any held mouse buttons or keys on stdin EOF, signal, or normal exit.
    releaseAllHeldInput();
  }
  free(line);
  return 0;
}
