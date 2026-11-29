// The desktop and web apps' error reports: what leaves the app (scrubbed, quoted text left out, the route's shape),
// and how often (the same error once an hour, at most REPORTS_PER_HOUR in all).
import { describe, expect, it, vi } from "vitest";
import { desktopPlatform, ErrorReports, REPORTS_PER_HOUR, reportOf, routeHub } from "./errorReport";

const build = { platform: "mac" as const, build: "0.9.66", os: "26.1", home: "/Users/ada" };
const window = { width: 1512, height: 956 };

describe("reportOf", () => {
  it("says what failed and where, never a key, a quoted value, a path's home or the route's ids", () => {
    const report = reportOf(
      {
        what: "the conversation",
        error: {
          name: "Error",
          message: `send failed: token=abc123def456ghi789 for "the words the person typed into the composer"`,
          stack: "Error: send failed\n    at send (/Users/ada/Applications/fleetd.app/Contents/Resources/app.asar/out/renderer/main.js:1:2)\n    at onClick (main.js:3:4)",
        },
        route: "#/project/devbox/1f0c?message=m4",
        window,
      },
      build,
      Date.UTC(2026, 10, 28, 20, 0),
    );
    expect(report).toEqual({
      at: "2026-11-28T20:00:00.000Z",
      build: "0.9.66",
      fatal: false,
      message: 'the conversation: Error: send failed: token=[redacted] for "…"',
      platform: "mac",
      stack: "at send (~/Applications/fleetd.app/Contents/Resources/app.asar/out/renderer/main.js:1:2)\nat onClick (main.js:3:4)",
      wide: false,
      window: "1512x956",
      screen: "#/project/…",
      os: "26.1",
    });
  });

  it("fits the schema whatever it is given: a window of none, an error of none, a long message", () => {
    const report = reportOf({ what: "x".repeat(900), window: { width: Number.NaN, height: -4 }, fatal: true }, { platform: "web", build: "" }, 0);
    expect(report.window).toBe("0x0");
    expect(report.message).toHaveLength(500);
    expect(report).toMatchObject({ build: "unknown", stack: "", fatal: true, platform: "web" });
    expect(report).not.toHaveProperty("screen");
    expect(report).not.toHaveProperty("os");
  });

  it("names the platform and the workspace a route names", () => {
    expect([desktopPlatform("darwin"), desktopPlatform("win32"), desktopPlatform("linux")]).toEqual(["mac", "windows", "linux"]);
    expect(routeHub("#/project/devbox/p1?at=3f2b9c1e00004000&message=m4")).toBe("3f2b9c1e00004000");
    expect(routeHub("#/settings/general")).toBeNull();
    expect(routeHub(undefined)).toBeNull();
  });
});

describe("ErrorReports", () => {
  const report = (message: string) => reportOf({ what: message, window }, build, 0);

  it("sends each error once an hour, to the workspace asked for, and at most an hour's worth", () => {
    let now = 0;
    const send = vi.fn(() => Promise.resolve());
    const reports = new ErrorReports(send, () => now);
    expect(reports.add(report("a"), "acme")).toBe(true);
    expect(reports.add(report("a"), "acme")).toBe(false);
    expect(send).toHaveBeenCalledWith("acme", [report("a")]);
    for (let i = 1; i < REPORTS_PER_HOUR; i++) reports.add(report(`b${String(i)}`), null);
    expect(reports.add(report("one too many"), null)).toBe(false);
    expect(send).toHaveBeenCalledTimes(REPORTS_PER_HOUR);
    now += 3_600_000;
    expect(reports.add(report("a"), "acme")).toBe(true);
  });

  it("drops a send that fails: the app log has it either way", async () => {
    const reports = new ErrorReports(() => Promise.reject(new Error("offline")));
    expect(reports.add(report("a"), null)).toBe(true);
    await Promise.resolve();
  });
});
