import { describe, expect, it } from "vitest";
import type { ActionItem } from "./contracts";
import { actionLabel, activityLabel, browserFailed, mergeSteps } from "./steps";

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

describe("an OpenAI or Gemini agent's tools (fx's and agy's own names) read as what they do", () => {
  it("its live line says the step, never a bare Working", () => {
    expect(activityLabel({ kind: "tool", name: "grep_files" })).toBe("Searching the code");
    expect(activityLabel({ kind: "tool", name: "web_fetch" })).toBe("Reading the web");
    expect(activityLabel({ kind: "tool", name: "agents", server: "fleetd" })).toBe("Checking on the agents");
    // Finding its own tools touches nothing, as Claude's ToolSearch.
    expect(activityLabel({ kind: "tool", name: "toolbox" })).toBeUndefined();
  });
  it("a step kept under an older fx title reads as its tool", () => {
    expect(actionLabel(action({ kind: "tool_call", summary: "Searching", target: "cacheKey" }))?.text).toBe("Searched for `cacheKey`");
    expect(actionLabel(action({ kind: "tool_call", summary: "fleetd wait_ci", status: "running" }))?.text).toBe("Waiting on CI");
    expect(actionLabel(action({ kind: "tool_call", summary: "Searching toolbox" }))).toBeUndefined();
    // A tool nothing names still says it worked, rather than nothing.
    expect(actionLabel(action({ kind: "tool_call", summary: "Brewing" }))?.text).toBe("Worked");
  });
});
