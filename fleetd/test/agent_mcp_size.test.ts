// fleetd's MCP tools fit what Antigravity shows its model (runner/antigravity_spec.ts TOOL_BUDGET): past it agy hides
// the biggest tools, and a lead on Gemini lost brief, spawn_agent and ten more that way (W844).
import { expect, test } from "bun:test";
import { BUILT_IN, toolList, useSnapshot, withPersonalComputer } from "../src/cli/agent_mcp/tools.ts";
import { FLEETD_TOOL_SHARE, overLimits, TOOL_BUDGET } from "../src/node/runner/antigravity_spec.ts";

test("each role's fleetd tools fit their share of Antigravity's budget, each tool small", () => {
  for (const role of ["lead", "worker"] as const) expect({ role, over: overLimits(toolList(role).tools) }).toEqual({ role, over: [] });
  useSnapshot(withPersonalComputer(BUILT_IN, true));
  try {
    const leadWithPc = toolList("lead").tools;
    expect(leadWithPc.some((t) => t.name === "personal_computer")).toBe(true);
    expect({ role: "lead+personal_computer", over: overLimits(leadWithPc) }).toEqual({ role: "lead+personal_computer", over: [] });
  } finally {
    useSnapshot(BUILT_IN);
  }
  expect(FLEETD_TOOL_SHARE).toBeLessThan(TOOL_BUDGET);
});

