import { describe, expect, test } from "bun:test";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { decodeLeadCall } from "../src/hub/api/decode.ts";

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (why) {
    return String(why);
  }
  throw new Error("expected a refusal");
};

describe("agent-mcp", () => {
  test("fill_variable takes a name and a selector, not a value", () => {
    const args = { name: "API_KEY", target: "#key" };
    for (const role of ["lead", "worker"] as const) {
      const call = callOf(role, "fill_variable", args);
      expect(call).toEqual({ op: "fill_variable", ...args });
      const frame = { id: "fill", cwd: "/work", call };
      expect(decodeLeadCall({ op: "session_route", frame })).toMatchObject({ frame });
      expect(refusal(() => callOf(role, "fill_variable", { ...args, value: "canary" }))).toContain("unknown field");
      expect(refusal(() => callOf(role, "fill_variable", { ...args, submit: true }))).toContain("unknown field");
    }
  });

  test("spawn_agent accepts just the three computer sizes without forcing placement", () => {
    const input = { workstreamId: "W1", title: "Check the browser", prompt: "Run the benchmark" };
    expect(callOf("lead", "spawn_agent", input)).not.toHaveProperty("size");
    for (const size of ["2/4", "4/8", "8/16"]) {
      const call = callOf("lead", "spawn_agent", { ...input, size });
      expect(call.size).toBe(size);
      expect(call).not.toHaveProperty("placement");
    }
    expect(refusal(() => callOf("lead", "spawn_agent", { ...input, size: "16/32" }))).toContain("8/16");
  });

  test("spawn_agent requests a fresh computer only on explicit true", () => {
    const input = { workstreamId: "W1", title: "Clean trial", prompt: "Run the trial" };
    expect(callOf("lead", "spawn_agent", input)).not.toHaveProperty("fresh");
    for (const fresh of [false, true]) expect(callOf("lead", "spawn_agent", { ...input, fresh }).fresh).toBe(fresh);
    expect(refusal(() => callOf("lead", "spawn_agent", { ...input, fresh: "true" }))).toContain("boolean");
  });

  test("a linked command is a separate, closed, lead-only operation", () => {
    const input = { argv: ["echo", "example"], class: "irreversible", reason: "Test", taskId: "T4", workstreamId: "W1" };
    expect(callOf("lead", "gated_task_run", input)).toEqual({ op: "gated_task_run", ...input });
    expect(refusal(() => callOf("worker", "gated_task_run", input))).toContain("No tool");
    expect(refusal(() => callOf("lead", "gated_task_run", { ...input, cwd: "/work" }))).toContain("unknown field");
  });
});
