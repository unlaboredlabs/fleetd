import { describe, expect, it } from "vitest";
import type { ActionItem } from "./contracts";
import { actionLabel, browserFailed, mergeSteps } from "./steps";

const AT = "2026-11-26T10:00:00.000Z";
const action = (a: Partial<ActionItem> & Pick<ActionItem, "kind" | "summary">): ActionItem & { target?: string } => ({ at: AT, status: "completed", failed: false, ...a });

describe("failed only when the step failed", () => {
  it("an open that worked is not failed because a command after it exited 1", () => {
    expect(browserFailed("agent-browser open https://en.wikipedia.org/wiki/Web_browser && rg -q nope page.txt", false, "✓ Web browser - Wikipedia")).toBeUndefined();
    // Its output sent away: the exit is the whole line's, so it says nothing of the open.
    expect(browserFailed("agent-browser open https://x.dev >/dev/null 2>&1; ls missing", false, "Exit code 1")).toBeUndefined();
  });
});

describe("a list of steps", () => {

  it("never merges a failure away", () => {
    const ok = actionLabel(action({ kind: "command", summary: "pnpm test" }));
    const bad = actionLabel(action({ kind: "command", summary: "pnpm test", failed: true }));
    expect(mergeSteps([ok, bad, ok].filter((s) => s !== undefined)).map((s) => s.failed)).toEqual([undefined, "failed", undefined]);
  });
});
