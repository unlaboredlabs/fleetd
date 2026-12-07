// fleetd's MCP tools fit what Antigravity shows its model (runner/antigravity_spec.ts TOOL_BUDGET): past it agy hides
// the biggest tools, and a lead on Gemini lost brief, spawn_agent and ten more that way (W844).
import { expect, test } from "bun:test";
import { toolList } from "../src/cli/agent_mcp/tools.ts";
import { FLEETD_TOOL_SHARE, overLimits, TOOL_BUDGET } from "../src/node/runner/antigravity_spec.ts";

test("each role's fleetd tools fit their share of Antigravity's budget, each tool small", () => {
  for (const role of ["lead", "worker"] as const) expect({ role, over: overLimits(toolList(role).tools) }).toEqual({ role, over: [] });
  expect(FLEETD_TOOL_SHARE).toBeLessThan(TOOL_BUDGET);
});

