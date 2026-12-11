// Claude Code's fast mode: a session launched at Fast starts claude with `fastMode` in fleetd's settings overlay.
import { expect, test } from "bun:test";
import { settingsOverlay } from "../../src/node/sessions/index.ts";

test("a Fast launch turns on claude's fast mode in fleetd's settings overlay; Standard leaves it off", () => {
  const overlay = (fast: boolean) => JSON.parse(settingsOverlay({}, {}, "claude-opus-5-5", [], fast, false, "/hold")) as { fastMode?: unknown };
  expect(overlay(true).fastMode).toBe(true);
  expect(overlay(false).fastMode).toBeUndefined();
});
