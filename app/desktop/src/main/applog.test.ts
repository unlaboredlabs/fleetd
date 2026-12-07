import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppLog } from "./applog";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-applog-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the app log", () => {
  it("writes an error's message and stack, the version and the route, and nothing secret", () => {
    const file = join(temp(), "logs", "app.log");
    const log = new AppLog(file, { version: "0.4.1", home: "/home/dev", now: () => Date.UTC(2026, 9, 22, 11, 29) });
    const error = new RangeError("Invalid time value");
    error.stack = "RangeError: Invalid time value\n    at dayKey (/home/dev/app/out/renderer/a.js:1:2)";
    log.write({ source: "window", what: "the conversation hit an error", error, route: "#/project/devbox/dcffccea?message=m4" });
    log.write({ source: "main", what: `couldn't connect with fld_${"a".repeat(52)}` });
    expect(readFileSync(file, "utf8")).toBe(
      [
        "2026-10-22T11:29:00.000Z window v0.4.1 #/project/…: the conversation hit an error",
        "  RangeError: Invalid time value",
        "      at dayKey (~/app/out/renderer/a.js:1:2)",
        "2026-10-22T11:29:00.000Z main v0.4.1: couldn't connect with [redacted]",
        "",
      ].join("\n"),
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
