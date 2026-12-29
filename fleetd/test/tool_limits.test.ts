import { expect, test } from "bun:test";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { BUILT_IN } from "../src/cli/agent_mcp/tools.ts";
import { decodeLeadCall } from "../src/hub/api/decode.ts";
import { readVerdict } from "../src/hub/reviews/verdict_input.ts";

const summary = "Checked the change against the reported issue and reproduced the failure.";
const finding = { severity: "blocking", claim: "The test fails." };

test("an overlong report names the exact field and counts, so the reviewer can correct just that field", () => {
  const repro = { command: "private".padEnd(2024, "x"), output: "failed" };
  const report = { summary, findings: [finding, { ...finding, repro }] };
  const why = "findings[1].repro.command has 2024 characters, maximum 2000";
  expect(() => callOf("worker", "report", report)).toThrow(why);
  expect(() => decodeLeadCall({ op: "review_verdict", ...report })).toThrow(why);
  repro.command = repro.command.slice(0, 2000);
  const retry = decodeLeadCall(callOf("worker", "report", report));
  expect(readVerdict(retry as Record<string, unknown>)).toMatchObject(report);
});

test("advertised tool limits work at the boundary and reject the next value", () => {
  const properties = (name: string) => BUILT_IN.tools.find(t => t.name === name)!.inputSchema.properties as Record<string, any>;
  const report = properties("report");
  const command = report.findings.items.properties.repro.properties.command.maxLength;
  const length = properties("artifact_read").length.maximum;
  const text = properties("agent_message").text.maxLength;
  expect(BUILT_IN.tools.find(t => t.name === "report")!.description).toContain(`${command} for repro.command`);
  expect([command, length, text]).toEqual([2000, 65536, 4000]);
  for (const [name, limit, input] of [
    ["report", command, (n: number) => ({ summary, findings: [{ ...finding, repro: { command: "a".repeat(n), output: "failed" } }] })],
    ["artifact_read", length, (n: number) => ({ name: "test", length: n })],
    ["agent_message", text, (n: number) => ({ to: ["T1"], text: "a".repeat(n) })],
  ] as const) {
    const call = callOf("worker", name, input(limit));
    expect(decodeLeadCall(call)).toMatchObject(input(limit));
    expect(() => callOf("worker", name, input(limit + 1))).toThrow();
    expect(() => decodeLeadCall({ op: call.op, ...input(limit + 1) })).toThrow();
  }
});
