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
