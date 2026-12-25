import { describe, expect, it } from "vitest";
import { toolOptionRows } from "./toolOptions";

const none = { flags: "", variables: [] };

describe("flags and variables on the phone", () => {
  it("lists only the tools that have any, with their flags and the variables' names", () => {
    expect(
      toolOptionRows([
        { tool: "claude", name: "Claude Code", ...none },
        { tool: "codex", name: "Codex", flags: "--search", variables: [{ name: "HTTPS_PROXY" }] },
      ]),
    ).toEqual([{ tool: "codex", name: "Codex", detail: "--search\nHTTPS_PROXY", left: false }]);
  });

  it("says once what a tool starts without, on however many computers", () => {
    const drop = { at: "2026-12-20T08:00:00Z", names: ["--search"] };
    const [row] = toolOptionRows([{ tool: "codex", name: "Codex", flags: "--search --other", variables: [], dropped: [{ ...drop, machineId: "a" }, { ...drop, machineId: "b" }] }]);
    expect(row).toMatchObject({ detail: "2 flags. Starts without --search", left: true });
  });
});
